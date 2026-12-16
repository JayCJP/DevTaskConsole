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
  agentPhase?: string
  replayingHistory: boolean
  settings: AcpSessionSettings
}

export interface AcpThoughtChainItem {
  id: string
  title: string
  thinkTitle: string
  thinkContent: string
  status: 'loading' | 'success' | 'error'
  isCanExpand: boolean
  isDefaultExpand: boolean
  toolCall: AcpToolCallItem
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
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
    // 回放阶段相同 messageId 或连续 user chunk 合并；实时多页面回显且已有相同正文则去重
    if (
      currentLast &&
      currentLast.role === 'user' &&
      ((msgId && currentLast.messageId === msgId) ||
        (!msgId && !options.isReplay && currentLast.content === textChunk))
    ) {
      if (msgId && currentLast.messageId === msgId && currentLast.content !== textChunk) {
        currentLast.content += textChunk
      }
      return
    }
    if (currentLast && currentLast.role === 'user' && options.isReplay && !msgId) {
      currentLast.content += textChunk
      return
    }

    state.messages.push({
      id: msgId ?? nextMessageId('user'),
      role: 'user',
      content: textChunk,
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'done',
      ...(msgId ? { messageId: msgId } : {}),
      createdAt: Date.now(),
    })
    return
  }

  if (kind === 'agent_message_chunk') {
    const content = isRecord(update.content) ? update.content : undefined
    if (!content || typeof content.text !== 'string') return
    if (meta?.isCompactInternal === true) return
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
    const diffs = extractToolDiffs(update.content)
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
      existing.title = title
      existing.status = status
      if (inputText) existing.inputText = inputText
      if (diffs.length > 0) existing.diffs = diffs
      if (locations.length > 0) existing.locations = locations
      return
    }

    target.toolCalls.push({
      toolCallId,
      toolName: rawToolName,
      title,
      kind: toolKind,
      status,
      ...(inputText ? { inputText } : {}),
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
      tc = {
        toolCallId,
        toolName:
          typeof meta?.['codebuddy.ai/toolName'] === 'string'
            ? meta['codebuddy.ai/toolName']
            : 'Tool',
        title:
          typeof meta?.['codebuddy.ai/toolName'] === 'string'
            ? meta['codebuddy.ai/toolName']
            : 'Tool',
        kind: 'other',
        status: 'running',
        diffs: [],
        locations: [],
      }
      target.toolCalls.push(tc)
    }
    if (typeof update.status === 'string') {
      tc.status = normalizeToolStatus(update.status)
    }
    const contentText = extractToolTextContent(update.content)
    const resultText = formatStructuredValue(update.toolResult ?? update.rawOutput)
    const combinedOutput = contentText || resultText
    if (combinedOutput) tc.outputText = combinedOutput
    const diffs = extractToolDiffs(update.content)
    if (diffs.length > 0) tc.diffs = diffs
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
    target.interruptions.push({
      interruptionId,
      ...(typeof meta?.['codebuddy.ai/toolCallId'] === 'string'
        ? { toolCallId: meta['codebuddy.ai/toolCallId'] }
        : {}),
      ...(typeof update.toolName === 'string' ? { toolName: update.toolName } : {}),
      reason: typeof update.reason === 'string' ? update.reason : '需要确认后才能继续执行',
      options: validOptions.length > 0 ? validOptions : ['allow', 'deny'],
      ...(update.toolInput !== undefined ? { toolInput: update.toolInput } : {}),
    })
    return
  }

  if (kind === 'session_end') {
    const last = state.messages[state.messages.length - 1]
    if (last && last.role === 'assistant') {
      const stopReason = update.stopReason
      if (stopReason === 'cancelled') {
        last.status = 'cancelled'
      } else if (stopReason === 'refusal') {
        last.status = 'error'
        if (typeof update.errorMessage === 'string') last.errorMessage = update.errorMessage
      } else {
        last.status = 'done'
      }
      // 未完成工具若被中止则标记为 failed
      if (stopReason === 'cancelled' || stopReason === 'refusal') {
        for (const tc of last.toolCalls) {
          if (tc.status === 'pending' || tc.status === 'in_progress' || tc.status === 'running') {
            tc.status = 'failed'
          }
        }
      }
    }
    return
  }

  if (kind === 'session_info_update') {
    if (typeof update.title === 'string' && update.title) {
      state.sessionTitle = update.title
    }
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
    }
    if (meta?.['codebuddy.ai/permissionResolved'] === true) {
      const toolCallId =
        typeof meta['codebuddy.ai/toolCallId'] === 'string' ? meta['codebuddy.ai/toolCallId'] : ''
      for (const msg of state.messages) {
        for (const intr of msg.interruptions) {
          if (!toolCallId || intr.toolCallId === toolCallId) {
            intr.resolved = true
          }
        }
      }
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

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return
    const payloadText = line.slice('data:'.length).trim()
    if (!payloadText || payloadText === '[DONE]') return
    try {
      const parsed = JSON.parse(payloadText) as unknown
      if (isRecord(parsed)) onMessage(parsed)
    } catch {
      // 忽略心跳或非 JSON 注释块
    }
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

/**
 * 将 ACP 工具调用列表映射为 Element-Plus-X `ThoughtChain` 节点。
 */
export function mapAcpToolCallsToThoughtItems(
  toolCalls: readonly AcpToolCallItem[],
): AcpThoughtChainItem[] {
  return toolCalls.map((tc) => {
    const kindLabel = TOOL_KIND_LABELS[tc.kind] ?? '工具'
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
    }
  })
}
