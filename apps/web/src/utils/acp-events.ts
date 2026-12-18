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
  options: { streaming?: boolean } = {},
): AcpChatMessage {
  const last = state.messages[state.messages.length - 1]
  if (last && last.role === 'assistant' && last.status === 'streaming') {
    return last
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
 * 将单条 `SessionUpdate`（来自实时 SSE 或历史 Replay）合并进对话状态（原地可变更新以保持 Vue 响应式性能）。
 */
export function applySessionUpdate(
  state: AcpConversationState,
  rawUpdate: Record<string, unknown>,
  options: { isReplay?: boolean } = {},
): void {
  const update = unwrapSessionUpdate(rawUpdate)
  if (!update) return

  const kind = update.sessionUpdate
  const meta = isRecord(update._meta) ? update._meta : undefined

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

    const msgId = typeof meta?.messageId === 'string' ? meta.messageId : undefined
    const last = state.messages[state.messages.length - 1]
    // 回放时若上一条是助手消息且尚无结束信号，先归位为 done
    if (last && last.role === 'assistant' && last.status === 'streaming') {
      last.status = 'done'
    }
    const currentLast = state.messages[state.messages.length - 1]
    // 相同 messageId 的回显：实时流式按 chunk 累加；重复整条广播（内容一致）则去重
    if (msgId) {
      if (currentLast && currentLast.role === 'user' && currentLast.messageId === msgId) {
        if (currentLast.content === textChunk) return
        if (options.isReplay) {
          currentLast.content += textChunk
        }
        return
      }
      // 实时多页面广播：最近用户消息正文相同则去重，避免「你好」变「你好你好」
      if (!options.isReplay && currentLast && currentLast.role === 'user') {
        if (currentLast.content.trim() === textChunk.trim()) {
          // 本地优化消息：补齐 messageId 便于后续增量对齐
          if (currentLast.id.startsWith('local-user-') && !currentLast.messageId) {
            currentLast.messageId = msgId
          }
          return
        }
      }
      state.messages.push({
        id: msgId,
        role: 'user',
        content: textChunk,
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        messageId: msgId,
        createdAt: Date.now(),
      })
      return
    }
    // 无 messageId：回放阶段归并连续 chunk 为同一用户消息；实时回显仅在不重复时追加
    if (currentLast && currentLast.role === 'user' && options.isReplay) {
      if (currentLast.content !== textChunk && !currentLast.content.endsWith(textChunk)) {
        currentLast.content += textChunk
      }
      return
    }
    if (!options.isReplay && currentLast && currentLast.role === 'user') {
      if (currentLast.content.trim() === textChunk.trim()) return
    }
    state.messages.push({
      id: nextMessageId('user'),
      role: 'user',
      content: textChunk,
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'done',
      createdAt: Date.now(),
    })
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
    const target = ensureAssistantMessage(state)
    target.content += content.text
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
    const resultText = formatStructuredValue(update.toolResult ?? update.rawOutput)
    // 输出拼接而非覆盖：同一工具可能分多条 update 逐步吐出 content
    const combinedOutput = [contentText, resultText].filter(Boolean).join('\n')
    if (rawOutputText) tc.rawOutputText = rawOutputText
    if (combinedOutput) {
      const previous = tc.outputText ?? ''
      // 去重：同一分片重复到达时不重复拼接
      tc.outputText =
        previous === combinedOutput
          ? previous
          : previous
            ? `${previous}\n${combinedOutput}`
            : combinedOutput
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
