import { randomUUID } from 'node:crypto'
import {
  consoleSessionKey,
  consoleStoryKeyPrefix,
  isConfigValue,
  isRecord,
  parseAcpModes,
  parseAcpModels,
  parseAvailableCommands,
  parseConfigOptions,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpModeOption,
  type AcpModelOption,
  type AcpSessionMetadataSnapshot,
} from '@devtask/shared'
import { readAcpRpcReply, type AcpReplyStreamUpdate } from './acp-turn-helpers.js'
import type { InstanceBusyOwner } from './acp-turn-types.js'
import { CodeBuddyApiError, unwrapCodeBuddyData, type CodeBuddyApi } from './codebuddy-api.js'
import { StoryServiceStoppedError, type StoryService } from './story-service-supervisor.js'

export type { InstanceBusyOwner }

/** 尝试获取实例忙锁的结果 */
export type BusyLockAcquireResult =
  | {
      acquired: true
      leaseId: string
      release: () => void
      setSessionId: (sessionId: string) => void
    }
  | { acquired: false; owner: InstanceBusyOwner }

/** 校验空闲托管连接是否仍有效的 RPC 超时（毫秒） */
const CONNECTION_VERIFY_TIMEOUT_MS = 3_000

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

/** 按实例（Story）保存的一次 ACP 逻辑连接，以及建立它的实例代次 */
interface ManagedAcpConnection {
  connectionId: string
  /** 建立该连接时实例的代次：实例重启/更换后代次递增，旧连接与旧回调不再生效 */
  instanceGeneration: number
  protocolVersion: string | number | undefined
  serverInfo: AcpServerInfo | undefined
  capabilities: Record<string, unknown> | undefined
  /** 该连接上最近一次激活或操作的会话 ID（连接释放/重建/代次变化时自动失效） */
  activeSessionId: string | undefined
  inFlight: number
  idleTimer: NodeJS.Timeout | undefined
}

/** 释放当前连接时通知轮次管理器的回调：清理该实例旧代次的订阅、计时器与缓冲 */
export type ConnectionReleasedHandler = (
  storyId: string,
  info: { instanceGeneration: number; reason: string },
) => void

/** 释放原因：归属异常保护日志（不含正文/凭据） */
export type ConnectionReleaseReason = 'idle' | 'stopped' | 'replaced' | 'server_closed'

/** 连接生命周期脱敏日志：只含方向/原因/实例代次，不含正文、审批内容或凭据 */
export interface AcpConnectionLog {
  code: 'ACP_CONNECTION'
  storyId: string
  action: 'released' | 'established'
  reason: ConnectionReleaseReason | 'acquired'
  instanceGeneration: number
  direction: 'outbound'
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
  /** 连接释放通知：清理该实例旧代次的订阅/计时器/缓冲 */
  onReleased?: ConnectionReleasedHandler
  /** 可选：脱敏连接生命周期日志 */
  log?: (entry: AcpConnectionLog) => void
}

/**
 * 从连接响应中读取 connectionId，不把 sessionToken 带入调用方。
 * @param payload 上游响应
 * @returns connectionId；缺失时返回 undefined
 */
function readConnectionId(payload: unknown): string | undefined {
  const unwrapped = unwrapCodeBuddyData(payload)
  if (!isRecord(unwrapped)) return undefined
  const value = unwrapped.connectionId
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
  const record = isRecord(payload) ? payload : undefined
  const version = record?.protocolVersion
  const serverInfo = record?.serverInfo
  const capabilities = record?.capabilities
  return {
    protocolVersion:
      typeof version === 'number' || typeof version === 'string' ? version : undefined,
    serverInfo: isRecord(serverInfo) ? (serverInfo as AcpServerInfo) : undefined,
    capabilities: isRecord(capabilities) ? capabilities : undefined,
  }
}

/** 按实例缓存的最近一次能力元数据（来自 session/new 或 session/resume） */
interface CachedInstanceMetadata {
  availableModels: AcpModelOption[]
  availableModes: AcpModeOption[]
  configOptions: AcpConfigOption[]
  availableCommands: AcpAvailableCommand[]
  defaultModelId?: string
  defaultModeId?: string
  updatedAt: number
}

/** 按需求 + 会话记忆的最近已知配置选型 */
interface CachedSessionSettings {
  currentModelId?: string
  currentModeId?: string
  configOptions?: AcpConfigOption[]
  updatedAt: number
}

/** 深拷贝配置项列表，避免调用方/缓存互相污染 */
function cloneConfigOptions(options: readonly AcpConfigOption[]): AcpConfigOption[] {
  return options.map((opt) => ({
    ...opt,
    options: opt.options.map((sub) => ({ ...sub })),
  }))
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
  /** 各实例代次：实例停止/重新启动/更换时递增；旧连接与旧回调不再写入新状态 */
  private readonly instanceGenerations = new Map<string, number>()
  /** 正在执行定时巡检预热或派发的会话引用计数（`storyId \0 sessionId` → count） */
  private readonly cronActiveSessions = new Map<string, number>()
  /** 每实例唯一串行调度队列尾（`storyId` → Promise） */
  private readonly serialQueues = new Map<string, Promise<void>>()
  /** 每实例统一忙锁（主会话轮次或定时巡检互斥共用） */
  private readonly busyOwners = new Map<string, { owner: InstanceBusyOwner; leaseId: string }>()
  /** 正在执行的主会话控制/设置操作计数（保护激活/改设置在途期间不被定时巡检抢占） */
  private readonly controlActiveCounts = new Map<string, number>()
  /** 实例级能力元数据缓存（按 storyId 保存最近一次 session/new 或 session/resume 的可用项） */
  private readonly instanceMetadata = new Map<string, CachedInstanceMetadata>()
  /** 会话级最近已知配置选型缓存（按 `storyId \0 sessionId` 保存） */
  private readonly sessionSettings = new Map<string, CachedSessionSettings>()

  /**
   * @param deps 连接所有者依赖
   */
  constructor(private readonly deps: AcpConnectionOwnerDeps) {
    this.idleReleaseMs = deps.idleReleaseMs ?? ACP_IDLE_RELEASE_MS
  }

  /**
   * 读取某实例当前代次（正整数；未建立过时返回 1）。
   * 供状态接口与状态快照暴露「实例代次」，同时用于本类内部的连接归属校验。
   * @param storyId 需求 ID
   * @returns 实例代次
   */
  getInstanceGeneration(storyId: string): number {
    return this.instanceGenerations.get(storyId) ?? 1
  }

  /**
   * 为某实例建立新代次（实例停止/重启/更换时调用）：旧连接与旧回调不再写入新状态。
   * @param storyId 需求 ID
   * @returns 新代次
   */
  beginInstanceGeneration(storyId: string): number {
    const next = this.getInstanceGeneration(storyId) + 1
    this.instanceGenerations.set(storyId, next)
    return next
  }

  /**
   * 读取某实例的只读连接状态（供状态接口展示连接代次与上游连接状态，不发起上游请求）。
   * @param storyId 需求 ID
   * @returns 是否持有当前代次连接、连接 ID 与实例代次
   */
  getConnectionInfo(storyId: string): {
    connected: boolean
    connectionId?: string
    activeSessionId?: string
    instanceGeneration: number
  } {
    const connection = this.connections.get(storyId)
    const instanceGeneration = this.getInstanceGeneration(storyId)
    return {
      connected: Boolean(connection) && connection?.instanceGeneration === instanceGeneration,
      ...(connection ? { connectionId: connection.connectionId } : {}),
      ...(connection?.activeSessionId && connection.instanceGeneration === instanceGeneration
        ? { activeSessionId: connection.activeSessionId }
        : {}),
      instanceGeneration,
    }
  }

  /**
   * 按 `storyId` 串行化所有 ACP 连接操作，避免同实例单连接上并发交错。
   * @param storyId 需求 ID
   * @param operation 待串行执行的异步操作
   * @returns 操作结果
   */
  runSerialized<T>(storyId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.serialQueues.get(storyId) ?? Promise.resolve()
    let releaseQueue!: () => void
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    this.serialQueues.set(storyId, current)
    return previous.then(async () => {
      try {
        return await operation()
      } finally {
        if (this.serialQueues.get(storyId) === current) {
          this.serialQueues.delete(storyId)
        }
        releaseQueue()
      }
    })
  }

  /**
   * 读取某实例当前持有忙锁的归属方（不发起上游请求）。
   * @param storyId 需求 ID
   * @returns 当前占用者；空闲返回 undefined
   */
  getBusyOwner(storyId: string): InstanceBusyOwner | undefined {
    return this.busyOwners.get(storyId)?.owner
  }

  /**
   * 判断某实例此刻是否处于忙锁占用态。
   * @param storyId 需求 ID
   * @returns 被占用返回 true
   */
  isInstanceBusy(storyId: string): boolean {
    return this.busyOwners.has(storyId)
  }

  /**
   * 判断某实例此刻是否处于主会话控制/设置操作在途态。
   * @param storyId 需求 ID
   * @returns 在途返回 true
   */
  isControlBusy(storyId: string): boolean {
    return (this.controlActiveCounts.get(storyId) ?? 0) > 0
  }

  /**
   * 尝试获取某实例的统一忙锁；若调用方携带已持有的 `leaseId`（如定时巡检创建+预热复合流程）则允许可重入复用。
   * @param input 申请占用的归属方信息
   * @param options.leaseId 可选已持有的租约 ID（仅同一租约可重入）
   * @returns 成功返回释放与会话更新句柄；冲突返回当前占用方
   */
  tryAcquireBusyOwner(
    input:
      | { kind: 'turn'; storyId: string; sessionId: string; turnId: string }
      | {
          kind: 'cron'
          storyId: string
          sessionId: string
          taskId?: string
          operation?: 'create' | 'prime' | 'dispatch' | 'rebuild'
        },
    options: { leaseId?: string } = {},
  ): BusyLockAcquireResult {
    const existing = this.busyOwners.get(input.storyId)
    if (existing) {
      if (options.leaseId && existing.leaseId === options.leaseId) {
        return {
          acquired: true,
          leaseId: existing.leaseId,
          release: () => undefined,
          setSessionId: (sessionId: string) => {
            const current = this.busyOwners.get(input.storyId)
            if (current?.leaseId === existing.leaseId) {
              current.owner = { ...current.owner, sessionId }
            }
          },
        }
      }
      return { acquired: false, owner: existing.owner }
    }
    const leaseId = randomUUID()
    const owner: InstanceBusyOwner = { ...input, startedAt: Date.now() }
    this.busyOwners.set(input.storyId, { owner, leaseId })
    let released = false
    return {
      acquired: true,
      leaseId,
      release: () => {
        if (released) return
        released = true
        if (this.busyOwners.get(input.storyId)?.leaseId === leaseId) {
          this.busyOwners.delete(input.storyId)
        }
      },
      setSessionId: (sessionId: string) => {
        const current = this.busyOwners.get(input.storyId)
        if (current?.leaseId === leaseId) {
          current.owner = { ...current.owner, sessionId }
        }
      },
    }
  }

  /**
   * 读取某实例当前代次连接上记录的最后激活会话 ID（不发起上游请求）。
   * @param storyId 需求 ID
   * @returns 最后激活会话 ID；无连接或代次不匹配时返回 undefined
   */
  getActiveSessionId(storyId: string): string | undefined {
    const connection = this.connections.get(storyId)
    if (!connection) return undefined
    if (connection.instanceGeneration !== this.getInstanceGeneration(storyId)) return undefined
    return connection.activeSessionId
  }

  /**
   * 更新某实例当前代次连接上最近激活/操作的会话 ID。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID（传 undefined 清空）
   */
  setActiveSession(storyId: string, sessionId: string | undefined): void {
    const connection = this.connections.get(storyId)
    if (!connection) return
    if (connection.instanceGeneration !== this.getInstanceGeneration(storyId)) return
    connection.activeSessionId = sessionId
  }

  /**
   * 登记某会话正在执行定时巡检的预热或派发（支持引用计数），返回释放函数。
   * @param storyId 需求 ID
   * @param sessionId 专属会话 ID
   * @returns 释放函数（幂等）
   */
  beginCronSession(storyId: string, sessionId: string): () => void {
    const key = consoleSessionKey(storyId, sessionId)
    this.cronActiveSessions.set(key, (this.cronActiveSessions.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.cronActiveSessions.get(key) ?? 0
      if (current <= 1) this.cronActiveSessions.delete(key)
      else this.cronActiveSessions.set(key, current - 1)
    }
  }

  /**
   * 判断指定会话此刻是否有定时巡检正在执行预热或派发。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 巡检占用中返回 true
   */
  isCronSessionBusy(storyId: string, sessionId: string): boolean {
    return (this.cronActiveSessions.get(consoleSessionKey(storyId, sessionId)) ?? 0) > 0
  }

  /**
   * 校验某实例当前持有的托管连接在上游是否仍然有效（未被外部客户端抢占踢掉）。
   * - 无当前代次连接或实例已停止：返回 false；
   * - 上游返回 400/404/409 连接失效错误：立即释放当前失效连接并返回 false；
   * - 其他错误/超时：无法确认连接有效，保守返回 false。
   * @param storyId 需求 ID
   * @param knownService 可选已解析服务端口
   * @returns 确认连接仍有效返回 true
   */
  async verifyConnection(
    storyId: string,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<boolean> {
    if (this.stoppedSignals.has(storyId)) return false
    const currentGeneration = this.getInstanceGeneration(storyId)
    const connection = this.connections.get(storyId)
    if (!connection || connection.instanceGeneration !== currentGeneration) return false
    const connectionId = connection.connectionId
    try {
      const service =
        knownService ?? (await this.deps.ensureStoryService(storyId, { allowStopped: false }))
      await this.deps.api.request(
        service.port,
        '/api/v1/acp',
        'POST',
        {
          jsonrpc: '2.0',
          id: 'verify-connection',
          method: '_codebuddy.ai/getUserInfo',
          params: {},
        },
        {
          headers: { 'acp-connection-id': connectionId },
          accept: 'application/json, text/event-stream',
          timeoutMs: CONNECTION_VERIFY_TIMEOUT_MS,
        },
      )
      return (
        this.connections.get(storyId) === connection &&
        this.getInstanceGeneration(storyId) === currentGeneration
      )
    } catch (error) {
      if (isAcpConnectionInvalidError(error)) {
        this.releaseIfCurrent(storyId, connectionId)
      }
      return false
    }
  }

  /**
   * 登记某实例已停止：释放当前连接（不向已停止实例发任何请求）并登记停止标记。
   * @param storyId 需求 ID
   */
  markStopped(storyId: string): void {
    // 停止后不再向实例发请求：先登记停止标记，释放时不会尝试通知实例断开
    this.stoppedSignals.set(storyId, true)
    this.busyOwners.delete(storyId)
    this.controlActiveCounts.delete(storyId)
    const prefix = consoleStoryKeyPrefix(storyId)
    for (const key of [...this.cronActiveSessions.keys()]) {
      if (key.startsWith(prefix)) this.cronActiveSessions.delete(key)
    }
    this.release(storyId, 'stopped')
  }

  /**
   * 登记某实例已恢复运行：清除停止标记并建立新代次，隔离旧实例的连接与回调。
   * @param storyId 需求 ID
   */
  markRunning(storyId: string): void {
    this.stoppedSignals.delete(storyId)
    this.beginInstanceGeneration(storyId)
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
   * 代次变化后旧连接不再复用（且不触发任何上游断开请求）。
   * @param storyId 需求 ID
   * @returns 带 connectionId 的连接快照
   */
  async ensure(
    storyId: string,
    readOnly = false,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<{ connectionId: string }> {
    // 实例已停止：不发起 connect/initialize（避免唤醒或对已停止实例重试）
    if (this.stoppedSignals.has(storyId)) {
      throw new StoryServiceStoppedError(storyId)
    }
    const currentGeneration = this.getInstanceGeneration(storyId)
    const existing = this.connections.get(storyId)
    if (existing && existing.instanceGeneration === currentGeneration) {
      this.suspendIdleRelease(existing)
      return { connectionId: existing.connectionId }
    }
    if (existing) {
      // 旧代次连接错误已被隔离：直接丢弃本地登记，不复用也不重试
      this.connections.delete(storyId)
      if (existing.idleTimer) clearTimeout(existing.idleTimer)
    }
    const inFlight = this.pending.get(storyId)
    if (inFlight) {
      const connection = await inFlight
      return { connectionId: connection.connectionId }
    }

    const connectPromise = this.connect(storyId, readOnly, knownService)
    this.pending.set(storyId, connectPromise)
    try {
      const connection = await connectPromise
      this.connections.set(storyId, connection)
      this.scheduleIdleRelease(storyId, connection)
      this.log({
        storyId,
        action: 'established',
        reason: 'acquired',
        instanceGeneration: connection.instanceGeneration,
        direction: 'outbound',
      })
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
   * 释放某实例的连接；不向已停止实例发送任何请求（连接已失效/被替换时仅清理本地状态）。
   * 释放后若实例仍在运行，会尽力通知实例释放连接句柄（异步、不等待、失败静默），
   * 这样空闲回收/连接替换不会在上游留下占用句柄。
   * @param storyId 需求 ID
   * @param reason 释放原因（用于脱敏日志与归属清理）
   */
  release(storyId: string, reason: ConnectionReleaseReason = 'replaced'): void {
    const connection = this.connections.get(storyId)
    if (!connection) return
    this.connections.delete(storyId)
    if (connection.idleTimer) clearTimeout(connection.idleTimer)
    connection.idleTimer = undefined
    this.log({
      storyId,
      action: 'released',
      reason,
      instanceGeneration: connection.instanceGeneration,
      direction: 'outbound',
    })
    // 归属清理：通知轮次管理器清理该实例旧代次的订阅、计时器与缓冲
    try {
      this.deps.onReleased?.(storyId, {
        instanceGeneration: connection.instanceGeneration,
        reason,
      })
    } catch {
      // 清理回调异常不影响释放主流程
    }
    // 运行态释放（空闲/被替换）：尽力通知实例释放连接句柄；停止/关闭时不向实例发任何请求
    if (reason === 'idle' || reason === 'replaced') {
      this.notifyUpstreamDisconnect(storyId, connection.connectionId, connection.instanceGeneration)
    }
  }

  /**
   * 尽力通知上游实例断开某连接（DELETE /api/v1/acp）；完全异步、不等待、失败静默。
   * 仅在实例仍处于运行态且代次未变时发送，避免唤醒已停止实例或写入新代次。
   * @param storyId 需求 ID
   * @param connectionId 被释放的连接 ID
   * @param instanceGeneration 建立该连接时的实例代次
   */
  private notifyUpstreamDisconnect(
    storyId: string,
    connectionId: string,
    instanceGeneration: number,
  ): void {
    if (this.stoppedSignals.has(storyId)) return
    if (this.getInstanceGeneration(storyId) !== instanceGeneration) return
    void (async () => {
      try {
        const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
        if (this.stoppedSignals.has(storyId)) return
        if (this.getInstanceGeneration(storyId) !== instanceGeneration) return
        await this.deps.api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
          headers: { 'acp-connection-id': connectionId },
          timeoutMs: 3000,
        })
      } catch {
        // 句柄释放失败不影响本地释放结论（下次连接会重新 connect + initialize）
      }
    })()
  }

  /**
   * 取得或初始化某实例的能力元数据缓存条目。
   */
  private ensureInstanceMetadata(storyId: string): CachedInstanceMetadata {
    let entry = this.instanceMetadata.get(storyId)
    if (!entry) {
      entry = {
        availableModels: [],
        availableModes: [],
        configOptions: [],
        availableCommands: [],
        updatedAt: Date.now(),
      }
      this.instanceMetadata.set(storyId, entry)
    }
    return entry
  }

  /**
   * 取得或初始化某会话的最近已知配置缓存条目。
   */
  private ensureSessionSettings(storyId: string, sessionId: string): CachedSessionSettings {
    const key = consoleSessionKey(storyId, sessionId)
    let entry = this.sessionSettings.get(key)
    if (!entry) {
      entry = { updatedAt: Date.now() }
      this.sessionSettings.set(key, entry)
    }
    return entry
  }

  /**
   * 从 `session/new` / `session/resume` / `session/load` 的 JSON-RPC result 采集实例能力元数据与会话选型。
   * @param storyId 需求 ID
   * @param sessionId 目标会话 ID（缺省时仅刷新实例级能力元数据）
   * @param result JSON-RPC result
   */
  recordSessionInitResult(storyId: string, sessionId: string | undefined, result: unknown): void {
    if (!storyId || !isRecord(result)) return
    const now = Date.now()
    const inst = this.ensureInstanceMetadata(storyId)
    let instTouched = false

    const models = parseAcpModels(result.models)
    if (models.availableModels?.length) {
      inst.availableModels = models.availableModels.map((m) => ({ ...m }))
      instTouched = true
    }
    if (models.currentModelId) {
      inst.defaultModelId = models.currentModelId
      instTouched = true
    }

    const modes = parseAcpModes(result.modes)
    if (modes.availableModes?.length) {
      inst.availableModes = modes.availableModes.map((m) => ({ ...m }))
      instTouched = true
    }
    if (modes.currentModeId) {
      inst.defaultModeId = modes.currentModeId
      instTouched = true
    }

    const parsedConfigs = Array.isArray(result.configOptions)
      ? parseConfigOptions(result.configOptions).options
      : undefined
    if (parsedConfigs?.length) {
      inst.configOptions = cloneConfigOptions(parsedConfigs)
      instTouched = true
    }
    if (instTouched) inst.updatedAt = now

    if (sessionId) {
      const sess = this.ensureSessionSettings(storyId, sessionId)
      if (models.currentModelId) sess.currentModelId = models.currentModelId
      if (modes.currentModeId) sess.currentModeId = modes.currentModeId
      if (parsedConfigs?.length) sess.configOptions = cloneConfigOptions(parsedConfigs)
      sess.updatedAt = now
    }
  }

  /**
   * 从 `session/update` 通知采集能力元数据与会话选型（含 `available_commands_update` 等）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID（可选）
   * @param update `SessionUpdate` 对象
   */
  recordSessionUpdateMetadata(
    storyId: string,
    sessionId: string | undefined,
    update: Record<string, unknown>,
  ): void {
    if (!storyId || !isRecord(update)) return
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (!kind) return
    const now = Date.now()

    if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      const inst = this.ensureInstanceMetadata(storyId)
      inst.availableCommands = parseAvailableCommands(update.availableCommands)
      inst.updatedAt = now
      return
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const options = parseConfigOptions(update.configOptions).options
      const inst = this.ensureInstanceMetadata(storyId)
      if (options.length > 0 || inst.configOptions.length === 0) {
        inst.configOptions = cloneConfigOptions(options)
        inst.updatedAt = now
      }
      if (sessionId) {
        const sess = this.ensureSessionSettings(storyId, sessionId)
        sess.configOptions = cloneConfigOptions(options)
        sess.updatedAt = now
      }
      return
    }

    if (kind === 'model_update') {
      const models = parseAcpModels(update)
      const directModelId =
        typeof update.modelId === 'string' && update.modelId ? update.modelId : undefined
      const currentModelId = models.currentModelId ?? directModelId
      const inst = this.ensureInstanceMetadata(storyId)
      if (models.availableModels?.length) {
        inst.availableModels = models.availableModels.map((m) => ({ ...m }))
        inst.updatedAt = now
      }
      if (currentModelId) {
        inst.defaultModelId = currentModelId
        inst.updatedAt = now
        if (sessionId) {
          const sess = this.ensureSessionSettings(storyId, sessionId)
          sess.currentModelId = currentModelId
          sess.updatedAt = now
        }
      }
      return
    }

    if (kind === 'mode_update' || kind === 'current_mode_update') {
      const modes = parseAcpModes(update)
      const directModeId =
        typeof update.modeId === 'string' && update.modeId ? update.modeId : undefined
      const currentModeId = modes.currentModeId ?? directModeId
      const inst = this.ensureInstanceMetadata(storyId)
      if (modes.availableModes?.length) {
        inst.availableModes = modes.availableModes.map((m) => ({ ...m }))
        inst.updatedAt = now
      }
      if (currentModeId) {
        inst.defaultModeId = currentModeId
        inst.updatedAt = now
        if (sessionId) {
          const sess = this.ensureSessionSettings(storyId, sessionId)
          sess.currentModeId = currentModeId
          sess.updatedAt = now
        }
      }
    }
  }

  /**
   * 在托管设置（`set_model` / `set_mode` / `set_config_option`）成功后更新某会话最近已知配置。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param selection 成功的设置变更
   */
  recordSessionSettingSelection(
    storyId: string,
    sessionId: string,
    selection: {
      modelId?: string
      modeId?: string
      configOptions?: AcpConfigOption[]
      configSelection?: { configId: string; value: AcpConfigValue }
    },
  ): void {
    if (!storyId || !sessionId) return
    const now = Date.now()
    const sess = this.ensureSessionSettings(storyId, sessionId)
    if (selection.modelId) sess.currentModelId = selection.modelId
    if (selection.modeId) sess.currentModeId = selection.modeId
    if (selection.configOptions?.length) {
      sess.configOptions = cloneConfigOptions(selection.configOptions)
      const inst = this.ensureInstanceMetadata(storyId)
      if (inst.configOptions.length === 0) {
        inst.configOptions = cloneConfigOptions(selection.configOptions)
        inst.updatedAt = now
      }
    } else if (selection.configSelection && isConfigValue(selection.configSelection.value)) {
      const base = sess.configOptions ?? this.instanceMetadata.get(storyId)?.configOptions ?? []
      if (base.length > 0) {
        sess.configOptions = cloneConfigOptions(base).map((opt) =>
          opt.id === selection.configSelection!.configId
            ? { ...opt, currentValue: selection.configSelection!.value }
            : opt,
        )
      }
    }
    sess.updatedAt = now
  }

  /**
   * 读取某实例缓存的能力元数据与指定会话最近已知选型（纯只读内存，不发起上游请求）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 合并后的元数据快照；无任何可用缓存时返回 undefined
   */
  getSessionMetadata(storyId: string, sessionId: string): AcpSessionMetadataSnapshot | undefined {
    const inst = this.instanceMetadata.get(storyId)
    const sess = sessionId
      ? this.sessionSettings.get(consoleSessionKey(storyId, sessionId))
      : undefined
    if (!inst && !sess) return undefined
    const availableModels = inst?.availableModels.map((m) => ({ ...m })) ?? []
    const availableModes = inst?.availableModes.map((m) => ({ ...m })) ?? []
    const availableCommands = inst?.availableCommands.map((c) => ({ ...c })) ?? []
    const configOptions = cloneConfigOptions(sess?.configOptions ?? inst?.configOptions ?? [])
    const currentModelId = sess?.currentModelId ?? inst?.defaultModelId
    const currentModeId = sess?.currentModeId ?? inst?.defaultModeId
    if (
      availableModels.length === 0 &&
      availableModes.length === 0 &&
      availableCommands.length === 0 &&
      configOptions.length === 0 &&
      !currentModelId &&
      !currentModeId
    ) {
      return undefined
    }
    return {
      availableModels,
      availableModes,
      configOptions,
      availableCommands,
      ...(currentModelId ? { currentModelId } : {}),
      ...(currentModeId ? { currentModeId } : {}),
      source: sess ? 'session' : 'instance',
      updatedAt: Math.max(inst?.updatedAt ?? 0, sess?.updatedAt ?? 0),
    }
  }

  /**
   * 释放所有连接（服务关闭时调用；不发起上游请求） */
  releaseAll(): void {
    this.busyOwners.clear()
    this.controlActiveCounts.clear()
    this.cronActiveSessions.clear()
    for (const storyId of [...this.connections.keys()]) this.release(storyId, 'server_closed')
  }

  /**
   * 判断某实例当前是否存在可复用的连接（不发起上游请求，不唤醒实例）。
   * @param storyId 需求 ID
   * @returns 已登记且未释放、且属于当前实例代次时返回 true
   */
  has(storyId: string): boolean {
    const connection = this.connections.get(storyId)
    if (!connection) return false
    return connection.instanceGeneration === this.getInstanceGeneration(storyId)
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
    this.release(storyId, 'replaced')
    return true
  }

  /**
   * 取得当前代次的有效连接并执行一次上游调用；调用失败原样抛出，**不重试**。
   * 用于不可自动重放的请求（如 `session/prompt`：上游可能已受理，重放会导致重复执行）：
   * 调用方据错误类型决定进入结果待确认或显式重试，绝不在这里自动重发。
   * @param storyId 需求 ID
   * @param operation 使用 connectionId 执行的上游调用
   * @returns 调用结果
   */
  async withConnection<T>(
    storyId: string,
    operation: (connectionId: string) => Promise<T>,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<T> {
    return this.runSerialized(storyId, () =>
      this.withConnectionUnlocked(storyId, operation, knownService),
    )
  }

  /**
   * 在已持有连接上执行一次**可安全重放**的上游调用（如只读/设置修改）：
   * 只有确认 connectionId 失效（400/404/409）时才释放当前连接并重新 connect + initialize 重试一次，
   * 其它错误原样抛出（由调用方按退避重试）。并发调用共享同一次重建（`ensure` 单飞），且按 `storyId` 串行排队。
   * @param storyId 需求 ID
   * @param operation 使用 connectionId 执行的上游调用
   * @param knownService 可选已解析服务端口（供定时任务避免重复触发快照解析）
   * @returns 调用结果
   */
  async runWithConnection<T>(
    storyId: string,
    operation: (connectionId: string) => Promise<T>,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<T> {
    return this.runSerialized(storyId, () =>
      this.runWithConnectionUnlocked(storyId, operation, knownService),
    )
  }

  /**
   * 在串行队列与可重放连接保护下，按需懒激活目标会话后执行操作（用于设置修改、显式激活）：
   * - 若当前有效连接已激活同一会话，跳过重复 `session/resume`；
   * - 否则先发送 `session/resume`（仅 `-32601` 时回退 `session/load`）并更新 `activeSessionId`；
   * - 若连接失效（400/404/409）自动释放连接（清空 `activeSessionId`）并重连补做一次。
   * @param storyId 需求 ID
   * @param sessionId 目标会话 ID
   * @param operation 目标会话激活后执行的操作
   * @param options.cwd 可选工作区路径
   * @param options.beforeRun 进入队列后、发任何上游 RPC 前的校验钩子（例如二次检查忙锁）
   * @returns 操作结果
   */
  async runWithActiveSession<T>(
    storyId: string,
    sessionId: string,
    operation: (
      connectionId: string,
      activation: { resumed: boolean; result?: unknown; updates?: AcpReplyStreamUpdate[] },
    ) => Promise<T>,
    options: {
      cwd?: string
      knownService?: Pick<StoryService, 'port' | 'cwd'>
      beforeRun?: () => void
    } = {},
  ): Promise<T> {
    this.controlActiveCounts.set(storyId, (this.controlActiveCounts.get(storyId) ?? 0) + 1)
    try {
      return await this.runSerialized(storyId, () =>
        this.runWithConnectionUnlocked(
          storyId,
          async (connectionId) => {
            options.beforeRun?.()
            const activation = await this.ensureActiveSessionOnConnection(
              storyId,
              connectionId,
              sessionId,
              options,
            )
            return operation(connectionId, activation)
          },
          options.knownService,
        ),
      )
    } finally {
      const current = this.controlActiveCounts.get(storyId) ?? 0
      if (current <= 1) this.controlActiveCounts.delete(storyId)
      else this.controlActiveCounts.set(storyId, current - 1)
    }
  }

  /**
   * 在同一串行队列槽位内完成「按需懒 `session/resume` + 打开一次性 `session/prompt` 流」：
   * - `session/resume` 阶段若连接失效可安全重连并重试一次；
   * - 一旦进入 `operation`（`session/prompt`），绝不自动重放。
   * @param storyId 需求 ID
   * @param sessionId 目标会话 ID
   * @param operation 打开提示词流的操作（不自动重试）
   * @param options.cwd 可选工作区路径
   * @param options.beforeRun 进入队列后、发任何上游 RPC 前的校验钩子
   * @returns `operation` 返回值
   */
  async withActiveSessionPrompt<T>(
    storyId: string,
    sessionId: string,
    operation: (connectionId: string) => Promise<T>,
    options: {
      cwd?: string
      knownService?: Pick<StoryService, 'port' | 'cwd'>
      beforeRun?: () => void
    } = {},
  ): Promise<T> {
    return this.runSerialized(storyId, async () => {
      options.beforeRun?.()
      await this.runWithConnectionUnlocked(
        storyId,
        async (connectionId) => {
          options.beforeRun?.()
          await this.ensureActiveSessionOnConnection(storyId, connectionId, sessionId, options)
        },
        options.knownService,
      )
      options.beforeRun?.()
      return this.withConnectionUnlocked(storyId, operation, options.knownService)
    })
  }

  private async withConnectionUnlocked<T>(
    storyId: string,
    operation: (connectionId: string) => Promise<T>,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<T> {
    const { connectionId } = await this.ensure(storyId, false, knownService)
    const release = this.beginUse(storyId)
    try {
      return await operation(connectionId)
    } finally {
      release()
    }
  }

  private async runWithConnectionUnlocked<T>(
    storyId: string,
    operation: (connectionId: string) => Promise<T>,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<T> {
    const { connectionId } = await this.ensure(storyId, false, knownService)
    const runWithUse = async (id: string): Promise<T> => {
      const release = this.beginUse(storyId)
      try {
        return await operation(id)
      } finally {
        release()
      }
    }
    try {
      return await runWithUse(connectionId)
    } catch (error) {
      if (!isAcpConnectionInvalidError(error)) throw error
      // 连接已失效：丢弃本次使用的连接（同时清空 activeSessionId）并重新握手；并发失败只重建一次
      this.releaseIfCurrent(storyId, connectionId)
      const reconnected = await this.ensure(storyId, false, knownService)
      return runWithUse(reconnected.connectionId)
    }
  }

  /**
   * 在已持有的 `connectionId` 上按需懒激活 `sessionId`：
   * 若当前连接的 `activeSessionId` 已等于 `sessionId` 则跳过 `session/resume`；
   * 否则发送 `session/resume`（`-32601` 时回退 `session/load`）并在成功后更新 `activeSessionId`。
   */
  private async ensureActiveSessionOnConnection(
    storyId: string,
    connectionId: string,
    sessionId: string,
    options: { cwd?: string; knownService?: Pick<StoryService, 'port' | 'cwd'> } = {},
  ): Promise<{ resumed: boolean; result?: unknown; updates?: AcpReplyStreamUpdate[] }> {
    if (this.getActiveSessionId(storyId) === sessionId) {
      return { resumed: false }
    }
    const service =
      options.knownService ?? (await this.deps.ensureStoryService(storyId, { allowStopped: false }))
    const cwd = options.cwd || service.cwd
    const sendRpc = async (method: 'session/resume' | 'session/load', params: unknown) => {
      const response = await this.deps.api.request(
        service.port,
        '/api/v1/acp',
        'POST',
        { jsonrpc: '2.0', id: randomUUID(), method, params },
        {
          headers: { 'acp-connection-id': connectionId },
          accept: 'application/json, text/event-stream',
        },
      )
      return readAcpRpcReply(response)
    }

    let rpc = await sendRpc('session/resume', { sessionId, ...(cwd ? { cwd } : {}) })
    if (rpc.error) {
      if (rpc.errorCode === -32601) {
        rpc = await sendRpc('session/load', {
          sessionId,
          ...(cwd ? { cwd } : {}),
          mcpServers: [],
        })
      }
      if (rpc.error) {
        throw new Error(rpc.error)
      }
    }
    for (const entry of rpc.updates ?? []) {
      this.recordSessionUpdateMetadata(storyId, entry.sessionId ?? sessionId, entry.update)
    }
    this.recordSessionInitResult(storyId, sessionId, rpc.result)
    this.setActiveSession(storyId, sessionId)
    return {
      resumed: true,
      result: rpc.result,
      ...(rpc.updates ? { updates: rpc.updates } : {}),
    }
  }

  /**
   * 建立并初始化连接；失败时抛出，上层按既有 ACP 错误映射响应。
   * @param storyId 需求 ID
   * @param readOnly 是否只读校验停止态
   * @param knownService 可选已解析服务端口
   * @returns 初始化后的连接
   */
  private async connect(
    storyId: string,
    readOnly = false,
    knownService?: Pick<StoryService, 'port'>,
  ): Promise<ManagedAcpConnection> {
    const instanceGeneration = this.getInstanceGeneration(storyId)
    const service =
      knownService ??
      (await this.deps.ensureStoryService(storyId, readOnly ? { allowStopped: false } : undefined))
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
      // 真实实例对 POST /api/v1/acp 要求同时接受 application/json 与 text/event-stream（否则 406）
      {
        headers: { 'acp-connection-id': connectionId },
        accept: 'application/json, text/event-stream',
      },
    )
    const initReply = unwrapCodeBuddyData(initialize)
    const initResult =
      typeof initialize === 'string'
        ? (() => {
            const trimmed = initialize.trim()
            for (const block of trimmed.split(/\r?\n\r?\n/).reverse()) {
              const data = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n')
              if (!data || data === '[DONE]') continue
              try {
                const parsed = JSON.parse(data) as unknown
                if (isRecord(parsed) && 'result' in parsed) return parsed.result
              } catch {
                // 忽略非 JSON SSE 帧
              }
            }
            return initReply
          })()
        : initReply
    const metadata = readInitializeMetadata(initResult)
    return {
      connectionId,
      instanceGeneration,
      ...metadata,
      activeSessionId: undefined,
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
        // 空闲宽限期到期：释放连接（不唤醒已停止实例；旧代次连接同样释放）
        this.release(storyId, 'idle')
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

  /**
   * 写入脱敏连接生命周期日志：只含实例、动作、原因、方向与代次，不含正文/凭据。
   * @param entry 日志字段
   */
  private log(entry: Omit<AcpConnectionLog, 'code'>): void {
    try {
      this.deps.log?.({ code: 'ACP_CONNECTION', ...entry })
    } catch {
      // 日志异常不影响连接流程
    }
  }
}
