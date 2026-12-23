import { randomUUID } from 'node:crypto'
import {
  consoleScopedKey,
  consoleSessionKey,
  consoleStoryKeyPrefix,
  isConfigValue,
  isRecord,
  parseConfigOptions,
  parseConsoleSessionKey,
} from '@devtask/shared'
import { appendSessionReplayEvents } from '../aggregator/sessions-cache.js'
import { isAcpConnectionInvalidError, type AcpConnectionOwner } from './acp-connection-owner.js'
import { CodeBuddyApiError, type CodeBuddyApi } from './codebuddy-api.js'
import { StoryServiceStoppedError, type StoryService } from './story-service-supervisor.js'

/** 页面级 SSE 事件类型；状态、终态、取消、待处理交互、恢复、设置同步与心跳共用一条会话事件流 */
export type ConsoleEventType =
  | 'session.update'
  | 'turn.accepted'
  | 'turn.status'
  | 'turn.cancel_requested'
  | 'turn.interaction'
  | 'interaction.resolved'
  | 'turn.finished'
  | 'turn.recovery'
  | 'turn.settings'
  | 'heartbeat'

/** 托管会话设置操作类型：模型、权限模式与会话配置项 */
export type ManagedSettingAction = 'set_model' | 'set_mode' | 'set_config_option'

/**
 * 单次设置修改的结果：Node 已代浏览器调用对应 ACP 方法。
 * - `ok` 为 false 时浏览器应回滚本地值并展示 `message`；
 * - `settings` 仅携带真实返回的内容（模式回执 / 配置项列表），便于调用方立即应用与广播。
 */
export interface ManagedSettingResult {
  ok: boolean
  action: ManagedSettingAction
  storyId: string
  sessionId: string
  configId?: string
  message?: string
  /** 上游回执的当前模型 ID（仅 set_model 且成功时出现） */
  modelId?: string
  /** 上游回执的当前权限模式（仅 set_mode 且成功时出现） */
  modeId?: string
  /** 上游回执的原始配置项列表（仅 set_config_option 且成功时出现） */
  configOptions?: unknown[]
  /** 本次解析时被单独跳过的非法子项配置标识（仅记录，不丢弃整个配置） */
  skippedSubItems?: string[]
}

/** 设置操作的目标范围：需求 + 会话 + 操作类型（+ 可选配置项 ID），替代散落的对象字面量参数 */
export interface ManagedSettingScope {
  action: ManagedSettingAction
  storyId: string
  sessionId: string
  configId?: string
}

/** 设置操作成功后广播的实时更新构造器：按操作类型映射，避免 if/else 级联 */
const SETTING_UPDATE_BUILDERS: Record<
  ManagedSettingAction,
  (outcome: ManagedSettingResult) => Record<string, unknown> | undefined
> = {
  set_model: (outcome) =>
    typeof outcome.modelId === 'string'
      ? { sessionUpdate: 'model_update', currentModelId: outcome.modelId }
      : undefined,
  set_mode: (outcome) =>
    typeof outcome.modeId === 'string'
      ? { sessionUpdate: 'current_mode_update', currentModeId: outcome.modeId }
      : undefined,
  set_config_option: (outcome) =>
    Array.isArray(outcome.configOptions)
      ? { sessionUpdate: 'config_option_update', configOptions: outcome.configOptions }
      : undefined,
}

/** 远端取消请求的观察结果：仅用于区分「远端已确认停止」与「本地已中断、远端未确认」 */
export type TurnCancelStatus = 'requested' | 'unconfirmed'

/** 审批决策枚举：沿用既有 interruption_request → resolveInterruption 决策语义，不新增取值 */
export type InteractionDecision = 'allow' | 'allowAll' | 'deny' | 'rejectAndExitPlan'

/** 断线恢复的阶段（仅描述 Node 到实例之间的状态，不推断浏览器连接） */
export type UpstreamRecoveryPhase = 'reconnecting' | 'recovered' | 'gap'

/** 断线方向：GET 通知流或 POST 提示词流 */
export type UpstreamRecoveryDirection = 'get' | 'post'

/**
 * 可选的日志记录器：只记录断线方向、原因码、重连结果与补齐数量，
 * 不记录事件正文、审批内容或凭据。
 */
export type UpstreamReconnectLog = {
  /** 结构化日志码：ACP 上游断线恢复 */
  code: 'ACP_UPSTREAM_RECONNECT'
  storyId: string
  sessionId?: string
  turnId?: string
  direction: UpstreamRecoveryDirection
  reason: string
  outcome: 'retry' | 'reconnected' | 'recovered' | 'gap' | 'stopped' | 'failed'
  attempt?: number
  delayMs?: number
  recoveredCount?: number
  phase?: UpstreamRecoveryPhase
  /** 明确终态的收敛来源（仅落定终态时记录，不含正文） */
  terminalSource?: TurnTerminalSource
  /** 终态停止原因（如 end_turn / cancelled / error，不含正文） */
  stopReason?: string
}

/** 上游 agentPhase 枚举（与 OpenAPI AgentPhaseInfo.phase 一致） */
export type TurnAgentPhase =
  | 'preparing'
  | 'model_requesting'
  | 'model_streaming'
  | 'model_done'
  | 'tool_executing'
  | 'waiting_for_permission'
  | 'waiting_for_user'
  | 'retrying'
  | 'idle'

/** 轮次执行状态：执行中、等待交互、已收敛终态或缺少终态的结果待确认 */
export type TurnExecutionState =
  | 'running'
  | 'waiting_permission'
  | 'waiting_answer'
  | 'completed'
  | 'cancelled'
  | 'refusal'
  | 'error'
  | 'unconfirmed'

/** 待处理交互（审批 / 提问），按会话维护，供状态接口、恢复与页面展示 */
export interface PendingInteraction {
  kind: 'permission' | 'user'
  interruptionId: string
  toolCallId?: string
  toolName?: string
  reason?: string
  options?: string[]
  /** 审批 / 提问原始载荷（如用户提问的 toolInput），仅在存在时携带 */
  toolInput?: unknown
  /** 所属轮次：提交决策时校验轮次匹配；无活动轮次（如提问阶段）时缺省 */
  turnId?: string
  receivedAt: number
}

/** 已处理交互（审批 / 提问）的记录：用于多窗口同步收起与幂等校验 */
export interface ResolvedInteraction {
  kind: 'permission' | 'user'
  interruptionId: string
  toolCallId?: string
  toolName?: string
  decision?: string
  /** 所属轮次（提交决策时校验、对账用）；不参与自动重发 */
  turnId?: string
  resolvedAt: number
  /** 处理来源：approval（用户提交决策）/ upstream（上游 permissionResolved）/ turn（轮次终态失效） */
  source: 'approval' | 'upstream' | 'turn'
}

/** 交互决策提交结果（接口返回与多窗口共享） */
export interface InteractionDecisionOutcome {
  storyId: string
  sessionId: string
  turnId?: string
  interruptionId: string
  /** 决策枚举（用户提问无枚举时缺省） */
  decision?: InteractionDecision
  /** true 表示此前已处理或同批重复提交，未再次发往上游 */
  duplicate: boolean
  /** 当前是否仍在上游提交中 */
  pending?: boolean
  resolvedAt?: number
}

/**
 * 外部可观察的轮次执行状态快照。
 * `finishedAt` 仅在明确终态或结果待确认后出现；`lastEventAt` 保留最后已知事件时间。
 */
export interface TurnExecutionSnapshot {
  turnId: string
  state: TurnExecutionState
  /** 最后一次已知的 agentPhase；未知时不猜测 */
  phase?: TurnAgentPhase
  /** 当前执行工具（仅 tool_executing 等阶段有值） */
  toolName?: string
  toolCallId?: string
  /** 当前阶段开始时间（来自上游 startedAt 或本地首次见到该阶段的时间） */
  phaseStartedAt?: number
  /** 最近一次收到与该轮次有关事件的时间 */
  lastEventAt?: number
  /** 终态或待确认时间 */
  finishedAt?: number
  /** 明确上报的终态原因（end_turn / cancelled / refusal / error / eof / read_failed） */
  stopReason?: string
  /** 错误说明（明确执行错误） */
  errorMessage?: string
  /** 运行时辅助标记（不参与终态判定） */
  live?: boolean
  writerOccupied?: boolean
}

/** 页面级事件负载：带需求、会话、轮次与单调事件序号。 */
/**
 * 判断浏览器携带的续传游标是否仍可按增量续传（页面 SSE 订阅与轮次管理器共用同一口径）：
 * 代次一致（未携带代次视为一致）、游标不领先于当前边界、且不早于缓冲起点。
 * @param after 浏览器携带的续传游标
 * @param stream 当前流状态：代次 / 边界序号 / 缓冲内最早事件序号（无缓冲时为边界 + 1）
 * @returns 可增量续传返回 true；否则应发 `resync.required` 并重新同步
 */
export function isResumableCursor(
  after: { sequence: number; generation?: number },
  stream: { generation: number; boundary: number; oldest: number },
): boolean {
  const generationMatches = after.generation === undefined || after.generation === stream.generation
  // 游标不能领先于当前边界（伪造或来自其它实例）：按过期处理，强制快照重新同步
  const sequenceValid = after.sequence >= 0 && after.sequence <= stream.boundary
  return generationMatches && sequenceValid && after.sequence >= stream.oldest - 1
}

/** 页面级事件负载：带需求、会话、轮次与单调事件序号。 */
export interface ConsoleEvent {
  type: ConsoleEventType
  /** 流内事件种类：普通轮次事件缺省；`snapshot` / `resync.required` 为订阅控制事件，不占会话序号 */
  stream?: 'snapshot' | 'resync.required'
  sequence: number
  generation: number
  sessionSequence: number
  storyId: string
  sessionId: string
  turnId: string
  update?: Record<string, unknown>
  status?: string
  /** 上游流方向：POST 主来源或 GET 补充来源 */
  source?: 'post' | 'get'
  /** 当前事件是否新写入回放；双流重复为 false */
  appended?: boolean
  /** turn.status / turn.finished 携带的最新执行状态快照 */
  execution?: TurnExecutionSnapshot
  /** 当前阶段 / 工具名（便于页面直接读取） */
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  /** 上游明确上报的终态原因 */
  stopReason?: string
  message?: string
  /** turn.recovery 事件：断线方向与恢复阶段 */
  direction?: UpstreamRecoveryDirection
  recoveryPhase?: UpstreamRecoveryPhase
  /** 缺口说明（无法恢复的数据明确提示，不猜测终态） */
  gap?: string
  /** 本次补齐的事件数量（仅 recovered 阶段） */
  recoveredCount?: number
  /** 快照控制事件携带：本连接订阅边界处的事件游标与代次 */
  cursor?: { sequence: number; generation: number }
  /** 重新同步控制事件携带：请求的旧游标（已过期或代次不符） */
  requestedCursor?: { sequence: number; generation?: number }
  /** 事件发出时间（毫秒；用于增量缓存保留时间判定，不参与 SSE 持久化语义） */
  emittedAt?: number
}

/** 订阅选项：携带本地游标时只补发游标之后的事件，跳过与快照重复的旧事件 */
export interface SubscribeOptions {
  /** 浏览器已应用到的最后事件游标（全局 sequence + generation） */
  after?: { sequence: number; generation?: number }
  /** 是否发送快照控制事件（默认 true） */
  snapshot?: boolean
  /** 订阅者观察回调：慢/溢出/断开时通知（不含正文） */
  observer?: ConsoleSubscriberObserver
}

/** 外部采集入口的单条更新：复用路由层已归一化的回放事件形状 */
export interface CollectedTurnUpdate {
  source: 'post' | 'get'
  sessionId: string
  event: Record<string, unknown>
  update: Record<string, unknown>
}

/** 消息受理响应 */
export interface PromptAcceptance {
  turnId: string
  status: 'accepted'
  /** 重复提交时返回原轮次 */
  duplicate: boolean
}

/** 轮次管理器依赖 */
export interface TurnManagerDeps {
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  api: CodeBuddyApi
  connectionOwner: AcpConnectionOwner
  /** 可选：断线恢复日志记录器（不含正文/审批内容/凭据） */
  logReconnect?: (entry: UpstreamReconnectLog) => void
  /** 可选：增量缓存/订阅者溢出日志（脱敏，不含正文） */
  logOverflow?: (entry: AcpCacheOverflowLog) => void
  /** 可选：页面级 SSE 订阅者诊断日志（慢/溢出/断开，不含正文） */
  logSubscriber?: (entry: AcpSubscriberLog) => void
  /** 可选：轮次管理器自己的代次（缺省用 Date.now()；测试可注入固定值区分「旧进程」与「新进程」） */
  generation?: number
  /**
   * 可选：托管轮次改变会话（受理新轮次使新会话进入列表；轮次落定刷新名称/消息数/更新时间）时通知，
   * 由调用方按与定时任务一致的口径失效该 Story 的会话列表缓存（口径见 server.ts 的 onSessionMutated）。
   */
  onSessionMutated?: (input: { storyId: string; sessionId: string }) => void
  /** 可选：被跳过的配置子项记录器（只含配置标识与原因，不含对话正文） */
  logConfigSkip?: (entry: {
    storyId: string
    sessionId: string
    configId: string
    reason: string
  }) => void
}

/**
 * 通知流（GET /acp）意外断开后的退避序列（毫秒）：1、2、4、8、16、30 秒，封顶 30 秒；稳定恢复后重置。
 * 与浏览器订阅（ticket 07）同口径，但两段连接各自独立计时。
 */
const ACP_RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000, 30000]

/**
 * 一次断线后等待的退避时长（超出序列取封顶值）。
 * @param attempt 连续失败次数（从 0 起）
 * @returns 等待毫秒数
 */
function reconnectDelayMs(attempt: number): number {
  const index = Math.max(0, Math.min(attempt, ACP_RECONNECT_BACKOFF_MS.length - 1))
  return ACP_RECONNECT_BACKOFF_MS[index] ?? 30000
}

/** 通知流在多少字节/时长后视为稳定（用于重置退避）：连续存活 10 秒即重置 */
const NOTIFY_STABLE_MS = 10_000

/** 会话归属窗口保留时长（毫秒）：GET 缓冲区在窗口内可供 POST 结束后继续归并 */
const TURN_RETENTION_MS = 60_000

/** 数据缺口示例（记录在事件与状态快照里） */
const GAP_NOTIFY_LOST =
  '通知流中断期间可能有更新丢失，未收到的内容无法补齐；已保留最后已知阶段，不会自动重发提示词'
const GAP_FINAL_UNKNOWN =
  '提示词流已意外结束但未收到明确终态，也无法从回放确认结果；不会自动重发提示词'
const GAP_CALIBRATION_FAILED = '断线后的回放校准失败，结果仍待确认；不会自动重发提示词'

/** 去重键：同一需求、会话与发送标识唯一确定一个轮次（`storyId\0sessionId\0sendId`） */
interface TurnKey {
  storyId: string
  sessionId: string
  sendId: string
  content: string
}

/** 一次已受理的轮次及其执行状态 */
interface ManagedTurn {
  turnId: string
  key: TurnKey
  execution: TurnExecutionSnapshot
  /** 明确终态已落定后，迟到事件不再改写执行事实，也不重复广播终态；结果待确认可升级一次 */
  settled: boolean
  /** 最近一条 session.update 事件携带的 update，供 POST 结束后的归属窗口读取 */
  lastUpdate?: Record<string, unknown>
  /** 当前轮次的 POST 流是否仍在读取：通知先暂存，POST 结束后按序归并 */
  postActive?: boolean
  /** 在本轮之后被「会话清理 / 实例停止 / 服务关闭」失效：旧流回调一律忽略，不再写入或广播 */
  invalidated?: boolean
  /** 本轮已实际入账的更新数量（用于日志中的补齐数量统计） */
  receivedCount?: number
}

/** 通知流中暂存的一条已归属更新（POST 读取期间暂存，结束/退役后按序归并） */
interface BufferedNotifyUpdate {
  update: Record<string, unknown>
  event: Record<string, unknown>
}

/** 会话归属槽：指向当前活动轮次，并保留最近退役轮次（只读归属窗口） */
interface TurnSlot {
  /** 归属键：`storyId\0sessionId`（见 `consoleSessionKey`） */
  key: string
  /** 槽代次：会话清理后重建新槽时递增；旧轮次回调持有旧槽引用，不再生效 */
  generation: number
  active?: ManagedTurn
  /** 最近退役轮次（POST 已结束，窗口内迟到的通知仍归并到它） */
  retired?: ManagedTurn
  retiredAt?: number
}

/** 同一会话允许暂存的待归并通知上限（避免上游异常刷屏导致内存增长） */
const MAX_NOTIFY_BUFFER = 500

/**
 * 某需求通知流（GET /acp）的长期订阅状态：独立于任何单个提示词流与轮次。
 * 同一需求最多一个通道、一个在途建连/读取任务与一个待重试计时器。
 */
interface NotificationChannel {
  storyId: string
  /** 通道代次：失效重建时递增；旧流残留数据与旧任务结果不再生效 */
  generation: number
  /** 当前流的中止控制器；停止/释放时 abort */
  controller: AbortController
  connectionId?: string
  active: boolean
  stopped: boolean
  /** 连续失败次数（决定退避档位）；稳定恢复或确认失效重建后清零 */
  attempt: number
  /** 待重试计时器：同一通道最多一个 */
  retryTimer?: NodeJS.Timeout
  /** 稳定计时器：连接保持存活达到阈值后重置退避 */
  stableTimer?: NodeJS.Timeout
  /** 当前流是否已收到数据（稳定判定条件之一） */
  receivedData: boolean
  lastError?: string
}

/** 会话维度聚合：当前/最近轮次、待处理交互与最后已消费的状态事件序号 */
export interface SessionExecutionStatus {
  storyId: string
  sessionId: string
  tracked: boolean
  turn?: TurnExecutionSnapshot
  pendingInteractions: PendingInteraction[]
  /** 最近一次已广播的状态事件序号，供 SSE 游标恢复衔接（后续工单使用） */
  lastEventSequence?: number
  /** 最近一次无法恢复数据的缺口提示（无则省略） */
  gapNotice?: string
  /** 当前轮次的取消观察结果（远端是否已确认停止；无则省略） */
  cancel?: TurnCancelOutcome
}

/** 上游 session_end 的 stopReason 枚举 */
const STOP_REASONS = new Set(['end_turn', 'cancelled', 'refusal'])

/** 九个上游阶段枚举 */
const AGENT_PHASES = new Set<TurnAgentPhase>([
  'preparing',
  'model_requesting',
  'model_streaming',
  'model_done',
  'tool_executing',
  'waiting_for_permission',
  'waiting_for_user',
  'retrying',
  'idle',
])

/** 设置类会话更新：不依赖活动轮次，也不进入对话正文，按归属实时同步到页面设置区 */
const SETTING_UPDATE_KINDS = new Set([
  'model_update',
  'mode_update',
  'current_mode_update',
  'config_option_update',
  'available_commands_update',
])

/** 页面级 SSE 首次快照保留的事件数（供晚订阅者了解已受理轮次与最新更新） */
const SNAPSHOT_LIMIT = 200

/** 增量缓存默认上限：按条数 / 字节 / 保留时间（三者任一超限即淘汰并显式要求重新同步） */
export const ACP_TRACE_LIMITS = {
  maxEvents: SNAPSHOT_LIMIT,
  maxBytes: 4 * 1024 * 1024,
  retentionMs: 10 * 60 * 1000,
} as const

/** 增量缓存上限（三者均可注入短值用于测试） */
export type AcpTraceLimits = {
  maxEvents: number
  maxBytes: number
  retentionMs: number
}

/** 增量缓存溢出原因：条数 / 字节 / 保留时间 / 订阅者写队列溢出（慢订阅者） */
export type AcpCacheOverflowReason =
  'count_limit' | 'byte_limit' | 'retention' | 'subscriber_overflow'

/**
 * 增量缓存/订阅者溢出日志：只含条数、字节等元信息，不含正文、审批内容或凭据。
 */
export type AcpCacheOverflowLog = {
  code: 'ACP_CACHE_OVERFLOW'
  storyId: string
  reason: AcpCacheOverflowReason
  /** 溢出后缓存保留的事件条数（或溢出被丢弃的订阅者事件数量） */
  retainedCount: number
  retainedBytes?: number
  droppedCount?: number
}

/**
 * 订阅者诊断日志：只记录动作与原因，不含事件正文。
 */
export type AcpSubscriberLog = {
  code: 'ACP_EVENT_SUBSCRIBER'
  action: 'overflow' | 'slow' | 'closed'
  outcome: 'dropped' | 'resubscribing' | 'closed'
  reason?: 'queue_full' | 'write_backpressure' | 'client_gone'
}

/** 终态来源：POST 主来源 / GET 通知 / 回放校准 / 服务收敛 */
export type TurnTerminalSource = 'post' | 'get' | 'replay' | 'shutdown'

/** 订阅者溢出 / 慢连接诊断观察回调（路由层用于记录日志与关闭/重同步） */
export interface ConsoleSubscriberObserver {
  onOverflow?: (info: { droppedCount: number; reason: AcpCacheOverflowReason }) => void
  onSlow?: (info: { reason: string }) => void
  onClosed?: (info: { reason: string }) => void
}

/** 页面级 SSE 订阅者：各自独占同步边界、有界队列与排空计时器（慢订阅者只影响自己） */
interface Subscriber {
  /** 下层事件监听器（路由层负责写 SSE 帧） */
  listener: (event: ConsoleEvent) => void
  /** 有界实时队列（仅在下层回调抛错/背压时使用） */
  queue: ConsoleEvent[]
  /** 是否处于慢状态（队列非空或排空计时器挂起） */
  active: boolean
  /** 是否已解除订阅（之后不再接收任何事件） */
  closed: boolean
  /** 是否已安排排空计时器 */
  draining: boolean
  /** 排空计时器（解除订阅时清理，不残留） */
  drainTimer: NodeJS.Timeout | undefined
  /** 观察回调：溢出时通知路由层要求重新同步 */
  observer?: ConsoleSubscriberObserver
  /** 该订阅者当前看到的事件归属的需求集合（用于实例停止时按归属结束订阅） */
  stories: Set<string>
}

/** 估算单条事件的字节数（JSON 序列化长度，用于字节上限判定） */
function eventByteSize(event: ConsoleEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event), 'utf8')
  } catch {
    return 0
  }
}

/**
 * 错误是否表明「请求目标已冲突/失效」：轮次冲突（409）、参数/上游错误（400）、连接或会话不存在（404）。
 * 这类 HTTP 错误说明上游按协议拒绝了请求，流读取层应按读取失败收敛，而不是当作网络抖动抛出。
 * @param error 捕获的错误
 * @returns 需要按上游 HTTP 错误处理返回 true
 */
function isUpstreamHttpFailure(error: unknown): boolean {
  return error instanceof CodeBuddyApiError && [400, 404, 409].includes(error.status)
}

/**
 * 读取标准 ReadableStream（Web Streams）的异步分片迭代器；用于读取上游响应体。
 * @param body 响应体
 * @param signal 中止信号（abort 时取消读取）
 * @returns 分片异步迭代器
 */
async function* iterateStreamBody(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void, void> {
  const reader = body.getReader()
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

/**
 * 判断执行状态是否为「已落定的明确终态」（不含结果待确认）。
 * @param state 执行状态
 * @returns 明确终态（completed / cancelled / refusal / error）返回 true
 */
function isExplicitTerminalState(
  state: TurnExecutionSnapshot['state'],
): state is 'completed' | 'cancelled' | 'refusal' | 'error' {
  return state === 'completed' || state === 'cancelled' || state === 'refusal' || state === 'error'
}

/**
 * 判断字符串是否为上游 session_end 的明确 stopReason。
 * @param value 待判定值
 * @returns 是 end_turn / cancelled / refusal 返回 true
 */
function isExplicitStopReason(value: unknown): value is 'end_turn' | 'cancelled' | 'refusal' {
  return value === 'end_turn' || value === 'cancelled' || value === 'refusal'
}

/**
 * 读取更新显式声明的轮次归属（扩展字段）；上游通常不提供，存在时用于校验，不依赖它决定归属。
 * @param update 归一化后的 SessionUpdate
 * @returns 显式轮次 ID；未声明返回 undefined
 */
function readUpdateTurnId(update: Record<string, unknown>): string | undefined {
  if (typeof update.turnId === 'string' && update.turnId) return update.turnId
  const meta = isRecord(update._meta) ? update._meta : undefined
  const fromMeta = meta?.['codebuddy.ai/turnId']
  return typeof fromMeta === 'string' && fromMeta ? fromMeta : undefined
}

/** 执行状态补丁：键限定为快照字段名，undefined 表示清除该字段（由 `applyExecutionPatch` 落定） */
type ExecutionPatch = Partial<Record<keyof TurnExecutionSnapshot, unknown>>

/** 取消不匹配 / 已结束时的显式拒绝错误，路由层映射为 409 且不得转发上游 */
export class TurnCancelMismatchError extends Error {
  readonly code = 'TURN_MISMATCH'
  constructor(message: string) {
    super(message)
    this.name = 'TurnCancelMismatchError'
  }
}

/** 托管发送被拒绝的原因码：路由层据此返回可区分的 `error.code`（均为 409 冲突） */
export type PromptConflictCode =
  'PROMPT_CONTENT_CONFLICT' | 'PROMPT_TURN_OVERLAP' | 'PROMPT_INSTANCE_STOPPED'

/** 托管发送冲突的显式拒绝错误：携带可区分的原因码，不发出上游 POST */
export class AcpPromptConflictError extends Error {
  constructor(
    readonly code: PromptConflictCode,
    message: string,
  ) {
    super(message)
    this.name = 'AcpPromptConflictError'
  }
}

/** 取消失败但已写入本地远端未确认事实：调用方仍返回 200，不谎报远端已停止 */
export interface TurnCancelOutcome {
  turnId: string
  status: TurnCancelStatus
  duplicate: boolean
  errorMessage?: string
  /** 仅服务端内部使用：本次取消通知是否仍在发送（并发重复取消据此幂等；不对外序列化） */
  inFlight?: boolean
}

/**
 * 生成对外返回的取消观察结果（去除仅内部使用的 `inFlight` 标记）。
 * @param outcome 内部取消观察记录
 * @returns 可对外序列化的取消观察结果
 */
function cloneCancelOutcome(outcome: TurnCancelOutcome): TurnCancelOutcome {
  const { inFlight: _inFlight, ...rest } = outcome
  return rest
}

/** 服务关闭后等待宿主最终确定终态的最长时间（毫秒） */
const HOST_FINISH_TIMEOUT_MS = 2_000
/** 取消已获上游确认后，新消息到达时等待旧轮次落定的最长毫秒数 */
const CANCEL_SETTLE_WAIT_MS = 5_000

/**
 * 解析上游 ACP JSON-RPC 响应：兼容 data 包装、JSON-RPC 包络与裸 result；提取 error 文本与 result。
 * @param raw 上游响应（`CodeBuddyApi.request` 的返回）
 * @returns 解析出的 JSON-RPC 错误消息与 result
 */
function readAcpRpcReply(raw: unknown): { result?: unknown; error?: string } {
  const root = isRecord(raw) && isRecord(raw.data) ? raw.data : raw
  if (!isRecord(root)) return { result: raw }
  const hasRpcShape = root.jsonrpc === '2.0' || 'result' in root || 'error' in root
  if (!hasRpcShape) return { result: root }
  if (isRecord(root.error)) {
    const message =
      typeof root.error.message === 'string' && root.error.message
        ? root.error.message
        : 'ACP request failed'
    return { error: message }
  }
  return { result: root.result }
}

/**
 * 把执行状态补丁写回轮次快照：`undefined` 值表示清除该字段，其余按原类型覆盖；
 * 键被约束为快照字段名（`ExecutionPatch`），无需双重断言。
 * @param current 当前执行快照
 * @param patch 需覆盖的字段
 * @returns 新快照（不修改原对象）
 */
function applyExecutionPatch(
  current: TurnExecutionSnapshot,
  patch: ExecutionPatch,
): TurnExecutionSnapshot {
  const next: TurnExecutionSnapshot = { ...current }
  for (const key of Object.keys(patch) as Array<keyof TurnExecutionSnapshot>) {
    const value = patch[key]
    if (value === undefined) delete next[key]
    else Object.assign(next, { [key]: value })
  }
  return next
}

/**
 * 判断字符串是否为已知 agentPhase。
 * @param value 待判定值
 * @returns 是已知阶段返回 true
 */
function isAgentPhase(value: unknown): value is TurnAgentPhase {
  return typeof value === 'string' && AGENT_PHASES.has(value as TurnAgentPhase)
}

/**
 * 把更新对象规范化为可比较的稳定字符串（键排序），用于回放锚点定位。
 * @param value 任意值
 * @returns 规范化字符串
 */
function canonicalUpdateKey(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/**
 * 递归按字典序排序对象键，生成稳定结构。
 * @param value 任意值
 * @returns 键排序后的结构
 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = sortKeys(value[key])
    }
    return sorted
  }
  return value
}

/**
 * 交互决策提交的显式拒绝错误：路由层按 status 映射为对应 HTTP 状态（不唤醒实例、不访问上游）。
 */
export class InteractionDecisionError extends Error {
  constructor(
    readonly code:
      | 'INTERACTION_NOT_PENDING'
      | 'INTERACTION_TURN_MISMATCH'
      | 'INTERACTION_DECISION_INVALID'
      | 'INTERACTION_UPSTREAM_ERROR',
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'InteractionDecisionError'
  }
}

/**
 * 在 Node 侧登记轮次、持续消费上游 POST 流并维护每个轮次独立的执行状态。
 * 浏览器订阅只接收事件，不参与上游生命周期。
 * 本类同时持有到实例的 ACP 通知流（GET /acp）：通知流与提示词流相互独立，
 * 各自建立、各自退避重连；GET 意外断线按 1/2/4/8/16/30 秒退避重建并复用有效连接，
 * 仅确认 connectionId 失效才重新 initialize；POST 缺终态时保持 GET、进入结果待确认，
 * 按需查询活会话与新鲜回放校准，绝不自动重发提示词，也不把 session/resume 当作重新附着原输出流。
 */
export class AcpTurnManager {
  private readonly listeners = new Set<Subscriber>()
  private readonly turns = new Map<string, ManagedTurn>()
  private readonly sessionSlots = new Map<string, TurnSlot>()
  /** 暂存的通知缓冲：按会话键；POST 读取期间或尚未找到归属槽时先入缓冲 */
  private readonly notifyBuffers = new Map<string, BufferedNotifyUpdate[]>()
  private readonly recentEventsBySession = new Map<string, ConsoleEvent[]>()
  private readonly sessionSequences = new Map<string, number>()
  private readonly pendingInteractionsBySession = new Map<string, PendingInteraction[]>()
  /** 已处理交互（审批 / 提问）：按会话保留最近记录（供幂等 / 轮次校验 / 多窗口对账） */
  private readonly resolvedBySession = new Map<string, ResolvedInteraction[]>()
  /** 在途或已完成的交互决策（`storyId\0sessionId\0interruptionId`）：并发同项只提交一次 */
  private readonly interactionDecisions = new Map<string, InteractionDecisionOutcome>()
  /** 最近的缺口提示（随状态接口暴露，订阅者可重复读取） */
  private readonly gapsBySession = new Map<string, string>()
  /** 结果待确认期间按轮次（`storyId\0sessionId\0turnId`）串行校准：同一轮次并发校准合并为一次 */
  private readonly calibrations = new Map<string, Promise<boolean>>()
  /** 轮次取消观察结果：仅在途/已请求轮次记录，终态保留供多窗口回读 */
  private readonly cancelStates = new Map<string, TurnCancelOutcome>()
  /** 等待轮次落定的挂起回调（轮次结束后唤醒；用于取消已确认后短暂等待旧轮次收敛再受理新消息） */
  private readonly settleWaiters = new Map<string, Array<(settled: boolean) => void>>()
  /** 每个需求当前持有的通知流通道（独立于任何单个轮次） */
  private readonly notifyChannels = new Map<string, NotificationChannel>()
  /** 每个需求通知流的 SSE/NDJSON 分帧状态（随连接重置） */
  private readonly notifyLineState = new Map<
    string,
    { mode: 'unknown' | 'ndjson' | 'sse'; pending: string[] }
  >()
  /** 待重试退避期间被要求立即重建（确认连接失效）的唤醒回调：每个通道最多一个 */
  private readonly notifyRetryResolvers = new Map<string, () => void>()
  private sequence = 0
  /** 进程内控制台代次；服务重启后递增，供后续游标恢复识别旧代次 */
  private readonly generation: number
  /** 服务是否已关闭：关闭后不再重连 */
  private closed = false
  /** 主动停止的会话（DELETE /acp 等）：不因停止而重连通知流 */
  private readonly stoppedSessions = new Set<string>()
  /** 按归属键（`consoleSessionKey`：storyId\0sessionId）登记的退役窗口计时器：停止/删除/关闭时清理，避免残留 */
  private readonly retentionTimers = new Map<string, NodeJS.Timeout>()
  /** 各实例代次：实例停止/重新启动时递增，旧代次游标与旧回调一律失效 */
  private readonly instanceGenerations = new Map<string, number>()
  /** 实例停止时已结束的旧订阅（等待新代次事件流重新连接）：旧游标属于旧代次，需要重新同步 */
  private readonly retiredSubscribers = new Map<string, { oldGeneration: number }>()
  /** 当前活跃页面级 SSE 订阅者（实例停止/服务关闭时按归属结束这些订阅，不遗留旧代次连接） */
  private readonly subscriberStories = new Map<Subscriber, Set<string>>()

  /**
   * 读取当前控制台代次（供能力探测与状态接口判断本地游标是否属于旧代次）。
   * @returns 进程内代次
   */
  getGeneration(): number {
    return this.generation
  }

  /**
   * 计算当前有效的事件流代次：进程代次 × 实例代次的组合值（同一进程内实例重启后变化，
   * 进程重启后也因 Date.now() 变化）。用于让旧游标在实例代次变化后失效，不串代。
   * @returns 当前页级事件流代次（正整数）
   */
  getStreamGeneration(): number {
    let combined = this.generation
    for (const instanceGeneration of this.instanceGenerations.values()) {
      if (instanceGeneration <= 1) continue
      // 用 16 位实例代次与进程代次拼接成一个大整数（保持单调与唯一性；不会与普通时间戳混淆）
      combined = combined + instanceGeneration * 1_000_000_007
    }
    return combined
  }

  /**
   * 读取某实例当前代次（未变更时默认 1）。
   * @param storyId 需求 ID
   * @returns 实例代次
   */
  getInstanceGeneration(storyId: string): number {
    return this.instanceGenerations.get(storyId) ?? 1
  }

  /**
   * 实例停止：标记当前代次失效（旧游标与新订阅不再被当作同代），并清理该实例全部归属资源。
   * 不发起任何上游请求。
   * @param storyId 需求 ID
   */
  onStoryStopped(storyId: string): void {
    this.stopNotificationStream(storyId)
    const previousGeneration = this.getStreamGeneration()
    this.instanceGenerations.set(storyId, this.getInstanceGeneration(storyId) + 1)
    // 记录旧代次：停止时结束的订阅在新代次重连时，旧游标必须被判为旧代次（resync.required）
    this.retiredSubscribers.set(storyId, { oldGeneration: previousGeneration })
    // 实例停止：正在执行的轮次收敛为「已取消」（终态来源 shutdown）；不自动重发、不谎报成功
    for (const slot of [...this.sessionSlots.values()]) {
      for (const turn of [slot.active, slot.retired]) {
        if (!turn || turn.key.storyId !== storyId || turn.settled) continue
        this.finishTurn(turn, { state: 'cancelled', stopReason: 'cancelled' }, 'shutdown')
      }
    }
    // 归属清理前先按需求一次性使全部旧轮次失效（含在途 POST：其迟到回调不得写入或广播）
    this.invalidateStoryTurns(storyId)
    // 按归属结束看到该实例的页面级 SSE 订阅：不把旧代次连接挂在已停止实例上；浏览器重连时会得到 resync.required
    for (const subscriber of [...this.listeners]) {
      if (!subscriber.stories.has(storyId)) continue
      this.removeSubscriber(subscriber)
      try {
        subscriber.observer?.onClosed?.({ reason: 'story_stopped' })
      } catch {
        // 观察回调异常不影响清理
      }
    }
    this.cleanupStory(storyId)
  }

  /** 最近事件缓冲上限（按会话与全局各保留一份，供断线续传与过期判定） */
  private readonly recentEvents: ConsoleEvent[] = []
  /** 增量缓存当前占用字节（粗粒度估算；用于字节上限判定与淘汰） */
  private traceBytes = 0
  private readonly traceLimit: number
  /** 增量缓存上限（条数 / 字节 / 保留时间），三者任一超限即淘汰并显式要求重新同步 */
  private readonly traceLimits: AcpTraceLimits

  /**
   * @param deps 轮次管理器依赖
   * @param options.traceLimit 全局增量缓冲条数上限（默认 SNAPSHOT_LIMIT）
   * @param options.trace 增量缓存上限覆盖（条数 / 字节 / 保留时间；测试可注入短值）
   */
  constructor(
    private readonly deps: TurnManagerDeps,
    options: { traceLimit?: number; trace?: Partial<AcpTraceLimits>; generation?: number } = {},
  ) {
    // 选项来自构造第二参数；部分测试/装配合并写法会把 trace/generation 挂在 deps 上，这里兼容读取
    const depsLike = this.deps as TurnManagerDeps & {
      trace?: Partial<AcpTraceLimits>
      generation?: number
    }
    const trace = options.trace ?? depsLike.trace
    const generation = options.generation ?? depsLike.generation
    this.traceLimit = Math.max(1, options.traceLimit ?? ACP_TRACE_LIMITS.maxEvents)
    this.traceLimits = {
      maxEvents: Math.max(1, trace?.maxEvents ?? this.traceLimit),
      maxBytes: Math.max(64, trace?.maxBytes ?? ACP_TRACE_LIMITS.maxBytes),
      retentionMs: Math.max(1, trace?.retentionMs ?? ACP_TRACE_LIMITS.retentionMs),
    }
    this.generation = generation ?? Date.now()
  }

  /** 服务关闭时等待宿主最终确定终态的异步句柄（后续工单可接入，关闭流程不阻塞） */
  private hostFinish: Promise<void> | undefined

  /**
   * 登记宿主的「最终确定」异步句柄：在途 POST 流结束后会先等待该句柄，
   * 在流中没有明确终态时才进入结果待确认。用于服务关闭/连接回收后仍能收到最终结果的场景。
   * @param promise 宿主完成确认的 Promise（resolve 后不再等待）
   */
  bindHostFinish(promise: Promise<void>): void {
    this.hostFinish = promise
  }

  /**
   * 服务关闭：收敛全部在途轮次为「已取消」（终态来源 shutdown），清理全部通知通道、计时器、
   * 订阅者与内存状态，不再重连。不发起任何上游请求。
   */
  close(): void {
    this.closed = true
    // 先收敛尚未落定的轮次：关闭后旧 POST 流回调不再生效，不能把在途轮次晾成执行中
    for (const [turnKey, turn] of [...this.turns.entries()]) {
      if (turn.invalidated) continue
      if (!turn.settled) {
        this.finishTurn(turn, { state: 'cancelled', stopReason: 'cancelled' }, 'shutdown')
      }
      turn.invalidated = true
      this.turns.delete(turnKey)
    }
    for (const slot of this.sessionSlots.values()) {
      if (slot.active) slot.active.invalidated = true
      if (slot.retired) slot.retired.invalidated = true
      slot.active = undefined
      slot.retired = undefined
      slot.retiredAt = undefined
    }
    // 服务关闭：清理所有通知通道、计时器与退避等待，不再重连
    for (const storyId of [...this.notifyChannels.keys()]) this.stopNotificationStream(storyId)
    for (const wake of [...this.notifyRetryResolvers.values()]) wake()
    this.notifyRetryResolvers.clear()
    // 归属清理：退役窗口计时器、订阅者、暂存缓冲与交互状态一并清空，不残留定时器
    for (const timer of this.retentionTimers.values()) clearTimeout(timer)
    this.retentionTimers.clear()
    for (const subscriber of this.listeners) this.removeSubscriber(subscriber)
    this.subscriberStories.clear()
    this.notifyBuffers.clear()
    this.notifyLineState.clear()
    this.pendingInteractionsBySession.clear()
    this.resolvedBySession.clear()
    this.interactionDecisions.clear()
    this.cancelStates.clear()
    this.gapsBySession.clear()
    this.recentEvents.length = 0
    this.traceBytes = 0
    this.recentEventsBySession.clear()
    this.sessionSlots.clear()
    this.turns.clear()
    this.calibrations.clear()
  }

  /**
   * 读取最近事件缓冲（供页面 SSE 在同一序列边界发送快照与增量；不暴露内部数组，返回副本）。
   * 读取前先按保留时间淘汰过期事件，保证过期游标被判定为失效（要求重新同步）而非静默续传。
   * @param minSequenceExclusive 仅返回序号大于该值的事件；缺省返回全部缓冲
   * @returns 当前边界序号、代次与事件副本
   */
  readTrace(minSequenceExclusive?: number): {
    boundary: number
    generation: number
    events: ConsoleEvent[]
  } {
    this.pruneTraceByRetention()
    return {
      boundary: this.sequence,
      generation: this.getStreamGeneration(),
      events: this.recentEvents.filter(
        (event) => minSequenceExclusive === undefined || event.sequence > minSequenceExclusive,
      ),
    }
  }

  /**
   * 订阅页面级事件（在同一同步边界内确定「快照 / 增量 / 缺口」，不漏不重）。
   * - 无游标：先发 `snapshot` 控制事件（携带边界游标），再发缓冲内事件（晚订阅者的既有内容）；
   * - 携带当前代次且仍在缓冲内的游标：跳过已应用事件，只补发游标之后的增量，不发快照；
   * - 代次不符、游标领先或早于缓冲起点：先发 `resync.required` 控制事件（说明缺口），再按无游标发快照与缓冲。
   * 发送与登记监听处于同一同步块，中间无 await，因此边界之后的新事件只会以增量送达一次。
   * 实时段对每个订阅者独立隔离：单个订阅者的回调阻塞/缓慢不会阻塞事件生产循环与其他订阅者。
   * @param listener 事件监听器
   * @param options 续传游标、是否发送快照与订阅者观察回调
   * @returns 取消订阅函数
   */
  subscribe(listener: (event: ConsoleEvent) => void, options: SubscribeOptions = {}): () => void {
    this.pruneTraceByRetention()
    const subscriber: Subscriber = {
      listener,
      queue: [],
      active: false,
      closed: false,
      draining: false,
      drainTimer: undefined,
      observer: options.observer,
      stories: new Set<string>(),
    }
    const boundary = this.sequence
    const after = options.after
    const sendSnapshot = options.snapshot ?? true
    const deliverBoundary = (event: ConsoleEvent): void => {
      try {
        listener(event)
      } catch {
        // 边界包回调异常不影响订阅建立
      }
    }
    if (after) {
      const resumable = isResumableCursor(after, {
        generation: this.getStreamGeneration(),
        boundary,
        oldest: this.recentEvents[0]?.sequence ?? boundary + 1,
      })
      if (resumable) {
        for (const event of this.recentEvents) {
          if (event.sequence > after.sequence) deliverBoundary(event)
        }
        this.listeners.add(subscriber)
        return () => this.removeSubscriber(subscriber)
      }
      // 游标过旧、已过期或代次变化：明确通知缺口，随后以同一边界快照自动重新同步
      if (sendSnapshot) {
        deliverBoundary(
          this.controlEvent('resync.required', boundary, {
            requestedCursor: {
              sequence: after.sequence,
              ...(after.generation !== undefined ? { generation: after.generation } : {}),
            },
          }),
        )
      }
    }
    if (sendSnapshot) {
      deliverBoundary(this.controlEvent('snapshot', boundary))
    }
    // 与发送快照处于同一同步块：边界之后的新事件尚未发出，交给下方监听按增量送达一次
    this.listeners.add(subscriber)
    this.subscriberStories.set(subscriber, subscriber.stories)
    for (const event of this.recentEvents) {
      if (event.storyId) subscriber.stories.add(event.storyId)
    }
    return () => this.removeSubscriber(subscriber)
  }

  /**
   * 解除订阅并清理该订阅者的队列与计时器（主动退订/连接关闭，不触发重连）。
   * @param subscriber 订阅者
   */
  private removeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return
    subscriber.closed = true
    this.listeners.delete(subscriber)
    this.subscriberStories.delete(subscriber)
    this.clearSubscriberTimers(subscriber)
    subscriber.queue.length = 0
  }

  /**
   * 清空订阅者队列对应的计时器。
   * @param subscriber 订阅者
   */
  private clearSubscriberTimers(subscriber: Subscriber): void {
    if (subscriber.drainTimer) clearTimeout(subscriber.drainTimer)
    subscriber.drainTimer = undefined
  }

  /**
   * 把事件投递给某个订阅者：
   * - 快路径（队列为空且未暂停）：尝试同步回调，保持既有即时行为；
   * - 回调抛错（典型：慢浏览器导致写背压）或已处于慢状态：进入该订阅者有界队列，
   *   由排空计时器异步重试，队列满时丢弃最旧事件并标记需重新同步（不阻塞上游消费与其他订阅者）。
   * @param subscriber 订阅者
   * @param event 事件
   */
  private deliverToSubscriber(subscriber: Subscriber, event: ConsoleEvent): void {
    if (subscriber.closed) return
    if (!subscriber.active && subscriber.queue.length === 0) {
      try {
        subscriber.listener(event)
        return
      } catch {
        // 转换到慢订阅者：本次事件入队；标记慢并通知观察者，不向生产循环抛错
        this.markSubscriberSlow(subscriber)
      }
    }
    this.enqueueForSubscriber(subscriber, event)
  }

  /**
   * 标记订阅者为「慢」并记录脱敏诊断日志（只发生一次过渡，避免刷屏）。
   * @param subscriber 订阅者
   */
  private markSubscriberSlow(subscriber: Subscriber): void {
    if (subscriber.active) return
    subscriber.active = true
    this.deps.logSubscriber?.({
      code: 'ACP_EVENT_SUBSCRIBER',
      action: 'slow',
      outcome: 'dropped',
      reason: 'write_backpressure',
    })
    try {
      subscriber.observer?.onSlow?.({ reason: 'write_backpressure' })
    } catch {
      // 观察回调异常不影响投递
    }
  }

  /**
   * 把事件放入订阅者的有界队列；队列满时丢弃最旧事件并要求该订阅者重新同步。
   * 队列容量随增量缓存条数上限缩放（慢订阅者不能无限排队）。
   * @param subscriber 订阅者
   * @param event 事件
   */
  private enqueueForSubscriber(subscriber: Subscriber, event: ConsoleEvent): void {
    const maxQueue = Math.max(1, this.traceLimits.maxEvents)
    subscriber.queue.push(event)
    if (subscriber.queue.length > maxQueue) {
      const dropped = subscriber.queue.length - maxQueue
      subscriber.queue.splice(0, dropped)
      this.logOverflow({
        storyId: event.storyId,
        reason: 'subscriber_overflow',
        retainedCount: subscriber.queue.length,
        droppedCount: dropped,
      })
      this.deps.logSubscriber?.({
        code: 'ACP_EVENT_SUBSCRIBER',
        action: 'overflow',
        outcome: 'dropped',
        reason: 'queue_full',
      })
      try {
        subscriber.observer?.onOverflow?.({ droppedCount: dropped, reason: 'subscriber_overflow' })
      } catch {
        // 观察回调异常不影响其他订阅者
      }
    }
    this.scheduleDrain(subscriber)
  }

  /**
   * 安排订阅者队列排空：按宏任务节奏重试，写缓冲恢复后继续投递；
   * 队列清空后恢复快路径（重新变为同步投递）。
   * @param subscriber 订阅者
   */
  private scheduleDrain(subscriber: Subscriber): void {
    if (subscriber.closed || subscriber.draining) return
    subscriber.draining = true
    subscriber.drainTimer = setTimeout(() => {
      subscriber.drainTimer = undefined
      subscriber.draining = false
      if (subscriber.closed) return
      while (subscriber.queue.length > 0) {
        const next = subscriber.queue[0]!
        try {
          subscriber.listener(next)
        } catch {
          // 仍处于慢状态：稍后重试（有界队列，不会无限增长）
          this.scheduleDrain(subscriber)
          return
        }
        subscriber.queue.shift()
      }
      subscriber.active = false
    }, 5)
    subscriber.drainTimer.unref?.()
  }

  /**
   * 记录增量缓存溢出（脱敏日志：只含实例、原因、保留/丢弃条数与字节）。
   * @param entry 日志字段
   */
  private logOverflow(entry: Omit<AcpCacheOverflowLog, 'code'>): void {
    try {
      this.deps.logOverflow?.({ code: 'ACP_CACHE_OVERFLOW', ...entry })
    } catch {
      // 日志异常不影响主流程
    }
  }

  /**
   * 按保留时间淘汰过期事件；被淘汰时记录脱敏溢出日志（retention）。
   * 只要发生过淘汰，早先的游标即失效，后续订阅会得到 resync.required。
   */
  private pruneTraceByRetention(): void {
    const cutoff = Date.now() - this.traceLimits.retentionMs
    let removed = 0
    let removedBytes = 0
    while (this.recentEvents.length > 0) {
      const oldest = this.recentEvents[0]!
      if (oldest.emittedAt === undefined || oldest.emittedAt >= cutoff) break
      removedBytes += eventByteSize(oldest)
      this.recentEvents.shift()
      removed += 1
    }
    if (removed === 0) return
    this.traceBytes = Math.max(0, this.traceBytes - removedBytes)
    const oldest = this.recentEvents[0]?.sequence ?? this.sequence + 1
    for (const events of this.recentEventsBySession.values()) {
      while (events.length > 0 && events[0]!.sequence < oldest) events.shift()
    }
    this.logOverflow({
      storyId: '',
      reason: 'retention',
      retainedCount: this.recentEvents.length,
      retainedBytes: this.traceBytes,
      droppedCount: removed,
    })
  }

  /**
   * 读取某会话归属槽（不创建）：按 `storyId\0sessionId` 精确命中。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 归属槽；未登记返回 undefined
   */
  private getSessionSlot(storyId: string, sessionId: string): TurnSlot | undefined {
    return this.sessionSlots.get(consoleSessionKey(storyId, sessionId))
  }

  /**
   * 原地退役并移除一个轮次：标记失效（旧流回调一律忽略），从轮次表移除其发送去重记录。
   * 仅在轮次仍归当前会话时调用；不发起上游请求。
   * @param turn 待移除轮次
   */
  private dropTurn(turn: ManagedTurn): void {
    turn.invalidated = true
    const turnKey = this.turnKeyOf(turn.key)
    if (this.turns.get(turnKey) === turn) this.turns.delete(turnKey)
  }

  /**
   * 使某会话当前归属槽及其活动 / 退役轮次立即失效（会话清理时调用）：
   * 旧槽代次递增、旧轮次标记 invalidated，在途 POST 流的迟到回调不得再写入或广播。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  private invalidateSessionTurns(storyId: string, sessionId: string): void {
    const slot = this.getSessionSlot(storyId, sessionId)
    if (slot) {
      slot.generation += 1
      for (const turn of [slot.active, slot.retired]) {
        if (turn) this.dropTurn(turn)
      }
      slot.active = undefined
      slot.retired = undefined
      slot.retiredAt = undefined
    }
    for (const [turnKey, turn] of [...this.turns.entries()]) {
      if (turn.key.storyId === storyId && turn.key.sessionId === sessionId) {
        turn.invalidated = true
        this.turns.delete(turnKey)
      }
    }
  }

  /**
   * 使某需求下全部会话轮次失效（实例停止时调用）：含在途 POST 与归属窗口内退役轮次。
   * @param storyId 需求 ID
   */
  private invalidateStoryTurns(storyId: string): void {
    for (const slot of this.sessionSlots.values()) {
      const story = parseConsoleSessionKey(slot.key)?.storyId
      if (story !== storyId) continue
      slot.generation += 1
      for (const turn of [slot.active, slot.retired]) {
        if (turn) this.dropTurn(turn)
      }
      slot.active = undefined
      slot.retired = undefined
      slot.retiredAt = undefined
    }
    for (const [turnKey, turn] of [...this.turns.entries()]) {
      if (turn.key.storyId !== storyId) continue
      turn.invalidated = true
      this.turns.delete(turnKey)
    }
  }

  /**
   * 按归属清理一个会话（单一清理入口：会话删除、实例清理与按需求清理都汇聚到这里）：
   * 1. 先使该会话的轮次（含在途 POST）与归属槽失效；
   * 2. 清除轮次去重记录、暂存缓冲、待处理交互、缺口、取消观察、最近事件、退役窗口计时器与按会话缓冲。
   * 不影响同一需求下的其他会话。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param options.keepState 仅清理归属与缓冲（实例停止 / 服务关闭时保留取消观察等只读事实）
   */
  private clearSessionResources(
    storyId: string,
    sessionId: string,
    options: { keepState?: boolean } = {},
  ): void {
    this.invalidateSessionTurns(storyId, sessionId)
    const key = consoleSessionKey(storyId, sessionId)
    this.notifyBuffers.delete(key)
    if (!options.keepState) {
      this.pendingInteractionsBySession.delete(key)
      this.gapsBySession.delete(key)
    }
    this.recentEventsBySession.delete(key)
    const timer = this.retentionTimers.get(key)
    if (timer) clearTimeout(timer)
    this.retentionTimers.delete(key)
    for (const [turnKey, turn] of [...this.turns.entries()]) {
      if (turn.key.storyId === storyId && turn.key.sessionId === sessionId) {
        this.turns.delete(turnKey)
        this.cancelStates.delete(turn.turnId)
      }
    }
    // 按会话的最近事件一并清理（避免长期运行时按会话数组持续累积）
    for (let index = this.recentEvents.length - 1; index >= 0; index -= 1) {
      const event = this.recentEvents[index]!
      if (event.storyId === storyId && event.sessionId === sessionId) {
        this.traceBytes = Math.max(0, this.traceBytes - eventByteSize(event))
        this.recentEvents.splice(index, 1)
      }
    }
  }

  /**
   * 清理某实例（需求）归属的全部资源：该需求下每个会话的轮次归属、暂存缓冲、交互、缺口、
   * 退役计时器与最近事件，并停止通知通道。
   * 实例停止 / 重新启动 / 连接释放时调用；不发起任何上游请求。
   * @param storyId 需求 ID
   */
  cleanupStory(storyId: string): void {
    const prefix = consoleStoryKeyPrefix(storyId)
    const sessionIds = new Set<string>()
    for (const key of [...this.sessionSlots.keys()]) {
      if (!key.startsWith(prefix)) continue
      const sessionId = key.slice(prefix.length)
      sessionIds.add(sessionId)
      this.clearSessionResources(storyId, sessionId, { keepState: true })
    }
    this.invalidateStoryTurns(storyId)
    for (const map of [
      this.notifyBuffers,
      this.pendingInteractionsBySession,
      this.gapsBySession,
      this.recentEventsBySession,
    ]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key)
      }
    }
    for (const [key, timer] of [...this.retentionTimers.entries()]) {
      if (!key.startsWith(prefix)) continue
      clearTimeout(timer)
      this.retentionTimers.delete(key)
    }
    for (const [turnKey, turn] of [...this.turns.entries()]) {
      if (turn.key.storyId !== storyId) continue
      turn.invalidated = true
      this.turns.delete(turnKey)
      this.cancelStates.delete(turn.turnId)
    }
    this.stopNotificationStream(storyId)
    this.notifyRetryResolvers.delete(storyId)
  }

  /**
   * 清理某会话归属的全部资源（会话删除时调用）：使该会话在途轮次失效并清除其归属、缓冲、
   * 待处理交互、取消记录、缺口提示、退役计时器与最近事件；同一需求仍有其他活动会话时保留通知通道。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  cleanupSession(storyId: string, sessionId: string): void {
    this.markSessionStopped(sessionId, storyId)
    this.stoppedSessions.delete(consoleSessionKey(storyId, sessionId))
    // 清理该会话归属的全部缓冲、计时器与交互状态（不影响同需求其他会话）
    this.clearSessionResources(storyId, sessionId)
  }

  /**
   * 按代次清理：实例停止/重启时清理该需求旧代次的订阅、计时器与缓冲，不串到新代次。
   * @param storyId 需求 ID
   */
  onStoryRestarted(storyId: string): void {
    this.cleanupStory(storyId)
  }

  /**
   * 生成终态来源的脱敏日志：记录终止来源（post/get/replay/shutdown）与 stopReason，
   * 不记录正文、审批内容或凭据。
   * @param turn 轮次
   * @param source 终态来源
   */
  private logTerminal(turn: ManagedTurn, source: TurnTerminalSource): void {
    const direction: UpstreamRecoveryDirection = source === 'get' ? 'get' : 'post'
    this.logReconnect({
      storyId: turn.key.storyId,
      sessionId: turn.key.sessionId,
      turnId: turn.turnId,
      direction,
      reason: source,
      outcome: 'recovered',
      terminalSource: source,
      ...(turn.execution.stopReason ? { stopReason: turn.execution.stopReason } : {}),
    })
  }

  /**
   * 构造订阅控制事件（快照 / 需要重新同步），不占会话序号、不进入增量缓冲。
   * @param stream 控制事件种类
   * @param boundarySequence 该连接的订阅边界序号
   * @param extra 附加字段
   * @returns 控制事件
   */
  private controlEvent(
    stream: 'snapshot' | 'resync.required',
    boundarySequence: number,
    extra: Record<string, unknown> = {},
  ): ConsoleEvent {
    return {
      type: 'heartbeat',
      stream,
      sequence: boundarySequence,
      generation: this.getStreamGeneration(),
      sessionSequence: 0,
      storyId: '',
      sessionId: '',
      turnId: '',
      cursor: { sequence: boundarySequence, generation: this.getStreamGeneration() },
      ...extra,
    }
  }

  /**
   * 受理一次发送，立即返回轮次标识并登记为「准备中」。
   * 上游 POST 消费在后台进行；通知流独立于提示词流建立与重连。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param sendId 客户端发送标识
   * @param prompt 消息内容
   * @returns 受理响应
   */
  /**
   * 生成轮次发送去重键：`storyId\0sessionId\0sendId`（同一服务代次、同一会话、同一发送标识唯一）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param sendId 客户端发送标识
   * @returns 去重键
   */
  private turnKeyOf(key: { storyId: string; sessionId: string; sendId: string }): string {
    return consoleScopedKey(key.storyId, key.sessionId, key.sendId)
  }

  /**
   * 受理一次发送，立即返回轮次标识并登记为「准备中」。
   * - 同一 sendId + 同一内容：幂等返回原轮次（duplicate=true），不重复执行；
   * - 同一 sendId + 不同内容：拒绝（409 冲突）；
   * - 同一会话已有尚未落定终态的活动轮次（执行中、等待交互或结果待确认）：拒绝（409 冲突），
   *   不退休在途轮次、不发出第二次上游 POST；上一个轮次落定后才接受新一轮；
   * - 上游 POST 消费在后台进行，不自动重发；通知流独立于提示词流建立与重连。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param sendId 客户端发送标识
   * @param prompt 消息内容
   * @returns 受理响应；冲突时抛出带说明的错误（路由层映射为 409）
   */
  async accept(
    storyId: string,
    sessionId: string,
    sendId: string,
    prompt: unknown[],
  ): Promise<PromptAcceptance> {
    // 实例已停止：不接受新的轮次（不发起任何上游请求，避免唤醒已停止实例或写入旧代次）
    if (this.closed || this.deps.connectionOwner.isStopped(storyId)) {
      throw new AcpPromptConflictError(
        'PROMPT_INSTANCE_STOPPED',
        'Story service is stopped; prompt was not accepted.',
      )
    }
    const content = JSON.stringify(prompt)
    const dedupeKey = this.turnKeyOf({ storyId, sessionId, sendId })
    const existing = this.turns.get(dedupeKey)
    if (existing) {
      if (existing.key.content !== content) {
        throw new AcpPromptConflictError(
          'PROMPT_CONTENT_CONFLICT',
          'sendId was already used with different content.',
        )
      }
      return { turnId: existing.turnId, status: 'accepted', duplicate: true }
    }

    const slot = this.slotFor(storyId, sessionId)
    // 同一主会话只允许一个未落定的主动轮次：拒绝重叠写入，不退休在途轮次，也绝不发出第二个上游 POST。
    // 页面已做全局互斥；这里是服务端归属校验（多窗口 / 其他客户端并发提交同一主会话时的兜底）。
    if (slot.active && !slot.active.settled) {
      const activeTurn = slot.active
      // 取消已获上游确认（requested）时，旧轮次通常即将落定：短暂等待其收敛后再受理新消息；
      // 取消未确认/失败时按 spec 不绕过互斥，直接拒绝。
      const cancelRequested = this.cancelStates.get(activeTurn.turnId)?.status === 'requested'
      if (!cancelRequested) {
        throw new AcpPromptConflictError(
          'PROMPT_TURN_OVERLAP',
          `session ${sessionId} already has an active turn ${activeTurn.turnId}; overlapping prompts are rejected`,
        )
      }
      await this.waitForTurnSettled(activeTurn, CANCEL_SETTLE_WAIT_MS)
      // 等待期间可能已有相同 sendId 的并发请求登记新轮次：重新做幂等/内容冲突判定。
      const accepted = this.turns.get(dedupeKey)
      if (accepted) {
        if (accepted.key.content !== content) {
          throw new AcpPromptConflictError(
            'PROMPT_CONTENT_CONFLICT',
            'sendId was already used with different content.',
          )
        }
        return { turnId: accepted.turnId, status: 'accepted', duplicate: true }
      }
      if (slot.active && !slot.active.settled) {
        throw new AcpPromptConflictError(
          'PROMPT_TURN_OVERLAP',
          `session ${sessionId} is still cancelling turn ${slot.active.turnId}; retry shortly`,
        )
      }
    }

    const turnId = randomUUID()
    const now = Date.now()
    // 新一轮次开始前：上一轮次（已落定，通常在归属窗口内）转为只读退役，迟到通知仍归并到原轮次
    if (slot.active) slot.retired = slot.active
    this.gapsBySession.delete(slot.key)
    const turn: ManagedTurn = {
      turnId,
      key: { storyId, sessionId, sendId, content },
      execution: {
        turnId,
        state: 'running',
        phase: 'preparing',
        phaseStartedAt: now,
        lastEventAt: now,
      },
      settled: false,
      postActive: true,
    }
    this.turns.set(dedupeKey, turn)
    // 同一主会话同时只允许一个主动轮次；GET 通知按当前活动轮次归属，绝不写入未登记会话。
    slot.active = turn
    slot.retiredAt = undefined
    // 受理新轮次：该会话即将产生消息（新会话也会随之进入上游列表），通知调用方失效会话列表缓存
    this.notifySessionMutated(turn)
    this.emit('turn.accepted', storyId, sessionId, turnId, {
      status: 'accepted',
      execution: { ...turn.execution },
      phase: turn.execution.phase,
      phaseStartedAt: turn.execution.phaseStartedAt,
    })
    this.broadcastStatus(turn)
    // 上游消费在后台进行：浏览器断开与订阅数量均不影响本轮次。
    // 通知流独立于提示词流建立：若尚未建立则在后台拉起（失败自行退避，不阻塞发送）。
    this.ensureNotificationStream(storyId)
    void this.consume(turn, prompt).catch((error: unknown) => {
      if (!this.isTurnLive(turn)) return
      const message = error instanceof Error ? error.message : 'unknown upstream error'
      this.finishTurn(turn, {
        state: 'error',
        stopReason: 'read_failed',
        errorMessage: message,
      })
    })
    return { turnId, status: 'accepted', duplicate: false }
  }

  /**
   * 按目标轮次（turnId）向当前持有者发送 `session/cancel` 通知。
   * - 仅在目标轮次仍是该会话当前活动轮次（且尚未落定终态）时转发；不匹配/过期/已结束抛 409 语义错误；
   * - 同一轮次已确认发送（requested）、正在发送（在途）或已登记但未确认时：普通重复调用一律幂等返回
   *   duplicate，不再发上游；仅当调用方显式声明 `options.retry === true` 且目标是同一 turnId、上次未确认
   *   且不在途时，才允许重试（同一时刻仍只向上游发送一次）；
   * - 通知发送成功只表示「已请求」，不等于远端已停止；失败返回 unconfirmed，不谎报远端已停止。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 客户端指定的目标轮次（过期/不匹配时必须拒绝，不得作用于新一轮）
   * @param options.retry 是否显式重试（缺省 false：任何重复取消都幂等返回，不重发上游）
   * @returns 取消受理结果；轮次不匹配或已结束时抛出 TurnCancelMismatchError
   */
  async cancel(
    storyId: string,
    sessionId: string,
    turnId: string,
    options: { retry?: boolean } = {},
  ): Promise<TurnCancelOutcome> {
    const active = this.getSessionSlot(storyId, sessionId)?.active
    if (!active || active.turnId !== turnId) {
      throw new TurnCancelMismatchError(
        active
          ? `cancel rejected: turn ${turnId} does not match the active turn ${active.turnId}`
          : `cancel rejected: turn ${turnId} is no longer active`,
      )
    }
    if (active.settled) {
      throw new TurnCancelMismatchError(`cancel rejected: turn ${turnId} has already finished`)
    }
    const existing = this.cancelStates.get(turnId)
    // 普通重复点击（未显式 retry）一律幂等：无论已请求、在途还是未确认，都返回当前观察结果，不重发上游；
    // 仅显式 retry 且同一 turnId、上次未确认且不在途时，才允许重新向上游发送（仍按轮次幂等）。
    const canRetry =
      options.retry === true &&
      existing !== undefined &&
      existing.status === 'unconfirmed' &&
      existing.inFlight !== true
    if (existing && !canRetry) {
      return { ...cloneCancelOutcome(existing), duplicate: true }
    }

    // 先登记请求中状态并广播：多窗口立刻看到「取消已请求」（仍不等于远端已停止），避免并发重复发送。
    const pending: TurnCancelOutcome = {
      turnId,
      status: 'requested',
      duplicate: false,
      inFlight: true,
    }
    this.cancelStates.set(turnId, pending)

    try {
      const { connectionId } = await this.deps.connectionOwner.ensure(storyId, true)
      const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
      await this.deps.api.request(
        service.port,
        '/api/v1/acp',
        'POST',
        {
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId, turnId },
        },
        {
          headers: { 'acp-connection-id': connectionId },
          // 真实实例对 POST /api/v1/acp 要求同时接受 application/json 与 text/event-stream（否则 406）
          accept: 'application/json, text/event-stream',
        },
      )
      const requested: TurnCancelOutcome = { turnId, status: 'requested', duplicate: false }
      // 轮次在取消发送期间已落定终态（取消观察记录被清理）：仍返回本次结果，不重新登记过期记录
      if (this.cancelStates.get(turnId) === pending) {
        this.cancelStates.set(turnId, requested)
      }
      this.emit('turn.cancel_requested', storyId, sessionId, turnId, {
        status: 'requested',
        execution: { ...active.execution },
      })
      return requested
    } catch (error) {
      const message = error instanceof Error ? error.message : 'cancel request failed'
      const failed: TurnCancelOutcome = {
        turnId,
        status: 'unconfirmed',
        duplicate: false,
        errorMessage: message,
      }
      // 失败仍保留远端未确认事实：不自动重发，保留远程未确认提示与重新核对 / 显式重试入口。
      if (this.cancelStates.get(turnId) === pending) {
        this.cancelStates.set(turnId, failed)
      }
      this.emit('turn.cancel_requested', storyId, sessionId, turnId, {
        status: 'unconfirmed',
        message,
        execution: { ...active.execution },
      })
      return failed
    }
  }

  /**
   * 托管修改会话模型：Node 复用连接所有者调用 `session/set_model`，不要求存在活动轮次。
   * 失败返回 ok=false 与原因，由浏览器回滚本地值并提示；迟到结果不写入其他会话。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param modelId 目标模型 ID
   * @returns 结果；成功时携带当前模型 ID（上游回执优先）
   */
  async setModel(
    storyId: string,
    sessionId: string,
    modelId: string,
  ): Promise<ManagedSettingResult> {
    const scope = { action: 'set_model' as const, storyId, sessionId }
    if (!storyId || !sessionId || !modelId) {
      return { ...scope, ok: false, message: '缺少会话或模型标识。' }
    }
    return this.runSettingMutation(
      scope,
      'session/set_model',
      { sessionId, modelId },
      (result) => ({
        modelId:
          isRecord(result) && typeof result.modelId === 'string' && result.modelId
            ? result.modelId
            : modelId,
      }),
    )
  }

  /**
   * 托管修改权限模式：Node 复用连接所有者调用 `session/set_mode`。
   * 仅在上游返回 modeId 时采用；失败返回 ok=false 并保留错误原因供回滚提示。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param modeId 目标模式 ID
   * @returns 结果（成功时携带上游回执的 modeId）
   */
  async setMode(storyId: string, sessionId: string, modeId: string): Promise<ManagedSettingResult> {
    const scope = { action: 'set_mode' as const, storyId, sessionId }
    if (!storyId || !sessionId || !modeId) {
      return { ...scope, ok: false, message: '缺少会话或权限模式标识。' }
    }
    return this.runSettingMutation(scope, 'session/set_mode', { sessionId, modeId }, (result) => ({
      ...(isRecord(result) && typeof result.modeId === 'string' && result.modeId
        ? { modeId: result.modeId }
        : {}),
    }))
  }

  /**
   * 托管修改会话配置项：Node 复用连接所有者调用 `session/set_config_option`。
   * 顶层值保留原始类型（字符串 / 布尔 / 有限数值），其它类型直接拒绝并按失败回滚。
   * 上游回执的配置项只做归一化（非法子项按配置标识记录并跳过），不丢弃整个配置；
   * 返回归一化后的 `configOptions` 交给浏览器按原类型更新本地显示。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param configId 配置项标识
   * @param value 目标值（字符串 / 布尔 / 数值）
   * @returns 结果（成功时携带配置项列表与被跳过的非法子项配置标识）
   */
  async setConfigOption(
    storyId: string,
    sessionId: string,
    configId: string,
    value: unknown,
  ): Promise<ManagedSettingResult> {
    const scope = { action: 'set_config_option' as const, storyId, sessionId, configId }
    if (!storyId || !sessionId || !configId) {
      return { ...scope, ok: false, message: '缺少会话或配置项标识。' }
    }
    if (!isConfigValue(value)) {
      return { ...scope, ok: false, message: '配置值类型不受支持。' }
    }
    return this.runSettingMutation(
      scope,
      'session/set_config_option',
      { sessionId, configId, value },
      (result) => this.readConfigOptionsReply(scope, result),
    )
  }

  /**
   * 读取 `session/set_config_option` 回执中的配置项列表并归一化：
   * 子选项只接受字符串 value，非法子项单独跳过并按配置标识记录；顶层值为字符串 / 布尔 / 数值的配置项保留，
   * 不丢弃整个配置。日志只记录配置标识与原因，不记录配置值或正文。
   * @param scope 归属（需求 / 会话 / 配置标识）
   * @param result JSON-RPC result
   * @returns 归一化后的配置项列表与被跳过的非法子项配置标识（无回执时为空）
   */
  private readConfigOptionsReply(
    scope: Pick<ManagedSettingScope, 'storyId' | 'sessionId' | 'configId'>,
    result: unknown,
  ): Partial<ManagedSettingResult> {
    if (!isRecord(result) || !Array.isArray(result.configOptions)) return {}
    const parsed = parseConfigOptions(result.configOptions)
    const skippedIds = [
      ...parsed.skippedSubOptions.map((item) => item.configId),
      ...parsed.skippedConfigs.map((item) => item.configId ?? scope.configId ?? ''),
    ].filter(Boolean)
    const unique = [...new Set(skippedIds)]
    for (const configId of unique) {
      try {
        this.deps.logConfigSkip?.({
          storyId: scope.storyId,
          sessionId: scope.sessionId,
          configId,
          reason: 'invalid_sub_option',
        })
      } catch {
        // 日志回调异常不影响设置结果
      }
    }
    return {
      // 归一化后的配置项列表原样回传（共享类型由 parseConfigOptions 产出，无需断言）
      configOptions: parsed.options,
      ...(unique.length ? { skippedSubItems: unique } : {}),
    }
  }

  /**
   * 设置类修改的统一执行器：
   * - Node 侧复用连接所有者（`runWithConnection`：连接失效时重建一次）；
   * - 上游响应若携带 JSON-RPC `error` 立即按失败回滚，不广播错误事件；
   * - 成功结果仅广播到请求自身的需求/会话，迟到回调不得写入其它会话（按 sessionId 归属）；
   * - 修改期间 `beginUse` 挂起空闲回收，结束后释放。
   * @param scope 结果归属字段（动作、需求、会话、配置标识）
   * @param method ACP JSON-RPC 方法名
   * @param params 方法参数
   * @param readResult 从上游 result 提取返回值（如 modeId / configOptions）
   * @returns 结果
   */
  private async runSettingMutation(
    scope: ManagedSettingScope,
    method: string,
    params: Record<string, unknown>,
    readResult: (result: unknown) => Partial<ManagedSettingResult>,
  ): Promise<ManagedSettingResult> {
    const { storyId, sessionId } = scope
    const releaseUse = this.deps.connectionOwner.beginUse(storyId)
    try {
      const result = await this.deps.connectionOwner.runWithConnection(
        storyId,
        async (connectionId) => {
          const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
          const response = await this.deps.api.request(
            service.port,
            '/api/v1/acp',
            'POST',
            { jsonrpc: '2.0', id: 1, method, params },
            {
              headers: { 'acp-connection-id': connectionId },
              accept: 'application/json, text/event-stream',
            },
          )
          const rpc = readAcpRpcReply(response)
          if (rpc.error) throw new Error(rpc.error)
          return rpc.result
        },
      )
      const extra = readResult(result)
      const outcome: ManagedSettingResult = { ...scope, ok: true, ...extra }
      // 成功结果只广播到请求自身的需求与会话：迟到回调不会写入其他会话。
      // 同时携带顶层字段（action / modelId / modeId / configId）与对应 sessionUpdate 负载，供前端实时同步。
      const broadcastPayload: Record<string, unknown> = { ...outcome }
      const settingUpdate = SETTING_UPDATE_BUILDERS[outcome.action](outcome)
      if (settingUpdate) broadcastPayload.update = settingUpdate
      // 去掉广播负载中的内部 ok 字段之外的冗余字段不影响前端读取；保留 ok 便于多窗口一致判定
      this.emit('turn.settings', storyId, sessionId, '', broadcastPayload)
      return outcome
    } catch (error) {
      const message = error instanceof Error ? error.message : '会话设置修改失败。'
      // 失败不广播设置事件（避免其他窗口把失败当成生效）；由调用方回滚本地值并提示。
      return { ...scope, ok: false, message }
    } finally {
      releaseUse()
    }
  }

  /**
   * 读取某轮次的取消观察状态（不访问上游）。
   * @param turnId 轮次 ID
   * @returns 取消观察结果；未请求过取消返回 undefined
   */
  getCancelState(turnId: string): TurnCancelOutcome | undefined {
    const state = this.cancelStates.get(turnId)
    return state ? cloneCancelOutcome(state) : undefined
  }

  /**
   * 等待目标轮次落定（明确终态或结果待确认），最多等待指定毫秒。
   * @param turn 目标轮次
   * @param timeoutMs 最长等待毫秒数
   * @returns 在时限内落定返回 true；超时或轮次失效返回 false
   */
  private waitForTurnSettled(turn: ManagedTurn, timeoutMs: number): Promise<boolean> {
    if (turn.settled) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let waiter: (settled: boolean) => void = () => undefined
      const timer = setTimeout(() => {
        this.removeSettleWaiter(turn.turnId, waiter)
        resolve(false)
      }, timeoutMs)
      waiter = (settled: boolean): void => {
        clearTimeout(timer)
        resolve(settled)
      }
      const list = this.settleWaiters.get(turn.turnId) ?? []
      list.push(waiter)
      this.settleWaiters.set(turn.turnId, list)
    })
  }

  /**
   * 移除指定轮次的挂起等待回调。
   * @param turnId 轮次 ID
   * @param waiter 待移除回调
   */
  private removeSettleWaiter(turnId: string, waiter: (settled: boolean) => void): void {
    const list = this.settleWaiters.get(turnId)
    if (!list) return
    const next = list.filter((item) => item !== waiter)
    if (next.length > 0) this.settleWaiters.set(turnId, next)
    else this.settleWaiters.delete(turnId)
  }

  /**
   * 唤醒等待该轮次落定的所有回调。
   * @param turnId 轮次 ID
   * @param settled 是否已落定
   */
  private resolveSettleWaiters(turnId: string, settled: boolean): void {
    const list = this.settleWaiters.get(turnId)
    if (!list) return
    this.settleWaiters.delete(turnId)
    for (const waiter of list) waiter(settled)
  }

  /**
   * 本轮次是否仍有效（未被会话清理 / 实例停止 / 服务关闭失效，且服务仍开启）。
   * 旧 POST 流的迟到回调、日志与状态广播一律以此为准，避免污染新轮次或已清理会话。
   * @param turn 轮次
   * @returns 仍有效返回 true
   */
  private isTurnLive(turn: ManagedTurn): boolean {
    return !this.closed && turn.invalidated !== true
  }

  /**
   * 读取并校验某轮次当前的归属槽：槽仍是登记中的同一对象、代次一致、轮次未失效。
   * 会话清理 / 重新登记槽后旧槽与旧轮次校验失败。
   * @param turn 轮次
   * @returns 归属槽；已失效或已被清理替换时返回 undefined
   */
  private currentSlotOf(turn: ManagedTurn): TurnSlot | undefined {
    if (!this.isTurnLive(turn)) return undefined
    const slot = this.getSessionSlot(turn.key.storyId, turn.key.sessionId)
    if (!slot) return undefined
    return slot.active === turn || slot.retired === turn ? slot : undefined
  }

  /**
   * 消费上游 POST 响应流，逐条转换并广播 ACP session/update，同时驱动轮次执行状态。
   * - 只有明确终态（session_end 或匹配的 stopReason 结果）才收敛轮次；
   * - 缺终态的 EOF / 读取失败进入「结果待确认」：保持通知流，按需查询活会话与新鲜回放校准，
   *   绝不自动重发提示词（POST 只发一次，连 4xx/连接失效也不重放，避免上游已受理时重复执行）；
   * - POST 不会被通知流的断开中断；会话清理 / 实例停止后本流的迟到回调一律忽略。
   * @param turn 已登记轮次
   * @param prompt 消息内容
   */
  private async consume(turn: ManagedTurn, prompt: unknown[]): Promise<void> {
    const { storyId, sessionId } = turn.key
    const controller = new AbortController()
    const releaseUse = this.deps.connectionOwner.beginUse(storyId)
    let readFailed = false
    let terminalFailure: string | undefined
    let terminalReason: string | undefined
    turn.postActive = true
    try {
      // 提示词请求不自动重放：上游可能已受理，连接失效 / 4xx 响应重试会导致同一提示词执行两次。
      // 连接失效只进入结果待确认并依赖 sendId 幂等与显式重试；POST 流读取期间连接续用当前代次连接。
      let upstream: Response | undefined
      try {
        upstream = await this.deps.connectionOwner.withConnection(storyId, (connectionId) =>
          this.openPromptStream(turn, prompt, controller.signal, connectionId),
        )
      } catch (error) {
        if (isAcpConnectionInvalidError(error)) {
          // 连接失效（400/404/409）：不重建连接、不重发 prompt，按读取失败进入结果待确认
          readFailed = true
          terminalReason = 'connection_invalid'
          terminalFailure = error instanceof Error ? error.message : 'ACP connection is invalid.'
        } else if (isUpstreamHttpFailure(error)) {
          // 其他上游拒绝（如 409 轮次冲突）：同样不重放，进入结果待确认
          readFailed = true
          terminalReason = 'upstream_rejected'
          terminalFailure =
            error instanceof Error ? error.message : 'ACP prompt request was rejected.'
        } else {
          throw error
        }
      }
      if (upstream) {
        if (!upstream.body) {
          // 无响应体：已收到响应但缺少流与终态，不能视为成功。
          readFailed = true
          terminalReason = 'no_body'
        } else {
          const decoder = new TextDecoder('utf-8')
          let buffer = ''
          for await (const chunk of iterateStreamBody(upstream.body)) {
            if (!this.isTurnLive(turn)) break
            buffer += decoder.decode(chunk, { stream: true })
            const lines = buffer.split(/\r?\n/)
            buffer = lines.pop() ?? ''
            for (const line of lines) {
              if (!this.isTurnLive(turn)) break
              this.handlePostLine(turn, line)
            }
          }
          if (this.isTurnLive(turn)) {
            const tail = buffer + decoder.decode()
            this.handlePostLine(turn, tail)
          }
        }
      }
    } catch (error) {
      // 读取失败 / 上游连接异常：保留最后已知阶段，交由下方进入结果待确认。
      readFailed = true
      terminalReason = isAcpConnectionInvalidError(error)
        ? 'connection_invalid'
        : isUpstreamHttpFailure(error)
          ? 'upstream_rejected'
          : 'read_failed'
      terminalFailure = error instanceof Error ? error.message : 'upstream stream failed'
    } finally {
      try {
        // 轮次已被清理 / 失效（会话删除、实例停止、服务关闭）：迟到收尾不得写入任何集合或广播
        let liveAfterHost = this.isTurnLive(turn)
        if (liveAfterHost) {
          this.updateExecution(turn, { live: false })
          // 宿主若登记了最终确认句柄，先等其落定（限时），避免过早把可确认结果标成待确认。
          if (this.hostFinish && !turn.settled) {
            // 限时等待：计时器不阻止进程退出，等待结束即清理，避免残留句柄
            let hostTimer: NodeJS.Timeout | undefined
            try {
              await Promise.race([
                this.hostFinish.catch(() => undefined),
                new Promise<void>((resolve) => {
                  hostTimer = setTimeout(resolve, HOST_FINISH_TIMEOUT_MS)
                  hostTimer.unref?.()
                }),
              ])
            } finally {
              if (hostTimer) clearTimeout(hostTimer)
            }
          }
          liveAfterHost = this.isTurnLive(turn)
        }
        if (liveAfterHost) {
          // POST 已结束：停止把新通知继续暂存为「POST 读取中」；暂存的 GET 更新按顺序归并
          turn.postActive = false
          const slot = this.getSessionSlot(storyId, sessionId)
          // 保留归属窗口：迟到的通知仍归并到原轮次（不改写已落定终态），不进入后续新轮次
          if (slot && slot.active === turn) {
            slot.retired = turn
            slot.retiredAt = Date.now()
            this.scheduleRetirementCleanup(slot, slot.key)
          }
          // 暂存的 GET 更新先归并（仍归属到原轮次）
          const flushedNotify = this.flushNotifyBuffer(storyId, sessionId)
          if (flushedNotify > 0) {
            // 补齐数量写入脱敏日志：仅数量与方向，不记录正文
            this.logReconnect({
              storyId,
              sessionId,
              turnId: turn.turnId,
              direction: 'get',
              reason: 'post_ended',
              outcome: 'recovered',
              recoveredCount: flushedNotify,
            })
          }
          // POST 缺少终态就结束：保持 GET，标记结果待确认，并按需查询活会话与新鲜回放校准
          if (!turn.settled) {
            const reason = readFailed || terminalFailure ? (terminalReason ?? 'read_failed') : 'eof'
            this.finishTurn(turn, {
              state: 'unconfirmed',
              stopReason: reason,
              ...(terminalFailure ? { errorMessage: terminalFailure } : {}),
            })
            this.logReconnect({
              storyId,
              sessionId,
              turnId: turn.turnId,
              direction: 'post',
              reason,
              outcome: 'gap',
            })
            // 恢复：不重发 prompt、不用 session/resume 重新附着原输出流；
            // 校准在后台进行，GET 通知流保持原样继续接收补充事件
            void this.recalibrateUnconfirmed(turn).catch(() => undefined)
          }
        }
      } finally {
        releaseUse()
      }
    }
  }

  /**
   * 为退役轮次安排归属窗口清理：窗口到期后只释放与登记时相同的退役槽，不误删后续新槽。
   * @param slot 退役时的归属槽
   * @param slotKey 槽键
   */
  private scheduleRetirementCleanup(slot: TurnSlot, slotKey: string): void {
    // 同一会话重复退役时只保留一个计时器；计时器登记在册，停止/删除/关闭时统一清理
    const existingTimer = this.retentionTimers.get(slotKey)
    if (existingTimer) clearTimeout(existingTimer)
    const retiredTurn = slot.retired
    const timer = setTimeout(() => {
      this.retentionTimers.delete(slotKey)
      if (slot.retired === retiredTurn && slot.retired !== undefined) {
        slot.retired = undefined
        slot.retiredAt = undefined
        if (!slot.active && this.sessionSlots.get(slot.key) === slot) {
          this.sessionSlots.delete(slot.key)
        }
      }
    }, TURN_RETENTION_MS)
    timer.unref?.()
    this.retentionTimers.set(slotKey, timer)
  }

  /**
   * 打开一次 session/prompt 的 POST 流（只发一次，不做自动重发）。
   * @param turn 当前轮次
   * @param prompt 提示词
   * @param signal 中止信号
   * @param connectionId 本次使用的连接 ID
   * @returns 上游响应
   */
  private async openPromptStream(
    turn: ManagedTurn,
    prompt: unknown[],
    signal: AbortSignal,
    connectionId: string,
  ): Promise<Response> {
    const { storyId, sessionId } = turn.key
    const service = await this.deps.ensureStoryService(storyId)
    if (this.isTurnLive(turn)) this.updateExecution(turn, { live: true })
    return this.deps.api.openStream(service.port, '/api/v1/acp', signal, {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId, prompt } },
      headers: {
        'acp-connection-id': connectionId,
        accept: 'text/event-stream, application/json',
      },
    })
  }

  /** 写入一条结构化断线日志（只含方向、原因码、重连结果与补齐数量，不含正文/审批内容/凭据） */
  private logReconnect(entry: Omit<UpstreamReconnectLog, 'code'>): void {
    try {
      this.deps.logReconnect?.({ code: 'ACP_UPSTREAM_RECONNECT', ...entry })
    } catch {
      // 日志异常不影响恢复流程
    }
  }

  /**
   * 记录并广播一次「缺口」提示：无法恢复的数据明确告知，不猜测终态。
   * @param turn 轮次
   * @param direction 断线方向
   * @param reason 原因码
   * @param gap 缺口说明
   */
  private reportGap(
    turn: ManagedTurn,
    direction: UpstreamRecoveryDirection,
    reason: string,
    gap: string,
  ): void {
    if (!this.isTurnLive(turn)) return
    const { storyId, sessionId } = turn.key
    this.gapsBySession.set(consoleSessionKey(storyId, sessionId), gap)
    this.logReconnect({
      storyId,
      sessionId,
      turnId: turn.turnId,
      direction,
      reason,
      outcome: 'gap',
    })
    this.emit('turn.recovery', storyId, sessionId, turn.turnId, {
      source: direction,
      direction,
      recoveryPhase: 'gap',
      gap,
      message: gap,
    })
  }

  // ---------------------------------------------------------------------------
  // 通知流（GET /acp）管理：每个需求一条，独立于提示词流；断线后退避重建
  // ---------------------------------------------------------------------------

  /**
   * 确保某需求的通知流处于活动状态（已建立则复用；已排定退避则不重复建连）。
   * POST 受理时在后台调用：通知流与提示词流各自独立建立、各自重连。
   * @param storyId 需求 ID
   */
  ensureNotificationStream(storyId: string): void {
    if (this.closed) return
    const existing = this.notifyChannels.get(storyId)
    if (existing && !existing.stopped) return
    this.openNotificationChannel(storyId)
  }

  /**
   * 主动停止某会话的监听（例如会话被删除）：安排该会话归属清理且不重连通知流；
   * 若同一需求下仍有其他未结束的活动轮次，则保留通知流继续服务它们。
   * @param sessionId 会话 ID
   * @param storyId 需求 ID（可省略，按当前活动轮次反查）
   */
  markSessionStopped(sessionId: string, storyId?: string): void {
    const resolvedStory = storyId ?? this.activeStoryIdForSession(sessionId)
    if (!resolvedStory) return
    this.stoppedSessions.add(consoleSessionKey(resolvedStory, sessionId))
    // 归属清理统一走单一入口（清除该会话的槽、缓冲、交互、计时器与最近事件）
    this.clearSessionResources(resolvedStory, sessionId)
    const hasOtherActive = [...this.sessionSlots.values()].some(
      (slot) =>
        slot.active?.key.storyId === resolvedStory && slot.active.key.sessionId !== sessionId,
    )
    if (!hasOtherActive) this.stopNotificationStream(resolvedStory)
  }

  /**
   * 读取某需求当前的通知流状态（供状态接口/观察者读取，不发起上游请求）。
   * @param storyId 需求 ID
   * @returns 是否存在活动通知流
   */
  hasActiveNotificationStream(storyId: string): boolean {
    const channel = this.notifyChannels.get(storyId)
    return Boolean(channel?.active && !channel.stopped)
  }

  /**
   * 返回某会话最近一次缺口提示（无则为 undefined）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 缺口说明
   */
  getGapNotice(storyId: string, sessionId: string): string | undefined {
    return this.gapsBySession.get(consoleSessionKey(storyId, sessionId))
  }

  /** 找到某会话当前登记的活动需求 ID */
  private activeStoryIdForSession(sessionId: string): string | undefined {
    return [...this.sessionSlots.values()].find((slot) => slot.active?.key.sessionId === sessionId)
      ?.active?.key.storyId
  }

  /**
   * 停止某需求的通知流并清理全部计时器（主动断开 / 实例停止 / 服务关闭时调用）。
   * 不触发重连；在途建连与读取会被中止。
   * @param storyId 需求 ID
   */
  stopNotificationStream(storyId: string): void {
    const channel = this.notifyChannels.get(storyId)
    if (!channel) return
    channel.stopped = true
    channel.active = false
    this.notifyChannels.delete(storyId)
    this.notifyLineState.delete(storyId)
    this.clearChannelTimers(channel)
    try {
      channel.controller.abort()
    } catch {
      // 已中止的控制器忽略
    }
  }

  /**
   * 清理某通道的待重试计时器与稳定计时器。
   * @param channel 通知通道
   */
  private clearChannelTimers(channel: NotificationChannel): void {
    if (channel.retryTimer) clearTimeout(channel.retryTimer)
    channel.retryTimer = undefined
    if (channel.stableTimer) clearTimeout(channel.stableTimer)
    channel.stableTimer = undefined
  }

  /**
   * 为一个需求开启通知通道并异步进入读取循环（同一需求只保留一个通道）。
   * @param storyId 需求 ID
   */
  private openNotificationChannel(storyId: string): NotificationChannel {
    const channel: NotificationChannel = {
      storyId,
      generation: 0,
      controller: new AbortController(),
      active: false,
      stopped: false,
      attempt: 0,
      receivedData: false,
    }
    this.notifyChannels.set(storyId, channel)
    this.notifyLineState.delete(storyId)
    void this.runNotificationLoop(channel).catch(() => undefined)
    return channel
  }

  /**
   * 通知流读取循环：意外 EOF / 读取失败按退避（1,2,4,8,16,30 秒封顶 30 秒）重试；
   * 稳定恢复后重置退避；仅在确认 connectionId 失效时释放连接并立即重新 initialize。
   * 通道被停止（主动断开/实例停止/服务关闭）后循环退出且不再重连。
   * @param channel 通知通道
   */
  private async runNotificationLoop(channel: NotificationChannel): Promise<void> {
    const { storyId } = channel
    while (!channel.stopped && !this.closed) {
      const generation = channel.generation + 1
      channel.generation = generation
      channel.controller = new AbortController()
      channel.receivedData = false
      let reason = ''
      let message: string | undefined
      let connectionId = ''
      try {
        const connection = await this.deps.connectionOwner.ensure(storyId)
        connectionId = connection.connectionId
        channel.connectionId = connectionId
        const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
        if (!this.isChannelLive(channel, generation)) return
        // 通知流与提示词流互不中止：只由本通道的停止/释放中止
        const upstream = await this.deps.api.openStream(
          service.port,
          '/api/v1/acp',
          channel.controller.signal,
          { method: 'GET', headers: { 'acp-connection-id': connectionId } },
        )
        const contentType = upstream.headers.get('content-type') ?? ''
        if (!upstream.body || !contentType.includes('text/event-stream')) {
          reason = 'protocol_error'
          message = 'ACP notification stream returned no event stream.'
          if (upstream.body) {
            try {
              await upstream.body.cancel()
            } catch {
              // 忽略取消响应体的错误
            }
          }
        } else {
          channel.active = true
          this.logReconnect({
            storyId,
            direction: 'get',
            reason: channel.attempt > 0 ? 'retry' : 'connected',
            outcome: channel.attempt > 0 ? 'reconnected' : 'recovered',
            ...(channel.attempt > 0 ? { attempt: channel.attempt } : {}),
          })
          // 稳定计时：连接保持存活且收到过数据后视为稳定，重置退避
          channel.stableTimer = setTimeout(() => {
            if (this.isChannelLive(channel, generation) && channel.receivedData) {
              channel.attempt = 0
            }
          }, NOTIFY_STABLE_MS)
          channel.stableTimer.unref?.()
          await this.readNotificationBody(channel, generation, upstream.body)
          reason = 'eof'
        }
      } catch (error) {
        if (error instanceof StoryServiceStoppedError) {
          this.logReconnect({
            storyId,
            direction: 'get',
            reason: 'story_stopped',
            outcome: 'stopped',
          })
          this.stopNotificationStream(storyId)
          return
        }
        reason = isAcpConnectionInvalidError(error) ? 'connection_invalid' : 'read_failed'
        message = error instanceof Error ? error.message : 'notification stream failed'
      }
      // 通道已停止/被关闭/已被新通道取代：不再重连
      if (!this.isChannelLive(channel, generation)) return
      channel.active = false
      if (channel.stableTimer) {
        clearTimeout(channel.stableTimer)
        channel.stableTimer = undefined
      }
      channel.lastError = message
      // 通知流中断期间可能丢失更新：对正在执行的会话明确提示缺口，不猜测终态
      for (const slot of this.sessionSlots.values()) {
        const turn = slot.active
        if (!turn || turn.key.storyId !== storyId || turn.settled) continue
        this.reportGap(turn, 'get', reason, GAP_NOTIFY_LOST)
      }
      // 仅当上游确认 connectionId 失效（400/404/409）才丢弃连接并在下一次建连时重新 initialize；
      // 普通 EOF/读取失败复用仍然有效的连接（先按退避重试原连接）
      const invalidConnection = reason === 'connection_invalid'
      if (invalidConnection) {
        // 确认失效：丢弃旧连接（下一次 ensure 会重新 connect + initialize）；不再按原连接重试
        this.deps.connectionOwner.releaseIfCurrent(storyId, connectionId)
        channel.attempt = 0
        this.logReconnect({
          storyId,
          direction: 'get',
          reason,
          outcome: 'retry',
          attempt: 0,
          delayMs: 0,
        })
        continue
      }
      const delayMs = reconnectDelayMs(channel.attempt)
      channel.attempt += 1
      this.logReconnect({
        storyId,
        direction: 'get',
        reason,
        outcome: 'retry',
        attempt: channel.attempt,
        delayMs,
      })
      const waited = await this.waitBackoff(channel, generation, delayMs)
      if (!waited) return
    }
  }

  /**
   * 读取一条通知流响应体直到 EOF / 读取失败 / 被停止；每帧交给统一归属入口。
   * 连接失效以连接类错误抛出（由外层按 connection_invalid 处理并重新 initialize）。
   * @param channel 通知通道
   * @param generation 本次读取对应的通道代次
   * @param body 上游响应体
   */
  private async readNotificationBody(
    channel: NotificationChannel,
    generation: number,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    for await (const chunk of iterateStreamBody(body, channel.controller.signal)) {
      if (!this.isChannelLive(channel, generation)) return
      const text = decoder.decode(chunk, { stream: true })
      if (!text) continue
      // 连接失效时上游可能以 JSON 错误体（而非 SSE）结束响应：识别后按连接失效重建
      if (!channel.receivedData) {
        const probe = text.trimStart()
        if (probe.startsWith('{')) {
          try {
            const parsed = JSON.parse(probe) as Record<string, unknown>
            const err = parsed.error as Record<string, unknown> | undefined
            const msg = typeof err?.message === 'string' ? err.message : ''
            if (
              msg &&
              /connection|连接/i.test(msg) &&
              /not found|invalid|expired|不存在|失效/i.test(msg)
            ) {
              throw new CodeBuddyApiError(404, msg)
            }
          } catch (error) {
            if (error instanceof CodeBuddyApiError) throw error
          }
        }
      }
      channel.receivedData = true
      buffer += text
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) this.consumeNotificationLine(channel, generation, line)
    }
    if (!this.isChannelLive(channel, generation)) return
    const tail = buffer + decoder.decode()
    if (tail.trim()) this.consumeNotificationLine(channel, generation, tail)
  }

  /**
   * 等待一次退避；期间若通道被停止/服务关闭则提前结束。
   * @param channel 通知通道
   * @param generation 通道代次
   * @param delayMs 退避时长
   * @returns 正常等待完毕（应继续下一次建连）返回 true；已停止/已释放返回 false
   */
  private waitBackoff(
    channel: NotificationChannel,
    generation: number,
    delayMs: number,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (!this.isChannelLive(channel, generation)) {
        resolve(false)
        return
      }
      const finish = (proceed: boolean): void => {
        if (this.notifyRetryResolvers.get(channel.storyId) === onReconnect) {
          this.notifyRetryResolvers.delete(channel.storyId)
        }
        if (channel.retryTimer) {
          clearTimeout(channel.retryTimer)
          channel.retryTimer = undefined
        }
        resolve(proceed)
      }
      const onReconnect = (): void => finish(true)
      this.notifyRetryResolvers.set(channel.storyId, onReconnect)
      channel.retryTimer = setTimeout(() => {
        // 退避到期：实例已停止 / 连接被主动释放时不再尝试
        if (!this.isChannelLive(channel, generation)) {
          finish(false)
          return
        }
        if (this.deps.connectionOwner.isStopped(channel.storyId)) {
          this.logReconnect({
            storyId: channel.storyId,
            direction: 'get',
            reason: 'story_stopped',
            outcome: 'stopped',
          })
          finish(false)
          this.stopNotificationStream(channel.storyId)
          return
        }
        if (!this.deps.connectionOwner.has(channel.storyId)) {
          this.logReconnect({
            storyId: channel.storyId,
            direction: 'get',
            reason: 'released',
            outcome: 'stopped',
          })
          finish(false)
          this.stopNotificationStream(channel.storyId)
          return
        }
        finish(true)
      }, delayMs)
      channel.retryTimer.unref?.()
    })
  }

  /**
   * 判断通道代次是否仍然有效（未被停止、未被关闭、仍是当前通道）。
   * @param channel 通知通道
   * @param generation 读取/建连时的代次
   */
  private isChannelLive(channel: NotificationChannel, generation: number): boolean {
    if (channel.stopped || this.closed) return false
    if (this.notifyChannels.get(channel.storyId) !== channel) return false
    return channel.generation === generation
  }

  /**
   * 解析通知流的一行：SSE（空行分帧）或 NDJSON（每行一条）都能处理；
   * 帧内只认 `session/update`，归属不明的通知不写入当前会话。
   * @param channel 当前通道
   * @param generation 通道代次（失效重建后的旧流数据不再生效）
   * @param rawLine 原始行
   */
  private consumeNotificationLine(
    channel: NotificationChannel,
    generation: number,
    rawLine: string,
  ): void {
    const { storyId } = channel
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const state = this.notifyLineState.get(storyId) ?? {
      mode: 'unknown' as 'unknown' | 'ndjson' | 'sse',
      pending: [] as string[],
    }
    if (line === '') {
      if (state.pending.length > 0) {
        const payload = state.pending.join('\n')
        state.pending = []
        this.handleNotificationPayload(channel, generation, payload)
      }
      if (state.mode === 'unknown') state.mode = 'sse'
      this.notifyLineState.set(storyId, state)
      return
    }
    if (
      line.startsWith(':') ||
      line.startsWith('event:') ||
      line.startsWith('id:') ||
      line.startsWith('retry:') ||
      !line.startsWith('data:')
    ) {
      this.notifyLineState.set(storyId, state)
      return
    }
    const value = line.slice('data:'.length).trimStart()
    if (state.mode === 'ndjson' || (state.mode === 'unknown' && state.pending.length === 0)) {
      state.mode = 'ndjson'
      this.notifyLineState.set(storyId, state)
      this.handleNotificationPayload(channel, generation, value)
      return
    }
    state.mode = 'sse'
    state.pending.push(value)
    this.notifyLineState.set(storyId, state)
  }

  /**
   * 处理一条通知流 data 载荷：解析 JSON-RPC `session/update` 并按当前会话归属。
   * 跨需求 / 未登记会话 / 已被新通道取代的旧代次通知一律不写入。
   * @param channel 当前通道
   * @param generation 通道代次
   * @param payload data 载荷
   */
  private handleNotificationPayload(
    channel: NotificationChannel,
    generation: number,
    payload: string,
  ): void {
    const text = payload.trim()
    if (!text || text === '[DONE]') return
    if (!this.isChannelLive(channel, generation)) return
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (!isRecord(parsed)) return
      message = parsed
    } catch {
      // 心跳注释 / 损坏帧：忽略，不影响后续行
      return
    }
    if (message.method !== 'session/update') return
    const params = isRecord(message.params) ? message.params : undefined
    const update = params && isRecord(params.update) ? params.update : undefined
    const sessionId =
      typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : ''
    if (!update || !sessionId) return
    // 归属由需求 + 会话确定；未登记会话不进入当前对话（跨会话通知不得串话）。
    // 设置类通知不要求活动轮次：需求下登记过该会话即同步到页面设置区，未知会话不写入。
    const slot = this.findSlotForUpdate(sessionId, channel.storyId)
    if (!slot) {
      this.receiveSettingNotifyUpdate(channel.storyId, sessionId, update)
      return
    }
    this.receiveNotifyUpdate(
      sessionId,
      { update, event: { type: 'sessionUpdate', sessionId, update } },
      channel.storyId,
    )
  }

  /**
   * 无活动轮次的会话收到的设置类通知（模型 / 模式 / 可用命令 / 配置项）：
   * 仅当该需求下确实登记过此会话槽（活动轮次或最近收到的会话更新归属）时广播为 `session.update`（source=get），
   * 跨需求或未知会话不写入。
   * @param storyId 通知所属需求
   * @param sessionId 通知所属会话
   * @param update `params.update` 更新体
   */
  private receiveSettingNotifyUpdate(
    storyId: string,
    sessionId: string,
    update: Record<string, unknown>,
  ): void {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (!SETTING_UPDATE_KINDS.has(kind)) return
    if (!this.sessionSlots.has(consoleSessionKey(storyId, sessionId))) return
    this.broadcastSettingUpdate('get', storyId, sessionId, update)
  }

  // ---------------------------------------------------------------------------
  // 结果待确认期间的按需校准：查询活会话（辅助信息）+ 新鲜回放
  // ---------------------------------------------------------------------------

  /**
   * 结果待确认后的按需校准（同一轮次串行/合并）：不重发提示词、不调用 session/resume；
   * 只做两件事：
   * 1. 查询活会话（sessions/live）仅作为辅助信息（不作为完成证据）；
   * 2. 读取新鲜回放（绕过旧缓存），把缺失的可靠事件按原文回放归并一次；
   *    若回放中出现与本轮匹配的明确终态（session_end 带合法 stopReason 或非空 errorMessage，
   *    或在 POST 结束之后新增的 session_end），则只收敛一次该终态；否则保持「结果待确认」并明确提示缺口。
   * 通知流保持开启，期间仍继续接收补充事件；同一轮次已有校准在途时加入等待同一结果，
   * 已升级为明确终态后再次调用为空操作（不访问上游）。
   * @param turn 待确认轮次
   * @returns 该轮次是否已由本次或并发的在途校准升级为明确终态
   */
  private async recalibrateUnconfirmed(turn: ManagedTurn): Promise<boolean> {
    if (!this.turnNeedsCalibration(turn)) return false
    const key = consoleScopedKey(turn.key.storyId, turn.key.sessionId, turn.turnId)
    const running = this.calibrations.get(key)
    if (running) return running
    const task = this.runRecalibration(turn).catch(() => false)
    this.calibrations.set(key, task)
    try {
      return await task
    } finally {
      if (this.calibrations.get(key) === task) this.calibrations.delete(key)
    }
  }

  /**
   * 判断某轮次是否仍需要校准：仍有效、已落定在「结果待确认」且仍归属当前会话槽的当前 / 退役轮次。
   * @param turn 轮次
   * @returns 需要校准返回 true
   */
  private turnNeedsCalibration(turn: ManagedTurn): boolean {
    if (!this.isTurnLive(turn)) return false
    if (!turn.settled || turn.execution.state !== 'unconfirmed') return false
    return this.currentSlotOf(turn) !== undefined
  }

  /**
   * 状态接口读取时的按需校准触发点：仅当该会话当前 / 退役轮次仍为「结果待确认」时，
   * 在后台发起一次（或加入在途的）校准；已落定明确终态或无需校准时不做任何上游访问。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  private triggerCalibrationIfUnconfirmed(storyId: string, sessionId: string): void {
    if (this.closed) return
    const slot = this.getSessionSlot(storyId, sessionId)
    const turn = slot?.active ?? slot?.retired
    if (!turn || !this.turnNeedsCalibration(turn)) return
    void this.recalibrateUnconfirmed(turn).catch(() => undefined)
  }

  /**
   * 执行一次校准：活会话探测（辅助）+ 新鲜回放合并；失败时记录缺口提示，不猜测终态。
   * @param turn 待确认轮次
   * @returns 回放补齐了明确终态（从 unconfirmed 升级为 completed/cancelled/refusal/error）返回 true
   */
  private async runRecalibration(turn: ManagedTurn): Promise<boolean> {
    const { storyId, sessionId } = turn.key
    if (!this.turnNeedsCalibration(turn)) return false
    const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
    // 1) 活会话与写入占用：只是辅助信息，不作为正在生成或已完成的证据
    let live: { sessionId: string | null; writerOccupied: boolean } | undefined
    try {
      const rawLive = await this.deps.api.request(service.port, '/api/v1/sessions/live', 'GET')
      const unwrapped = isRecord(rawLive) ? rawLive : undefined
      const data =
        unwrapped && isRecord(unwrapped.data)
          ? unwrapped.data
          : unwrapped && ('sessionId' in unwrapped || 'writerOccupied' in unwrapped)
            ? unwrapped
            : undefined
      if (data) {
        live = {
          sessionId: typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null,
          writerOccupied: data.writerOccupied === true,
        }
      }
    } catch {
      live = undefined
    }
    if (!this.turnNeedsCalibration(turn)) return false
    if (live) {
      const isLive = live.sessionId === sessionId && live.writerOccupied
      this.updateExecution(turn, { live: isLive, writerOccupied: live.writerOccupied })
    }
    // 2) 新鲜回放：绕过旧缓存读取当前权威事件，合并本轮尚未收到的可靠事件
    let replayData: Array<Record<string, unknown>> | undefined
    try {
      const rawReplay = await this.deps.api.request(
        service.port,
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/replay`,
        'GET',
      )
      replayData = this.extractReplayEvents(rawReplay)
    } catch {
      // 校准失败：保留最后已知阶段与待确认标记，明确提示缺口
      this.reportGap(turn, 'post', 'calibration_failed', GAP_CALIBRATION_FAILED)
      return false
    }
    if (!this.turnNeedsCalibration(turn)) return false
    let upgraded = false
    if (replayData) upgraded = this.replayFromSnapshot(turn, replayData)
    // 校准结果：
    // - 回放补齐了明确终态（结果从 unconfirmed 升级为 completed/cancelled/refusal/error）：记录恢复结果；
    // - 仍无终态：保持结果待确认，明确提示缺口（只提示一次，避免重复）
    if (upgraded) {
      // 明确终态已收敛：此前的缺口提示不再适用（未收到终态的事实已解决）
      this.gapsBySession.delete(consoleSessionKey(storyId, sessionId))
      this.logReconnect({
        storyId,
        sessionId,
        turnId: turn.turnId,
        direction: 'post',
        reason: 'replay_terminal',
        outcome: 'recovered',
        recoveredCount: turn.receivedCount ?? 0,
      })
      return true
    }
    if (!turn.settled || turn.execution.state === 'unconfirmed') {
      const gap = turn.execution.stopReason === 'eof' ? GAP_FINAL_UNKNOWN : GAP_CALIBRATION_FAILED
      if (this.gapsBySession.get(consoleSessionKey(storyId, sessionId)) !== gap) {
        this.reportGap(turn, 'post', turn.execution.stopReason ?? 'unconfirmed', gap)
      }
    }
    return false
  }

  /**
   * 从回放响应中取出事件数组。
   * @param rawReplay 上游响应
   * @returns 规范化后的 ReplayUpdate 数组；无法识别时返回 undefined
   */
  private extractReplayEvents(rawReplay: unknown): Array<Record<string, unknown>> | undefined {
    const root = isRecord(rawReplay) ? rawReplay : undefined
    const data = root && isRecord(root.data) ? root.data : root
    if (!data || !Array.isArray(data.events)) return undefined
    const events: Array<Record<string, unknown>> = []
    for (const raw of data.events) {
      if (!isRecord(raw)) continue
      // 回放事件可能是 { sessionUpdate, ... } 直接形状或 { type:'sessionUpdate', update }
      const update = isRecord(raw.update) ? raw.update : raw
      if (typeof update.sessionUpdate !== 'string') continue
      events.push(update)
    }
    return events
  }

  /**
   * 把新鲜回放中的事件按原文归并到当前轮次：
   * - 已知的最后更新之前的事件视为本轮已收到（不重复写入、不重新广播）；
   * - 之后的新增事件按顺序交给统一归并（回放去重集合保证与 POST/GET 重复只出现一次），
   *   若本轮已落定为「结果待确认」，其中的明确 session_end 终态会把结果幂等升级一次；
   * - 若回放末尾出现明确 session_end 但本轮此前未收到任何更新（无锚点），在归并后只落定一次。
   * @param turn 轮次
   * @param replayEvents 回放事件
   * @returns 本次回放是否把结果待确认升级为明确终态
   */
  private replayFromSnapshot(
    turn: ManagedTurn,
    replayEvents: Array<Record<string, unknown>>,
  ): boolean {
    if (!this.isTurnLive(turn)) return false
    const { storyId, sessionId } = turn.key
    const wasUnconfirmed = turn.execution.state === 'unconfirmed'
    // 定位本轮已知事件的尾部：以最后一条已知的 agentPhase/正文分片内容为锚点
    const anchor = this.findReplayAnchor(turn)
    let start = 0
    if (anchor !== undefined) {
      let found = -1
      for (let index = replayEvents.length - 1; index >= 0; index -= 1) {
        if (canonicalUpdateKey(replayEvents[index]) === canonicalUpdateKey(anchor)) {
          found = index
          break
        }
      }
      start = found >= 0 ? found + 1 : 0
    }
    const tail = replayEvents.slice(start)
    let recovered = 0
    for (const update of tail) {
      const appended = this.applyCollectedUpdate(
        turn,
        'get',
        {
          type: 'sessionUpdate',
          sessionId,
          update,
        },
        update,
        storyId,
      )
      if (appended) recovered += 1
    }
    if (recovered > 0) {
      this.emit('turn.recovery', storyId, sessionId, turn.turnId, {
        source: 'post',
        direction: 'post',
        recoveryPhase: 'recovered',
        recoveredCount: recovered,
      })
    }
    // 回放中出现明确终态：只落定一次（settled 守卫与 unconfirmed 升级规则防止重复收敛）
    if (!turn.settled) {
      for (const update of tail) {
        if (update.sessionUpdate !== 'session_end') continue
        if (this.applySessionEndFromReplay(turn, update)) break
      }
    }
    return wasUnconfirmed && turn.execution.state !== 'unconfirmed'
  }

  /**
   * 定位本轮已收到的最后一条会话更新（用于在回放里找锚点）。
   * @param turn 轮次
   * @returns 锚点更新；尚未收到任何更新返回 undefined
   */
  private findReplayAnchor(turn: ManagedTurn): Record<string, unknown> | undefined {
    return turn.lastUpdate
  }

  /**
   * 处理 POST 响应流中的一行：解析 session/update 或匹配的 JSON-RPC 结果。
   * 轮次已失效（会话清理 / 实例停止 / 服务关闭）时直接忽略，不写入新轮次。
   * @param turn 当前轮次
   * @param rawLine 原始行
   */
  private handlePostLine(turn: ManagedTurn, rawLine: string): void {
    if (!this.isTurnLive(turn)) return
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(line.slice(5).trim()) as unknown
      if (!isRecord(parsed)) return
      message = parsed
    } catch {
      return
    }
    const { storyId, sessionId } = turn.key
    if (message.method === 'session/update') {
      const update = this.parseUpdate(message)
      if (!update) return
      // 只归并到本轮自身：不按当前活动轮次重归属（避免旧 POST 的迟到事件污染新轮次）
      this.applyCollectedUpdate(
        turn,
        'post',
        { type: 'sessionUpdate', sessionId, update },
        update,
        storyId,
      )
      return
    }
    if (message.id === 1) {
      if (isRecord(message.error)) {
        const messageText =
          typeof message.error.message === 'string'
            ? message.error.message
            : 'session/prompt failed'
        this.finishTurn(turn, { state: 'error', stopReason: 'error', errorMessage: messageText })
        return
      }
      if (isRecord(message.result)) {
        const result = message.result
        const stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined
        if (stopReason && STOP_REASONS.has(stopReason)) {
          this.applyStopReason(turn, stopReason, result)
        }
      }
    }
  }

  /**
   * 按明确 stopReason 收敛轮次；禁止重复收敛（结果待确认可升级一次，其它已落定终态不改写）。
   * @param turn 轮次
   * @param stopReason end_turn / cancelled / refusal
   * @param result 结果对象（可能携带 errorMessage）
   * @param terminalSource 终态来源
   */
  private applyStopReason(
    turn: ManagedTurn,
    stopReason: string,
    result: Record<string, unknown>,
    terminalSource: TurnTerminalSource = 'post',
  ): void {
    if (!this.isTurnLive(turn)) return
    // 已落定且不是「结果待确认」时不再改写终态
    if (turn.settled && turn.execution.state !== 'unconfirmed') return
    if (stopReason === 'cancelled') {
      this.finishTurn(turn, { state: 'cancelled', stopReason: 'cancelled' }, terminalSource)
    } else if (stopReason === 'refusal') {
      const errorMessage =
        typeof result.errorMessage === 'string' && result.errorMessage
          ? result.errorMessage
          : '模型拒绝执行该请求'
      this.finishTurn(
        turn,
        { state: 'refusal', stopReason: 'refusal', errorMessage },
        terminalSource,
      )
    } else {
      this.finishTurn(turn, { state: 'completed', stopReason: 'end_turn' }, terminalSource)
    }
  }

  /**
   * 判断某会话是否存在可归属的活动轮次（含已落定但仍在退役窗口内被读取 / 取消的当前轮次）。
   * 通知流是否交给轮次管理器统一归并只看槽是否存在（`hasActiveTurn` 或设置同步）。
   * @param sessionId 会话 ID
   * @param storyId 需求 ID（可选）
   * @returns 存在可归属轮次返回 true
   */
  hasActiveTurn(sessionId: string, storyId?: string): boolean {
    return this.findSlotForUpdate(sessionId, storyId)?.active !== undefined
  }

  /**
   * 登记一个会话归属槽（供托管设置/发送前登记；不发起上游请求，也不主动建立通知流）。
   * 设置类更新（可用命令 / 模型 / 模式 / 配置项）不依赖活动轮次，但只有在需求下登记过该会话才广播，
   * 避免跨会话或未知会话的设置被写入当前对话。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  registerSession(storyId: string, sessionId: string): void {
    if (!storyId || !sessionId) return
    this.slotFor(storyId, sessionId)
  }

  /**
   * 接收已归一化的 ACP 会话更新（POST 与 GET 共用）。
   * 无活动轮次或会话未登记时不写入当前会话；写入统一走回放缓存，再由页面 SSE 广播一次。
   * 执行状态（阶段、工具、待处理交互、终态）由更新事件驱动，重复事件不重复推进终态。
   * 设置类更新（模型 / 模式 / 可用命令 / 配置项）不依赖活动轮次，归属明确即实时广播到页面设置区。
   * @param input 采集到的更新
   * @returns 是否实际写入回放；归属不明或去重丢弃时返回 false
   */
  collect(input: CollectedTurnUpdate & { storyId?: string }): boolean {
    const slot = this.findSlotForUpdate(input.sessionId, input.storyId)
    const turn = slot?.active
    if (!turn) {
      // 设置类更新不依赖活动轮次：需求下登记过该会话即实时同步到页面设置区，未知会话不写入
      if (
        input.storyId &&
        this.sessionSlots.has(consoleSessionKey(input.storyId, input.sessionId))
      ) {
        return this.broadcastSettingUpdate(
          input.source,
          input.storyId,
          input.sessionId,
          input.update,
        )
      }
      return false
    }
    return this.applyCollectedUpdate(turn, input.source, input.event, input.update, input.storyId)
  }

  /**
   * 活动轮次之外也确保设置类更新同步：轮次进行中收到的设置更新即便回放去重丢弃，
   * 页面设置区仍需按归属实时同步。
   * @param input 采集到的更新
   * @returns 已广播设置同步返回 true
   */
  syncSettingUpdate(input: CollectedTurnUpdate & { storyId?: string }): boolean {
    if (!input.storyId) return false
    if (!this.sessionSlots.has(consoleSessionKey(input.storyId, input.sessionId))) return false
    return this.broadcastSettingUpdate(input.source, input.storyId, input.sessionId, input.update)
  }

  /**
   * 按会话 ID（与可选需求 ID）查找归属槽。
   * @param sessionId 会话 ID
   * @param storyId 需求 ID（缺省时按会话键反查）
   * @returns 归属槽；未登记返回 undefined
   */
  private findSlotForUpdate(sessionId: string, storyId?: string): TurnSlot | undefined {
    if (storyId !== undefined) return this.sessionSlots.get(consoleSessionKey(storyId, sessionId))
    for (const slot of this.sessionSlots.values()) {
      const parsed = parseConsoleSessionKey(slot.key)
      if (parsed?.sessionId === sessionId) return slot
    }
    return undefined
  }

  /**
   * 获取或创建会话归属槽；新建槽从代次 1 开始，清理后重新登记的槽代次递增。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 归属槽
   */
  private slotFor(storyId: string, sessionId: string): TurnSlot {
    const key = consoleSessionKey(storyId, sessionId)
    let slot = this.sessionSlots.get(key)
    if (!slot) {
      slot = { key, generation: 1 }
      this.sessionSlots.set(key, slot)
    }
    return slot
  }

  /**
   * 把一条已归属的更新应用到指定轮次：推进执行状态、写入回放（共享去重）并在实际新增时广播页面 SSE。
   * 轮次已失效（会话清理 / 实例停止 / 服务关闭）或归属槽已被替换时一律忽略，避免旧事件污染新轮次。
   * @param turn 目标轮次
   * @param source 来源方向（post 主来源 / get 通知流）
   * @param event 规范化回放事件
   * @param update 归一化后的 SessionUpdate
   * @param storyId 回放写入用的需求 ID（缺省取轮次自身归属）
   * @returns 是否实际写入回放（重复、失效或写入失败返回 false）
   */
  private applyCollectedUpdate(
    turn: ManagedTurn,
    source: 'post' | 'get',
    event: Record<string, unknown>,
    update: Record<string, unknown>,
    storyId: string = turn.key.storyId,
  ): boolean {
    if (!this.isTurnLive(turn)) return false
    // 携带显式轮次归属的更新必须与目标轮次匹配；不匹配（迟到/错归属）不写入、不广播执行状态。
    const declaredTurnId = readUpdateTurnId(update)
    if (declaredTurnId && declaredTurnId !== turn.turnId) return false
    const sessionId = turn.key.sessionId
    const turnId = turn.turnId
    // 执行状态推进在回放去重之前按事件语义处理：重复事件的终态只归并一次，状态推进本身幂等。
    this.applyUpdateToExecution(turn, update, source)
    let appendResult: ReturnType<typeof appendSessionReplayEvents>
    try {
      appendResult = appendSessionReplayEvents(storyId, sessionId, [event], { source })
    } catch {
      return false
    }
    const appended = appendResult.appended > 0
    if (appended) turn.receivedCount = (turn.receivedCount ?? 0) + 1
    // 回放层已判定为重复的事件不再广播：页面 SSE 只呈现一次，避免双推导致跳动。
    if (appended) {
      turn.lastUpdate = update
      this.emit('session.update', storyId, sessionId, turnId, {
        update,
        source,
        appended,
      })
    }
    return appended
  }

  /**
   * 接收一条已归属到某轮次的可信更新（POST 主线或通知源）：处理「POST 读取期间暂存、结束后按序归并」，
   * 避免通知更新抢占主来源顺序；轮次归属不明时先入缓冲，待归属明确后按序归并。
   * @param sessionId 会话 ID
   * @param entry 通知更新
   * @param storyId 归属需求（同一需求优先匹配）
   */
  private receiveNotifyUpdate(
    sessionId: string,
    entry: BufferedNotifyUpdate,
    storyId?: string,
  ): void {
    const slot = this.findSlotForUpdate(sessionId, storyId)
    if (!slot) {
      // 归属槽尚未登记（例如通知早于 POST 握手到达）：暂存到该会话缓冲，待轮次登记后归并
      const key = consoleSessionKey(storyId ?? '', sessionId)
      const buffer = this.notifyBuffers.get(key) ?? []
      buffer.push(entry)
      this.notifyBuffers.set(key, buffer)
      return
    }
    const active = slot.active
    if (active) {
      if (active.postActive) {
        const key = consoleSessionKey(active.key.storyId, sessionId)
        const buffer = this.notifyBuffers.get(key) ?? []
        if (buffer.length < MAX_NOTIFY_BUFFER) buffer.push(entry)
        this.notifyBuffers.set(key, buffer)
        return
      }
      this.applyBufferedNotifyNow(slot, entry)
      return
    }
    // 活动轮次已退役（POST 结束后的归属窗口）：仍按原轮次归并，不改写其终态
    this.applyBufferedNotifyNow(slot, entry)
  }

  /**
   * 把 POST 读取期间暂存的通知按到达顺序归并；POST 结束后或轮次退役时调用。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 实际归并入账的通知条数
   */
  private flushNotifyBuffer(storyId: string, sessionId: string): number {
    const key = consoleSessionKey(storyId, sessionId)
    const buffer = this.notifyBuffers.get(key)
    if (!buffer?.length) {
      this.notifyBuffers.delete(key)
      return 0
    }
    this.notifyBuffers.delete(key)
    const slot = this.sessionSlots.get(key)
    if (!slot) return 0
    let merged = 0
    for (const entry of buffer) {
      if (this.applyBufferedNotifyNow(slot, entry)) merged += 1
    }
    return merged
  }

  /**
   * 同步归并一条待处理通知（用于 POST 结束后按序归并暂存）：结果是否实际入账。
   * @param slot 会话归属槽
   * @param entry 通知更新
   * @returns 实际写入回放返回 true
   */
  private applyBufferedNotifyNow(slot: TurnSlot, entry: BufferedNotifyUpdate): boolean {
    const target = this.resolveNotifyTarget(slot, entry)
    if (!target) return false
    if (target.postActive) {
      const key = consoleSessionKey(target.key.storyId, target.key.sessionId)
      const buffer = this.notifyBuffers.get(key) ?? []
      if (buffer.length < MAX_NOTIFY_BUFFER) buffer.push(entry)
      this.notifyBuffers.set(key, buffer)
      return false
    }
    return this.applyCollectedUpdate(target, 'get', entry.event, entry.update)
  }

  /**
   * 解析一条通知更新应写入的轮次：有显式轮次归属时必须匹配活动/退役轮次；
   * 未显式声明时优先活动轮次，无活动轮次时归并到退役轮次；无法归属返回 undefined（不写入）。
   * @param slot 会话归属槽
   * @param entry 通知更新
   * @returns 目标轮次；无法归属返回 undefined
   */
  private resolveNotifyTarget(
    slot: TurnSlot,
    entry: BufferedNotifyUpdate,
  ): ManagedTurn | undefined {
    const declared = readUpdateTurnId(entry.update)
    if (declared) {
      if (slot.active?.turnId === declared) return slot.active
      if (slot.retired?.turnId === declared) return slot.retired
      return undefined
    }
    return slot.active ?? slot.retired
  }

  /**
   * 提交一次审批 / 用户提问决策（沿用 `_codebuddy.ai/resolveInterruption` 决策链路与枚举）。
   * - 校验所属会话、轮次与待处理项：会话归属不符、待处理项不存在 / 已失效、轮次不匹配均拒绝（抛 InteractionDecisionError），不访问上游；
   * - 多窗口 / 并发重复提交只向上游提交一次：首个请求登记在途即移出待处理列表，后续调用返回同一结果（duplicate=true）；
   * - 提交成功后同步到所有观察者并立即收起：广播 `interaction.resolved` 与全量 `turn.interaction`（已处理项不再恢复）；
   * - 上游调用失败：项恢复为待处理、不谎报已处理，允许重试。
   * @param storyId 所属需求
   * @param sessionId 所属会话
   * @param input.interruptionId 待处理项（interruptionId）
   * @param input.decision 决策枚举（用户提问可缺省）
   * @param input.answers 既有 answers 扩展（如 feedback）
   * @param input.turnId 所属轮次校验（与实际所属轮次不符时拒绝；路由层要求必填）
   * @param input.toolCallId 可选：关联工具调用校验（与待处理项的 toolCallId 不符时不匹配）
   * @returns 提交结果（多窗口共享同一结果）
   */
  async submitInteractionDecision(
    storyId: string,
    sessionId: string,
    input: {
      interruptionId: string
      decision?: InteractionDecision
      answers?: Record<string, unknown>
      turnId?: string
      toolCallId?: string
    },
  ): Promise<InteractionDecisionOutcome> {
    const key = consoleSessionKey(storyId, sessionId)
    const inflightKey = consoleScopedKey(storyId, sessionId, input.interruptionId)
    // 1) 已有在途或已成功提交的同一待处理项：多窗口 / 并发只提交一次，返回同一结果（不重复访问上游）
    const inflight = this.interactionDecisions.get(inflightKey)
    if (inflight) {
      if (input.turnId && inflight.turnId && input.turnId !== inflight.turnId) {
        throw new InteractionDecisionError(
          'INTERACTION_TURN_MISMATCH',
          `interaction ${input.interruptionId} does not belong to turn ${input.turnId}`,
          409,
        )
      }
      return { ...inflight, duplicate: true }
    }
    // 2) 已处理（无论来自用户决策、上游 permissionResolved 还是轮次终态）：幂等返回原结果，不再访问上游
    const previous = this.findResolvedInteraction(key, input.interruptionId)
    if (previous) {
      if (input.turnId && previous.turnId && input.turnId !== previous.turnId) {
        throw new InteractionDecisionError(
          'INTERACTION_TURN_MISMATCH',
          `interaction ${input.interruptionId} does not belong to turn ${input.turnId}`,
          409,
        )
      }
      return {
        storyId,
        sessionId,
        ...(previous.turnId ? { turnId: previous.turnId } : {}),
        interruptionId: input.interruptionId,
        ...(previous.decision ? { decision: previous.decision as InteractionDecision } : {}),
        duplicate: true,
        resolvedAt: previous.resolvedAt,
      }
    }
    // 3) 待处理项校验：所属会话（key）、待处理项、所属轮次与决策枚举
    const item = (this.pendingInteractionsBySession.get(key) ?? []).find(
      (candidate) =>
        candidate.interruptionId === input.interruptionId &&
        (input.toolCallId === undefined ||
          !candidate.toolCallId ||
          candidate.toolCallId === input.toolCallId),
    )
    if (!item) {
      throw new InteractionDecisionError(
        'INTERACTION_NOT_PENDING',
        `interaction ${input.interruptionId} is not pending in this session`,
        409,
      )
    }
    if (input.turnId && input.turnId !== item.turnId) {
      throw new InteractionDecisionError(
        'INTERACTION_TURN_MISMATCH',
        `interaction ${input.interruptionId} does not belong to turn ${input.turnId}`,
        409,
      )
    }
    if (item.kind === 'permission' && !input.decision) {
      throw new InteractionDecisionError(
        'INTERACTION_DECISION_INVALID',
        `permission ${input.interruptionId} requires a decision`,
        400,
      )
    }
    const outcome: InteractionDecisionOutcome = {
      storyId,
      sessionId,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      interruptionId: item.interruptionId,
      ...(input.decision ? { decision: input.decision } : {}),
      duplicate: false,
      pending: true,
    }
    this.interactionDecisions.set(inflightKey, outcome)
    // 多窗口只提交一次：登记在途即视为已处理（从待处理列表移除），并发提交直接返回同一结果
    this.removePendingItem(key, item.interruptionId)
    try {
      const { connectionId } = await this.deps.connectionOwner.ensure(storyId, true)
      const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
      const toolCallId = item.toolCallId ?? item.interruptionId
      await this.deps.api.request(
        service.port,
        '/api/v1/acp',
        'POST',
        {
          jsonrpc: '2.0',
          id: 0,
          method: '_codebuddy.ai/resolveInterruption',
          params: {
            sessionId,
            toolCallId,
            ...(input.decision ? { decision: input.decision } : {}),
            ...(input.answers ? { answers: input.answers } : {}),
          },
        },
        {
          headers: { 'acp-connection-id': connectionId },
          // 真实实例要求 POST /api/v1/acp 同时接受 application/json 与 text/event-stream
          accept: 'application/json, text/event-stream',
        },
      )
      const resolved: ResolvedInteraction = {
        kind: item.kind,
        interruptionId: item.interruptionId,
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        ...(item.toolName ? { toolName: item.toolName } : {}),
        ...(input.decision ? { decision: input.decision } : {}),
        ...(item.turnId ? { turnId: item.turnId } : {}),
        resolvedAt: Date.now(),
        source: 'approval',
      }
      this.recordResolved(key, resolved)
      const done: InteractionDecisionOutcome = {
        ...outcome,
        pending: false,
        resolvedAt: resolved.resolvedAt,
      }
      this.interactionDecisions.set(inflightKey, done)
      // 提交成功：广播已处理事件给所有观察者（同步收起，不重发决策），并广播该会话最新待处理全量（已移除该项）
      this.emitResolved(storyId, sessionId, resolved)
      this.emitInteractions(storyId, sessionId, this.pendingInteractionsBySession.get(key) ?? [])
      return { ...done }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'resolve interaction failed'
      // 上游调用失败：恢复为待处理（允许重试），不谎报已处理
      const current = this.pendingInteractionsBySession.get(key) ?? []
      if (!current.some((candidate) => candidate.interruptionId === item.interruptionId)) {
        current.push(item)
        this.pendingInteractionsBySession.set(key, current)
      }
      this.interactionDecisions.delete(inflightKey)
      this.emitInteractions(storyId, sessionId, current)
      throw new InteractionDecisionError('INTERACTION_UPSTREAM_ERROR', message, 502)
    }
  }

  /**
   * 查找某会话最近一次已处理交互记录。
   * @param key 会话键
   * @param interruptionId 交互 ID
   * @returns 已处理记录；未找到返回 undefined
   */
  private findResolvedInteraction(
    key: string,
    interruptionId: string,
  ): ResolvedInteraction | undefined {
    const list = this.resolvedBySession.get(key) ?? []
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index]!.interruptionId === interruptionId) return list[index]
    }
    return undefined
  }

  /**
   * 从会话待处理列表移除某项（不广播；调用方决定是否广播 / 收起）。
   * @param key 会话键
   * @param interruptionId 交互 ID
   * @returns 被移除的待处理项；不存在返回 undefined
   */
  private removePendingItem(key: string, interruptionId: string): PendingInteraction | undefined {
    const list = this.pendingInteractionsBySession.get(key)
    if (!list) return undefined
    const index = list.findIndex((candidate) => candidate.interruptionId === interruptionId)
    if (index < 0) return undefined
    const [removed] = list.splice(index, 1)
    if (list.length) this.pendingInteractionsBySession.set(key, list)
    else this.pendingInteractionsBySession.delete(key)
    return removed
  }

  /**
   * 记录一条已处理交互并保留最近记录（供幂等与轮次校验）；不向外部广播。
   * @param key 会话键
   * @param resolved 已处理记录
   */
  private recordResolved(key: string, resolved: ResolvedInteraction): void {
    const list = this.resolvedBySession.get(key) ?? []
    list.push(resolved)
    if (list.length > SNAPSHOT_LIMIT) list.splice(0, list.length - SNAPSHOT_LIMIT)
    this.resolvedBySession.set(key, list)
  }

  /**
   * 广播单条已处理交互（interaction.resolved）：多窗口收到后立即收起对应审批卡片。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param resolved 已处理记录
   */
  private emitResolved(storyId: string, sessionId: string, resolved: ResolvedInteraction): void {
    const turnId = this.getSessionSlot(storyId, sessionId)?.active?.turnId ?? ''
    this.emit('interaction.resolved', storyId, sessionId, turnId, {
      interactionId: resolved.interruptionId,
      toolCallId: resolved.toolCallId,
      decision: resolved.decision,
      ...(resolved.turnId ? { turnId: resolved.turnId } : {}),
    })
  }

  /**
   * 广播会话当前待处理交互全量列表（turn.interaction）：空数组表示已全部收起 / 失效。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param items 当前待处理项
   */
  private emitInteractions(storyId: string, sessionId: string, items: PendingInteraction[]): void {
    const turnId = this.getSessionSlot(storyId, sessionId)?.active?.turnId ?? ''
    this.emit('turn.interaction', storyId, sessionId, turnId, {
      pendingInteractions: this.clonePending(items),
    })
  }

  /**
   * 广播某轮次所属会话当前的待处理交互全量列表（空数组表示已全部收起 / 失效）。
   * @param turn 轮次
   */
  private emitInteractionsForTurn(turn: ManagedTurn): void {
    const { storyId, sessionId } = turn.key
    const items = this.pendingInteractionsBySession.get(consoleSessionKey(storyId, sessionId)) ?? []
    this.emit('turn.interaction', storyId, sessionId, turn.turnId, {
      pendingInteractions: this.clonePending(items),
    })
  }

  /**
   * 生成待处理交互的只读副本（options 数组不共享引用）。
   * @param items 待处理项
   * @returns 副本数组
   */
  private clonePending(items: PendingInteraction[]): PendingInteraction[] {
    return items.map((item) => ({
      ...item,
      ...(item.options ? { options: [...item.options] } : {}),
    }))
  }

  /**
   * 按 session_end 的明确终态收敛轮次：合法 stopReason（end_turn / cancelled / refusal）或非空 errorMessage 才收敛；
   * 缺失或不认识的 stopReason 不猜测成功（返回 false，由调用方按场景保持待确认）。
   * 结果待确认轮次可经此幂等升级一次；其它已落定终态由 `finishTurn` 守卫拒绝改写。
   * @param turn 轮次
   * @param update session_end 更新体
   * @param source 终态来源
   * @returns 已按明确终态收敛返回 true
   */
  private applySessionEndTerminal(
    turn: ManagedTurn,
    update: Record<string, unknown>,
    source: TurnTerminalSource,
  ): boolean {
    const reason = update.stopReason
    if (isExplicitStopReason(reason)) {
      this.applyStopReason(turn, reason, update, source)
      return true
    }
    if (typeof update.errorMessage === 'string' && update.errorMessage) {
      this.finishTurn(
        turn,
        { state: 'error', stopReason: 'error', errorMessage: update.errorMessage },
        source,
      )
      return true
    }
    return false
  }

  /**
   * 把回放里的 session_end 按明确终态收敛（终态来源记为回放校准）。
   * @param turn 轮次
   * @param update session_end 更新体
   * @returns 本次是否收敛了明确终态
   */
  private applySessionEndFromReplay(turn: ManagedTurn, update: Record<string, unknown>): boolean {
    return this.applySessionEndTerminal(turn, update, 'replay')
  }

  /**
   * 处理一条有归属的 session/update 对应的待处理交互新增（审批 `interruption_request` 或携带
   * `codebuddy.ai/interruptionRequest` 扩展的用户提问）：
   * - 记录所属轮次（提交决策时校验轮次匹配）与原始载荷（用户提问的 toolInput）；
   * - 同一待处理项再次到达不重复登记。
   * @param turn 轮次
   * @param update 归一化后的 SessionUpdate 体
   * @returns 是否新增了待处理交互（需要广播）
   */
  private syncInteractionsFromUpdate(turn: ManagedTurn, update: Record<string, unknown>): boolean {
    const { storyId, sessionId } = turn.key
    const key = consoleSessionKey(storyId, sessionId)
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    const meta = isRecord(update._meta) ? update._meta : undefined
    if (kind === 'interruption_request') {
      const interruptionId = typeof update.interruptionId === 'string' ? update.interruptionId : ''
      if (!interruptionId) return false
      const list = this.pendingInteractionsBySession.get(key) ?? []
      const existing = list.find((item) => item.interruptionId === interruptionId)
      if (existing) {
        // 同一待处理项再次到达：补齐轮次与最新载荷，不重复登记
        if (!existing.turnId) existing.turnId = turn.turnId
        return false
      }
      list.push({
        kind: 'permission',
        interruptionId,
        ...(typeof update.toolCallId === 'string' && update.toolCallId
          ? { toolCallId: update.toolCallId }
          : {}),
        ...(typeof update.toolName === 'string' && update.toolName
          ? { toolName: update.toolName }
          : {}),
        ...(typeof update.reason === 'string' && update.reason ? { reason: update.reason } : {}),
        ...(Array.isArray(update.options)
          ? {
              options: update.options.filter((item): item is string => typeof item === 'string'),
            }
          : {}),
        ...(update.toolInput !== undefined ? { toolInput: update.toolInput } : {}),
        turnId: turn.turnId,
        receivedAt: Date.now(),
      })
      this.pendingInteractionsBySession.set(key, list)
      return true
    }
    if (
      meta &&
      meta['codebuddy.ai/interruptionRequest'] !== undefined &&
      meta['codebuddy.ai/interruptionRequest'] !== null
    ) {
      const broadcast = meta['codebuddy.ai/interruptionRequest']
      const toolCallId: string | undefined =
        typeof meta['codebuddy.ai/toolCallId'] === 'string' && meta['codebuddy.ai/toolCallId']
          ? meta['codebuddy.ai/toolCallId']
          : undefined
      const toolName =
        typeof meta['codebuddy.ai/toolName'] === 'string'
          ? meta['codebuddy.ai/toolName']
          : undefined
      const reason =
        isRecord(broadcast) && typeof broadcast.reason === 'string' ? broadcast.reason : undefined
      const options =
        isRecord(broadcast) && Array.isArray(broadcast.options)
          ? broadcast.options.filter((item): item is string => typeof item === 'string')
          : undefined
      const broadcastId = isRecord(broadcast)
        ? typeof broadcast.interruptionId === 'string'
          ? broadcast.interruptionId
          : typeof broadcast.id === 'string'
            ? broadcast.id
            : undefined
        : undefined
      const interruptionId = broadcastId ?? toolCallId ?? `${kind}:${turn.turnId}:user`
      const list = this.pendingInteractionsBySession.get(key) ?? []
      const existing = list.find((item) => item.interruptionId === interruptionId)
      if (existing) return false
      list.push({
        kind: 'user',
        interruptionId,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(reason ? { reason } : {}),
        ...(options && options.length ? { options } : {}),
        ...(isRecord(broadcast) ? { toolInput: broadcast } : {}),
        turnId: turn.turnId,
        receivedAt: Date.now(),
      })
      this.pendingInteractionsBySession.set(key, list)
      return true
    }
    return false
  }

  /**
   * 上游确认交互已解决（permissionResolved）或轮次终态：移除匹配的待处理项并记录已处理。
   * @param key 会话键
   * @param match.toolCallId 关联工具调用 ID（为空表示匹配全部）
   * @param match.decision 上游携带的决策
   * @param match.origin 来源
   * @returns 有项被收起返回 true
   */
  private resolveMatchingPending(
    key: string,
    match: { toolCallId: string; decision?: string; origin: 'upstream' | 'turn' },
  ): boolean {
    const list = this.pendingInteractionsBySession.get(key)
    if (!list?.length) return false
    const removed = list.filter((item) =>
      match.toolCallId ? item.toolCallId === match.toolCallId : true,
    )
    if (!removed.length) return false
    const remaining = list.filter((item) => !removed.includes(item))
    if (remaining.length) this.pendingInteractionsBySession.set(key, remaining)
    else this.pendingInteractionsBySession.delete(key)
    for (const item of removed) {
      const resolved: ResolvedInteraction = {
        kind: item.kind,
        interruptionId: item.interruptionId,
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        ...(item.toolName ? { toolName: item.toolName } : {}),
        ...(match.decision ? { decision: match.decision } : {}),
        ...(item.turnId ? { turnId: item.turnId } : {}),
        resolvedAt: Date.now(),
        source: match.origin,
      }
      this.recordResolved(key, resolved)
      const parsedKey = parseConsoleSessionKey(key)
      if (parsedKey) {
        const { storyId, sessionId } = parsedKey
        const turnId = this.sessionSlots.get(key)?.active?.turnId ?? ''
        this.emit('interaction.resolved', storyId, sessionId, turnId, {
          interactionId: resolved.interruptionId,
          toolCallId: resolved.toolCallId,
          decision: resolved.decision,
          ...(resolved.turnId ? { turnId: resolved.turnId } : {}),
        })
      }
    }
    return true
  }

  /**
   * 读取某会话的当前执行状态快照（不唤醒已停止实例，不发起上游请求）。
   * 若当前 / 退役轮次仍为「结果待确认」，顺带在后台触发一次幂等校准（同一会话 / 轮次合并，
   * 可重复校准；已收敛为明确终态后不再访问上游），校准结果通过事件流广播。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 会话执行状态；未跟踪返回 tracked=false 且不含猜测值
   */
  getSessionStatus(storyId: string, sessionId: string): SessionExecutionStatus {
    const key = consoleSessionKey(storyId, sessionId)
    const sessionEvents = this.recentEventsBySession.get(key)
    const lastEventSequence = sessionEvents?.[sessionEvents.length - 1]?.sessionSequence
    const active = this.sessionSlots.get(key)?.active
    const gap = this.gapsBySession.get(key)
    const cancel = active ? this.cancelStates.get(active.turnId) : undefined
    this.triggerCalibrationIfUnconfirmed(storyId, sessionId)
    return {
      storyId,
      sessionId,
      tracked: Boolean(active),
      ...(active ? { turn: { ...active.execution } } : {}),
      ...(cancel ? { cancel: cloneCancelOutcome(cancel) } : {}),
      pendingInteractions: this.clonePending(this.pendingInteractionsBySession.get(key) ?? []),
      ...(lastEventSequence !== undefined ? { lastEventSequence } : {}),
      ...(gap ? { gapNotice: gap } : {}),
    }
  }

  /**
   * 返回所有仍被跟踪的会话状态，供会话列表标记（执行中 / 待审批 / 等待回答）。
   * @returns 已跟踪会话的状态数组
   */
  listTrackedSessions(): SessionExecutionStatus[] {
    return [...this.sessionSlots.values()]
      .filter((slot): slot is TurnSlot & { active: ManagedTurn } => Boolean(slot.active))
      .map((slot) => this.getSessionStatus(slot.active.key.storyId, slot.active.key.sessionId))
  }

  /**
   * 将一条 session/update 应用到轮次的执行状态，并在变化时广播 turn.status / turn.finished。
   * @param turn 轮次
   * @param update 归一化后的 SessionUpdate 体
   */
  private applyUpdateToExecution(
    turn: ManagedTurn,
    update: Record<string, unknown>,
    source: TurnTerminalSource = 'post',
  ): void {
    if (!this.isTurnLive(turn)) return
    const now = Date.now()
    // 已落定轮次：迟到事件不改写终态、不重广播动画状态。
    // 唯一例外：结果待确认（缺终态）的轮次补到了明确 session_end 终态，允许幂等升级一次。
    if (turn.settled) {
      if (turn.execution.state === 'unconfirmed' && update.sessionUpdate === 'session_end') {
        if (this.applySessionEndTerminal(turn, update, source)) return
      }
      turn.execution.lastEventAt = now
      return
    }
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    const { storyId, sessionId } = turn.key

    if (kind === 'session_end') {
      turn.execution.lastEventAt = now
      if (this.applySessionEndTerminal(turn, update, source)) return
      // stopReason 缺失或未知：不猜测成功，保持结果待确认。
      this.finishTurn(turn, { state: 'unconfirmed', stopReason: 'missing_stop_reason' }, source)
      return
    }

    if (kind === 'session_info_update' && isRecord(update._meta)) {
      const meta = update._meta
      if (meta['codebuddy.ai/permissionResolved'] === true) {
        const toolCallId =
          typeof meta['codebuddy.ai/toolCallId'] === 'string' ? meta['codebuddy.ai/toolCallId'] : ''
        // 上游确认权限已解决：收起匹配的待处理项并广播全量（内部负责 emitInteractions）
        this.resolveInteractions(storyId, sessionId, toolCallId, {
          origin: 'upstream',
          decision:
            typeof meta['codebuddy.ai/decision'] === 'string'
              ? meta['codebuddy.ai/decision']
              : undefined,
        })
        // 权限解决后即便阶段事件未更新，也不再显示等待审批/等待回答状态。
        if (
          turn.execution.state === 'waiting_permission' ||
          turn.execution.state === 'waiting_answer'
        ) {
          this.updateExecution(turn, { state: 'running', lastEventAt: now })
          this.broadcastStatus(turn)
        }
      }
      // 广播携带 interruptionRequest 的用户提问（与 interruption_request 审批共用待处理交互存储）
      if (this.syncInteractionsFromUpdate(turn, update)) {
        this.emitInteractionsForTurn(turn)
      }
      const phaseInfo = meta['codebuddy.ai/agentPhase']
      if (isRecord(phaseInfo) && isAgentPhase(phaseInfo.phase)) {
        const phase = phaseInfo.phase
        // 工具名/工具调用只属于 tool_executing 与等待权限确认；其它阶段不沿用旧工具，避免误报。
        const keepsTool = phase === 'tool_executing' || phase === 'waiting_for_permission'
        const toolName = keepsTool
          ? typeof phaseInfo.toolName === 'string' && phaseInfo.toolName
            ? phaseInfo.toolName
            : phase === 'tool_executing'
              ? turn.execution.toolName
              : undefined
          : undefined
        const toolCallId = keepsTool
          ? typeof phaseInfo.toolCallId === 'string' && phaseInfo.toolCallId
            ? phaseInfo.toolCallId
            : phase === 'tool_executing'
              ? turn.execution.toolCallId
              : undefined
          : undefined
        const startedAt =
          typeof phaseInfo.startedAt === 'number' && Number.isFinite(phaseInfo.startedAt)
            ? phaseInfo.startedAt
            : now
        const patch: Partial<TurnExecutionSnapshot> = {
          phase,
          lastEventAt: now,
          phaseStartedAt: startedAt,
          toolName,
          toolCallId,
        }
        if (phase === 'waiting_for_permission') patch.state = 'waiting_permission'
        else if (phase === 'waiting_for_user') patch.state = 'waiting_answer'
        else patch.state = 'running'
        this.updateExecution(turn, patch)
        this.broadcastStatus(turn)
        return
      }
    }

    if (kind === 'tool_call') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
      const toolName =
        typeof update.toolName === 'string' && update.toolName
          ? update.toolName
          : typeof update.title === 'string' && update.title
            ? update.title
            : undefined
      const startedAt =
        typeof update.startedAt === 'number' && Number.isFinite(update.startedAt)
          ? update.startedAt
          : now
      this.updateExecution(turn, {
        phase: 'tool_executing',
        state: 'running',
        ...(toolName ? { toolName } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        phaseStartedAt: startedAt,
        lastEventAt: now,
      })
      this.broadcastStatus(turn)
      return
    }

    if (kind === 'interruption_request') {
      if (this.syncInteractionsFromUpdate(turn, update)) {
        this.emitInteractionsForTurn(turn)
      }
      this.updateExecution(turn, {
        state: 'waiting_permission',
        phase: 'waiting_for_permission',
        lastEventAt: now,
        ...(typeof update.toolName === 'string' && update.toolName
          ? { toolName: update.toolName }
          : {}),
        ...(typeof update.toolCallId === 'string' && update.toolCallId
          ? { toolCallId: update.toolCallId }
          : {}),
      })
      this.broadcastStatus(turn)
      return
    }

    // 其它更新：只刷新最后事件时间；阶段与状态由阶段事件决定，不凭空猜测。
    turn.execution.lastEventAt = now
  }

  /**
   * 会话设置类更新的实时广播入口（由路由层在确认设置类更新归属后调用）：
   * `model_update` / `mode_update` / `current_mode_update` / `config_option_update` /
   * `available_commands_update` 不依赖活动轮次，也不进入对话正文；按归属（需求 + 会话）广播为
   * `session.update` 事件，供页面设置区实时同步。未登记的会话不写入。
   * @param source 来源方向
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param update 归一化后的 SessionUpdate
   * @returns 已广播返回 true；不属于设置类更新或归属缺省返回 false
   */
  broadcastSettingUpdate(
    source: 'post' | 'get',
    storyId: string | undefined,
    sessionId: string,
    update: Record<string, unknown>,
  ): boolean {
    if (!storyId || !sessionId) return false
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (!SETTING_UPDATE_KINDS.has(kind)) return false
    this.emit('session.update', storyId, sessionId, '', {
      update,
      source,
      appended: true,
    })
    return true
  }

  /**
   * 上游确认权限已解决或轮次终态时收起匹配的待处理交互并广播全量（不访问上游）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param toolCallId 关联工具调用 ID（为空表示全部）
   * @param options.origin 来源：上游 permissionResolved 或轮次终态失效
   * @param options.decision 上游携带的决策
   * @returns 有项被收起返回 true
   */
  private resolveInteractions(
    storyId: string,
    sessionId: string,
    toolCallId: string,
    options: { origin: 'upstream' | 'turn'; decision?: string },
  ): boolean {
    const key = consoleSessionKey(storyId, sessionId)
    const changed = this.resolveMatchingPending(key, {
      toolCallId,
      decision: options.decision,
      origin: options.origin,
    })
    if (changed) {
      const remaining = this.pendingInteractionsBySession.get(key) ?? []
      this.emitInteractions(storyId, sessionId, remaining)
    }
    return changed
  }

  /**
   * 更新轮次执行快照字段（字段名受限为快照键，undefined 表示清除该字段）。
   * @param turn 轮次
   * @param patch 需覆盖的字段
   */
  private updateExecution(turn: ManagedTurn, patch: ExecutionPatch): void {
    turn.execution = applyExecutionPatch(turn.execution, patch)
  }

  /**
   * 广播当前执行状态（phase / toolName / phaseStartedAt 等）。
   * @param turn 轮次
   */
  private broadcastStatus(turn: ManagedTurn): void {
    const { storyId, sessionId } = turn.key
    const execution = { ...turn.execution }
    this.emit('turn.status', storyId, sessionId, turn.turnId, {
      status: execution.state,
      execution,
      ...(execution.phase ? { phase: execution.phase } : {}),
      ...(execution.toolName ? { toolName: execution.toolName } : {}),
      ...(execution.phaseStartedAt !== undefined
        ? { phaseStartedAt: execution.phaseStartedAt }
        : {}),
    })
  }

  /**
   * 落定终态并广播 turn.finished；终态后清除待处理交互。
   * - 同一轮次只归并一次：已落定的明确终态不会被迟到事件改写；
   * - 唯一例外：结果待确认（缺终态）的轮次收到明确终态（completed / cancelled / refusal / error）时
   *   幂等升级一次，其它已落定终态不再广播；失效轮次（已清理 / 实例停止 / 服务关闭）不再写入或广播；
   * - 结果待确认的 stopReason 保留 POST 结束原因（如 eof），供缺口提示区分。
   * @param turn 轮次
   * @param terminal 终态字段
   * @param terminalSource 终态来源
   */
  private finishTurn(
    turn: ManagedTurn,
    terminal: Pick<TurnExecutionSnapshot, 'state' | 'stopReason' | 'errorMessage'>,
    terminalSource: TurnTerminalSource = 'post',
  ): void {
    if (!this.isTurnLive(turn)) return
    if (turn.settled) {
      // 结果待确认（缺终态）补齐了明确终态：允许升级一次；其它已落定终态不再改写
      const wasUnconfirmed = turn.execution.state === 'unconfirmed'
      if (!wasUnconfirmed || !isExplicitTerminalState(terminal.state)) return
    }
    const now = Date.now()
    turn.settled = true
    // 轮次落定：会话的消息数/更新时间等列表字段随之变化，通知调用方失效会话列表缓存
    this.notifySessionMutated(turn)
    // 轮次已落定：唤醒等待它收敛的新消息受理流程（取消确认后的短暂等待）。
    this.resolveSettleWaiters(turn.turnId, true)
    const next: TurnExecutionSnapshot = {
      ...turn.execution,
      state: terminal.state,
      lastEventAt: turn.execution.lastEventAt ?? now,
      finishedAt: now,
      ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}),
      ...(terminal.errorMessage ? { errorMessage: terminal.errorMessage } : {}),
    }
    if (
      terminal.state === 'completed' ||
      terminal.state === 'cancelled' ||
      terminal.state === 'refusal'
    ) {
      // 终态后不再展示工具动画，但保留最后已知阶段与工具名便于排查。
      delete next.toolCallId
    } else if (terminal.state === 'unconfirmed') {
      // 结果待确认：保留最后已知阶段、工具与时间，不置成功。
    }
    turn.execution = next
    const { storyId, sessionId } = turn.key
    // 终态来源脱敏日志：记录终态由哪个来源收敛（post/get/replay/shutdown），不含正文
    this.logTerminal(turn, terminalSource)
    // 轮次终态：剩余的待处理交互全部失效并记录（不再恢复）；向观察者广播已收起
    this.resolveInteractions(storyId, sessionId, '', { origin: 'turn' })
    // 迟到结果可更新远端事实（终态）；取消请求曾未确认时，终态不代表远端确认了取消，
    // 取消观察记录保留供前端展示「远端未确认 / 迟到结果」并保持本地中断标记不被改写。
    this.emit('turn.finished', storyId, sessionId, turn.turnId, {
      status: terminal.state,
      execution: { ...next },
      ...(next.phase ? { phase: next.phase } : {}),
      ...(next.toolName ? { toolName: next.toolName } : {}),
      ...(next.stopReason ? { stopReason: next.stopReason } : {}),
      ...(next.errorMessage ? { message: next.errorMessage } : {}),
    })
  }

  /**
   * 通知调用方该轮次所属会话已发生变更（受理新轮次 / 轮次落定）；未注入回调时为 no-op。
   * 回调异常不中断轮次主流程。
   * @param turn 发生变更的托管轮次
   * @returns 无返回值
   */
  private notifySessionMutated(turn: ManagedTurn): void {
    const { storyId, sessionId } = turn.key
    try {
      this.deps.onSessionMutated?.({ storyId, sessionId })
    } catch {
      // 缓存失效回调异常不影响轮次受理/落定
    }
  }

  /**
   * 从 JSON-RPC session/update 消息中提取 update 体。
   * @param message JSON-RPC 消息
   * @returns update 对象；非 session/update 返回 undefined
   */
  private parseUpdate(message: Record<string, unknown>): Record<string, unknown> | undefined {
    if (message.method !== 'session/update') return undefined
    const params = isRecord(message.params) ? message.params : undefined
    return params && isRecord(params.update) ? params.update : undefined
  }

  /**
   * 分配序号并广播事件。
   * @param type 事件类型
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 轮次 ID
   * @param payload 附加字段
   */
  private emit(
    type: ConsoleEventType,
    storyId: string,
    sessionId: string,
    turnId: string,
    payload: Record<string, unknown>,
  ): void {
    this.sequence += 1
    const sessionKey = consoleSessionKey(storyId, sessionId)
    const sessionSequence = (this.sessionSequences.get(sessionKey) ?? 0) + 1
    this.sessionSequences.set(sessionKey, sessionSequence)
    const event: ConsoleEvent = {
      type,
      sequence: this.sequence,
      generation: this.getStreamGeneration(),
      sessionSequence,
      storyId,
      sessionId,
      turnId,
      ...payload,
    }
    // 事件带发出时间：增量缓存按保留时间淘汰时据此判断过期
    event.emittedAt = Date.now()
    const size = eventByteSize(event)
    const recent = this.recentEventsBySession.get(sessionKey) ?? []
    recent.push(event)
    if (recent.length > SNAPSHOT_LIMIT) recent.shift()
    this.recentEventsBySession.set(sessionKey, recent)
    this.recentEvents.push(event)
    this.traceBytes += size
    // 增量缓存设限：条数 / 字节 / 保留时间任一超限即淘汰最旧事件并记录脱敏日志；
    // 被淘汰的事件不再可恢复，旧游标将在订阅时得到 resync.required（要求重新同步）
    this.pruneTraceByRetention()
    let trimmed = 0
    if (this.recentEvents.length > this.traceLimits.maxEvents) {
      trimmed += this.recentEvents.length - this.traceLimits.maxEvents
      this.recentEvents.splice(0, trimmed)
      this.logOverflow({
        storyId,
        reason: 'count_limit',
        retainedCount: this.recentEvents.length,
        retainedBytes: this.traceBytes,
        droppedCount: trimmed,
      })
    }
    let byteTrimmed = 0
    while (this.traceBytes > this.traceLimits.maxBytes && this.recentEvents.length > 1) {
      // 至少保留最新一条（单条超大事件仍对实时订阅者可见，但不作为可恢复历史无限保留）
      const oldest = this.recentEvents.shift()!
      this.traceBytes = Math.max(0, this.traceBytes - eventByteSize(oldest))
      byteTrimmed += 1
    }
    if (byteTrimmed > 0) {
      this.logOverflow({
        storyId,
        reason: 'byte_limit',
        retainedCount: this.recentEvents.length,
        retainedBytes: this.traceBytes,
        droppedCount: byteTrimmed,
      })
    }
    if (trimmed > 0 || byteTrimmed > 0) {
      // 按会话的最近事件与全局缓冲保持同步裁剪
      const oldest = this.recentEvents[0]?.sequence ?? this.sequence + 1
      for (const events of this.recentEventsBySession.values()) {
        while (events.length > 0 && events[0]!.sequence < oldest) events.shift()
      }
    }
    // 投递：每个订阅者独立隔离，单个慢订阅者不阻塞生产循环与其他订阅者
    for (const subscriber of [...this.listeners]) {
      if (subscriber.closed) continue
      if (storyId) subscriber.stories.add(storyId)
      this.deliverToSubscriber(subscriber, event)
    }
  }
}
