/**
 * CodeBuddy ACP（Agent Client Protocol）与 Sessions Replay 事件解析工具。
 * 统一处理实时 SSE（NDJSON JSON-RPC）与历史回放（`GET /sessions/:id/replay`），
 * 将离散的 SessionUpdate 增量归并成可渲染的对话消息流。
 */

export interface AcpModelOption {
  modelId: string
  name: string
}

export interface AcpModeOption {
  id: string
  name: string
}

export interface AcpConfigOption {
  type: 'select'
  id: string
  name: string
  description?: string | null
  category?: string | null
  currentValue: string
  options: Array<{ value: string; name: string; description?: string | null }>
}

/** ACP 下发的可用斜杠命令（含 Skill），来自 `available_commands_update` */
export interface AcpAvailableCommand {
  /** 命令名，不含前导 `/`（可含连字符、冒号、中文） */
  name: string
  /** 命令说明，缺失时为空串 */
  description: string
  /** 参数输入提示（如 `[prompt]`） */
  inputHint?: string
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
  memberName?: string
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
  toolCallId?: string
  toolName?: string
  reason: string
  options: Array<'allow' | 'allowAll' | 'deny' | 'rejectAndExitPlan'>
  toolInput?: unknown
  resolved?: boolean
  decision?: string
}

export interface AcpChatMessage {
  id: string
  role: 'user' | 'assistant'
  /** 消息样式类型：普通消息不填，'compact' 表示上下文压缩提示（compact 内部摘要） */
  kind?: 'compact'
  /** 压缩类型（仅 kind='compact' 时，如 pre-message-auto） */
  compactType?: string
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

export interface AcpConversationState {
  messages: AcpChatMessage[]
  sessionTitle?: string
  /** Agent 执行阶段（OpenAPI AgentPhaseInfo.phase），由 session_info_update 推送 */
  agentPhase?: string
  /** 最近一次阶段事件携带的完整信息（含 toolName / startedAt），用于精细化文案 */
  lastPhase?: AcpPhaseInfo
  /** 最近一次 usage_update 的上下文用量（used/size），用于展示进度与上下文占比 */
  usage?: { used: number; size: number }
  /** 当前流式输出所属的 turn 轮次（每次 prompt 自增），用于判断哪些旧消息需要归位 */
  turnId?: number
  replayingHistory: boolean
  settings: AcpSessionSettings
  /** 当前会话可用的斜杠命令清单（ACP `available_commands_update` 全量下发） */
  availableCommands: AcpAvailableCommand[]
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
  /** 无 messageId 分片：最近一次计入的快照（按目标消息区分） */
  noId?: AgentChunkLastApplied & { messageKey: string }
  /** toolCallId -> 已应用到 outputText 的 combinedOutput 精确集合（按内容精确去重，不看是否连续到达） */
  toolOutputApplied: Map<string, ToolOutputAppliedEntry>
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
 * 解析 `available_commands_update` 中的 availableCommands 列表（容错丢弃非法条目）。
 * @param rawList 原始 availableCommands 数组（未知类型时视为空）
 * @returns 归一化后的命令清单，保持服务端顺序
 */
function parseAvailableCommands(rawList: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(rawList)) return []
  const result: AcpAvailableCommand[] = []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    const name = pickString(item.name)?.trim()
    if (!name) continue
    const input = isRecord(item.input) ? item.input : undefined
    const inputHint = input ? pickString(input.hint)?.trim() : undefined
    result.push({
      name,
      description: typeof item.description === 'string' ? item.description : '',
      ...(inputHint ? { inputHint } : {}),
    })
  }
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

  if (isRecord(result.models)) {
    const rawModels = Array.isArray(result.models.availableModels)
      ? result.models.availableModels
      : []
    next.availableModels = rawModels.flatMap((m) =>
      isRecord(m) && typeof m.modelId === 'string'
        ? [{ modelId: m.modelId, name: typeof m.name === 'string' ? m.name : m.modelId }]
        : [],
    )
    if (typeof result.models.currentModelId === 'string') {
      next.currentModelId = result.models.currentModelId
    }
  }

  if (isRecord(result.modes)) {
    const rawModes = Array.isArray(result.modes.availableModes) ? result.modes.availableModes : []
    next.availableModes = rawModes.flatMap((m) =>
      isRecord(m) && typeof m.id === 'string'
        ? [{ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }]
        : [],
    )
    if (typeof result.modes.currentModeId === 'string') {
      next.currentModeId = result.modes.currentModeId
    }
  }

  if (Array.isArray(result.configOptions)) {
    next.configOptions = parseConfigOptions(result.configOptions)
  }

  return next
}

function parseConfigOptions(rawList: unknown[]): AcpConfigOption[] {
  return rawList.flatMap((item): AcpConfigOption[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.currentValue !== 'string') {
      return []
    }
    const rawOptions = Array.isArray(item.options) ? item.options : []
    const options = rawOptions.flatMap((opt) =>
      isRecord(opt) && typeof opt.value === 'string'
        ? [
            {
              value: opt.value,
              name: typeof opt.name === 'string' ? opt.name : opt.value,
              ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
            },
          ]
        : [],
    )
    return [
      {
        type: 'select',
        id: item.id,
        name: typeof item.name === 'string' ? item.name : item.id,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(typeof item.category === 'string' ? { category: item.category } : {}),
        currentValue: item.currentValue,
        options,
      },
    ]
  })
}

let msgSeq = 0
function nextMessageId(prefix: 'user' | 'assistant'): string {
  msgSeq += 1
  return `acp-${prefix}-${Date.now()}-${msgSeq}`
}

function ensureAssistantMessage(
  state: AcpConversationState,
  options: { streaming?: boolean; fresh?: boolean } = {},
): AcpChatMessage {
  const last = state.messages[state.messages.length - 1]
  if (!options.fresh && last && last.role === 'assistant' && last.status === 'streaming') {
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

/**
 * 判断是否为需要与真实用户分片对齐的本地用户消息（本地乐观气泡）。
 * 发送提示词产生 `local-user-` 前缀，轻量 reply 产生 `light-user-` 前缀，两者都需要
 * 在收到真实 `user_message_chunk` 时补齐 messageId，避免同一条消息重复渲染。
 * @param id 消息 id
 * @returns 是本地用户消息气泡时为 true
 */
function isLocalUserMessageId(id: string): boolean {
  return id.startsWith('local-user-') || id.startsWith('light-user-')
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
 * 按 messageId 查找已存在的用户消息下标（优先最近一条）。
 * 用于回放/追加增量混合重建、双流回显时定位同一条用户消息，避免重复渲染。
 * @param state 会话状态
 * @param msgId 消息 ID
 * @returns 命中的消息下标；未命中返回 -1
 */
function findUserMessageIndexByMessageId(state: AcpConversationState, msgId: string): number {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const msg = state.messages[index]!
    if (msg.role === 'user' && msg.messageId === msgId) return index
  }
  return -1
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
 * 从后往前查找正文相同的用户消息（真实回显或本地气泡均可）：
 * 发送提示词后本地气泡之后紧跟乐观助手占位，真实用户回显到达时末尾已不是用户消息，
 * 需要向前定位以去重对齐；通知流先到真实回显时，同一正文的本地气泡也不应重复出现。
 * @param state 会话状态
 * @param textChunk 最近到达的用户消息正文
 * @returns 命中的用户消息；未命中返回 undefined
 */
function findLatestUserMessageByContent(
  state: AcpConversationState,
  textChunk: string,
): AcpChatMessage | undefined {
  const target = textChunk.trim()
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const msg = state.messages[index]!
    if (msg.role === 'user' && msg.content.trim() === target) return msg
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
  key: string,
  now: number,
  source?: 'post' | 'notify',
): void {
  let counts = tracker.byMessageContentCount.get(messageId)
  if (!counts) {
    counts = new Map()
    tracker.byMessageContentCount.set(messageId, counts)
  }
  const seenCount = counts.get(key) ?? 0
  // 多字符分片：同 messageId 同内容只接受 1 次（双流/重连重复直接丢弃）；
  // 单字符分片（如「哈」「哈」「哈」）允许 3 次（连续相同字符是流式输出的合法形态）
  const limit = key.length <= 1 ? AGENT_CHUNK_SINGLE_CHAR_RUN_LIMIT : 1
  // POST 主数据源分片始终进入有序 POST 序列（通知流可能乱序/先到，不能让它决定最终顺序）
  if (source === 'post') {
    const postList = tracker.byMessagePostChunks.get(messageId) ?? []
    if (!postList.includes(key)) postList.push(key)
    tracker.byMessagePostChunks.set(messageId, postList)
  }
  if (seenCount >= limit) {
    // 重复分片不进入到达序列；调用方仍会触发一次重建（返回类型为 void，调用方不依赖布尔结果）
    return
  }
  counts.set(key, seenCount + 1)
  tracker.byMessageId.set(messageId, {
    text: key,
    runLength: seenCount + 1,
    messageKey: tracker.byMessageId.get(messageId)?.messageKey ?? '',
    updatedAt: now,
  })
  const list = tracker.byMessageChunks.get(messageId) ?? []
  list.push(key)
  tracker.byMessageChunks.set(messageId, list)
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
    // 1) 本地气泡/末尾用户消息遇到真实分片：内容相同直接去重并补齐 messageId；不同则按新消息处理
    if (msgId) {
      // 先按 messageId 查找已对齐的用户消息（回放+追加增量重复、双流回显、上一轮已补齐的本地气泡）
      const matchedIndex = findUserMessageIndexByMessageId(state, msgId)
      if (matchedIndex >= 0) {
        const matched = state.messages[matchedIndex]!
        if (isDuplicateUserChunk(matched.content, textChunk)) return
        // 仅回放内同一消息的合法多分片按顺序拼接；实时流到分片只去重不拼接
        if (
          options.isReplay &&
          resolveReplayUserTargetIndex(state, matchedIndex) === matchedIndex
        ) {
          matched.content += textChunk
        }
        return
      }
      // 已存在同正文的用户消息（含通知流先到的真实回显、本地气泡）：去重不新增；
      // 本地气泡（local-user- / light-user-）补齐 messageId 便于后续增量对齐
      const sameTextUser = findLatestUserMessageByContent(state, textChunk)
      if (sameTextUser) {
        if (isLocalUserMessageId(sameTextUser.id) && !sameTextUser.messageId) {
          sameTextUser.messageId = msgId
        }
        return
      }
      pushUserMessage(state, textChunk, msgId)
      return
    }
    // 无 messageId：回放阶段归并连续 chunk 为同一用户消息；实时回显仅在不重复时追加
    if (currentLast && currentLast.role === 'user' && options.isReplay) {
      const prevContent = typeof currentLast.content === 'string' ? currentLast.content : ''
      if (prevContent !== textChunk && !prevContent.endsWith(textChunk)) {
        currentLast.content += textChunk
      }
      return
    }
    if (!options.isReplay && currentLast && currentLast.role === 'user') {
      if (currentLast.content.trim() === textChunk.trim()) return
    }
    pushUserMessage(state, textChunk)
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
    const lastAssistant = state.messages[state.messages.length - 1]
    const reusingLastStreaming =
      lastAssistant?.role === 'assistant' && lastAssistant.status === 'streaming'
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
      const contentKey = normalizeAgentChunkKey(chunkText)
      recordAgentChunkArrival(tracker, effectiveMessageId, contentKey, now, options.source)
    } else {
      acceptAgentChunkWithoutId(tracker, target.id, chunkText, now)
    }
    // 4) 有 messageId 时：按该消息已计入的分片序列重建正文（双流交错到达时自动归并顺序、去重）
    if (effectiveMessageId) {
      const cur = state.messages.find((item) => item.id === target.id)
      if (cur) {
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
      cur.content = cur.content + chunkText
    }
    return
  }

  if (kind === 'agent_thought_chunk') {
    const content = isRecord(update.content) ? update.content : undefined
    if (!content || typeof content.text !== 'string') return
    const target = ensureAssistantMessage(state)
    target.thought += content.text
    return
  }

  if (kind === 'tool_call') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (!toolCallId) return
    const target = ensureAssistantMessage(state)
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
      if (typeof meta?.['codebuddy.ai/memberName'] === 'string') {
        existing.memberName = meta['codebuddy.ai/memberName']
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
      ...(typeof meta?.['codebuddy.ai/memberName'] === 'string'
        ? { memberName: meta['codebuddy.ai/memberName'] }
        : {}),
    })
    return
  }
  if (kind === 'tool_call_update') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (!toolCallId) return
    const target = ensureAssistantMessage(state)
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
    const target = ensureAssistantMessage(state)
    target.plan = entries
    return
  }

  if (kind === 'interruption_request') {
    const interruptionId = typeof update.interruptionId === 'string' ? update.interruptionId : ''
    if (!interruptionId) return
    const target = ensureAssistantMessage(state)
    if (target.interruptions.some((item) => item.interruptionId === interruptionId)) return
    const rawOptions = Array.isArray(update.options) ? update.options : []
    const validOptions = rawOptions.filter(
      (opt): opt is AcpInterruptionItem['options'][number] =>
        opt === 'allow' || opt === 'allowAll' || opt === 'deny' || opt === 'rejectAndExitPlan',
    )
    const linkedToolCallId =
      pickString(update.toolCallId) ?? pickString(meta?.['codebuddy.ai/toolCallId'])
    target.interruptions.push({
      interruptionId,
      ...(linkedToolCallId ? { toolCallId: linkedToolCallId } : {}),
      ...(typeof update.toolName === 'string' ? { toolName: update.toolName } : {}),
      reason: typeof update.reason === 'string' ? update.reason : '需要确认后才能继续执行',
      options: validOptions.length > 0 ? validOptions : ['allow', 'deny'],
      ...(update.toolInput !== undefined ? { toolInput: update.toolInput } : {}),
    })
    return
  }

  if (kind === 'session_end') {
    const stopReason = update.stopReason
    if (stopReason === 'cancelled' || stopReason === 'refusal') {
      // 中止/拒绝：把所有仍在 streaming 的助手消息归位（可能多条，如回放残留）
      for (const msg of state.messages) {
        if (msg.role !== 'assistant' || msg.status !== 'streaming') continue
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
      state.agentPhase = 'idle'
      state.lastPhase = { phase: 'idle' }
      return
    }
    const last = state.messages[state.messages.length - 1]
    if (last && last.role === 'assistant' && last.status === 'streaming') {
      last.status = 'done'
    }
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
    const phaseInfo = meta?.['codebuddy.ai/agentPhase']
    if (isRecord(phaseInfo) && typeof phaseInfo.phase === 'string') {
      state.agentPhase = phaseInfo.phase
      state.lastPhase = {
        phase: phaseInfo.phase,
        ...(typeof phaseInfo.toolName === 'string' && phaseInfo.toolName
          ? { toolName: phaseInfo.toolName }
          : {}),
        ...(typeof phaseInfo.startedAt === 'number' ? { startedAt: phaseInfo.startedAt } : {}),
      }
    }
    // 权限已解决：优先按 toolCallId 精确匹配；仅当带 decision 时放宽到最近一条未解决审批
    if (meta?.['codebuddy.ai/permissionResolved'] === true) {
      const toolCallId =
        typeof meta['codebuddy.ai/toolCallId'] === 'string' ? meta['codebuddy.ai/toolCallId'] : ''
      const decision =
        typeof meta['codebuddy.ai/decision'] === 'string' ? meta['codebuddy.ai/decision'] : ''
      for (const msg of state.messages) {
        for (const intr of msg.interruptions) {
          if (!intr.resolved && (!toolCallId || intr.toolCallId === toolCallId)) {
            intr.resolved = true
            if (decision && !intr.decision) intr.decision = decision
          }
        }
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
      state.settings.configOptions = parseConfigOptions(update.configOptions)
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

/**
 * 增量读取 SSE 响应流，逐条解析 `data: ...` 中的 JSON-RPC 消息并回调。
 */
export async function consumeAcpSseStream(
  response: Response,
  onMessage: (message: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!response.body) throw new Error('ACP stream returned an empty response body.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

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
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (done) break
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
