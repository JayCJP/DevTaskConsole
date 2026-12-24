/**
 * ACP 轮次管理器的协议与领域类型/常量。
 * 只放跨模块共享的公开形状与纯字面量定义；不引入任何运行时依赖，供入口文件 re-export 保持导出兼容。
 */

import type { AcpSessionMetadataSnapshot } from '@devtask/shared'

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
  /** 操作后当前实例的激活会话 ID */
  activeSessionId?: string
}

/** 设置操作的目标范围：需求 + 会话 + 操作类型（+ 可选配置项 ID），替代散落的对象字面量参数 */
export interface ManagedSettingScope {
  action: ManagedSettingAction
  storyId: string
  sessionId: string
  configId?: string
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
  /** 用户提问提交的答案映射（存在时透传，便于多窗口同步回显） */
  answers?: Record<string, unknown>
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
  /** 用户提问提交的答案映射（存在时透传） */
  answers?: Record<string, unknown>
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
  /** 终态收敛来源（post / get / replay / replay_idle_snapshot / shutdown） */
  terminalSource?: TurnTerminalSource
  /** 错误说明（明确执行错误） */
  errorMessage?: string
  /** 运行时辅助标记（不参与终态判定） */
  live?: boolean
  writerOccupied?: boolean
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
  /** 当前实例的唯一激活会话 ID */
  activeSessionId?: string
  /** 当前实例的忙锁占用方（主会话轮次或定时巡检在途时返回） */
  instanceBusy?: InstanceBusyOwner
  /** 服务端缓存的实例级能力元数据与该会话最近已知选型 */
  metadata?: AcpSessionMetadataSnapshot
}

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

/** 终态来源：POST 主来源 / GET 通知 / 回放校准 / 回放空闲快照校准 / 服务收敛 */
export type TurnTerminalSource = 'post' | 'get' | 'replay' | 'replay_idle_snapshot' | 'shutdown'

/** 订阅者溢出 / 慢连接诊断观察回调（路由层用于记录日志与关闭/重同步） */
export interface ConsoleSubscriberObserver {
  onOverflow?: (info: { droppedCount: number; reason: AcpCacheOverflowReason }) => void
  onSlow?: (info: { reason: string }) => void
  onClosed?: (info: { reason: string }) => void
}

/** 托管发送被拒绝的原因码：路由层据此返回可区分的 `error.code`（均为 409 冲突） */
export type PromptConflictCode =
  'PROMPT_CONTENT_CONFLICT' | 'PROMPT_TURN_OVERLAP' | 'PROMPT_INSTANCE_STOPPED' | 'STORY_TURN_BUSY'

/** 实例当前占用忙锁的归属描述（主会话轮次或定时巡检操作） */
export type InstanceBusyOwner =
  | {
      kind: 'turn'
      storyId: string
      sessionId: string
      turnId: string
      startedAt: number
    }
  | {
      kind: 'cron'
      storyId: string
      sessionId: string
      taskId?: string
      operation?: 'create' | 'prime' | 'dispatch' | 'rebuild'
      startedAt: number
    }

/** 轮次受理时回放缓存的基线指纹，用于空闲快照校准时隔离同文历史轮次 */
export interface ReplayBaseline {
  length?: number
  tailKey?: string
  priorUserMessageIds?: ReadonlySet<string>
}

/** 409 忙锁冲突附带的占用方元信息（透传给 HTTP 响应与前端提示） */
export interface BusyConflictDetails {
  busyKind: 'turn' | 'cron'
  busySessionId?: string
  busyTurnId?: string
  busyTaskId?: string
}

/** 显式激活会话结果 */
export interface SessionActivationResult {
  ok: true
  storyId: string
  sessionId: string
  activeSessionId: string
  resumed: boolean
  result?: Record<string, unknown>
  metadata?: AcpSessionMetadataSnapshot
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

/** 页面级 SSE 首次快照保留的事件数（供晚订阅者了解已受理轮次与最新更新） */
export const SNAPSHOT_LIMIT = 200

/** 增量缓存默认上限：按条数 / 字节 / 保留时间（三者任一超限即淘汰并显式要求重新同步） */
export const ACP_TRACE_LIMITS = {
  maxEvents: SNAPSHOT_LIMIT,
  maxBytes: 8 * 1024 * 1024,
  retentionMs: 30 * 60 * 1000,
} as const

/**
 * 通知流（GET /acp）意外断开后的退避序列（毫秒）：1、2、4、8、16、30 秒，封顶 30 秒；稳定恢复后重置。
 * 与浏览器订阅（ticket 07）同口径，但两段连接各自独立计时。
 */
export const ACP_RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000, 30000]

/** 通知流在多少字节/时长后视为稳定（用于重置退避）：连续存活 10 秒即重置 */
export const NOTIFY_STABLE_MS = 10_000

/** 会话归属窗口保留时长（毫秒）：GET 缓冲区在窗口内可供 POST 结束后继续归并 */
export const TURN_RETENTION_MS = 60_000

/** 数据缺口示例（记录在事件与状态快照里） */
export const GAP_NOTIFY_LOST =
  '通知流中断期间可能有更新丢失，未收到的内容无法补齐；已保留最后已知阶段，不会自动重发提示词'
export const GAP_FINAL_UNKNOWN =
  '提示词流已意外结束但未收到明确终态，也无法从回放确认结果；不会自动重发提示词'
export const GAP_CALIBRATION_FAILED = '断线后的回放校准失败，结果仍待确认；不会自动重发提示词'

/** 同一会话允许暂存的待归并通知上限（避免长流程被过早丢弃或上游异常刷屏导致内存增长） */
export const MAX_NOTIFY_BUFFER = 2000

/** 上游 session_end 的 stopReason 枚举 */
export const STOP_REASONS = new Set(['end_turn', 'cancelled', 'refusal'])

/** 九个上游阶段枚举 */
export const AGENT_PHASES = new Set<TurnAgentPhase>([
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
export const SETTING_UPDATE_KINDS = new Set([
  'model_update',
  'mode_update',
  'current_mode_update',
  'config_option_update',
  'available_commands_update',
])

/** 服务关闭后等待宿主最终确定终态的最长时间（毫秒） */
export const HOST_FINISH_TIMEOUT_MS = 2_000

/** 取消已获上游确认后，新消息到达时等待旧轮次落定的最长毫秒数 */
export const CANCEL_SETTLE_WAIT_MS = 5_000

/** 回放空闲快照校准的安全宽限期（毫秒）：排除刚发出请求尚未落盘 JSONL 的窗口 */
export const DEFAULT_IDLE_CALIBRATION_GRACE_MS = 8_000

/** 上游已空闲且无任何助手输出时的明确异常终态提示 */
export const IDLE_NO_RESPONSE_MESSAGE = '上游已空闲且未返回响应，可手动重试发送'
