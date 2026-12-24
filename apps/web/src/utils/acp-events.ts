/**
 * CodeBuddy ACP（Agent Client Protocol）与 Sessions Replay 事件解析工具。
 * 统一处理实时 SSE（NDJSON JSON-RPC）与历史回放（`GET /sessions/:id/replay`），
 * 将离散的 SessionUpdate 增量归并成可渲染的对话消息流。
 */
import {
  isBooleanConfigValue,
  isRecord,
  parseAcpModes,
  parseAcpModels,
  parseAvailableCommands,
  parseConfigOptions,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpConfigOptionsParseResult,
  type AcpModeOption,
  type AcpModelOption,
  type AgentAskQuestion,
} from '@devtask/shared'

export {
  isBooleanConfigValue,
  parseConfigOptions,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpConfigOptionsParseResult,
  type AcpConfigValue,
  type AcpModeOption,
  type AcpModelOption,
  type AgentAskQuestion,
}

export interface AcpSessionSettings {
  availableModels: AcpModelOption[]
  currentModelId: string
  availableModes: AcpModeOption[]
  currentModeId: string
  configOptions: AcpConfigOption[]
}

export interface AcpToolDiff {
  path: string
  oldText?: string
  newText?: string
}

export interface AcpToolCallItem {
  toolCallId: string
  toolName: string
  title: string
  kind: string
  status: 'pending' | 'in_progress' | 'running' | 'completed' | 'failed'
  inputText?: string
  outputText?: string
  diffs: AcpToolDiff[]
  locations: Array<{ path: string; line?: number }>
  isSubagent?: boolean
  subagentType?: string
  isBackground?: boolean
  memberName?: string
  parentToolCallId?: string
  planContent?: string
  /** 工具原始入参对象（rawInput），结构随工具而异，供 action 摘要与详情展示 */
  rawInput?: Record<string, unknown>
  /** 工具原始输出文本（rawOutput.text / toolResult），与 outputText 互补 */
  rawOutputText?: string
}

export interface AcpPlanEntry {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: 'low' | 'medium' | 'high'
}

export interface AcpInterruptionItem {
  interruptionId: string
  kind?: 'permission' | 'user'
  toolCallId?: string
  toolName?: string
  reason: string
  options: Array<'allow' | 'allowAll' | 'deny' | 'rejectAndExitPlan'>
  toolInput?: unknown
  resolved?: boolean
  decision?: string
  answers?: Record<string, string>
}

export interface AcpTeamMemberTokenUsage {
  inputTokens?: number
  outputTokens?: number
  lastContextWindow?: number
}

export interface AcpTeamMemberState {
  name: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'killed'
  agentType?: string
  color?: string
  description?: string
  taskId?: string
  sessionId?: string
  tokenUsage?: AcpTeamMemberTokenUsage
  toolCallCount?: number
}

export interface AcpTeamState {
  teamName?: string
  status: 'created' | 'busy' | 'idle' | 'deleted'
  members: AcpTeamMemberState[]
}

export interface AcpChatMessage {
  id: string
  role: 'user' | 'assistant'
  /** 消息样式类型：普通消息不填，'compact' 表示上下文压缩提示，'teammate' 表示 Team 成员消息 */
  kind?: 'compact' | 'teammate'
  /** 压缩类型（仅 kind='compact' 时，如 pre-message-auto） */
  compactType?: string
  /** Team 成员 ID（来自 `<teammate-message teammate_id="...">`） */
  teammateId?: string
  /** Team 成员消息摘要（来自 `<teammate-message summary="...">`） */
  teammateSummary?: string
  /** Team 成员事件标识（来自 `_meta['codebuddy.ai/memberEvent']`） */
  memberEvent?: string
  /** 父工具调用 ID（来自 `_meta['codebuddy.ai/parentToolCallId']`） */
  parentToolCallId?: string
  content: string
  thought: string
  toolCalls: AcpToolCallItem[]
  plan: AcpPlanEntry[]
  interruptions: AcpInterruptionItem[]
  status: 'streaming' | 'done' | 'cancelled' | 'error'
  errorMessage?: string
  messageId?: string
  createdAt: number | null
}

/** 前端轮次执行状态（与 node `turn.status` / `turn.finished` 的 status 对齐） */
export type AcpExecutionState =
  | 'running'
  | 'waiting_permission'
  | 'waiting_answer'
  | 'completed'
  | 'cancelled'
  | 'refusal'
  | 'error'
  | 'unconfirmed'
  /** 本地已中断：立即停止本地动画，等待远端确认；远端事实（迟到结果）不得改写该标记 */
  | 'locally_cancelled'

/** 本地中断后的远端取消观察状态：requested 仅表示通知已请求，unconfirmed 表示远端未确认停止 */
export type AcpCancelStatus = 'requested' | 'unconfirmed'

export interface AcpConversationState {
  messages: AcpChatMessage[]
  sessionTitle?: string
  /** Agent 执行阶段（OpenAPI AgentPhaseInfo.phase），由 session_info_update 推送 */
  agentPhase?: string
  /** 最近一次阶段事件携带的完整信息（含 toolName / startedAt），用于精细化文案 */
  lastPhase?: AcpPhaseInfo
  /** 轮次执行状态；只有明确终态才收敛，缺终态进入 unconfirmed（结果待确认） */
  executionState?: AcpExecutionState
  /** 当前阶段开始时间（毫秒），用于展示已用时间 */
  executionPhaseStartedAt?: number
  /** 当前正在执行的工具名（仅 tool_executing / waiting_for_permission 有值） */
  executionToolName?: string
  /** 已落定的终态或待确认时间（毫秒） */
  executionFinishedAt?: number
  /** 本地点击停止后的取消观察状态（仅当前会话）：等待远端确认或远端未确认 */
  cancelStatus?: AcpCancelStatus
  /** 取消未确认 / 取消失败的原因（仅用于提示，不据此宣称远端已停止） */
  cancelError?: string
  /** 本地中断发生时刻（毫秒）；迟到远端结果不得清除该标记 */
  locallyCancelledAt?: number
  /** 远端明确 stopReason（迟到结果 / 终态），仅记录远端事实，不覆盖本地中断标记 */
  remoteStopReason?: string
  /** 本地已中断后到达的远端阶段事件（迟到事实），不驱动本地界面阶段与动画 */
  remotePhase?: string
  /** 直接驱动正文流式的托管轮次消息 id（由 useStoryAgentSession 维护，仅供渲染落点判断） */
  managedAssistantId?: string
  /** 最近一次 usage_update 的上下文用量（used/size），用于展示进度与上下文占比 */
  usage?: { used: number; size: number }
  /** 当前流式输出所属的 turn 轮次（每次 prompt 自增），用于判断哪些旧消息需要归位 */
  turnId?: number
  replayingHistory: boolean
  settings: AcpSessionSettings
  /** 当前会话可用的斜杠命令清单（ACP `available_commands_update` 全量下发） */
  availableCommands: AcpAvailableCommand[]
  /** Agent Team 运行态（来自 `session_info_update._meta['codebuddy.ai/teamUpdate']`） */
  teamState?: AcpTeamState
}

/**
 * 助手消息分片去重记录（按会话状态保存）：
 * - 有 messageId：按 messageId 统计每个分片内容的已接受次数（多字符内容只接受 1 次，
 *   单字符内容允许连续最多 3 次，兼容「哈」「哈」「哈」这类合法重复分片），
 *   并记录分片序列（含 POST 主数据源的有序序列），供双流交错到达时重建正文顺序；
 * - 无 messageId：仅记录最近一次计入的快照，不做拦截（无法可靠区分重复与合法重复）。
 */
interface AgentChunkDedupTracker {
  /** messageId -> 最近一次计入分片的快照 */
  byMessageId: Map<string, AgentChunkLastApplied>
  /** messageId -> 已计入的分片序列（按到达顺序），用于双流交错时重建正文 */
  byMessageChunks: Map<string, string[]>
  /** messageId -> (内容 -> 已接受次数)，按 messageId 全量统计，避免交错到达时重复接受 */
  byMessageContentCount: Map<string, Map<string, number>>
  /** TTL 过期被重置过的 messageId：重建时保留已有正文并追加，避免把历史内容抹成单分片 */
  resetMessageIds: Set<string>
  /** messageId -> 已计入的 POST 主数据源分片序列，POST 流完整有序，覆盖通知流的乱序拼接 */
  byMessagePostChunks: Map<string, string[]>
  /** messageId -> (内容 -> POST 主流已接受次数)，防止重复分片丢失或通知流覆盖计数 */
  byMessagePostCount: Map<string, Map<string, number>>
  /** 无 messageId 分片：最近一次计入的快照（按目标消息区分） */
  noId?: AgentChunkLastApplied & { messageKey: string }
  /** toolCallId -> 已应用到 outputText 的 combinedOutput 精确集合（按内容精确去重，不看是否连续到达） */
  toolOutputApplied: Map<string, ToolOutputAppliedEntry>
  /** 托管轮次：按目标消息 ID 隔离的已计入正文分片（到达顺序，含 GET 独有分片，按内容去重计数） */
  managedChunksByTarget?: Map<string, ManagedChunkRecord[]>
  /** 托管轮次：按目标消息 ID 记录已归属的 messageId 集合 */
  managedMessageIdsByTarget?: Map<string, Set<string>>
  /** 已合并全量分片对后续增量分片的覆盖游标（按 messageId 或目标+messageId 隔离） */
  mergedPrefixCursor?: Map<string, { compactText: string; offset: number }>
  /** 流式 `<teammate-message>` 原始文本缓冲（按消息 id 索引，用于分片拼接与标签剥离） */
  teammateRawByMsgId?: Map<string, string>
}

/** 单个 toolCallId 已应用的输出内容集合与最近更新时间（TTL 清理用） */
interface ToolOutputAppliedEntry {
  /** 已追加进 outputText 的 combinedOutput 精确内容（相同内容再次出现时跳过） */
  applied: Set<string>
  /** 最近一次应用/命中的时间戳（毫秒） */
  updatedAt: number
}

/** 单个 messageId（或无 ID 目标消息）最近一次计入分片的去重快照 */
interface AgentChunkLastApplied {
  /** 归一化内容（去首尾空白） */
  text: string
  /** 该内容连续到达（含重复）的次数 */
  runLength: number
  /** 生效所在目标助手消息的 id，避免不同轮次的相同内容误判 */
  messageKey: string
  /** 最近一次计入时间戳（毫秒） */
  updatedAt: number
}

/** 助手分片去重记录的有效期（毫秒）：覆盖 POST/GET 双流与重连补推的重复窗口 */
const AGENT_CHUNK_DEDUP_TTL_MS = 30_000

/** 单字符助手分片（如「哈」「哈」「哈」）连续到达时允许保留的最大次数 */
const AGENT_CHUNK_SINGLE_CHAR_RUN_LIMIT = 3

/** 每个会话状态最多保留的工具输出去重记录数（超出淘汰最久未更新的 toolCallId，防止长会话无界增长） */
const TOOL_OUTPUT_DEDUP_MAX_TOOL_CALLS = 200
/** 单个 toolCallId 最多记录的已应用输出内容条数（超出淘汰最早记录，防止超大输出集合无界增长） */
const TOOL_OUTPUT_DEDUP_MAX_ENTRIES_PER_TOOL = 200

/** 按会话状态弱引用保存助手分片去重记录，避免污染 AcpConversationState 的可观察结构 */
// 用 Symbol 挂在会话状态上：随状态生命周期释放，且不参与 JSON 序列化/响应式观察
const AGENT_CHUNK_TRACKER = Symbol('acpAgentChunkDedup')
interface StateWithTracker extends AcpConversationState {
  [AGENT_CHUNK_TRACKER]?: AgentChunkDedupTracker
}

/** 界面可消费的当前会话阶段：Agent 阶段 + 对应工具名 + 开始时间戳 */
export interface AcpPhaseInfo {
  /** AgentPhaseInfo.phase（OpenAPI 枚举值） */
  phase: string
  /** 当前执行工具名（tool_executing 阶段，可空） */
  toolName?: string
  /** 阶段开始时间戳（毫秒） */
  startedAt?: number
}

/** 思考链节点图标键：按 ACP 工具 kind 归类，组件据此映射到 lucide 图标 */
export type AcpThoughtIconKey =
  'read' | 'edit' | 'search' | 'fetch' | 'execute' | 'send' | 'delete' | 'move' | 'think' | 'other'

export interface AcpThoughtChainItem {
  id: string
  title: string
  thinkTitle: string
  thinkContent: string
  status: 'loading' | 'success' | 'error'
  isCanExpand: boolean
  isDefaultExpand: boolean
  toolCall: AcpToolCallItem
  /** 节点归类键（用于图标与文案兜底） */
  toolKind?: AcpThoughtIconKey
  /** 思考链图标键（lucide 图标由组件映射） */
  icon?: AcpThoughtIconKey
}

/**
 * 将工具调用解析为思考链图标键：优先按 ACP kind，再按工具名关键字兜底
 * （部分 Agent 只上报 kind='other' 或只给出工具名，如 read_file / edit_file / grep / send_message）。
 * @param toolCall 工具调用
 * @returns 图标键
 */
export function resolveAcpToolIconKey(toolCall: AcpToolCallItem): AcpThoughtIconKey {
  switch (toolCall.kind) {
    case 'read':
      return 'read'
    case 'edit':
      return 'edit'
    case 'search':
      return 'search'
    case 'fetch':
      return 'fetch'
    case 'execute':
      return 'execute'
    case 'delete':
      return 'delete'
    case 'move':
      return 'move'
    case 'think':
      return 'think'
    default:
      break
  }
  const name = toolCall.toolName.toLowerCase()
  if (/askuserquestion|ask_user/.test(name)) return 'think'
  if (/\bagent\b|subagent|teamcreate|team_create|teamdelete|team_delete/.test(name)) return 'think'
  if (/grep|glob|search|find|list_dir|ls\b|query/.test(name)) return 'search'
  if (/web|fetch|http|browser|url/.test(name)) return 'fetch'
  if (/send|message|notify|reply|mail|chat|post/.test(name)) return 'send'
  if (/read|view_file|cat\b|open_file/.test(name)) return 'read'
  if (/edit|write|replace|patch|apply|create_file|insert/.test(name)) return 'edit'
  if (/delete|remove|rm\b/.test(name)) return 'delete'
  if (/move|rename/.test(name)) return 'move'
  if (/bash|shell|exec|command|terminal|run|kill|bash_output/.test(name)) return 'execute'
  if (/think|plan|todo|task|memory/.test(name)) return 'think'
  return 'other'
}

/** ACP 思考过程总览状态：覆盖 agent_thought_chunk 流式、终结与占位三种口径 */
export type AcpThinkingStatus = 'thinking' | 'end' | 'error' | 'cancel' | 'start'

/** ACP 思考链触发器视觉描述：图标标识、是否旋转、缺省标签 */
export interface AcpThinkingVisual {
  icon: 'loading' | 'success' | 'error' | 'start'
  spinning: boolean
  defaultLabel: string
}

/**
 * 将 ACP 思考过程状态映射为触发器图标与文案（session 页专用，不依赖共享视图模型）。
 * @param status ACP 思考过程状态
 * @returns 图标标识、是否旋转、缺省标签
 */
export function resolveAcpThinkingVisual(status: AcpThinkingStatus): AcpThinkingVisual {
  switch (status) {
    case 'thinking':
      return { icon: 'loading', spinning: true, defaultLabel: '思考中...' }
    case 'end':
      return { icon: 'success', spinning: false, defaultLabel: '思考完成' }
    case 'error':
      return { icon: 'error', spinning: false, defaultLabel: '思考遇到问题' }
    case 'cancel':
      return { icon: 'error', spinning: false, defaultLabel: '中断思考' }
    default:
      return { icon: 'start', spinning: false, defaultLabel: '开始思考' }
  }
}

export function createEmptyAcpSettings(): AcpSessionSettings {
  return {
    availableModels: [],
    currentModelId: '',
    availableModes: [],
    currentModeId: '',
    configOptions: [],
  }
}

export function createEmptyConversationState(): AcpConversationState {
  return {
    messages: [],
    replayingHistory: false,
    settings: createEmptyAcpSettings(),
    availableCommands: [],
  }
}

/**
 * 判断是否为上下文压缩（compact）产生的内部消息：这类消息携带完整历史摘要（cb_summary），
 * 仅用于模型上下文重建，不应出现在对话流界面。兼容两种 _meta 键名。
 * @param meta SessionUpdate._meta
 * @returns 是压缩内部消息时为 true
 */
function isCompactInternalMessage(meta: Record<string, unknown> | undefined): boolean {
  return meta?.isCompactInternal === true || meta?.['codebuddy.ai/isCompactInternal'] === true
}

/**
 * 从 unknown 中安全取出非空字符串。
 * @param value 任意值
 * @returns 字符串或 undefined
 */
function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function formatStructuredValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function extractToolTextContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const entry of content) {
    if (!isRecord(entry)) continue
    if (entry.type === 'content' && isRecord(entry.content)) {
      if (typeof entry.content.text === 'string' && entry.content.text) {
        parts.push(entry.content.text)
      }
    } else if (typeof entry.text === 'string' && entry.text) {
      parts.push(entry.text)
    }
  }
  return parts.join('\n')
}

/**
 * 提取工具原始输出文本：优先 rawOutput.text；其次 toolResult 若为字符串/含 text 字段；
 * 否则返回空串，由调用方回退到结构化格式化。
 * @param rawOutput ToolCallUpdate.rawOutput（多为 {type:'text', text}）
 * @param toolResult ToolCallUpdate.toolResult（兼容旧字段）
 * @returns 原始输出文本
 */
function extractRawOutputText(rawOutput: unknown, toolResult: unknown): string {
  if (typeof rawOutput === 'string' && rawOutput) return rawOutput
  if (isRecord(rawOutput) && typeof rawOutput.text === 'string' && rawOutput.text) {
    return rawOutput.text
  }
  if (typeof toolResult === 'string' && toolResult) return toolResult
  if (isRecord(toolResult) && typeof toolResult.text === 'string' && toolResult.text) {
    return toolResult.text
  }
  return ''
}

function extractToolDiffs(content: unknown): AcpToolDiff[] {
  if (!Array.isArray(content)) return []
  const diffs: AcpToolDiff[] = []
  for (const entry of content) {
    if (!isRecord(entry) || entry.type !== 'diff') continue
    if (typeof entry.path !== 'string') continue
    diffs.push({
      path: entry.path,
      ...(typeof entry.oldText === 'string' ? { oldText: entry.oldText } : {}),
      ...(typeof entry.newText === 'string' ? { newText: entry.newText } : {}),
    })
  }
  return diffs
}

/**
 * 从 session/new / session/load / session/resume 的响应 result 提取模型/模式/配置项。
 */
export function applySessionInitResult(
  settings: AcpSessionSettings,
  result: unknown,
): AcpSessionSettings {
  if (!isRecord(result)) return settings
  const next: AcpSessionSettings = {
    availableModels: [...settings.availableModels],
    currentModelId: settings.currentModelId,
    availableModes: [...settings.availableModes],
    currentModeId: settings.currentModeId,
    configOptions: [...settings.configOptions],
  }

  const models = parseAcpModels(result.models)
  if (models.availableModels) next.availableModels = models.availableModels
  if (models.currentModelId) next.currentModelId = models.currentModelId

  const modes = parseAcpModes(result.modes)
  if (modes.availableModes) next.availableModes = modes.availableModes
  if (modes.currentModeId) next.currentModeId = modes.currentModeId

  if (Array.isArray(result.configOptions)) {
    next.configOptions = parseConfigOptions(result.configOptions).options
  }

  return next
}

let msgSeq = 0
function nextMessageId(prefix: 'user' | 'assistant'): string {
  msgSeq += 1
  return `acp-${prefix}-${Date.now()}-${msgSeq}`
}

/**
 * 取得或创建当前会话的助手消息落点（供实时流与待处理交互恢复共用）。
 * @param state 会话状态
 * @param options.streaming 是否 streaming 占位
 * @param options.fresh 是否强制新建
 * @returns 助手消息
 */
export function ensureAssistantMessage(
  state: AcpConversationState,
  options: { streaming?: boolean; fresh?: boolean } = {},
): AcpChatMessage {
  const last = state.messages[state.messages.length - 1]
  if (
    !options.fresh &&
    last &&
    last.role === 'assistant' &&
    last.status === 'streaming' &&
    !last.kind
  ) {
    return last
  }
  // 轻量回复可能已在本地预置空的 streaming 助手占位（local-assistant-），
  // 首个 agent_message_chunk 应复用它，避免产生多余消息
  if (!options.fresh) {
    const placeholder = state.messages.find(
      (msg) =>
        msg.role === 'assistant' &&
        msg.status === 'streaming' &&
        !msg.kind &&
        isLocalAssistantPlaceholder(msg.id),
    )
    if (placeholder) return placeholder
  }
  const msg: AcpChatMessage = {
    id: nextMessageId('assistant'),
    role: 'assistant',
    content: '',
    thought: '',
    toolCalls: [],
    plan: [],
    interruptions: [],
    status: options.streaming === false ? 'done' : 'streaming',
    createdAt: Date.now(),
  }
  state.messages.push(msg)
  return msg
}

function unwrapSessionUpdate(rawEvent: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof rawEvent.sessionUpdate === 'string') return rawEvent
  if (isRecord(rawEvent.update) && typeof rawEvent.update.sessionUpdate === 'string') {
    return rawEvent.update
  }
  if (
    isRecord(rawEvent.params) &&
    isRecord(rawEvent.params.update) &&
    typeof rawEvent.params.update.sessionUpdate === 'string'
  ) {
    return rawEvent.params.update
  }
  return null
}

/** 轻量回复合成消息标识前缀（`light:需求ID:会话ID:时间戳`） */
const LIGHT_SYNTHETIC_MESSAGE_ID_PREFIX = 'light:'

/**
 * 判断消息标识是否为轻量回复合成标识（`light:` 前缀）。
 * @param id 消息标识
 * @returns 为 `light:` 合成标识时返回 true
 */
export function isLightSyntheticMessageId(id: string | undefined): boolean {
  return typeof id === 'string' && id.startsWith(LIGHT_SYNTHETIC_MESSAGE_ID_PREFIX)
}

/**
 * 判断是否为需要与真实用户分片对齐的本地用户消息（本地乐观气泡）。
 * 发送提示词产生 `local-user-` 前缀，轻量 reply 产生 `light-user-` 前缀，两者都需要
 * 在收到真实 `user_message_chunk` 时补齐 messageId，避免同一条消息重复渲染。
 * @param id 消息 id
 * @returns 是本地用户消息气泡时为 true
 */
export function isLocalUserMessageId(id: string): boolean {
  return id.startsWith('local-user-') || id.startsWith('light-user-')
}

/**
 * 查找最后一条非流式助手消息（即上一轮已落定边界）在消息列表中的下标。
 * 该下标之后的元素构成当前尚未落定助手回复的尾部区间。
 * @param messages 对话消息列表
 * @returns 最后一条非流式助手消息的下标；不存在时返回 -1
 */
export function findLastNonStreamingAssistantIndex(messages: readonly AcpChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const msg = messages[index]!
    if (msg.role === 'assistant' && msg.status !== 'streaming') {
      return index
    }
  }
  return -1
}

/**
 * 判断是否为本地乐观助手占位（`local-assistant-` 前缀）：
 * 发送提示词时立即插入，等待首个 `agent_message_chunk` 落入，不应被用户回显/历史回放提前归位。
 * @param id 消息 id
 * @returns 是本地助手占位时为 true
 */
function isLocalAssistantPlaceholder(id: string): boolean {
  return id.startsWith('local-assistant-')
}

/**
 * 按 messageId 查找已存在的用户消息或 Team 成员消息下标（优先最近一条）。
 * 用于回放/追加增量混合重建、双流回显与 `<teammate-message>` 多分片拼接时定位同一条消息。
 * @param state 会话状态
 * @param msgId 消息 ID
 * @returns 命中的消息下标；未命中返回 -1
 */
function findUserMessageIndexByMessageId(state: AcpConversationState, msgId: string): number {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const msg = state.messages[index]!
    if (msg.role !== 'user' && msg.kind !== 'teammate') continue
    if (msg.messageId === msgId) return index
    // 若合成 `light:` 消息已升级为真实 UUID `messageId`，保留原 `id` 命中以防止延迟重放重复插入
    if (isLightSyntheticMessageId(msgId) && msg.id === msgId) return index
  }
  return -1
}

/** `<teammate-message ...>` 闭合标签常量（用于流式未闭合尾标签片段识别） */
const TEAMMATE_CLOSE_TAG = '</teammate-message>'

/**
 * 判断文本是否以 `<teammate-message` 开头（忽略前导空白）。
 * @param text 原始消息文本
 * @returns 匹配 `<teammate-message` 起始标签时返回 true
 */
function isTeammateMessageText(text: string): boolean {
  return /^<teammate-message(?=[\s>]|$)/.test(text.trimStart())
}

/**
 * 从 XML/HTML 属性片段中提取指定属性值（支持双引号与单引号）。
 * @param attrs 属性片段字符串
 * @param attrName 属性名
 * @returns 提取出的属性值（无则返回 undefined）
 */
function extractTagAttr(attrs: string, attrName: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
  const match = attrs.match(re)
  const val = match?.[1] ?? match?.[2]
  return typeof val === 'string' && val ? val : undefined
}

interface ParsedTeammateMessage {
  teammateId?: string
  summary?: string
  content: string
  closed: boolean
}

/**
 * 解析 `<teammate-message teammate_id="..." summary="...">...</teammate-message>`。
 * - 完整闭合：剥离首尾 `<teammate-message ...>` / `</teammate-message>` 并清理首尾空白；
 * - 未闭合流式分片：先剥离开头标签与暂隐末尾可能被截断的 `</teammate-message>` 前缀片段，
 *   待完整到达后再提取完整正文。
 * @param rawText 累积的原始文本
 * @returns 解析出的成员 ID、摘要、清洗后正文与是否已闭合
 */
function parseTeammateMessage(rawText: string): ParsedTeammateMessage {
  const trimmed = rawText.trimStart()
  const openMatch = trimmed.match(/^<teammate-message(?:\s+([^>]*))?>([\s\S]*)$/)
  if (!openMatch) {
    // 起始标签自身尚未闭合（例如分片截断在 `<teammate-message teammate_id="a"`）
    return {
      teammateId: extractTagAttr(trimmed, 'teammate_id'),
      summary: extractTagAttr(trimmed, 'summary'),
      content: '',
      closed: false,
    }
  }
  const attrs = openMatch[1] ?? ''
  const teammateId = extractTagAttr(attrs, 'teammate_id')
  const summary = extractTagAttr(attrs, 'summary')
  let body = openMatch[2] ?? ''
  const closeIdx = body.lastIndexOf(TEAMMATE_CLOSE_TAG)
  if (closeIdx >= 0) {
    return {
      teammateId,
      summary,
      content: body.slice(0, closeIdx).trim(),
      closed: true,
    }
  }
  // 流式未闭合：暂隐末尾可能被分片截断的 `</teammate-message>` 前缀（如 `<`、`</`、`</teammate-`）
  const lastLt = body.lastIndexOf('<')
  if (lastLt >= 0) {
    const tail = body.slice(lastLt)
    if (TEAMMATE_CLOSE_TAG.startsWith(tail)) {
      body = body.slice(0, lastLt)
    }
  }
  body = body.replace(/^(?:\r?\n)+/, '')
  return {
    teammateId,
    summary,
    content: body,
    closed: false,
  }
}

/**
 * 将 `user_message_chunk` 累积的 `<teammate-message>` 文本转换为助手侧 `teammate` 消息并更新原始缓冲。
 * @param state 会话状态
 * @param msg 目标消息对象（原地更新）
 * @param rawText 完整的 `<teammate-message>` 原始缓冲文本
 */
function applyTeammateMessageToMsg(
  state: AcpConversationState,
  msg: AcpChatMessage,
  rawText: string,
): void {
  const tracker = getAgentChunkDedupTracker(state, Date.now())
  const rawMap = (tracker.teammateRawByMsgId ??= new Map<string, string>())
  rawMap.set(msg.id, rawText)
  const parsed = parseTeammateMessage(rawText)
  msg.role = 'assistant'
  msg.kind = 'teammate'
  if (parsed.teammateId) msg.teammateId = parsed.teammateId
  if (parsed.summary) msg.teammateSummary = parsed.summary
  msg.content = parsed.content
  msg.status = parsed.closed ? 'done' : 'streaming'
}

/**
 * 判断用户分片是否与已有正文重复（去重不拼接）。
 * 规则：正文完全一致（忽略首尾空白）；或已有正文末尾已整段包含该分片
 * （如「你好世界」再次收到「世界」分片，或本地气泡已含完整正文）。
 * @param existingContent 已有用户消息正文
 * @param textChunk 新到达的分片文本
 * @returns 重复时为 true
 */
function isDuplicateUserChunk(existingContent: string, textChunk: string): boolean {
  const existing = existingContent.trim()
  const chunk = textChunk.trim()
  if (!chunk) return true
  if (existing === chunk) return true
  return existing.endsWith(chunk)
}

/**
 * 仅在最近一轮未落定尾部（上一条非流式助手消息之后）按正文兜底查找可对齐的用户消息：
 * - 允许命中尚未绑定任何 `messageId` 的本地乐观气泡（`local-user-` / `light-user-`）；
 * - 当新事件携带非 `light:` 的真实 `messageId` 时，允许命中仅绑定 `light:` 合成标识的气泡并升级覆写；
 * - 凡已绑定不同真实 `messageId` 的用户消息绝不命中，防止同正文多发被误吞。
 * @param state 会话状态
 * @param textChunk 最近到达的用户消息正文
 * @param incomingMsgId 新到达事件的 `messageId`
 * @returns 可对齐/升级的用户消息；未命中返回 undefined
 */
function findTailFallbackUserMessage(
  state: AcpConversationState,
  textChunk: string,
  incomingMsgId: string,
): AcpChatMessage | undefined {
  const target = textChunk.trim()
  const tailStart = findLastNonStreamingAssistantIndex(state.messages) + 1
  const incomingIsLight = isLightSyntheticMessageId(incomingMsgId)
  for (let index = state.messages.length - 1; index >= tailStart; index -= 1) {
    const msg = state.messages[index]!
    if (msg.role !== 'user' || msg.content.trim() !== target) continue
    if (isLocalUserMessageId(msg.id) && !msg.messageId) return msg
    if (isLightSyntheticMessageId(msg.messageId) && !incomingIsLight) return msg
  }
  return undefined
}

/**
 * 解析用户消息/助手消息的 messageId：优先 `update.messageId`，其次
 * `_meta['codebuddy.ai/messageId']`，最后兼容裸 `_meta.messageId` 两种键。
 * @param update SessionUpdate 或外层回放事件
 * @param meta update._meta（未单独传入时从 update 自身读取）
 * @returns messageId，缺失时为 undefined
 */
function resolveMessageId(
  update: Record<string, unknown>,
  meta?: Record<string, unknown>,
): string | undefined {
  if (typeof update.messageId === 'string' && update.messageId) return update.messageId
  const resolvedMeta = meta ?? (isRecord(update._meta) ? update._meta : undefined)
  const namespaced = resolvedMeta?.['codebuddy.ai/messageId']
  if (typeof namespaced === 'string' && namespaced) return namespaced
  const bare = resolvedMeta?.messageId
  return typeof bare === 'string' && bare ? bare : undefined
}

/**
 * 解析 update 可携带 messageId 的 meta 对象（update._meta 优先，外层 _meta 兜底）；
 * 裸 messageId 与外层 _meta 兜底用于兼容回放事件包裹形态。
 * @param rawUpdate 原始事件（顶层 SessionUpdate / 回放事件 / JSON-RPC 消息）
 * @param update SessionUpdate 更新体
 * @returns meta 对象
 */
function resolveUpdateMeta(
  rawUpdate: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (isRecord(update._meta)) return update._meta
  if (isRecord(rawUpdate._meta)) return rawUpdate._meta
  return undefined
}

/**
 * 归一化助手分片文本用于去重比较：部分流式分片会带首尾空白差异，
 * 统一去掉首尾空白后再比较，避免同内容分片因空白差异被当成新分片重复拼接。
 * @param text 分片文本
 * @returns 归一化后的比较键
 */
function normalizeAgentChunkKey(text: string): string {
  return text.trim()
}

/** 去除全部空白，用于比对合并分片与流式分片在词边界空格上的差异 */
function normalizeCompactText(text: string): string {
  return text.replace(/\s+/g, '')
}

/**
 * 判断新到达的合并/完整分片是否与同一消息已累积正文完全重复。
 */
function isCoveredByAccumulatedMessage(accumulated: string, incoming: string): boolean {
  const accKey = normalizeAgentChunkKey(accumulated)
  const incomingKey = normalizeAgentChunkKey(incoming)
  if (!accKey || !incomingKey) return false
  if (incomingKey.length > 1 && accKey === incomingKey) return true
  if (
    incomingKey.length > 4 &&
    normalizeCompactText(accumulated) === normalizeCompactText(incoming)
  ) {
    return true
  }
  return false
}

/**
 * 当同一消息先收到单条合并后的完整文本（如回放或整段补推），随后又收到增量流式分片时，
 * 按去空白游标逐片比对是否已被该合并文本覆盖，避免整段正文重复拼接。
 */
function isIncrementalChunkCoveredByMergedPrefix(
  tracker: AgentChunkDedupTracker,
  cursorKey: string,
  existingTexts: readonly string[],
  incomingText: string,
): boolean {
  const incomingCompact = normalizeCompactText(incomingText)
  if (!incomingCompact) return false
  const map = (tracker.mergedPrefixCursor ??= new Map())
  let cursor = map.get(cursorKey)
  if (!cursor) {
    if (existingTexts.length !== 1) return false
    const existingCompact = normalizeCompactText(existingTexts[0]!)
    if (existingCompact.length < 2 || existingCompact.length <= incomingCompact.length) {
      return false
    }
    cursor = { compactText: existingCompact, offset: 0 }
  }
  const remaining = cursor.compactText.slice(cursor.offset)
  if (remaining.startsWith(incomingCompact)) {
    const nextOffset = cursor.offset + incomingCompact.length
    map.set(cursorKey, { compactText: cursor.compactText, offset: nextOffset })
    return true
  }
  map.delete(cursorKey)
  return false
}

/**
 * 读取（必要时创建）指定会话状态的助手分片去重记录，并清理过期条目。
 * @param state 会话状态
 * @param now 当前时间戳（毫秒）
 * @returns 去重记录
 */
function getAgentChunkDedupTracker(
  state: AcpConversationState,
  now: number,
): AgentChunkDedupTracker {
  const holder = state as StateWithTracker
  let tracker = holder[AGENT_CHUNK_TRACKER]
  if (!tracker) {
    tracker = {
      byMessageId: new Map(),
      byMessageChunks: new Map(),
      byMessageContentCount: new Map(),
      resetMessageIds: new Set(),
      byMessagePostChunks: new Map(),
      byMessagePostCount: new Map(),
      toolOutputApplied: new Map(),
    }
    holder[AGENT_CHUNK_TRACKER] = tracker
  }
  // 清理过期的 messageId 记录（含分片序列与内容计数），避免长会话长期驻留
  for (const [messageId, last] of tracker.byMessageId) {
    if (now - last.updatedAt > AGENT_CHUNK_DEDUP_TTL_MS) {
      tracker.byMessageId.delete(messageId)
      tracker.byMessageChunks.delete(messageId)
      tracker.byMessageContentCount.delete(messageId)
      tracker.byMessagePostChunks.delete(messageId)
      tracker.byMessagePostCount.delete(messageId)
      tracker.mergedPrefixCursor?.delete(messageId)
      tracker.resetMessageIds.add(messageId)
    }
  }
  if (tracker.noId && now - tracker.noId.updatedAt > AGENT_CHUNK_DEDUP_TTL_MS) {
    tracker.noId = undefined
  }
  // 清理过期的工具输出去重记录（超出 TTL 的工具调用不再保留已应用内容集合）
  for (const [toolCallId, entry] of tracker.toolOutputApplied) {
    if (now - entry.updatedAt > AGENT_CHUNK_DEDUP_TTL_MS) {
      tracker.toolOutputApplied.delete(toolCallId)
    }
  }
  return tracker
}

/**
 * 判断某工具调用的本次输出内容是否已应用过，并在尚未应用时记录（精确内容去重）。
 * 规则：同一 toolCallId 的相同 combinedOutput 只追加一次（无论是否连续到达、是否来自双流/回放重复）；
 * 不同内容按到达顺序拼接；从未作为独立更新出现过的内容即使恰好是前文末尾的子串也会正常追加。
 * @param tracker 去重记录
 * @param toolCallId 工具调用 ID
 * @param output 本次 combinedOutput 精确内容
 * @param now 当前时间戳（毫秒）
 * @returns 已应用过返回 true（应跳过追加）；首次应用返回 false（已记录）
 */
function isToolOutputAlreadyApplied(
  tracker: AgentChunkDedupTracker,
  toolCallId: string,
  output: string,
  now: number,
): boolean {
  let entry = tracker.toolOutputApplied.get(toolCallId)
  if (entry?.applied.has(output)) {
    entry.updatedAt = now
    return true
  }
  if (!entry) {
    // 超出会话级工具调用数上限：淘汰最久未更新的记录，控制内存
    if (tracker.toolOutputApplied.size >= TOOL_OUTPUT_DEDUP_MAX_TOOL_CALLS) {
      let oldestId: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [id, candidate] of tracker.toolOutputApplied) {
        if (candidate.updatedAt < oldestAt) {
          oldestAt = candidate.updatedAt
          oldestId = id
        }
      }
      if (oldestId !== undefined) tracker.toolOutputApplied.delete(oldestId)
    }
    entry = { applied: new Set(), updatedAt: now }
    tracker.toolOutputApplied.set(toolCallId, entry)
  }
  if (entry.applied.size >= TOOL_OUTPUT_DEDUP_MAX_ENTRIES_PER_TOOL) {
    // Set 迭代顺序即插入顺序：淘汰最早记录的内容（仅极端长输出下触发）
    const oldestOutput = entry.applied.values().next().value
    if (oldestOutput !== undefined) entry.applied.delete(oldestOutput)
  }
  entry.applied.add(output)
  entry.updatedAt = now
  return false
}

/**
 * 记录一次带 messageId 的助手分片到达并维护该消息的分片序列。
 * 去重规则（按 messageId + 去首尾空白的内容全量计数）：
 * - 相同的多字符分片（如「你好」「流式」「片段」）第二次到达视为双流/重连重复分片，不进入到达序列；
 * - 相同的单字符分片（如「哈」「哈」「哈」）按流式分片语义视为合法重复，最多保留 3 次；
 * - 不同内容各自计数并进入分片序列，保留同一消息的合法多分片拼接；
 * - POST 主数据源（source='post'）到达过的分片始终进入有序的 POST 序列，
 *   即使通知流已先到过同一分片，也保证双流交错时可按 POST 顺序重建正文。
 * 恒不丢事件：重复分片虽不进入到达序列，仍会触发调用方按序列重建正文（POST 序列可能已补全顺序）。
 * @param tracker 去重记录
 * @param messageId 消息 ID
 * @param key 归一化后的分片内容
 * @param now 当前时间戳（毫秒）
 * @param source 事件来源（POST 响应流 / GET 通知流）
 * @returns 无返回值
 */
function recordAgentChunkArrival(
  tracker: AgentChunkDedupTracker,
  messageId: string,
  chunkText: string,
  now: number,
  source?: 'post' | 'notify',
): void {
  const key = normalizeAgentChunkKey(chunkText)
  let counts = tracker.byMessageContentCount.get(messageId)
  if (!counts) {
    counts = new Map()
    tracker.byMessageContentCount.set(messageId, counts)
  }
  const seenCount = counts.get(key) ?? 0
  // 多字符分片：同 messageId 同内容只接受 1 次（双流/重连重复直接丢弃）；
  // 单字符分片（如「哈」「哈」「哈」）允许 3 次（连续相同字符是流式输出的合法形态）；
  // 纯空白分片（如缩进/换行）用原文作键避免与普通文本混淆，且不按 3 次封顶误丢换行。
  const limit = key.length <= 1 ? AGENT_CHUNK_SINGLE_CHAR_RUN_LIMIT : 1
  const existingPostList = tracker.byMessagePostChunks.get(messageId) ?? []
  const existingList = tracker.byMessageChunks.get(messageId) ?? []
  const arrivalCovered =
    isCoveredByAccumulatedMessage(existingList.join(''), chunkText) ||
    isIncrementalChunkCoveredByMergedPrefix(tracker, messageId, existingList, chunkText)
  // POST 主数据源分片始终进入有序 POST 序列（通知流可能乱序/先到，不能让它决定最终顺序）；
  // 若 existingList 已有全量合并正文（如 /replay）且尚未建立 POST 序列，已覆盖的分片不另建 POST 序列以免覆写全量文本。
  if (source === 'post' && !(existingPostList.length === 0 && arrivalCovered)) {
    let postCounts = tracker.byMessagePostCount.get(messageId)
    if (!postCounts) {
      postCounts = new Map()
      tracker.byMessagePostCount.set(messageId, postCounts)
    }
    const postSeen = postCounts.get(key) ?? 0
    const postCovered =
      isCoveredByAccumulatedMessage(existingPostList.join(''), chunkText) ||
      isIncrementalChunkCoveredByMergedPrefix(
        tracker,
        `post:${messageId}`,
        existingPostList,
        chunkText,
      )
    if ((key === '' || postSeen < limit) && !postCovered) {
      if (key !== '') postCounts.set(key, postSeen + 1)
      existingPostList.push(chunkText)
      tracker.byMessagePostChunks.set(messageId, existingPostList)
    }
  }
  if ((key !== '' && seenCount >= limit) || arrivalCovered) {
    // 重复或已被全量覆盖的分片不进入到达序列；调用方仍会触发一次重建
    return
  }
  if (key !== '') counts.set(key, seenCount + 1)
  tracker.byMessageId.set(messageId, {
    text: key,
    runLength: seenCount + 1,
    messageKey: tracker.byMessageId.get(messageId)?.messageKey ?? '',
    updatedAt: now,
  })
  existingList.push(chunkText)
  tracker.byMessageChunks.set(messageId, existingList)
}

/**
 * 判断并记录无 messageId 的助手分片：无 messageId 时无法可靠区分「流式合法重复分片」与
 * 「双流重复分片」，沿用原逻辑全部累积，避免误删连续发送的相同文本（如「重复」「重复」）。
 * @param tracker 去重记录
 * @param messageKey 目标助手消息 id
 * @param text 分片文本
 * @param now 当前时间戳（毫秒）
 * @returns 无返回值（恒不拦截）
 */
function acceptAgentChunkWithoutId(
  tracker: AgentChunkDedupTracker,
  messageKey: string,
  text: string,
  now: number,
): void {
  const key = normalizeAgentChunkKey(text)
  const last = tracker.noId
  const same = Boolean(last) && last!.messageKey === messageKey && last!.text === key
  tracker.noId = {
    messageKey,
    text: key,
    runLength: same ? last!.runLength + 1 : 1,
    updatedAt: now,
  }
}

/**
 * 追加一条用户消息并返回落点的消息对象。
 * @param state 会话状态
 * @param text 用户消息文本
 * @param msgId 可选 messageId（有则作为消息 id 与 messageId）
 * @returns 新建的用户消息（已插入 `state.messages` 末尾）
 */
function pushUserMessage(
  state: AcpConversationState,
  text: string,
  msgId?: string,
): AcpChatMessage {
  const msg: AcpChatMessage = {
    id: msgId ?? nextMessageId('user'),
    role: 'user',
    content: text,
    thought: '',
    toolCalls: [],
    plan: [],
    interruptions: [],
    status: 'done',
    ...(msgId ? { messageId: msgId } : {}),
    createdAt: Date.now(),
  }
  state.messages.push(msg)
  return msg
}

/**
 * 判断回放中同一 messageId 用户消息的下一个分片应如何落位。
 * - 命中消息为本地气泡（local-user- / light-user-）：以其为拼接目标；
 * - 命中消息为末尾消息：视为同一消息的分片继续拼接；
 * - 命中消息之后已有其他消息（已翻页到后续轮次）：视为旧分片回放，去重不拼接，
 *   避免历史旧分片被误拼到已完成的旧消息上导致乱序/重复。
 * @param state 会话状态
 * @param matchedIndex 命中的消息下标
 * @returns 可拼接的目标下标；不应拼接时为 -1
 */
function resolveReplayUserTargetIndex(state: AcpConversationState, matchedIndex: number): number {
  const matched = state.messages[matchedIndex]
  if (!matched) return -1
  if (isLocalUserMessageId(matched.id)) return matchedIndex
  return matchedIndex === state.messages.length - 1 ? matchedIndex : -1
}

/** 已落定的执行终态：终态后迟到事件不再改写。`locally_cancelled` 属于本地中断标记，同样不被迟到结果改写 */
const EXECUTION_TERMINAL_STATES = new Set<AcpExecutionState>([
  'completed',
  'cancelled',
  'refusal',
  'error',
  'unconfirmed',
  'locally_cancelled',
])

/**
 * 判断执行状态是否已落定为终态（只归并一次）。
 * @param state 执行状态
 * @returns 已落定返回 true
 */
export function isExecutionTerminal(state: AcpExecutionState | undefined): boolean {
  return state !== undefined && EXECUTION_TERMINAL_STATES.has(state)
}

/**
 * 本地中断（点击停止）：立即结束本地动画并保留已输出正文与工具记录，
 * 不改写为远端已取消（`cancelled` 仅由远端明确 `session_end(cancelled)` 收敛）。
 * 远端是否停止由取消观察状态（取消请求/未确认/迟到结果）另行展示。
 * @param state 会话状态（原地更新）
 */
export function applyLocalCancel(state: AcpConversationState): void {
  state.executionState = 'locally_cancelled'
  state.locallyCancelledAt = Date.now()
  state.executionFinishedAt = state.executionFinishedAt ?? Date.now()
  // 立即结束本地动画：流式助手消息收敛为 cancelled，过程中未完成的工具标记为中断；
  // 已输出正文、思考、工具记录与计划全部保留可见。
  for (const msg of state.messages) {
    if (msg.role !== 'assistant' || msg.status !== 'streaming') continue
    if (msg.kind === 'compact') continue
    msg.status = 'cancelled'
    for (const tc of msg.toolCalls) {
      if (tc.status === 'pending' || tc.status === 'in_progress' || tc.status === 'running') {
        tc.status = 'failed'
      }
    }
  }
  state.agentPhase = 'idle'
  state.lastPhase = { phase: 'idle' }
  delete state.executionToolName
  delete state.managedAssistantId
}

/**
 * 记录取消观察状态（本地中断后由取消接口返回或 SSE 广播驱动）。
 * - `requested`：通知已请求，仍等待远端确认；
 * - `unconfirmed`：取消失败或远端未确认，不得宣称远端已停止。
 * @param state 会话状态（原地更新）
 * @param status 取消观察状态
 * @param errorMessage 未确认原因
 */
export function applyCancelObservation(
  state: AcpConversationState,
  status: AcpCancelStatus,
  errorMessage?: string,
): void {
  state.cancelStatus = status
  if (status === 'unconfirmed' && errorMessage) state.cancelError = errorMessage
  else if (status === 'requested') delete state.cancelError
  // 本地中断标记保持到远端明确终态；此处理只更新观察状态，不改写本地中断与动画。
}

/** 本地中断后的横幅描述（与远端事实分离，不谎报远端已停止） */
export interface LocalCancelBanner {
  kind: 'cancelled-requested' | 'cancelled-unconfirmed' | 'cancelled-confirmed'
  tone: 'warn' | 'err' | 'info'
  text: string
  /** 是否可重新核对远端状态（只读） */
  recheckable: boolean
  /** 是否可用同一 turnId 重试取消（仅远端未确认时：服务端按轮次幂等，不会重复发送） */
  retryable: boolean
}

/** 远端明确「已停止」的终态：执行状态 cancelled，或上游 session_end 的 stopReason cancelled */
const REMOTE_STOPPED_REASONS = new Set(['cancelled'])

/** 远端「正常完成」的终态：执行状态 completed，或上游 stopReason end_turn */
const REMOTE_COMPLETED_REASONS = new Set(['completed', 'end_turn'])

/**
 * 依据本地中断后的取消观察状态与远端终态生成横幅文案：
 * - 远端已确认停止（cancelled）：显示「已中断」，不再停留在等待确认；
 * - 远端以完成 / 失败收尾（迟到结果）：如实提示，不谎报远端已停止，本地中断标记保持不变；
 * - 取消失败或远端未确认：显示「本地已中断，远端停止未确认」，并保留重新核对（只读）与重试取消入口；
 * - 其余（已请求 / 未知）：显示「已中断 · 等待远端确认」。
 * @param state 会话状态
 * @returns 横幅描述
 */
export function resolveLocalCancelBanner(state: AcpConversationState): LocalCancelBanner {
  const remote = state.remoteStopReason
  // 远端事实优先：已收到明确终态后横幅必须与事实一致，不再长期停留在「等待远端确认」
  if (remote && REMOTE_STOPPED_REASONS.has(remote)) {
    return {
      kind: 'cancelled-confirmed',
      tone: 'info',
      text: '已中断',
      recheckable: false,
      retryable: false,
    }
  }
  if (remote && REMOTE_COMPLETED_REASONS.has(remote)) {
    return {
      kind: 'cancelled-confirmed',
      tone: 'info',
      text: '本地已中断 · 远端已完成该轮次',
      recheckable: false,
      retryable: false,
    }
  }
  if (remote && isRemoteFailureReason(remote)) {
    return {
      kind: 'cancelled-confirmed',
      tone: 'warn',
      text: '本地已中断 · 远端执行失败',
      recheckable: false,
      retryable: false,
    }
  }
  if (state.cancelStatus === 'unconfirmed') {
    return {
      kind: 'cancelled-unconfirmed',
      tone: 'err',
      text: '本地已中断，远端停止未确认',
      recheckable: true,
      retryable: true,
    }
  }
  return {
    kind: 'cancelled-requested',
    tone: 'warn',
    text: '已中断 · 等待远端确认',
    recheckable: false,
    retryable: false,
  }
}

/**
 * 判断远端终态是否为失败类（执行状态 error / refusal / unconfirmed，上游 stopReason 同名）。
 * @param reason 远端终态或上游 stopReason
 * @returns 属于失败类返回 true
 */
function isRemoteFailureReason(reason: string): boolean {
  return reason === 'error' || reason === 'refusal' || reason === 'unconfirmed'
}

/**
 * 把托管轮次中仍在 streaming 的助手消息收敛为终态消息状态（done / error / cancelled）。
 * @param state 会话状态
 * @param target 消息状态
 * @param errorMessage 错误说明（仅 target=error 使用）
 */
function settleManagedStreamingMessages(
  state: AcpConversationState,
  target: 'done' | 'error' | 'cancelled',
  errorMessage?: string,
): void {
  for (const msg of state.messages) {
    if (msg.role !== 'assistant' || msg.status !== 'streaming') continue
    if (msg.kind === 'compact') continue
    msg.status = target
    if (target === 'error' && errorMessage) msg.errorMessage = errorMessage
    if (target !== 'done' || msg.content) {
      for (const tc of msg.toolCalls) {
        if (tc.status === 'pending' || tc.status === 'in_progress' || tc.status === 'running') {
          tc.status = target === 'done' ? 'completed' : 'failed'
        }
      }
    }
  }
}

/**
 * 缺少终态的流结束 / 断网 / 读取失败：进入「结果待确认」，保留最后已知阶段与工具。
 * 不置成功：已收到的正文保留为 done，空白占位消息标为 error 并提示结果待确认。
 * @param state 会话状态（原地更新）
 */
export function applyExecutionUnconfirmed(state: AcpConversationState): void {
  if (isExecutionTerminal(state.executionState)) return
  const hadPartialContent = state.messages.some(
    (msg) => msg.role === 'assistant' && msg.status === 'streaming' && msg.content.trim(),
  )
  for (const msg of state.messages) {
    if (msg.role !== 'assistant' || msg.status !== 'streaming') continue
    if (msg.kind === 'compact') continue
    if (msg.content.trim()) {
      msg.status = 'done'
    } else {
      msg.status = 'error'
      msg.errorMessage = '结果待确认'
    }
  }
  void hadPartialContent
  state.executionState = 'unconfirmed'
  state.executionFinishedAt = Date.now()
}

/**
 * 由执行状态派生会话列表标记（执行中 / 待审批 / 等待回答 / 结果待确认）。
 * 明确终态成功或取消不显示标记；未跟踪（undefined）不猜测阶段。
 * @param state 执行状态
 * @returns 标记或 null
 */
export function deriveSessionExecutionMark(
  state: AcpExecutionState | undefined,
): { kind: 'running' | 'permission' | 'answer' | 'unconfirmed'; label: string } | null {
  if (state === 'running') return { kind: 'running', label: '执行中' }
  if (state === 'waiting_permission') return { kind: 'permission', label: '待审批' }
  if (state === 'waiting_answer') return { kind: 'answer', label: '等待回答' }
  if (state === 'unconfirmed') return { kind: 'unconfirmed', label: '结果待确认' }
  // 本地已中断：不再显示执行中/待处理标记，保持会话列表安静
  return null
}

/**
 * 取本轮最新一个仍在执行中的工具名（tool_executing 阶段未带 toolName 时兜底）。
 * @param state 会话状态
 * @returns 工具名；无则 undefined
 */
function resolveLatestToolName(state: AcpConversationState): string | undefined {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const msg = state.messages[i]!
    for (let j = msg.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = msg.toolCalls[j]!
      if (tc.status === 'in_progress' || tc.status === 'running' || tc.status === 'pending') {
        return tc.toolName
      }
    }
  }
  return undefined
}

/** 托管轮次单条正文分片记录 */
interface ManagedChunkRecord {
  text: string
  key: string
  source: 'post' | 'notify' | undefined
  /** GET 到达的独有分片：若之后 POST 序列覆盖了相同内容则丢弃，避免重复 */
  notifyOnly: boolean
  messageId?: string
}

/**
 * 托管轮次下把助手正文分片落入固定占位消息（managedAssistantId）。
 * - 按归一化内容计数去重：同一多字符分片只计一次（双推/重连重复丢弃），单字符允许最多 3 次；
 * - 保留不同内容与仅通知流（GET）独有分片，POST 主来源分片优先决定顺序；
 * - 不新建消息、不提前收尾，整轮只由明确终态收敛（model_done 不是轮次结束）。
 * @param state 会话状态
 * @param target 落点消息
 * @param chunkText 正文分片
 * @param source 事件来源
 * @param messageId 可选的消息 ID，记录到托管消息归属集合中
 */
function consumeManagedChunk(
  state: AcpConversationState,
  target: AcpChatMessage,
  chunkText: string,
  source: 'post' | 'notify' | undefined,
  messageId?: string,
): void {
  const now = Date.now()
  const tracker = getAgentChunkDedupTracker(state, now)
  if (messageId) {
    if (!target.messageId) target.messageId = messageId
    const idMap = (tracker.managedMessageIdsByTarget ??= new Map<string, Set<string>>())
    let idSet = idMap.get(target.id)
    if (!idSet) {
      idSet = new Set<string>()
      idMap.set(target.id, idSet)
    }
    idSet.add(messageId)
  }
  const chunksByTarget = (tracker.managedChunksByTarget ??= new Map<string, ManagedChunkRecord[]>())
  let chunks = chunksByTarget.get(target.id)
  if (!chunks) {
    chunks = target.content
      ? [
          {
            text: target.content,
            key: normalizeAgentChunkKey(target.content),
            source: undefined,
            notifyOnly: false,
            ...(target.messageId ? { messageId: target.messageId } : {}),
          },
        ]
      : []
    chunksByTarget.set(target.id, chunks)
  }
  const key = normalizeAgentChunkKey(chunkText)
  const limit = key.length <= 1 ? AGENT_CHUNK_SINGLE_CHAR_RUN_LIMIT : 1
  const sameKeyCount = chunks.filter((item) => item.key === key).length
  const scopedChunks = messageId ? chunks.filter((item) => item.messageId === messageId) : chunks
  const scopedTexts = scopedChunks.map((item) => item.text)
  const scopedAccumulated = scopedTexts.join('')
  if (
    isCoveredByAccumulatedMessage(scopedAccumulated, chunkText) ||
    isIncrementalChunkCoveredByMergedPrefix(
      tracker,
      `managed:${target.id}:${messageId ?? ''}`,
      scopedTexts,
      chunkText,
    )
  ) {
    return
  }
  if (source !== 'post') {
    // GET 通知流与 POST 双推同一内容：已经在 POST 序列中出现过则不重复追加
    if (chunks.some((item) => item.key === key && item.source === 'post')) return
    // 同一通知流重复推送（已存在且内容完全相同）不重复计数
    if (chunks.some((item) => item.key === key && item.source !== 'post')) {
      const existing = chunks.find((item) => item.key === key && item.source !== 'post')!
      existing.text = chunkText
      target.content = chunks.map((item) => item.text).join('')
      return
    }
  }
  if (key !== '' && sameKeyCount >= limit) {
    // POST 补全顺序：带同内容 POST 分片到达时，把最早一条 GET 独有记录升级为 POST 来源
    if (source === 'post') {
      const notifyItem = chunks.find((item) => item.key === key && item.notifyOnly)
      if (notifyItem) {
        notifyItem.source = 'post'
        notifyItem.notifyOnly = false
        notifyItem.text = chunkText
      }
    }
    target.content = chunks.map((item) => item.text).join('')
    return
  }
  chunks.push({
    text: chunkText,
    key,
    source,
    notifyOnly: source !== 'post',
    ...(messageId ? { messageId } : {}),
  })
  target.content = chunks.map((item) => item.text).join('')
}

/**
 * 托管轮次（node 持续持有 POST/GET 双流）下的助手消息落点：
 * 始终复用 `managedAssistantId` 对应的乐观占位消息，避免同一轮多段正文被拆成多条消息，
 * 确保只有明确终态才收敛整轮。
 * @param state 会话状态
 * @returns 落点消息；未标记托管轮次返回 undefined
 */
export function resolveManagedAssistant(state: AcpConversationState): AcpChatMessage | undefined {
  if (!state.managedAssistantId) return undefined
  return state.messages.find((msg) => msg.id === state.managedAssistantId)
}

/**
 * 判断托管轮次下的更新应落到当前 `managedAssistantId`，还是在插入了用户/teammate 消息后
 * 轮转到新的助手消息，避免把 `teammate-message` 之后的新内容继续粘在旧消息里。
 * - 若同一轮次内没有在 `managedAssistantId` 之后插入用户/`teammate`/`compact` 消息，恒返回原占位；
 * - 若插入了 `teammate` / 用户消息且原占位已有内容或工具调用，而新事件属于新 `messageId`、新工具调用或 `teammate` 后续输出，
 *   则把原占位收尾并创建新的托管助手消息（同步更新 `state.managedAssistantId`）。
 * @param state 会话状态
 * @param context 当前更新上下文
 * @returns 应落点的托管助手消息；非托管轮次返回 undefined
 */
function resolveManagedTargetForUpdate(
  state: AcpConversationState,
  context: { messageId?: string; toolCallId?: string; isToolCall?: boolean } = {},
): AcpChatMessage | undefined {
  const managed = resolveManagedAssistant(state)
  if (!managed) return undefined
  const managedIndex = state.messages.indexOf(managed)
  if (managedIndex < 0 || managedIndex >= state.messages.length - 1) {
    return managed
  }
  const trailing = state.messages.slice(managedIndex + 1)
  const hasTeammateOrCompact = trailing.some(
    (msg) => msg.kind === 'teammate' || msg.kind === 'compact',
  )
  const hasUser = trailing.some((msg) => msg.role === 'user')
  if (!hasTeammateOrCompact && !hasUser) {
    return managed
  }
  const managedHasContentOrTools = Boolean(
    managed.content || managed.thought || managed.toolCalls.length > 0,
  )
  if (!managedHasContentOrTools) {
    return managed
  }
  if (context.toolCallId && managed.toolCalls.some((tc) => tc.toolCallId === context.toolCallId)) {
    return managed
  }
  if (context.messageId) {
    const tracker = getAgentChunkDedupTracker(state, Date.now())
    const ownedIds = tracker.managedMessageIdsByTarget?.get(managed.id)
    if (managed.messageId === context.messageId || ownedIds?.has(context.messageId)) {
      return managed
    }
  }
  // 仅在插入了 teammate/compact 消息，或插入了 user 消息且收到明确新 messageId / 新 tool_call 时轮转，
  // 保留「先推正文分片、后回显 user_message_chunk 再重排」场景下的同占位合包语义。
  if (
    !hasTeammateOrCompact &&
    !context.isToolCall &&
    (!context.messageId || managed.messageId === context.messageId)
  ) {
    return managed
  }
  if (managed.status === 'streaming') {
    managed.status = 'done'
  }
  const next = ensureAssistantMessage(state, { fresh: true })
  state.managedAssistantId = next.id
  return next
}

/**
 * 将 `_meta['codebuddy.ai/memberEvent']` 与 `_meta['codebuddy.ai/parentToolCallId']` 写入助手消息（如有）。
 * @param msg 目标消息
 * @param meta 事件元数据
 */
function applyMessageMemberMeta(
  msg: AcpChatMessage,
  meta: Record<string, unknown> | undefined,
): void {
  const memberEvent = pickString(meta?.['codebuddy.ai/memberEvent'])
  if (memberEvent && !msg.memberEvent) msg.memberEvent = memberEvent
  const parentToolCallId = pickString(meta?.['codebuddy.ai/parentToolCallId'])
  if (parentToolCallId && !msg.parentToolCallId) msg.parentToolCallId = parentToolCallId
}

/** 合法的 Team 成员状态枚举 */
const VALID_TEAM_MEMBER_STATUSES = new Set<AcpTeamMemberState['status']>([
  'pending',
  'running',
  'completed',
  'failed',
  'killed',
])

/**
 * 解析 `session_info_update._meta['codebuddy.ai/teamUpdate']` 并合并进 `state.teamState`。
 * @param state 会话状态
 * @param rawTeamUpdate 原始 teamUpdate 对象
 */
function applyTeamUpdate(state: AcpConversationState, rawTeamUpdate: unknown): void {
  if (!isRecord(rawTeamUpdate)) return
  const eventType = pickString(rawTeamUpdate.type)
  if (!eventType) return
  const prev = state.teamState
  const teamName = pickString(rawTeamUpdate.teamName) ?? prev?.teamName
  let members: AcpTeamMemberState[] = prev?.members ? [...prev.members] : []
  if (Array.isArray(rawTeamUpdate.members)) {
    const parsedMembers: AcpTeamMemberState[] = []
    for (const item of rawTeamUpdate.members) {
      if (!isRecord(item)) continue
      const name = pickString(item.name)
      if (!name) continue
      const rawStatus = pickString(item.status)
      const status: AcpTeamMemberState['status'] =
        rawStatus && VALID_TEAM_MEMBER_STATUSES.has(rawStatus as AcpTeamMemberState['status'])
          ? (rawStatus as AcpTeamMemberState['status'])
          : 'pending'
      const agentType = pickString(item.agentType)
      const color = pickString(item.color)
      const description = pickString(item.description)
      const taskId = pickString(item.taskId)
      const sessionId = pickString(item.sessionId)
      const rawTokenUsage = isRecord(item.tokenUsage) ? item.tokenUsage : undefined
      let tokenUsage: AcpTeamMemberTokenUsage | undefined
      if (rawTokenUsage) {
        const usage: AcpTeamMemberTokenUsage = {}
        if (typeof rawTokenUsage.inputTokens === 'number')
          usage.inputTokens = rawTokenUsage.inputTokens
        if (typeof rawTokenUsage.outputTokens === 'number')
          usage.outputTokens = rawTokenUsage.outputTokens
        if (typeof rawTokenUsage.lastContextWindow === 'number') {
          usage.lastContextWindow = rawTokenUsage.lastContextWindow
        }
        if (Object.keys(usage).length > 0) tokenUsage = usage
      }
      const toolCallCount =
        typeof item.toolCallCount === 'number' && Number.isFinite(item.toolCallCount)
          ? item.toolCallCount
          : undefined
      parsedMembers.push({
        name,
        status,
        ...(agentType ? { agentType } : {}),
        ...(color ? { color } : {}),
        ...(description ? { description } : {}),
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(tokenUsage ? { tokenUsage } : {}),
        ...(toolCallCount !== undefined ? { toolCallCount } : {}),
      })
    }
    members = parsedMembers
  } else if (eventType === 'team_created') {
    members = []
  }

  let status: AcpTeamState['status']
  switch (eventType) {
    case 'team_created':
      status = 'created'
      break
    case 'team_busy':
      status = 'busy'
      break
    case 'team_idle':
      status = 'idle'
      break
    case 'team_deleted':
      status = 'deleted'
      break
    case 'member_status_change':
      if (prev && prev.status !== 'deleted') {
        status = prev.status
      } else {
        status = members.some((m) => m.status === 'running') ? 'busy' : 'created'
      }
      break
    default:
      status = prev?.status ?? 'created'
      break
  }

  state.teamState = {
    ...(teamName ? { teamName } : {}),
    status,
    members,
  }
}

/**
 * 判断工具入参对象中是否已包含非空 `questions` 数组。
 * @param input 工具入参
 * @returns 包含非空 questions 时返回 true
 */
function hasAskQuestions(input: unknown): boolean {
  return isRecord(input) && Array.isArray(input.questions) && input.questions.length > 0
}

/**
 * 当 `interruption_request` 或 `_meta['codebuddy.ai/interruptionRequest']` 的 `toolInput` 缺少 `questions` 时，
 * 从同消息或相邻助手消息中按 `toolCallId`（其次最近 `AskUserQuestion` `tool_call.rawInput`）补齐 `toolInput`。
 * @param state 会话状态
 * @param target 目标助手消息
 * @param toolCallId 关联工具调用 ID
 * @param toolName 关联工具名称
 * @param rawToolInput 原始 toolInput
 * @returns 补齐后的 toolInput
 */
function resolveBackfilledToolInput(
  state: AcpConversationState,
  target: AcpChatMessage,
  toolCallId: string | undefined,
  toolName: string | undefined,
  rawToolInput: unknown,
): unknown {
  if (hasAskQuestions(rawToolInput)) return rawToolInput
  const searchMessages: AcpChatMessage[] = [target]
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const msg = state.messages[i]!
    if (msg.role === 'assistant' && msg.id !== target.id) {
      searchMessages.push(msg)
    }
  }
  let candidate: AcpToolCallItem | undefined
  if (toolCallId) {
    for (const msg of searchMessages) {
      const hit = [...msg.toolCalls]
        .reverse()
        .find((tc) => tc.toolCallId === toolCallId && tc.rawInput)
      if (hit) {
        candidate = hit
        break
      }
    }
  }
  if (!candidate && toolName === 'AskUserQuestion') {
    for (const msg of searchMessages) {
      const hit = [...msg.toolCalls]
        .reverse()
        .find((tc) => tc.toolName === 'AskUserQuestion' && tc.rawInput)
      if (hit) {
        candidate = hit
        break
      }
    }
  }
  if (!candidate?.rawInput) return rawToolInput
  if (rawToolInput === undefined) return candidate.rawInput
  if (isRecord(rawToolInput) && hasAskQuestions(candidate.rawInput)) {
    return { ...candidate.rawInput, ...rawToolInput }
  }
  return rawToolInput
}

/**
 * 判断一条 ACP 中断项是否为 `AskUserQuestion` 用户提问交互。
 * @param intr ACP 中断项
 * @returns 是 AskUserQuestion 提问时返回 true
 */
export function isAskUserQuestionInterruption(
  intr: Pick<AcpInterruptionItem, 'toolName' | 'kind' | 'toolInput'>,
): boolean {
  if (intr.toolName === 'AskUserQuestion') return true
  return hasAskQuestions(intr.toolInput)
}

/**
 * 从未知结构中提取原始 questions 数组（兼容对象与 JSON 字符串）。
 * @param value toolInput 或 rawInput
 * @returns questions 原始数组（不存在时返回 null）
 */
function extractRawQuestionsArray(value: unknown): unknown[] | null {
  if (isRecord(value) && Array.isArray(value.questions) && value.questions.length > 0) {
    return value.questions
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (isRecord(parsed) && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
        return parsed.questions
      }
    } catch {
      return null
    }
  }
  return null
}

/**
 * 从 ACP 中断项（及可选工具调用列表）解析结构化的 `AskUserQuestion` 问题列表，
 * 结构与 `AgentAskQuestionPanel.vue` 消费的 `AgentAskQuestion` 完全对齐。
 * @param intr ACP 中断项
 * @param toolCalls 所在消息（或会话）的工具调用列表，用于在 `toolInput` 缺少 `questions` 时兜底
 * @returns 归一化后的问题列表
 */
export function resolveAcpInterruptionQuestions(
  intr: Pick<AcpInterruptionItem, 'toolCallId' | 'toolInput'>,
  toolCalls: readonly AcpToolCallItem[] = [],
): AgentAskQuestion[] {
  let rawQuestions = extractRawQuestionsArray(intr.toolInput)
  if (!rawQuestions && toolCalls.length > 0) {
    if (intr.toolCallId) {
      const matchedTc = [...toolCalls].reverse().find((tc) => tc.toolCallId === intr.toolCallId)
      if (matchedTc) {
        rawQuestions =
          extractRawQuestionsArray(matchedTc.rawInput) ??
          extractRawQuestionsArray(matchedTc.inputText)
      }
    }
    if (!rawQuestions) {
      const latestAskTc = [...toolCalls].reverse().find((tc) => tc.toolName === 'AskUserQuestion')
      if (latestAskTc) {
        rawQuestions =
          extractRawQuestionsArray(latestAskTc.rawInput) ??
          extractRawQuestionsArray(latestAskTc.inputText)
      }
    }
  }
  if (!rawQuestions) return []

  const parsed: AgentAskQuestion[] = []
  for (let idx = 0; idx < rawQuestions.length; idx += 1) {
    const item = rawQuestions[idx]
    if (!isRecord(item)) continue
    const header = typeof item.header === 'string' ? item.header.trim() : ''
    const rawQuestion = typeof item.question === 'string' ? item.question.trim() : ''
    const question = rawQuestion || header || `Q${idx + 1}`
    const rawOptions = Array.isArray(item.options)
      ? item.options
      : Array.isArray(item.answers)
        ? item.answers
        : []
    const options: AgentAskQuestion['options'] = []
    for (const opt of rawOptions) {
      if (typeof opt === 'string') {
        const label = opt.trim()
        if (label) options.push({ label, description: '' })
      } else if (isRecord(opt)) {
        const label = typeof opt.label === 'string' ? opt.label.trim() : ''
        const description = typeof opt.description === 'string' ? opt.description.trim() : ''
        if (label) options.push({ label, description })
      }
    }
    parsed.push({
      question,
      header,
      options,
      multiSelect: Boolean(item.multiSelect),
    })
  }
  return parsed
}

/**
 * 将 `interruption_request` 或 `_meta['codebuddy.ai/interruptionRequest']` 归并写入目标消息的 `interruptions`（去重并补齐 `toolInput`）。
 * @param state 会话状态
 * @param target 目标助手消息
 * @param payload 原始中断请求体
 * @param meta 外层事件 `_meta`
 * @param options.defaultKind 默认交互类型（`session_info_update` 通道传 `'user'`）
 * @param options.skipExecutionStateUpdate 是否跳过执行态改写（同事件已含 agentPhase 时由后者驱动）
 */
function appendInterruptionFromPayload(
  state: AcpConversationState,
  target: AcpChatMessage,
  payload: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  options: { defaultKind?: 'permission' | 'user'; skipExecutionStateUpdate?: boolean } = {},
): void {
  const interruptionId = pickString(payload.interruptionId) ?? pickString(payload.id)
  if (!interruptionId) return
  const linkedToolCallId =
    pickString(payload.toolCallId) ?? pickString(meta?.['codebuddy.ai/toolCallId'])
  const toolName = pickString(payload.toolName) ?? pickString(meta?.['codebuddy.ai/toolName'])
  const resolvedToolInput = resolveBackfilledToolInput(
    state,
    target,
    linkedToolCallId,
    toolName,
    payload.toolInput,
  )
  const existing = target.interruptions.find((item) => item.interruptionId === interruptionId)
  if (existing) {
    if (!hasAskQuestions(existing.toolInput) && hasAskQuestions(resolvedToolInput)) {
      existing.toolInput = resolvedToolInput
    }
    return
  }
  const rawOptions = Array.isArray(payload.options) ? payload.options : []
  const validOptions = rawOptions.filter(
    (opt): opt is AcpInterruptionItem['options'][number] =>
      opt === 'allow' || opt === 'allowAll' || opt === 'deny' || opt === 'rejectAndExitPlan',
  )
  const intrKind: AcpInterruptionItem['kind'] | undefined =
    payload.kind === 'permission'
      ? 'permission'
      : payload.kind === 'user'
        ? 'user'
        : options.defaultKind
  if (!options.skipExecutionStateUpdate && !isExecutionTerminal(state.executionState)) {
    if (toolName === 'AskUserQuestion' || hasAskQuestions(resolvedToolInput)) {
      state.executionState = 'waiting_answer'
      delete state.executionToolName
    } else {
      state.executionState = 'waiting_permission'
      if (toolName) {
        state.executionToolName = toolName
      }
    }
  }
  target.interruptions.push({
    interruptionId,
    ...(intrKind ? { kind: intrKind } : {}),
    ...(linkedToolCallId ? { toolCallId: linkedToolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    reason: pickString(payload.reason) ?? '需要确认后才能继续执行',
    options: validOptions.length > 0 ? validOptions : ['allow', 'deny'],
    ...(resolvedToolInput !== undefined ? { toolInput: resolvedToolInput } : {}),
  })
}

/**
 * 将单条 `SessionUpdate`（来自实时 SSE 或历史 Replay）合并进对话状态（原地可变更新以保持 Vue 响应式性能）。
 * @param state 会话状态（原地更新）
 * @param rawUpdate 原始 update / SSE params.update / replay 事件（兼容三种包裹形态）
 * @param options.isReplay 是否来自历史回放
 * @param options.source 事件来源：POST /acp 响应流（有序、主数据源）或 GET /acp 通知流（补丁，可能乱序）
 */
export function applySessionUpdate(
  state: AcpConversationState,
  rawUpdate: Record<string, unknown>,
  options: { isReplay?: boolean; source?: 'post' | 'notify' } = {},
): void {
  const update = unwrapSessionUpdate(rawUpdate)
  if (!update) return

  const kind = update.sessionUpdate
  const meta = resolveUpdateMeta(rawUpdate, update)

  if (kind === 'user_message_chunk') {
    const content = isRecord(update.content) ? update.content : undefined
    if (!content) return
    const textChunk =
      content.type === 'text' && typeof content.text === 'string'
        ? content.text
        : content.type === 'image'
          ? '[图片]'
          : ''
    if (!textChunk) return

    // 兼容 update.messageId 与两种 _meta 键：update._meta / 外层 _meta 依次兜底
    const msgId = resolveMessageId(update, meta)
    const last = state.messages[state.messages.length - 1]
    // 回放时若上一条是助手消息且尚无结束信号，先归位为 done；
    // 实时流中末尾的本地乐观占位（local-assistant-）是即将接收回复的落点，不能归位
    if (
      last &&
      last.role === 'assistant' &&
      last.status === 'streaming' &&
      !isLocalAssistantPlaceholder(last.id)
    ) {
      last.status = 'done'
    }
    const currentLast = state.messages[state.messages.length - 1]
    // 1) 本地气泡/末尾用户消息/teammate 消息遇到真实分片
    if (msgId) {
      const matchedIndex = findUserMessageIndexByMessageId(state, msgId)
      if (matchedIndex >= 0) {
        const matched = state.messages[matchedIndex]!
        if (matched.kind === 'teammate') {
          const tracker = getAgentChunkDedupTracker(state, Date.now())
          const rawMap = (tracker.teammateRawByMsgId ??= new Map<string, string>())
          let rawBuffer = rawMap.get(matched.id) ?? matched.content
          const alreadyClosed = rawBuffer.includes(TEAMMATE_CLOSE_TAG)
          if (alreadyClosed && isDuplicateUserChunk(rawBuffer, textChunk)) return
          if (isTeammateMessageText(textChunk)) {
            if (rawBuffer === textChunk || rawBuffer.startsWith(textChunk)) return
            if (textChunk.startsWith(rawBuffer)) {
              rawBuffer = textChunk
            } else if (!alreadyClosed) {
              rawBuffer += textChunk
            } else {
              return
            }
          } else if (alreadyClosed) {
            return
          } else if (textChunk.trim().length > 1 && rawBuffer.endsWith(textChunk)) {
            return
          } else {
            rawBuffer += textChunk
          }
          applyTeammateMessageToMsg(state, matched, rawBuffer)
          return
        }
        if (isDuplicateUserChunk(matched.content, textChunk)) return
        // 仅回放内同一消息的合法多分片按顺序拼接；实时流到分片只去重不拼接
        if (
          options.isReplay &&
          resolveReplayUserTargetIndex(state, matchedIndex) === matchedIndex
        ) {
          matched.content += textChunk
          if (isTeammateMessageText(matched.content)) {
            applyTeammateMessageToMsg(state, matched, matched.content)
          }
        }
        return
      }
      // 非 `<teammate-message>` 时仅在未落定尾部按同正文对齐本地乐观气泡或升级 `light:` 合成标识
      if (!isTeammateMessageText(textChunk)) {
        const sameTextUser = findTailFallbackUserMessage(state, textChunk, msgId)
        if (sameTextUser) {
          sameTextUser.messageId = msgId
          return
        }
      }
      const created = pushUserMessage(state, textChunk, msgId)
      if (isTeammateMessageText(textChunk)) {
        applyTeammateMessageToMsg(state, created, textChunk)
      }
      return
    }
    // 无 messageId：若末尾是尚未闭合的 teammate 消息且当前分片不是新 `<teammate-message>`，继续拼接
    if (currentLast && currentLast.kind === 'teammate' && !isTeammateMessageText(textChunk)) {
      const tracker = getAgentChunkDedupTracker(state, Date.now())
      const rawBuffer = tracker.teammateRawByMsgId?.get(currentLast.id)
      if (rawBuffer && !rawBuffer.includes(TEAMMATE_CLOSE_TAG)) {
        if (textChunk.trim().length > 1 && rawBuffer.endsWith(textChunk)) return
        applyTeammateMessageToMsg(state, currentLast, rawBuffer + textChunk)
        return
      }
    }
    // 无 messageId：回放阶段归并连续 chunk 为同一用户消息；实时回显仅在不重复时追加
    if (
      currentLast &&
      currentLast.role === 'user' &&
      options.isReplay &&
      !isTeammateMessageText(textChunk)
    ) {
      const prevContent = typeof currentLast.content === 'string' ? currentLast.content : ''
      if (prevContent !== textChunk && !prevContent.endsWith(textChunk)) {
        currentLast.content += textChunk
        if (isTeammateMessageText(currentLast.content)) {
          applyTeammateMessageToMsg(state, currentLast, currentLast.content)
        }
      }
      return
    }
    if (!options.isReplay && currentLast && currentLast.role === 'user') {
      if (currentLast.content.trim() === textChunk.trim()) return
    }
    const created = pushUserMessage(state, textChunk)
    if (isTeammateMessageText(textChunk)) {
      applyTeammateMessageToMsg(state, created, textChunk)
    }
    return
  }

  if (kind === 'agent_message_chunk') {
    const content = isRecord(update.content) ? update.content : undefined
    if (!content || typeof content.text !== 'string') return
    // 压缩摘要内部消息：不渲染 408KB 的 cb_summary 原文，改为一条「压缩上下文」样式消息占位
    if (isCompactInternalMessage(meta)) {
      const compactType =
        typeof meta?.['codebuddy.ai/compactType'] === 'string'
          ? meta['codebuddy.ai/compactType']
          : undefined
      const messageId =
        typeof update.messageId === 'string'
          ? update.messageId
          : typeof meta?.['codebuddy.ai/messageId'] === 'string'
            ? meta['codebuddy.ai/messageId']
            : undefined
      const existing = messageId
        ? state.messages.find((m) => m.kind === 'compact' && m.messageId === messageId)
        : undefined
      if (existing) {
        existing.createdAt = Date.now()
        return
      }
      state.messages.push({
        id: messageId ? `compact-${messageId}` : nextMessageId('assistant'),
        role: 'assistant',
        kind: 'compact',
        content: '',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        ...(messageId ? { messageId } : {}),
        ...(compactType ? { compactType } : {}),
        createdAt: Date.now(),
      })
      return
    }
    // 文本分片：按 messageId + 内容（去首尾空白）去重，保留同一消息的合法多分片拼接
    const chunkText = content.text
    if (!chunkText) return
    const messageId = resolveMessageId(update, meta)
    // 托管轮次：正文统一落入托管占位（插入用户/teammate 消息后如有新 messageId 则自动轮转）
    const managedTarget = options.isReplay
      ? undefined
      : resolveManagedTargetForUpdate(state, { messageId })
    if (managedTarget) {
      applyMessageMemberMeta(managedTarget, meta)
      consumeManagedChunk(state, managedTarget, chunkText, options.source, messageId)
      return
    }
    const lastAssistant = state.messages[state.messages.length - 1]
    const reusingLastStreaming =
      lastAssistant?.role === 'assistant' &&
      lastAssistant.status === 'streaming' &&
      !lastAssistant.kind
    const now = Date.now()
    const tracker = getAgentChunkDedupTracker(state, now)
    // 1) 同一 messageId 已归属到已有的助手消息：定位到该消息并按去重规则拼接（回放/双流交错时
    //    多分片可能以不同顺序到达，不能因为不是末尾 streaming 就丢弃）
    let target: AcpChatMessage | undefined
    if (messageId) {
      const owned = state.messages.find(
        (item) => item.role === 'assistant' && item.messageId === messageId,
      )
      if (owned) target = owned
    }
    // 2) 新 messageId 指向另一条助手消息：另起一条，避免把新消息拼到上一条流式消息末尾
    if (!target) {
      const mustStartNew =
        reusingLastStreaming &&
        Boolean(lastAssistant.content) &&
        Boolean(messageId) &&
        Boolean(lastAssistant.messageId) &&
        lastAssistant.messageId !== messageId
      target = mustStartNew
        ? ensureAssistantMessage(state, { fresh: true })
        : ensureAssistantMessage(state)
    }
    const effectiveMessageId = messageId ?? target.messageId
    // 3) 去重记录：有 messageId 按 messageId + 内容计数；无 messageId 记录目标消息最近连续相同内容
    if (effectiveMessageId) {
      recordAgentChunkArrival(tracker, effectiveMessageId, chunkText, now, options.source)
    } else {
      acceptAgentChunkWithoutId(tracker, target.id, chunkText, now)
    }
    // 4) 有 messageId 时：按该消息已计入的分片序列重建正文（双流交错到达时自动归并顺序、去重）
    if (effectiveMessageId) {
      const cur = state.messages.find((item) => item.id === target.id)
      if (cur) {
        applyMessageMemberMeta(cur, meta)
        // POST 响应流完整有序，优先以其分片序列重建；无 POST 序列时退回按到达顺序的序列
        const postChunks = tracker.byMessagePostChunks.get(effectiveMessageId)
        const chunks =
          postChunks && postChunks.length > 0
            ? postChunks
            : (tracker.byMessageChunks.get(effectiveMessageId) ?? [])
        const rebuilt = chunks.join('')
        // TTL 过期重置后的首个分片：保留已有正文并追加，避免把历史内容抹成单分片；
        // 其余情况以分片序列重建为准（解决 POST/GET 双流交错到达导致的分片乱序与重复）
        if (tracker.resetMessageIds.has(effectiveMessageId)) {
          tracker.resetMessageIds.delete(effectiveMessageId)
          cur.content = cur.content + chunkText
        } else {
          cur.content = rebuilt
        }
        cur.messageId = effectiveMessageId
      }
      return
    }
    // 无 messageId：沿用累积拼接
    const cur = state.messages.find((item) => item.id === target.id)
    if (cur) {
      applyMessageMemberMeta(cur, meta)
      cur.content = cur.content + chunkText
    }
    return
  }

  if (kind === 'agent_thought_chunk') {
    const content = isRecord(update.content) ? update.content : undefined
    if (!content || typeof content.text !== 'string') return
    const messageId = resolveMessageId(update, meta)
    const target =
      (options.isReplay ? undefined : resolveManagedTargetForUpdate(state, { messageId })) ??
      ensureAssistantMessage(state)
    applyMessageMemberMeta(target, meta)
    target.thought += content.text
    return
  }

  if (kind === 'tool_call') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (!toolCallId) return
    const managedToolTarget = options.isReplay
      ? undefined
      : resolveManagedTargetForUpdate(state, { toolCallId, isToolCall: true })
    // 若已存在同 toolCallId（例如重连补推或回放合并），原位更新所在助手消息，避免在已落定气泡后再新建重复气泡
    let ownerMsg: AcpChatMessage | undefined
    if (managedToolTarget?.toolCalls.some((item) => item.toolCallId === toolCallId)) {
      ownerMsg = managedToolTarget
    } else {
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i]!
        if (
          candidate.role === 'assistant' &&
          candidate.toolCalls.some((item) => item.toolCallId === toolCallId)
        ) {
          ownerMsg = candidate
          break
        }
      }
    }
    const target = ownerMsg ?? managedToolTarget ?? ensureAssistantMessage(state)
    applyMessageMemberMeta(target, meta)
    const rawToolName =
      typeof update.toolName === 'string'
        ? update.toolName
        : typeof meta?.['codebuddy.ai/toolName'] === 'string'
          ? meta['codebuddy.ai/toolName']
          : 'Tool'
    const title = typeof update.title === 'string' && update.title ? update.title : rawToolName
    const toolKind = typeof update.kind === 'string' ? update.kind : 'other'
    const rawStatus = typeof update.status === 'string' ? update.status : 'in_progress'
    const status = normalizeToolStatus(rawStatus)
    const inputText = formatStructuredValue(update.rawInput ?? update.input)
    const rawInput = isRecord(update.rawInput) ? update.rawInput : undefined
    const diffs = extractToolDiffs(update.content)
    const contentText = extractToolTextContent(update.content)
    const locations = Array.isArray(update.locations)
      ? update.locations.flatMap((loc) =>
          isRecord(loc) && typeof loc.path === 'string'
            ? [
                {
                  path: loc.path,
                  ...(typeof loc.line === 'number' ? { line: loc.line } : {}),
                },
              ]
            : [],
        )
      : []
    const subagentType = pickString(meta?.['codebuddy.ai/subagentType'])
    const isBackground =
      typeof meta?.['codebuddy.ai/isBackground'] === 'boolean'
        ? meta['codebuddy.ai/isBackground']
        : undefined
    const parentToolCallId = pickString(meta?.['codebuddy.ai/parentToolCallId'])
    const planContent = pickString(meta?.['codebuddy.ai/planContent'])
    const explicitMemberName = pickString(meta?.['codebuddy.ai/memberName'])
    const memberEvent = pickString(meta?.['codebuddy.ai/memberEvent'])
    const resolvedMemberName = explicitMemberName ?? memberEvent

    const existing = target.toolCalls.find((tc) => tc.toolCallId === toolCallId)
    if (existing) {
      // 已存在：仅在标题变化/非兜底名时更新，避免兜底名覆盖已有标题
      if (title && title !== rawToolName && title !== existing.title) existing.title = title
      existing.status = status
      if (inputText) existing.inputText = inputText
      if (rawInput) existing.rawInput = rawInput
      if (diffs.length > 0) existing.diffs = diffs
      if (locations.length > 0) existing.locations = locations
      if (contentText && !existing.outputText) existing.outputText = contentText
      if (meta?.['codebuddy.ai/isSubagent'] === true) existing.isSubagent = true
      if (subagentType) existing.subagentType = subagentType
      if (isBackground !== undefined) existing.isBackground = isBackground
      if (parentToolCallId) existing.parentToolCallId = parentToolCallId
      if (planContent) existing.planContent = planContent
      if (explicitMemberName) {
        existing.memberName = explicitMemberName
      } else if (memberEvent && !existing.memberName) {
        existing.memberName = memberEvent
      }
      return
    }
    target.toolCalls.push({
      toolCallId,
      toolName: rawToolName,
      title,
      kind: toolKind,
      status,
      ...(inputText ? { inputText } : {}),
      ...(contentText ? { outputText: contentText } : {}),
      ...(rawInput ? { rawInput } : {}),
      diffs,
      locations,
      ...(meta?.['codebuddy.ai/isSubagent'] === true ? { isSubagent: true } : {}),
      ...(subagentType ? { subagentType } : {}),
      ...(isBackground !== undefined ? { isBackground } : {}),
      ...(resolvedMemberName ? { memberName: resolvedMemberName } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      ...(planContent ? { planContent } : {}),
    })
    return
  }
  if (kind === 'tool_call_update') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (!toolCallId) return
    // 优先在已有助手消息中查找同 toolCallId（托管轮转后旧消息中的后台工具仍需原位更新）；
    // 未命中时再落到当前托管目标或最新助手消息
    const managedToolTarget = options.isReplay
      ? undefined
      : resolveManagedTargetForUpdate(state, { toolCallId, isToolCall: true })
    let ownerMsg: AcpChatMessage | undefined
    if (managedToolTarget?.toolCalls.some((item) => item.toolCallId === toolCallId)) {
      ownerMsg = managedToolTarget
    } else {
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i]!
        if (
          candidate.role === 'assistant' &&
          candidate.toolCalls.some((item) => item.toolCallId === toolCallId)
        ) {
          ownerMsg = candidate
          break
        }
      }
    }
    const target = ownerMsg ?? managedToolTarget ?? ensureAssistantMessage(state)
    applyMessageMemberMeta(target, meta)
    let tc = target.toolCalls.find((item) => item.toolCallId === toolCallId)
    if (!tc) {
      const fallbackName =
        typeof meta?.['codebuddy.ai/toolName'] === 'string' ? meta['codebuddy.ai/toolName'] : 'Tool'
      tc = {
        toolCallId,
        toolName: fallbackName,
        title: fallbackName,
        kind: 'other',
        status: 'running',
        diffs: [],
        locations: [],
      }
      target.toolCalls.push(tc)
    }
    const explicitMemberName = pickString(meta?.['codebuddy.ai/memberName'])
    const memberEvent = pickString(meta?.['codebuddy.ai/memberEvent'])
    if (explicitMemberName) tc.memberName = explicitMemberName
    else if (memberEvent && !tc.memberName) tc.memberName = memberEvent
    const subagentType = pickString(meta?.['codebuddy.ai/subagentType'])
    if (subagentType) tc.subagentType = subagentType
    if (typeof meta?.['codebuddy.ai/isBackground'] === 'boolean') {
      tc.isBackground = meta['codebuddy.ai/isBackground']
    }
    const parentToolCallId = pickString(meta?.['codebuddy.ai/parentToolCallId'])
    if (parentToolCallId) tc.parentToolCallId = parentToolCallId
    const planContent = pickString(meta?.['codebuddy.ai/planContent'])
    if (planContent) tc.planContent = planContent

    // ToolCallUpdate 允许携带 title/kind 覆写（OpenAPI 未强制，做兼容收敛）
    if (typeof update.title === 'string' && update.title) tc.title = update.title
    if (typeof update.kind === 'string' && update.kind) tc.kind = update.kind
    if (typeof update.status === 'string') {
      tc.status = normalizeToolStatus(update.status)
    }
    const contentText = extractToolTextContent(update.content)
    const rawOutputText = extractRawOutputText(update.rawOutput, update.toolResult)
    // 输出文本口径：结构化 toolResult/rawOutput 优先格式化（字符串原样、对象 JSON），恢复原有展示口径
    const resultText = formatStructuredValue(update.toolResult ?? update.rawOutput)
    // 输出拼接而非覆盖：同一工具可能分多条 update 逐步吐出 content
    const combinedOutput = [contentText, resultText].filter(Boolean).join('\n')
    if (rawOutputText) tc.rawOutputText = rawOutputText
    if (combinedOutput) {
      const previous = typeof tc.outputText === 'string' ? tc.outputText : ''
      // 去重：同一 toolCallId 的相同 combinedOutput 精确去重（无论是否连续到达、是否来自双流/回放重复）；
      // 不同内容按到达顺序拼接，前文末尾恰好包含的新内容不视为重复
      const now = Date.now()
      const tracker = getAgentChunkDedupTracker(state, now)
      if (!isToolOutputAlreadyApplied(tracker, toolCallId, combinedOutput, now)) {
        tc.outputText = previous ? `${previous}\n${combinedOutput}` : combinedOutput
      }
    }
    const diffs = extractToolDiffs(update.content)
    if (diffs.length > 0) tc.diffs = diffs
    if (Array.isArray(update.locations)) {
      const locations = update.locations.flatMap((loc) =>
        isRecord(loc) && typeof loc.path === 'string'
          ? [{ path: loc.path, ...(typeof loc.line === 'number' ? { line: loc.line } : {}) }]
          : [],
      )
      if (locations.length > 0) tc.locations = locations
    }
    return
  }

  if (kind === 'plan') {
    const rawEntries = Array.isArray(update.entries) ? update.entries : []
    const entries: AcpPlanEntry[] = rawEntries.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.content !== 'string') return []
      const status =
        entry.status === 'in_progress' || entry.status === 'completed' ? entry.status : 'pending'
      return [
        {
          content: entry.content,
          status,
          ...(entry.priority === 'low' || entry.priority === 'medium' || entry.priority === 'high'
            ? { priority: entry.priority }
            : {}),
        },
      ]
    })
    const target =
      (options.isReplay ? undefined : resolveManagedAssistant(state)) ??
      ensureAssistantMessage(state)
    target.plan = entries
    return
  }

  if (kind === 'interruption_request') {
    const target =
      (options.isReplay ? undefined : resolveManagedAssistant(state)) ??
      ensureAssistantMessage(state)
    appendInterruptionFromPayload(state, target, update, meta)
    return
  }

  if (kind === 'session_end') {
    const stopReason = update.stopReason
    // 明确终态只归并一次：已落定的终态不被迟到的 session_end 改写。
    // 本地已中断后，迟到结果（远端事实）不得改写本地中断标记、不得重启动画。
    if (isExecutionTerminal(state.executionState)) {
      state.agentPhase = 'idle'
      state.lastPhase = { phase: 'idle' }
      // 仅记录远端事实供展示：本地中断标记保持不变；若取消观察状态仍为未确认则维持。
      if (state.executionState === 'locally_cancelled') {
        state.remoteStopReason = typeof stopReason === 'string' ? stopReason : undefined
      }
      return
    }
    if (stopReason === 'cancelled' || stopReason === 'refusal') {
      // 中止/拒绝：把所有仍在 streaming 的助手消息归位（可能多条，如回放残留）
      for (const msg of state.messages) {
        if (msg.role !== 'assistant' || msg.status !== 'streaming') continue
        if (msg.kind === 'compact') continue
        msg.status = stopReason === 'cancelled' ? 'cancelled' : 'error'
        if (stopReason === 'refusal' && typeof update.errorMessage === 'string') {
          msg.errorMessage = update.errorMessage
        }
        for (const tc of msg.toolCalls) {
          if (tc.status === 'pending' || tc.status === 'in_progress' || tc.status === 'running') {
            tc.status = 'failed'
          }
        }
      }
      state.executionState = stopReason === 'cancelled' ? 'cancelled' : 'refusal'
      state.executionFinishedAt = Date.now()
      delete state.executionToolName
      state.agentPhase = 'idle'
      state.lastPhase = { phase: 'idle' }
      return
    }
    if (typeof stopReason === 'string' && stopReason !== 'end_turn') {
      // 枚举外的 stopReason 不当成成功：保留最后已知阶段，提示结果待确认。
      applyExecutionUnconfirmed(state)
      state.agentPhase = 'idle'
      state.lastPhase = { phase: 'idle' }
      return
    }
    const last = state.messages[state.messages.length - 1]
    if (last && last.role === 'assistant' && last.status === 'streaming') {
      last.status = 'done'
    }
    // 托管轮次下归位本轮所有仍 streaming 的助手消息（含工具调用收尾）。
    settleManagedStreamingMessages(state, 'done')
    state.executionState = 'completed'
    state.executionFinishedAt = Date.now()
    delete state.executionToolName
    // 阶段回到空闲，避免残留「等待确认/执行工具」文案
    state.agentPhase = 'idle'
    state.lastPhase = { phase: 'idle' }
    return
  }

  if (kind === 'session_info_update') {
    /**
     * `/clear`（及 `/new`）命令的会话重置通知：SDK 清空服务端上下文后，
     * 通过 session_info_update + _meta["codebuddy.ai/sessionReset"]=true 通知所有 ACP 连接。
     * 前端同步清空整条对话流、复位阶段与用量，使界面回到正常空闲态，
     * 不残留「准备中/生成中」与已清空的聊天气泡。
     */
    if (meta?.['codebuddy.ai/sessionReset'] === true) {
      state.messages = []
      state.agentPhase = 'idle'
      state.lastPhase = { phase: 'idle' }
      state.usage = undefined
      state.turnId = undefined
      state.replayingHistory = false
      delete state.teamState
      return
    }
    if (typeof update.title === 'string' && update.title) {
      state.sessionTitle = update.title
    }
    // 仅用于保活的空事件：不改变状态，避免触发无意义重渲染
    if (meta?.['codebuddy.ai/streamKeepalive'] === true) return
    if (meta?.['codebuddy.ai/historyReplay'] === 'start') {
      state.replayingHistory = true
    } else if (meta?.['codebuddy.ai/historyReplay'] === 'end') {
      state.replayingHistory = false
      const last = state.messages[state.messages.length - 1]
      if (last && last.role === 'assistant' && last.status === 'streaming') {
        last.status = 'done'
      }
    }
    if (meta?.['codebuddy.ai/teamUpdate']) {
      applyTeamUpdate(state, meta['codebuddy.ai/teamUpdate'])
    }
    const intrRequest = meta?.['codebuddy.ai/interruptionRequest']
    if (isRecord(intrRequest)) {
      const target =
        (options.isReplay ? undefined : resolveManagedAssistant(state)) ??
        ensureAssistantMessage(state)
      appendInterruptionFromPayload(state, target, intrRequest, meta, {
        defaultKind: 'user',
        skipExecutionStateUpdate: isRecord(meta?.['codebuddy.ai/agentPhase']),
      })
    }
    const phaseInfo = meta?.['codebuddy.ai/agentPhase']
    if (isRecord(phaseInfo) && typeof phaseInfo.phase === 'string') {
      const phase = phaseInfo.phase
      const toolName =
        typeof phaseInfo.toolName === 'string' && phaseInfo.toolName
          ? phaseInfo.toolName
          : undefined
      const startedAt =
        typeof phaseInfo.startedAt === 'number' && Number.isFinite(phaseInfo.startedAt)
          ? phaseInfo.startedAt
          : Date.now()
      // 本地已中断 / 已落定终态：迟到的阶段事件只记录远端已知阶段，不改回进行中，不重启动画。
      const locallyCancelled = state.executionState === 'locally_cancelled'
      if (locallyCancelled) {
        state.remotePhase = phase
        return
      }
      state.agentPhase = phase
      state.lastPhase = {
        phase,
        ...(toolName ? { toolName } : {}),
        ...(typeof phaseInfo.startedAt === 'number' ? { startedAt: phaseInfo.startedAt } : {}),
      }
      // 执行事实：model_done 只表示后处理，不是轮次结束；只有明确终态才收敛。
      if (!isExecutionTerminal(state.executionState)) {
        state.executionPhaseStartedAt = startedAt
        if (phase === 'waiting_for_permission') {
          state.executionState = 'waiting_permission'
          if (toolName) state.executionToolName = toolName
        } else if (phase === 'waiting_for_user') {
          state.executionState = 'waiting_answer'
          delete state.executionToolName
        } else {
          state.executionState = 'running'
          if (phase === 'tool_executing') {
            const fallbackTool = resolveLatestToolName(state)
            const nextTool = toolName ?? fallbackTool
            if (nextTool) state.executionToolName = nextTool
          } else {
            delete state.executionToolName
          }
        }
      }
    }
    // 权限已解决：优先按 interruptionId / toolCallId 精确匹配；回写 decision 与 answers
    if (meta?.['codebuddy.ai/permissionResolved'] === true) {
      const resolvedIntrId = pickString(meta['codebuddy.ai/interruptionId']) ?? ''
      const toolCallId =
        typeof meta['codebuddy.ai/toolCallId'] === 'string' ? meta['codebuddy.ai/toolCallId'] : ''
      const decision =
        typeof meta['codebuddy.ai/decision'] === 'string' ? meta['codebuddy.ai/decision'] : ''
      const rawAnswers = isRecord(meta['codebuddy.ai/answers'])
        ? meta['codebuddy.ai/answers']
        : isRecord(meta.answers)
          ? meta.answers
          : undefined
      let parsedAnswers: Record<string, string> | undefined
      if (rawAnswers) {
        const entries = Object.entries(rawAnswers).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        )
        if (entries.length > 0) parsedAnswers = Object.fromEntries(entries)
      }
      for (const msg of state.messages) {
        for (const intr of msg.interruptions) {
          const matchesId = resolvedIntrId
            ? intr.interruptionId === resolvedIntrId
            : !toolCallId || intr.toolCallId === toolCallId
          if (!intr.resolved && matchesId) {
            intr.resolved = true
            if (decision && !intr.decision) intr.decision = decision
            if (parsedAnswers && !intr.answers) intr.answers = parsedAnswers
          }
        }
      }
      if (
        !isExecutionTerminal(state.executionState) &&
        (state.executionState === 'waiting_permission' || state.executionState === 'waiting_answer')
      ) {
        state.executionState = 'running'
        delete state.executionToolName
      }
    }
    return
  }

  if (kind === 'usage_update') {
    const used =
      typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : null
    const size =
      typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
        ? update.size
        : null
    if (used !== null && size !== null) {
      state.usage = { used, size }
    }
    return
  }

  if (kind === 'model_update') {
    if (Array.isArray(update.availableModels)) {
      state.settings.availableModels = update.availableModels.flatMap((m) =>
        isRecord(m) && typeof m.modelId === 'string'
          ? [{ modelId: m.modelId, name: typeof m.name === 'string' ? m.name : m.modelId }]
          : [],
      )
    }
    if (typeof update.currentModelId === 'string') {
      state.settings.currentModelId = update.currentModelId
    }
    return
  }

  if (kind === 'mode_update') {
    if (Array.isArray(update.availableModes)) {
      state.settings.availableModes = update.availableModes.flatMap((m) =>
        isRecord(m) && typeof m.id === 'string'
          ? [{ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }]
          : [],
      )
    }
    return
  }

  if (kind === 'current_mode_update') {
    if (typeof update.currentModeId === 'string') {
      state.settings.currentModeId = update.currentModeId
    }
    return
  }

  if (kind === 'config_option_update') {
    if (Array.isArray(update.configOptions)) {
      state.settings.configOptions = parseConfigOptions(update.configOptions).options
    }
    return
  }

  if (kind === 'available_commands_update') {
    // 服务端每次下发全量清单，直接覆盖
    state.availableCommands = parseAvailableCommands(update.availableCommands)
  }
}

function normalizeToolStatus(raw: string): AcpToolCallItem['status'] {
  if (raw === 'completed' || raw === 'failed' || raw === 'pending' || raw === 'in_progress') {
    return raw
  }
  if (raw === 'running') return 'running'
  return 'in_progress'
}

/**
 * 将 `GET /api/v1/sessions/{id}/replay` 的事件数组还原成完整对话状态。
 */
export function buildConversationFromReplay(
  events: readonly Record<string, unknown>[],
  baseSettings: AcpSessionSettings = createEmptyAcpSettings(),
): AcpConversationState {
  const state: AcpConversationState = {
    messages: [],
    replayingHistory: false,
    settings: baseSettings,
    availableCommands: [],
  }
  for (const event of events) {
    applySessionUpdate(state, event, { isReplay: true })
  }
  // 回放结束后，所有历史助手消息都应归位为终结态
  for (const msg of state.messages) {
    if (msg.role === 'assistant' && msg.status === 'streaming') {
      msg.status = 'done'
    }
  }
  return state
}

/** `consumeAcpSseStream` 可选参数 */
export interface ConsumeAcpSseStreamOptions {
  /** 只要 `reader.read()` 收到任意数据块（含 `: keepalive` 注释帧）即触发活动回调 */
  onActivity?: () => void
}

/**
 * 增量读取 SSE 响应流，逐条解析 `data: ...` 中的 JSON-RPC 消息并回调。
 */
export async function consumeAcpSseStream(
  response: Response,
  onMessage: (message: Record<string, unknown>) => void,
  signal?: AbortSignal,
  options?: ConsumeAcpSseStreamOptions,
): Promise<void> {
  if (!response.body) throw new Error('ACP stream returned an empty response body.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  /**
   * 派发一条 SSE 事件的 data 负载：忽略心跳/注释/非 JSON，对 JSON-RPC 消息回调。
   * @param rawData 事件 data 行拼接后的文本
   */
  const dispatch = (rawData: string): void => {
    const payloadText = rawData.trim()
    if (!payloadText || payloadText === '[DONE]') return
    try {
      const parsed = JSON.parse(payloadText) as unknown
      if (isRecord(parsed)) onMessage(parsed)
    } catch {
      // 忽略心跳或非 JSON 注释块
    }
  }

  /**
   * 处理一行文本：标准 SSE 以空行分隔事件（同一事件可有多行 data 需拼接）；
   * 无空行的 NDJSON 流则每条 data 行独立成事件。
   * @param rawLine 原始行
   */
  let eventData: string[] = []
  let lineMode: 'unknown' | 'ndjson' | 'sse' = 'unknown'
  const processLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') {
      if (eventData.length > 0) {
        dispatch(eventData.join('\n'))
        eventData = []
      }
      if (lineMode === 'unknown') lineMode = 'sse'
      return
    }
    if (
      line.startsWith(':') ||
      line.startsWith('event:') ||
      line.startsWith('id:') ||
      line.startsWith('retry:')
    ) {
      return
    }
    if (!line.startsWith('data:')) return
    const value = line.slice('data:'.length).trimStart()
    if (lineMode === 'ndjson' || (lineMode === 'unknown' && eventData.length === 0)) {
      // 尚无空行分隔：按每条 data 行独立事件处理（NDJSON 兼容）
      lineMode = 'ndjson'
      dispatch(value)
      return
    }
    lineMode = 'sse'
    eventData.push(value)
  }

  try {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined)
      return
    }
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      options?.onActivity?.()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    }
    const tail = `${buffer}${decoder.decode()}`
    if (tail) {
      for (const line of tail.split(/\r?\n/)) processLine(line)
    }
    if (eventData.length > 0) {
      dispatch(eventData.join('\n'))
      eventData = []
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

const TOOL_KIND_LABELS: Record<string, string> = {
  read: '读取',
  edit: '编辑',
  execute: '执行',
  search: '搜索',
  fetch: '抓取',
  think: '思考',
  delete: '删除',
  move: '移动',
  other: '工具',
}

/** ACP 工具 kind 不在上表时按图标键兜底的中文标签 */
const THOUGHT_ICON_KEY_LABELS: Record<AcpThoughtIconKey, string> = {
  read: '读取',
  edit: '编辑',
  search: '搜索',
  fetch: '抓取',
  execute: '执行',
  send: '发送',
  delete: '删除',
  move: '移动',
  think: '思考',
  other: '工具',
}

/**
 * 将 ACP 工具调用列表映射为思考链节点。
 */
export function mapAcpToolCallsToThoughtItems(
  toolCalls: readonly AcpToolCallItem[],
): AcpThoughtChainItem[] {
  return toolCalls.map((tc) => {
    const icon = resolveAcpToolIconKey(tc)
    const kindLabel = TOOL_KIND_LABELS[tc.kind] ?? THOUGHT_ICON_KEY_LABELS[icon]
    const statusLabel =
      tc.status === 'completed' ? '已完成' : tc.status === 'failed' ? '失败' : '执行中'
    const sections: string[] = []
    if (tc.locations.length > 0) {
      sections.push(
        `位置：\n${tc.locations.map((loc) => (loc.line ? `${loc.path}:${loc.line}` : loc.path)).join('\n')}`,
      )
    }
    if (tc.inputText) {
      sections.push(`参数：\n${tc.inputText}`)
    }
    if (tc.diffs.length > 0) {
      for (const diff of tc.diffs) {
        sections.push(
          `变更文件：${diff.path}${diff.newText ? `\n--- 新内容预览 ---\n${diff.newText.slice(0, 1200)}` : ''}`,
        )
      }
    }
    if (tc.outputText) {
      sections.push(`结果：\n${tc.outputText.slice(0, 2000)}`)
    }
    const thinkContent = sections.join('\n\n')
    const status: AcpThoughtChainItem['status'] =
      tc.status === 'completed' ? 'success' : tc.status === 'failed' ? 'error' : 'loading'
    return {
      id: tc.toolCallId,
      title: `${tc.title} · ${kindLabel} · ${statusLabel}`,
      thinkTitle: tc.memberName ? `Team 成员 ${tc.memberName}` : tc.toolName,
      thinkContent,
      status,
      isCanExpand: thinkContent.length > 0,
      isDefaultExpand: false,
      toolCall: tc,
      toolKind: icon,
      icon,
    }
  })
}
