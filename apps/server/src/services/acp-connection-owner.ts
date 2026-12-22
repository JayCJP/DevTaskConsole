import { unwrapCodeBuddyData, type CodeBuddyApi } from './codebuddy-api.js'
import type { StoryService } from './story-service-supervisor.js'

/** 空闲连接回收的默认宽限期（毫秒） */
export const ACP_IDLE_RELEASE_MS = 10 * 60 * 1000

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

  /**
   * @param deps 连接所有者依赖
   */
  constructor(private readonly deps: AcpConnectionOwnerDeps) {
    this.idleReleaseMs = deps.idleReleaseMs ?? ACP_IDLE_RELEASE_MS
  }

  /**
   * 取得某实例已初始化的连接；并发调用共享同一次 connect + initialize。
   * @param storyId 需求 ID
   * @returns 带 connectionId 的连接快照
   */
  async ensure(storyId: string, readOnly = false): Promise<{ connectionId: string }> {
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
