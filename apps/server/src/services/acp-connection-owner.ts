import { CodeBuddyApiError, unwrapCodeBuddyData, type CodeBuddyApi } from './codebuddy-api.js'
import { StoryServiceStoppedError, type StoryService } from './story-service-supervisor.js'

/** 空闲连接回收的默认宽限期（毫秒） */
export const ACP_IDLE_RELEASE_MS = 10 * 60 * 1000

/**
 * 判断错误是否表明「connectionId 已失效」（需要重新 connect + initialize）。
 * 上游对未知/过期连接返回 404 或 400/409；这类错误不是网络抖动，复用原连接只会继续失败。
 * 503 只表示实例暂时不可用，不应丢弃仍可能有效的连接。
 * @param error 上游错误
 * @returns 需要重建连接时返回 true
 */
export function isAcpConnectionInvalidError(error: unknown): boolean {
  return error instanceof CodeBuddyApiError && [400, 404, 409].includes(error.status)
}

/** 协商后记录的服务端信息；原样保存，不驱动业务分支 */
export interface AcpServerInfo {
  name?: string
  version?: string
  [key: string]: unknown
}

/** 按实例（Story）保存的一次 ACP 逻辑连接 */
interface ManagedAcpConnection {
  connectionId: string
  protocolVersion: string | number | undefined
  serverInfo: AcpServerInfo | undefined
  capabilities: Record<string, unknown> | undefined
  inFlight: number
  idleTimer: NodeJS.Timeout | undefined
}

/** 连接所有者依赖 */
export interface AcpConnectionOwnerDeps {
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  api: Pick<CodeBuddyApi, 'request'>
  /** 空闲宽限期；测试可注入短值，默认 10 分钟 */
  idleReleaseMs?: number
}

/**
 * 从连接响应中读取 connectionId，不把 sessionToken 带入调用方。
 * @param payload 上游响应
 * @returns connectionId；缺失时返回 undefined
 */
function readConnectionId(payload: unknown): string | undefined {
  const unwrapped = unwrapCodeBuddyData(payload)
  if (typeof unwrapped !== 'object' || unwrapped === null) return undefined
  const value = (unwrapped as Record<string, unknown>).connectionId
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 从 initialize 结果中读取协议版本与服务信息；兼容数字 1 与字符串 "1"。
 * @param payload initialize 的 JSON-RPC result
 * @returns 协议版本、服务端信息与能力字段
 */
function readInitializeMetadata(payload: unknown): {
  protocolVersion: string | number | undefined
  serverInfo: AcpServerInfo | undefined
  capabilities: Record<string, unknown> | undefined
} {
  const record =
    typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : undefined
  const version = record?.protocolVersion
  const serverInfo = record?.serverInfo
  const capabilities = record?.capabilities
  return {
    protocolVersion:
      typeof version === 'number' || typeof version === 'string' ? version : undefined,
    serverInfo:
      typeof serverInfo === 'object' && serverInfo !== null && !Array.isArray(serverInfo)
        ? (serverInfo as AcpServerInfo)
        : undefined,
    capabilities:
      typeof capabilities === 'object' && capabilities !== null && !Array.isArray(capabilities)
        ? (capabilities as Record<string, unknown>)
        : undefined,
  }
}

/**
 * 维护 Node 侧按实例复用的 ACP 逻辑连接。
 * 浏览器不再持有 connectionId；connect/initialize 的并发调用合并为一次上游握手。
 */
export class AcpConnectionOwner {
  private readonly connections = new Map<string, ManagedAcpConnection>()
  private readonly pending = new Map<string, Promise<ManagedAcpConnection>>()
  private readonly idleReleaseMs: number
  /** 已标记停止的实例：停止后不再发起 connect/initialize（实例重启/主动断开会清除） */
  private readonly stoppedSignals = new Map<string, true>()

  /**
   * @param deps 连接所有者依赖
   */
  constructor(private readonly deps: AcpConnectionOwnerDeps) {
    this.idleReleaseMs = deps.idleReleaseMs ?? ACP_IDLE_RELEASE_MS
  }

  /**
   * 登记某实例已停止：释放当前连接，并登记停止标记（停止后不再尝试 connect/initialize）。
   * @param storyId 需求 ID
   */
  markStopped(storyId: string): void {
    this.release(storyId)
    this.stoppedSignals.set(storyId, true)
  }

  /**
   * 登记某实例已恢复运行：清除停止标记，允许后续重新建立连接。
   * @param storyId 需求 ID
   */
  markRunning(storyId: string): void {
    this.stoppedSignals.delete(storyId)
  }

  /**
   * 判断某实例是否已被标记为停止。
   * @param storyId 需求 ID
   * @returns 已停止返回 true
   */
  isStopped(storyId: string): boolean {
    return this.stoppedSignals.has(storyId)
  }

  /**
   * 取得某实例已初始化的连接；并发调用共享同一次 connect + initialize。
   * @param storyId 需求 ID
   * @returns 带 connectionId 的连接快照
   */
  async ensure(storyId: string, readOnly = false): Promise<{ connectionId: string }> {
    // 实例已停止：不发起 connect/initialize（避免唤醒或对已停止实例重试）
    if (this.stoppedSignals.has(storyId)) {
      throw new StoryServiceStoppedError(storyId)
    }
    const existing = this.connections.get(storyId)
    if (existing) {
      this.suspendIdleRelease(existing)
      return { connectionId: existing.connectionId }
    }
    const inFlight = this.pending.get(storyId)
    if (inFlight) {
      const connection = await inFlight
      return { connectionId: connection.connectionId }
    }

    const connectPromise = this.connect(storyId, readOnly)
    this.pending.set(storyId, connectPromise)
    try {
      const connection = await connectPromise
      this.connections.set(storyId, connection)
      this.scheduleIdleRelease(storyId, connection)
      return { connectionId: connection.connectionId }
    } finally {
      this.pending.delete(storyId)
    }
  }

  /**
   * 标记某实例有在途流：挂起空闲回收，避免 browser 断开后误释放活动连接。
   * @param storyId 需求 ID
   * @returns 释放函数；流结束后调用，重新计算空闲宽限期
   */
  beginUse(storyId: string): () => void {
    const connection = this.connections.get(storyId)
    if (!connection) return () => undefined
    connection.inFlight += 1
    this.suspendIdleRelease(connection)
    let released = false
    return () => {
      if (released) return
      released = true
      connection.inFlight -= 1
      if (connection.inFlight === 0 && this.connections.get(storyId) === connection) {
        this.scheduleIdleRelease(storyId, connection)
      }
    }
  }

  /**
   * 释放某实例的连接；不向已停止实例发送任何请求。
   * @param storyId 需求 ID
   */
  release(storyId: string): void {
    const connection = this.connections.get(storyId)
    if (!connection) return
    this.connections.delete(storyId)
    if (connection.idleTimer) clearTimeout(connection.idleTimer)
  }

  /** 释放所有连接（服务关闭时调用；不发起上游请求） */
  releaseAll(): void {
    for (const storyId of [...this.connections.keys()]) this.release(storyId)
  }

  /**
   * 判断某实例当前是否存在可复用的连接（不发起上游请求，不唤醒实例）。
   * @param storyId 需求 ID
   * @returns 已登记且未释放返回 true
   */
  has(storyId: string): boolean {
    return this.connections.has(storyId)
  }

  /**
   * 仅在给定 connectionId 仍是当前登记连接时释放它；已被其他路径重建的连接不受影响。
   * 用于通知流收到 404 等「连接失效」信号后让下一次取用重新 initialize。
   * @param storyId 需求 ID
   * @param connectionId 调用方观察到失效的连接 ID
   * @returns 实际释放了当前连接返回 true
   */
  releaseIfCurrent(storyId: string, connectionId: string): boolean {
    const connection = this.connections.get(storyId)
    if (!connection || connection.connectionId !== connectionId) return false
    this.release(storyId)
    return true
  }

  /**
   * 在已持有连接上执行一次上游调用；只有确认 connectionId 失效（400/404/409）时
   * 才释放当前连接并重新 connect + initialize 重试一次，其它错误原样抛出（由调用方按退避重试）。
   * 并发调用共享同一次重建（`ensure` 单飞）。
   * @param storyId 需求 ID
   * @param operation 使用 connectionId 执行的上游调用
   * @returns 调用结果
   */
  async runWithConnection<T>(
    storyId: string,
    operation: (connectionId: string) => Promise<T>,
  ): Promise<T> {
    const { connectionId } = await this.ensure(storyId)
    try {
      return await operation(connectionId)
    } catch (error) {
      if (!isAcpConnectionInvalidError(error)) throw error
      // 连接已失效：丢弃本次使用的连接并重新握手；并发失败只重建一次
      this.releaseIfCurrent(storyId, connectionId)
      const reconnected = await this.ensure(storyId)
      return operation(reconnected.connectionId)
    }
  }

  /**
   * 建立并初始化连接；失败时抛出，上层按既有 ACP 错误映射响应。
   * @param storyId 需求 ID
   * @returns 初始化后的连接
   */
  private async connect(storyId: string, readOnly = false): Promise<ManagedAcpConnection> {
    const service = await this.deps.ensureStoryService(
      storyId,
      readOnly ? { allowStopped: false } : undefined,
    )
    const payload = await this.deps.api.request(service.port, '/api/v1/acp/connect', 'POST', {})
    const connectionId = readConnectionId(payload)
    if (!connectionId) {
      throw new Error('ACP connect did not return a connectionId.')
    }
    const initialize = await this.deps.api.request(
      service.port,
      '/api/v1/acp',
      'POST',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'DevTaskConsole', version: '1.0.0' },
          clientCapabilities: {},
        },
      },
      { headers: { 'acp-connection-id': connectionId } },
    )
    const metadata = readInitializeMetadata(unwrapCodeBuddyData(initialize))
    return {
      connectionId,
      ...metadata,
      inFlight: 0,
      idleTimer: undefined,
    }
  }

  /**
   * 安排空闲回收；有在途流时不注册定时器。
   * @param storyId 需求 ID
   * @param connection 连接
   */
  private scheduleIdleRelease(storyId: string, connection: ManagedAcpConnection): void {
    if (connection.inFlight > 0 || this.idleReleaseMs <= 0) return
    if (connection.idleTimer) clearTimeout(connection.idleTimer)
    connection.idleTimer = setTimeout(() => {
      if (this.connections.get(storyId) === connection && connection.inFlight === 0) {
        this.release(storyId)
      }
    }, this.idleReleaseMs)
    connection.idleTimer.unref?.()
  }

  /**
   * 挂起空闲回收定时器（不销毁连接）。
   * @param connection 连接
   */
  private suspendIdleRelease(connection: ManagedAcpConnection): void {
    if (connection.idleTimer) {
      clearTimeout(connection.idleTimer)
      connection.idleTimer = undefined
    }
  }
}
