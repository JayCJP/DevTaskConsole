/**
 * `useStoryAgentSession` 的类型、常量与纯辅助函数。
 * 不含任何响应式状态或实例级可变状态，便于页面级 SSE 控制器与会话编排复用。
 */
import {
  consoleScopedKey,
  consoleSessionKey,
  parseConsoleSessionKey,
  type AcpSessionMetadataSnapshot,
  type CodeBuddyLiveSession,
} from '@devtask/shared'
import type {
  AcpChatMessage,
  AcpConversationState,
  AcpExecutionState,
  AcpInterruptionItem,
  AcpSessionSettings,
} from '../utils/acp-events'
import { isExecutionTerminal } from '../utils/acp-events'

/** Node 托管设置接口（POST /sessions/:id/settings）的返回体 */
export interface ManagedSettingReply {
  ok?: boolean
  action?: string
  message?: string
  error?: { code?: string; message?: string }
  modelId?: string
  modeId?: string
  configOptions?: unknown[]
  skippedSubItems?: string[]
  activeSessionId?: string
}

export interface AcpRpcResult {
  result?: unknown
  error?: { code?: number; message?: string }
}

/** 单个 tracked 会话的执行状态（来自控制台 SSE 的 turn.status / turn.finished 或状态接口） */
export interface TrackedSessionExecution {
  storyId: string
  sessionId: string
  turnId?: string
  /** 执行状态机：running / waiting_permission / waiting_answer / completed / cancelled / refusal / error / unconfirmed */
  state: AcpExecutionState
  /** 最后已知 agentPhase；未知时留空，不猜测 */
  phase?: string
  /** 当前执行工具（仅工具执行/等待审批等阶段有值） */
  toolName?: string
  /** 当前阶段开始时间（毫秒） */
  phaseStartedAt?: number
  /** 最后已知事件时间（毫秒） */
  lastEventAt?: number
  /** 终态或结果待确认时间（毫秒） */
  finishedAt?: number
  /** 终态收敛来源（如 replay_idle_snapshot） */
  terminalSource?: string
  /** 明确执行错误提示 */
  errorMessage?: string
}

/** 当前跟踪的轮次执行展示数据（当前会话视图消费） */
export interface TurnExecutionView {
  active: boolean
  state?: AcpExecutionState
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  lastEventAt?: number
  finishedAt?: number
  /** 终态收敛来源 */
  terminalSource?: string
  /** 明确执行错误提示 */
  errorMessage?: string
  /** 阶段中文标签（未知阶段为 null） */
  phaseLabel: string | null
  /** 展示色调，未知阶段为空 */
  tone: 'neutral' | 'brand' | 'warning' | 'success' | null
}

/**
 * 页面级 SSE 连接状态（浏览器 ↔ 控制台这条边，不推断上游是否停止）：
 * - `idle`：尚未建立或已主动退订；
 * - `open`：实时连接正常；
 * - `reconnecting`：意外断开，按指数退避等待重连或正在重连（「正在恢复连接」）；
 * - `resyncing`：游标过期或代次变化，正在拉取权威历史合并已知尾部；
 * - `degraded`：无法补齐事件缺口，保留当前可见内容并明确提示。
 */
export type ConsoleConnectionState = 'idle' | 'open' | 'reconnecting' | 'resyncing' | 'degraded'

/** 服务端 `/api/v1/console/session-status` 的已跟踪会话条目 */
export interface ConsoleSessionsStatusPayload {
  storyId: string
  sessionId: string
  tracked?: boolean
  turn?: { state?: string; phase?: string; toolName?: string; phaseStartedAt?: number }
  pendingInteractions?: ConsolePendingInteraction[]
}

/** 服务端保存的待处理交互（审批 / 用户提问）条目 */
export interface ConsolePendingInteraction {
  kind?: string
  interruptionId?: string
  toolCallId?: string
  toolName?: string
  reason?: string
  options?: string[]
  toolInput?: unknown
  receivedAt?: number
}

/** Node 侧 `/status` 返回的实例忙锁占位信息 */
export interface SessionNodeInstanceBusy {
  kind?: 'turn' | 'cron'
  storyId?: string
  sessionId?: string
  taskId?: string
  turnId?: string
  startedAt?: number
}

/** Node 会话状态响应（含可选历史缓存事件与实例能力元数据） */
export interface SessionNodeStatusPayload {
  storyId?: string
  sessionId?: string
  tracked?: boolean
  activeSessionId?: string
  connection?: {
    connected?: boolean
    connectionId?: string
    activeSessionId?: string
    instanceGeneration?: number
  }
  instanceBusy?: SessionNodeInstanceBusy
  liveSession?: CodeBuddyLiveSession
  metadata?: AcpSessionMetadataSnapshot
  turn?: {
    turnId?: string
    state?: string
    phase?: string
    toolName?: string
    phaseStartedAt?: number
    lastEventAt?: number
    finishedAt?: number
    terminalSource?: string
    errorMessage?: string
  }
  /** 当前在途轮次的提示词原文（仅内存态，用于刷新/重开恢复用户消息；无在途轮次时省略） */
  prompt?: string
  pendingInteractions?: ConsolePendingInteraction[]
  history?: Array<Record<string, unknown>>
}

/** ACP JSON-RPC 错误对象：数值错误码用于恢复能力判断（-32601 方法不存在等） */
export interface AcpRpcError extends Error {
  code?: number
}

/**
 * 带数值错误码的 ACP/RPC 调用错误。
 * 用于需要按错误码分支的场景（如仅数值 `-32601` 才允许回退 `session/load`）；
 * 无错误码的控制台接口错误（HTTP 状态码 / 托管发送失败）同样以此类型抛出，`code` 缺省。
 */
export class AcpRpcCallError extends Error implements AcpRpcError {
  /** JSON-RPC 数值错误码（仅上游明确返回时存在；HTTP 层错误缺省） */
  code?: number
  /**
   * @param message 错误说明（可直接展示给用户）
   * @param code JSON-RPC 数值错误码（可选）
   */
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'AcpRpcCallError'
    if (code !== undefined) this.code = code
  }
}

/** 控制台 SSE 事件负载（按归属字段过滤） */
export interface ConsoleEventPayload {
  type?: string
  storyId?: string
  sessionId?: string
  turnId?: string
  update?: Record<string, unknown>
  status?: string
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  /** turn.cancel_requested 等事件附带的未确认原因 */
  message?: string
  /** turn.settings 事件携带的设置操作结果 */
  action?: string
  modelId?: string
  modeId?: string
  configId?: string
  configOptions?: unknown[]
  seq?: number
  /** interaction.resolved 等事件携带：已处理交互 ID / 审批决策枚举 / 关联工具调用 / 提交答案 */
  interactionId?: string
  toolCallId?: string
  decision?: string
  answers?: Record<string, unknown>
  /** turn.interaction 事件携带：Node 保存的该会话待处理交互全量（空数组表示已全部收起） */
  pendingInteractions?: ConsolePendingInteraction[]
  sequence?: number
  sessionSequence?: number
  generation?: number
  execution?: {
    turnId?: string
    state?: string
    phase?: string
    toolName?: string
    phaseStartedAt?: number
    lastEventAt?: number
    finishedAt?: number
    terminalSource?: string
    errorMessage?: string
  }
}

/** 取消观察条目：`requested` 已请求等待远端确认；`unconfirmed` 远端未确认（可重试） */
export interface CancelObservation {
  status: 'requested' | 'unconfirmed'
  message?: string
}

/** 服务端已跟踪的会话执行快照（`/api/v1/console/session-status` 条目） */
export interface ServerSessionStatusEntry {
  storyId: string
  sessionId: string
  turn?: { state?: string; phase?: string; toolName?: string }
  pendingInteractions?: Array<{ kind?: string }>
}

/** 会话列表执行标记：列表项展示的运行中 / 等待审批 / 等待回答 / 待确认 */
export interface SessionExecutionMark {
  kind: 'running' | 'permission' | 'answer' | 'unconfirmed'
  label: string
}

/** 页面级 SSE 退避间隔（毫秒）：1, 2, 4, 8, 16, 30 封顶 30 秒，稳定后重置 */
export const CONSOLE_SSE_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const
/** 连接稳定判定：连上后持续存活超过该时长才重置退避序号 */
export const CONSOLE_SSE_STABLE_MS = 10_000
/** 页面级 SSE 心跳超时看门狗阈值（毫秒）：超过该时长未收到任何字节/心跳则主动中止并重连 */
export const CONSOLE_SSE_HEARTBEAT_TIMEOUT_MS = 45_000
/** 活跃轮次静默期兜底对账阈值（毫秒）：超过该时长未收到轮次推进事件时只读校验一次状态 */
export const CONSOLE_SILENT_RECONCILE_MS = 25_000

/** 托管发送 409 的 error.code → 中文提示：按冲突原因给出可执行的下一步 */
export const PROMPT_CONFLICT_MESSAGES: Record<string, string> = {
  PROMPT_CONTENT_CONFLICT: '发送标识冲突：同一发送标识已用于不同内容，请重新发送',
  PROMPT_TURN_OVERLAP: '会话仍在执行上一轮次，请等待其结束后稍后再试',
  PROMPT_INSTANCE_STOPPED: '实例已停止，请先启动实例后再发送',
}

interface ConflictResponseErrorBody {
  code?: string
  message?: string
  busyKind?: 'turn' | 'cron'
  busySessionId?: string
  busyTaskId?: string
  busyTurnId?: string
  busyOwner?: {
    kind?: 'turn' | 'cron'
    sessionId?: string
    taskId?: string
    turnId?: string
  }
}

/**
 * 格式化 `STORY_TURN_BUSY` 冲突负载，展示占用方（主会话轮次或定时巡检任务与会话标识）。
 */
function formatStoryBusyMessage(error: ConflictResponseErrorBody): string {
  const kind = error.busyKind ?? error.busyOwner?.kind
  const sessionId = error.busySessionId ?? error.busyOwner?.sessionId
  const taskId = error.busyTaskId ?? error.busyOwner?.taskId
  const shortSession = sessionId ? sessionId.slice(0, 8) : ''
  if (kind === 'cron') {
    const taskPart = taskId ? `（${taskId}）` : ''
    const sessionPart = shortSession ? `（会话 ${shortSession}）` : ''
    return `定时巡检任务${taskPart}正在占用当前实例${sessionPart}，请等待其结束后再试`
  }
  if (kind === 'turn') {
    return `当前实例正忙：会话 ${shortSession || '其它会话'} 正在执行轮次，请等待其结束后再试`
  }
  return error.message || '当前实例正忙，请等待当前任务结束后再试'
}

/**
 * 解析托管发送 / 设置 / 激活 409 响应为面向用户的中文提示：优先按 `error.code` 给出明确原因与下一步，
 * `STORY_TURN_BUSY` 附带当前占用会话或定时巡检信息，未分类冲突回退到服务端 `error.message`。
 * @param response 409 响应
 * @param actionPrefix 未分类冲突前缀文案（默认「发送被拒绝」）
 * @returns 中文提示文案
 */
export async function describePromptConflict(
  response: Response,
  actionPrefix = '发送被拒绝',
): Promise<string> {
  try {
    const body = (await response.json()) as { error?: ConflictResponseErrorBody }
    const error = body.error
    const code = error?.code
    if (code === 'STORY_TURN_BUSY' && error) return formatStoryBusyMessage(error)
    if (code && PROMPT_CONFLICT_MESSAGES[code]) return PROMPT_CONFLICT_MESSAGES[code]!
    if (error?.message) return `${actionPrefix}：${error.message}`
    return `${actionPrefix}：请求与当前会话状态冲突，请稍后重试`
  } catch {
    return `${actionPrefix}：请求与当前会话状态冲突，请稍后重试`
  }
}

/**
 * 判断字符串是否为合法执行状态枚举。
 * @param value 待判定值
 * @returns 是合法执行状态返回 true
 */
export function isExecutionStateValue(value: unknown): value is AcpExecutionState {
  return (
    value === 'running' ||
    value === 'waiting_permission' ||
    value === 'waiting_answer' ||
    value === 'completed' ||
    value === 'cancelled' ||
    value === 'refusal' ||
    value === 'error' ||
    value === 'unconfirmed' ||
    value === 'locally_cancelled'
  )
}

/** 审批决策枚举：与既有 resolveInterruption 决策语义一致，不新增取值 */
export const INTERRUPTION_DECISIONS = ['allow', 'allowAll', 'deny', 'rejectAndExitPlan'] as const
/** 审批决策取值 */
export type InterruptionDecision = (typeof INTERRUPTION_DECISIONS)[number]

/**
 * 判断字符串是否为既有审批决策枚举。
 * @param value 待判定值
 * @returns 是合法决策枚举返回 true
 */
export function isInterruptionDecision(value: unknown): value is InterruptionDecision {
  return typeof value === 'string' && (INTERRUPTION_DECISIONS as readonly string[]).includes(value)
}

/**
 * 判断是否为明确远端终态（completed / cancelled / refusal / error；不含 locally_cancelled 与 unconfirmed）。
 * @param state 执行状态
 * @returns 明确远端终态返回 true
 */
export function isRemoteTerminalState(state: AcpExecutionState): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'refusal' || state === 'error'
}

/**
 * 把终态执行状态映射为助手消息收敛状态。
 * @param state 执行状态
 * @returns done / cancelled / error；非终态返回 null
 */
export function terminalMessageStatus(
  state: AcpExecutionState,
): 'done' | 'cancelled' | 'error' | null {
  if (state === 'completed') return 'done'
  if (state === 'cancelled') return 'cancelled'
  if (state === 'error' || state === 'refusal' || state === 'unconfirmed') return 'error'
  return null
}

/**
 * 轮次进入明确终态后统一收尾对话桶内仍处于 `streaming` 状态的助手消息与未完结工具调用。
 */
export function finalizeBucketStreamingMessages(
  bucket: AcpConversationState,
  state: AcpExecutionState,
  options: { errorMessage?: string; managedAssistantId?: string } = {},
): void {
  const targetStatus = terminalMessageStatus(state)
  if (!targetStatus) return
  const messages = bucket.messages
  const target =
    (options.managedAssistantId
      ? messages.find((m) => m.id === options.managedAssistantId)
      : undefined) ??
    [...messages].reverse().find((m) => m.role === 'assistant' && m.status === 'streaming')
  if (target && target.role === 'assistant' && target.status === 'streaming') {
    for (const tc of target.toolCalls) {
      if (tc.status === 'pending' || tc.status === 'in_progress' || tc.status === 'running') {
        tc.status = targetStatus === 'done' ? 'completed' : 'failed'
      }
    }
    if (state === 'completed') delete bucket.executionToolName
  }
  for (const msg of messages) {
    if (msg.role !== 'assistant' || msg.status !== 'streaming' || msg.kind === 'compact') {
      continue
    }
    msg.status = targetStatus
    if (state === 'unconfirmed') msg.errorMessage = '结果待确认'
    else if ((state === 'error' || state === 'refusal') && options.errorMessage) {
      msg.errorMessage = options.errorMessage
    }
  }
}

/**
 * 依据回放顶层空闲快照（`snapshot.busy === false`）与已出现的助手输出收敛未带 `session_end` 的轮次。
 * @returns 若发生收敛则返回 `finishedAt` 时间戳；否则返回 undefined
 */
export function applyIdleSnapshotCompletion(
  rebuilt: AcpConversationState,
  replaySnapshot: { busy?: boolean } | undefined,
): number | undefined {
  if (
    replaySnapshot?.busy !== false ||
    rebuilt.executionState ||
    !hasIdleSnapshotAssistantCompletion(rebuilt.messages)
  ) {
    return undefined
  }
  const finishedAt = Date.now()
  rebuilt.executionState = 'completed'
  rebuilt.executionFinishedAt = finishedAt
  return finishedAt
}

/**
 * 判断执行状态是否仍处于可取消的运行/等待态。
 * @param state 执行状态
 * @returns 运行中或等待交互返回 true
 */
export function isExecutionActive(state: AcpExecutionState | undefined): boolean {
  return state === 'running' || state === 'waiting_permission' || state === 'waiting_answer'
}

/**
 * 按 interruptionId（或 toolCallId）在会话可见消息中查找待处理审批项。
 * 审批卡片沿用消息内 `interruptions` 列表；恢复与同步收起都作用在同一列表。
 * @param state 会话状态
 * @param interruptionId 审批项 ID
 * @param toolCallId 关联工具调用 ID（可空）
 * @returns 命中的审批项；未找到返回 undefined
 */
export function findVisibleInterruption(
  state: AcpConversationState,
  interruptionId: string,
  toolCallId?: string,
): AcpInterruptionItem | undefined {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const msg = state.messages[index]!
    for (let itemIndex = msg.interruptions.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = msg.interruptions[itemIndex]!
      if (item.interruptionId === interruptionId) return item
      if (toolCallId && item.toolCallId === toolCallId) return item
    }
  }
  return undefined
}

/**
 * 轮次执行键：`storyId \0 sessionId`（与共享键、后端归属键同口径，见 `consoleSessionKey`）。
 * @param storyId 需求 ID
 * @param sessionId 会话 ID
 * @returns 组合键
 */
export function sessionExecKey(storyId: string, sessionId: string): string {
  return consoleSessionKey(storyId, sessionId)
}

/**
 * 拆分本模块使用的会话执行键（`sessionExecKey` / `consoleSessionKey` 的产物）。
 * @param key 组合键
 * @returns 需求 ID 与会话 ID；非法键返回 undefined
 */
export function parseSessionExecKey(
  key: string,
): { storyId: string; sessionId: string } | undefined {
  return parseConsoleSessionKey(key)
}

/**
 * 计算未确认托管发送的保留键：同一会话 + 同一内容（`storyId \0 sessionId \0 send \0 内容`）。
 * 同一会话同一内容只保留一个发送标识，供响应丢失或重新调用时复用。
 * @param sessionKey 会话执行键
 * @param prompt 发送内容（已规范化的提示词 JSON）
 * @returns 保留键
 */
export function managedSendKey(sessionKey: string, prompt: string): string {
  return consoleScopedKey(sessionKey, 'send', prompt)
}

/**
 * 判断错误是否为 ACP/RPC 的「方法不存在」数值错误码 `-32601`。
 * 只有数值错误码才允许回退 session/load；其他错误（含无错误码的 HTTP 错误）不得切换路径。
 * @param error 抛出的错误对象
 * @returns 是 -32601 返回 true
 */
export function isMethodNotFoundError(error: unknown): boolean {
  return error instanceof AcpRpcCallError && error.code === -32601
}

/**
 * 判断 resume / load 结果是否携带任何会话配置（模型 / 模式 / 配置项任一字段）。
 * @param result session/resume 或 session/load 的 result（未知类型按无配置处理）
 * @returns 携带任一配置字段返回 true
 */
export function hasAnySessionConfig(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    ('models' in result || 'modes' in result || 'configOptions' in result)
  )
}

/**
 * 判断会话设置对象是否已含任何可展示的配置（模型 / 模式 / 配置项任一非空）。
 * @param settings 会话设置
 * @returns 已含任一配置返回 true
 */
export function hasAnySessionConfigSettings(settings: AcpSessionSettings): boolean {
  return (
    settings.availableModels.length > 0 ||
    settings.availableModes.length > 0 ||
    settings.configOptions.length > 0
  )
}

/**
 * 判断某会话当前是否处于可被「缺终态」收敛的运行 / 等待态：已跟踪状态或对话桶仍在执行 / 等待，
 * 或仍有流式助手占位消息。已落定终态（含刚收到的 completed/cancelled）不受订阅断开影响。
 * @param tracked 已跟踪的执行状态
 * @param bucket 该会话的对话桶
 * @returns 需要进入结果待确认或可被 Node 状态校准返回 true
 */
export function isPendingTerminalExecution(
  tracked: TrackedSessionExecution | undefined,
  bucket: AcpConversationState | undefined,
): boolean {
  if (tracked && isExecutionTerminal(tracked.state)) return false
  if (bucket && isExecutionTerminal(bucket.executionState)) return false
  const trackedPending =
    tracked !== undefined &&
    (tracked.state === 'running' ||
      tracked.state === 'waiting_permission' ||
      tracked.state === 'waiting_answer')
  const conversationStreaming = Boolean(
    bucket?.messages.some((msg) => msg.role === 'assistant' && msg.status === 'streaming'),
  )
  return trackedPending || conversationStreaming
}

/**
 * 把紧跟在进行中助手占位之后的本轮用户消息挪到占位之前，保持「用户提问 → 助手回答」的对话顺序
 * （恢复时上游可能先推送正文、后回显用户消息）。只调整占位之后连续的用户消息，不动历史消息。
 * @param bucket 目标会话对话桶
 */
export function reorderInflightUserMessagesInConversation(bucket: AcpConversationState): void {
  const placeholderIndex = bucket.messages.findIndex((msg) => msg.id === bucket.managedAssistantId)
  if (placeholderIndex < 0) return
  // 占位之后若已出现其他助手消息（如 compact），不重排，避免打乱既有顺序
  const trailing = bucket.messages.slice(placeholderIndex + 1)
  if (trailing.length === 0 || trailing.some((msg) => msg.role !== 'user')) return
  bucket.messages.splice(placeholderIndex + 1, trailing.length)
  bucket.messages.splice(placeholderIndex, 0, ...trailing)
}

export function hasIdleSnapshotAssistantCompletion(messages: readonly AcpChatMessage[]): boolean {
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') {
      lastUserIndex = i
      break
    }
  }
  const tail = messages.slice(lastUserIndex + 1)
  return tail.some(
    (msg) =>
      msg.role === 'assistant' &&
      (msg.content.trim().length > 0 ||
        msg.toolCalls.some((tc) => tc.status === 'completed' || tc.status === 'failed')),
  )
}

/**
 * 合并权威回放重建结果与桶内仅本地可知的执行事实（执行状态 / 取消观察 / 托管落点等历史无法表达的信息）。
 * @param rebuilt `buildConversationFromReplay` 生成的对话桶（原地修改）
 * @param previous 重建前的对话桶
 * @param options.includeExecutionToolName 是否保留当前执行工具名
 * @param options.includeExecutionUsage 是否保留当前用量账本（账本单独异步回填时用）
 */
export function preserveLocalConversationFacts(
  rebuilt: AcpConversationState,
  previous: AcpConversationState,
  options: { includeExecutionToolName?: boolean; includeExecutionUsage?: boolean } = {},
): void {
  if (options.includeExecutionUsage && previous.usage) rebuilt.usage = previous.usage
  if (previous.executionState) rebuilt.executionState = previous.executionState
  if (previous.executionPhaseStartedAt !== undefined) {
    rebuilt.executionPhaseStartedAt = previous.executionPhaseStartedAt
  }
  if (options.includeExecutionToolName && previous.executionToolName) {
    rebuilt.executionToolName = previous.executionToolName
  }
  if (previous.executionFinishedAt !== undefined) {
    rebuilt.executionFinishedAt = previous.executionFinishedAt
  }
  if (previous.managedAssistantId) rebuilt.managedAssistantId = previous.managedAssistantId
  if (previous.cancelStatus) rebuilt.cancelStatus = previous.cancelStatus
  if (previous.cancelError) rebuilt.cancelError = previous.cancelError
  if (previous.locallyCancelledAt !== undefined) {
    rebuilt.locallyCancelledAt = previous.locallyCancelledAt
  }
  if (previous.remoteStopReason) rebuilt.remoteStopReason = previous.remoteStopReason
}

/**
 * 针对仍处于运行 / 等待态（或仍有流式占位）的会话，构造「结果待确认」的跟踪执行状态：
 * 保留最后已知阶段与时间，不置成功、不自动重发；已落定终态的会话返回 undefined（幂等）。
 * @param storyId 需求 ID
 * @param sessionId 会话 ID
 * @param tracked 已有的跟踪状态（可空）
 * @param bucket 该会话的对话桶（可空）
 * @param now 当前时间戳（毫秒）
 * @returns 新的跟踪执行状态；会话不需要进入待确认时返回 undefined
 */
export function buildUnconfirmedExecution(
  storyId: string,
  sessionId: string,
  tracked: TrackedSessionExecution | undefined,
  bucket: AcpConversationState | undefined,
  now: number,
): TrackedSessionExecution | undefined {
  if (!isPendingTerminalExecution(tracked, bucket)) return undefined
  return {
    ...(tracked ?? {
      storyId,
      sessionId,
      state: 'running' as AcpExecutionState,
      ...(bucket?.agentPhase ? { phase: bucket.agentPhase } : {}),
      ...(bucket?.executionToolName ? { toolName: bucket.executionToolName } : {}),
      ...(bucket?.executionPhaseStartedAt !== undefined
        ? { phaseStartedAt: bucket.executionPhaseStartedAt }
        : {}),
    }),
    state: 'unconfirmed',
    finishedAt: now,
    lastEventAt: tracked?.lastEventAt ?? now,
  }
}

/**
 * 将未知来源的答案对象归一化为非空 `Record<string, string>`（用于回显已提交的问答答复）。
 * 非普通对象或无有效键值时返回 `undefined`。
 * @param raw 原始答案对象
 * @returns 字符串键值映射或 undefined
 */
export function toStringAnswersRecord(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      if (value) result[key] = value
    } else if (value !== undefined && value !== null) {
      const text = String(value)
      if (text) result[key] = text
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/**
 * 判断交互或工具入参中是否包含非空 `questions` 数组。
 * @param input 工具入参
 * @returns 含非空 questions 时返回 true
 */
export function hasQuestionsInput(input: unknown): boolean {
  return (
    typeof input === 'object' &&
    input !== null &&
    !Array.isArray(input) &&
    Array.isArray((input as { questions?: unknown }).questions) &&
    (input as { questions: unknown[] }).questions.length > 0
  )
}

/**
 * 当服务端待处理交互缺失 `toolInput`（或缺少 `questions`）时，
 * 从会话桶内已有工具调用记录按 `toolCallId`（其次 `AskUserQuestion`）兜底补齐 `rawInput`。
 * @param bucket 会话对话桶
 * @param toolCallId 关联工具调用 ID
 * @param toolName 关联工具名称
 * @param rawToolInput 原始 toolInput
 * @returns 补齐后的 toolInput
 */
export function resolvePendingToolInput(
  bucket: AcpConversationState,
  toolCallId: string | undefined,
  toolName: string | undefined,
  rawToolInput: unknown,
): unknown {
  if (hasQuestionsInput(rawToolInput)) return rawToolInput
  let candidateRawInput: Record<string, unknown> | undefined
  if (toolCallId) {
    for (let i = bucket.messages.length - 1; i >= 0; i -= 1) {
      const msg = bucket.messages[i]!
      const hit = [...msg.toolCalls]
        .reverse()
        .find((tc) => tc.toolCallId === toolCallId && tc.rawInput)
      if (hit?.rawInput) {
        candidateRawInput = hit.rawInput
        break
      }
    }
  }
  if (!candidateRawInput && toolName === 'AskUserQuestion') {
    for (let i = bucket.messages.length - 1; i >= 0; i -= 1) {
      const msg = bucket.messages[i]!
      const hit = [...msg.toolCalls]
        .reverse()
        .find((tc) => tc.toolName === 'AskUserQuestion' && tc.rawInput)
      if (hit?.rawInput) {
        candidateRawInput = hit.rawInput
        break
      }
    }
  }
  if (!candidateRawInput) return rawToolInput
  if (rawToolInput === undefined) return candidateRawInput
  if (
    typeof rawToolInput === 'object' &&
    rawToolInput !== null &&
    !Array.isArray(rawToolInput) &&
    hasQuestionsInput(candidateRawInput)
  ) {
    return { ...candidateRawInput, ...(rawToolInput as Record<string, unknown>) }
  }
  return rawToolInput
}
