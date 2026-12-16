import type {
  AgentAskQuestion,
  AgentPromptTemplate,
  AgentToolCall,
  AgentToolCatalogItem,
  AgentToolCategory,
  AgentToolRiskLevel,
  StoryContextCard,
} from '@devtask/shared'

/** 领域分组顺序（用于前端 Tab 展示） */
export const AGENT_TOOL_CATEGORY_ORDER: ReadonlyArray<{
  key: AgentToolCategory | 'all'
  label: string
}> = [
  { key: 'all', label: '全部' },
  { key: 'context', label: '上下文与刷新' },
  { key: 'tapd', label: 'TAPD' },
  { key: 'workspace', label: '工作区' },
  { key: 'instance', label: '实例' },
  { key: 'cron', label: '定时巡检' },
  { key: 'gitlab', label: 'GitLab' },
  { key: 'devops', label: 'DevOps' },
]

/** 小熊 Agent 输入框内置斜杠控制指令定义 */
export interface AgentSlashCommandItem {
  id: 'clear' | 'compact'
  command: '/clear' | '/compact'
  aliases: readonly string[]
  labelZh: string
  argumentHint?: string
  description: string
}

/** 内置斜杠控制指令清单（供 `/` 菜单展示与检索） */
export const AGENT_SLASH_COMMANDS: readonly AgentSlashCommandItem[] = Object.freeze([
  {
    id: 'compact',
    command: '/compact',
    aliases: ['/压缩'],
    labelZh: '压缩当前上下文',
    argumentHint: '[可选：聚焦说明]',
    description: '对当前会话历史做摘要压缩并释放上下文窗口，保留核心结论继续对话。',
  },
  {
    id: 'clear',
    command: '/clear',
    aliases: ['/清空'],
    labelZh: '清空当前上下文',
    description: '清空当前会话全部对话记录并重置底层模型上下文（保留标题、模型与引用卡片）。',
  },
])

export type ParsedAgentSlashCommand = { type: 'clear' } | { type: 'compact'; instructions?: string }

/**
 * 识别用户输入的斜杠控制指令（`/clear`、`/清空`、`/compact`、`/压缩`）。
 * @param rawText 用户输入框原文
 * @returns 命中控制指令时返回结构化结果，否则返回 null（按普通对话消息发送）
 */
export function parseAgentSlashCommand(rawText: string): ParsedAgentSlashCommand | null {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('/')) return null
  if (/^\/(?:clear|清空)\s*$/i.test(trimmed)) {
    return { type: 'clear' }
  }
  const compactMatch = /^\/(?:compact|压缩)(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (compactMatch) {
    const instructions = compactMatch[1]?.trim()
    return instructions ? { type: 'compact', instructions } : { type: 'compact' }
  }
  return null
}

/**
 * 将 MCP 工具格式化为可读且模型可精确识别的提示词引用片段。
 * 例如：`「按工作区批量建 MR (create_workspace_merge_requests)」`
 *
 * @param tool MCP 工具目录项（仅需中文名与短工具名）
 * @returns 插入提示词的引用文本
 */
export function formatMcpToolReference(
  tool: Pick<AgentToolCatalogItem, 'name' | 'labelZh'>,
): string {
  return `「${tool.labelZh} (${tool.name})」`
}

/**
 * 在草稿文本的光标位置插入片段；若由触发字符（如 `#`）唤起，自动移除光标紧邻的前置触发符。
 *
 * @param draft 当前输入框草稿
 * @param snippet 要插入的文本片段
 * @param cursorStart 选区起点（字符索引）
 * @param cursorEnd 选区终点（字符索引）
 * @param stripTriggerChar 可选：若光标前恰好是该字符则一并替换
 * @returns 新文本与插入后的光标位置
 */
export function insertTextAtCursor(
  draft: string,
  snippet: string,
  cursorStart: number,
  cursorEnd: number,
  stripTriggerChar?: '#' | '/',
): { text: string; nextCursor: number } {
  const safeStart = Math.max(0, Math.min(cursorStart, draft.length))
  const safeEnd = Math.max(safeStart, Math.min(cursorEnd, draft.length))
  let before = draft.slice(0, safeStart)
  const after = draft.slice(safeEnd)

  if (stripTriggerChar && before.endsWith(stripTriggerChar)) {
    before = before.slice(0, -stripTriggerChar.length)
  }

  const nextText = `${before}${snippet}${after}`
  return {
    text: nextText,
    nextCursor: before.length + snippet.length,
  }
}

/**
 * 查找提示词模板中第一个形如 `[目标分支]` 的可替换占位符范围，供填词后自动高亮选中。
 *
 * @param text 模板正文
 * @returns 首个占位符的 `[start, end)` 索引，未命中返回 `null`
 */
export function findFirstPlaceholderRange(text: string): { start: number; end: number } | null {
  const match = /\[[^[\]\n]+\]/.exec(text)
  if (!match || match.index === undefined) return null
  return { start: match.index, end: match.index + match[0].length }
}

/**
 * 按分类与关键词过滤 MCP 工具目录。
 *
 * @param tools 全量工具列表
 * @param category 当前选中的分组（`'all'` 不过滤）
 * @param query 搜索关键词（匹配中文名、工具名、分组名与作用介绍）
 * @returns 过滤后的工具列表
 */
export function filterMcpTools(
  tools: readonly AgentToolCatalogItem[],
  category: AgentToolCategory | 'all',
  query: string,
): AgentToolCatalogItem[] {
  const normalized = query.trim().toLowerCase()
  return tools.filter((tool) => {
    if (category !== 'all' && tool.category !== category) return false
    if (!normalized) return true
    return (
      tool.name.toLowerCase().includes(normalized) ||
      tool.fullName.toLowerCase().includes(normalized) ||
      tool.labelZh.toLowerCase().includes(normalized) ||
      tool.description.toLowerCase().includes(normalized) ||
      tool.categoryLabel.toLowerCase().includes(normalized)
    )
  })
}

/**
 * 依据当前已暂存的需求上下文卡状态对提示词模板做动态排序，把最贴合场景的模板排到前面。
 *
 * @param templates 全部内置提示词模板
 * @param stagedCards 当前输入框已附着的需求上下文卡列表
 * @returns 排序后的新模板数组（不修改原数组）
 */
export function rankPromptTemplates(
  templates: readonly AgentPromptTemplate[],
  stagedCards: readonly StoryContextCard[],
): AgentPromptTemplate[] {
  const hasUnboundTapd = stagedCards.some((card) => card.kind === 'tapd_unbound')
  const hasWorkspace = stagedCards.some((card) => Boolean(card.workspace))
  const hasStoppedInstance = stagedCards.some(
    (card) => Boolean(card.workspace) && (!card.instance || card.instance.status !== 'running'),
  )
  const hasFullStory = stagedCards.some((card) => card.kind === 'full_story')

  const score = (tpl: AgentPromptTemplate): number => {
    if (stagedCards.length === 0) {
      return tpl.recommendedWhen === 'always' ? 10 : 0
    }
    switch (tpl.recommendedWhen) {
      case 'tapd_unbound':
        return hasUnboundTapd ? 30 : 0
      case 'has_workspace':
        return hasWorkspace ? 25 : 0
      case 'instance_stopped':
        return hasStoppedInstance ? 20 : 0
      case 'full_story':
        return hasFullStory ? 18 : 0
      case 'always':
      default:
        return 12
    }
  }

  return [...templates].sort((a, b) => score(b) - score(a))
}

/**
 * 将 MCP 工具风险级别映射为简洁中文标签。
 * @param risk 工具风险等级
 * @returns 面向用户的权限标签
 */
export function toolRiskLabel(risk: AgentToolRiskLevel): string {
  if (risk === 'read_auto') return '只读自动'
  if (risk === 'local_low') return '本地低风险'
  return '需审批'
}

/** 判断工具入参预览是否为空（空串或 `{}`），为空时可省略代码块以减少视觉噪声 */
export function isEmptyToolParams(paramsPreview: string | undefined): boolean {
  if (!paramsPreview) return true
  const trimmed = paramsPreview.trim()
  return trimmed === '' || trimmed === '{}'
}

/** 格式化工具入参 JSON 便于在 Data Inset 中阅读 */
export function formatToolParamsDisplay(paramsPreview: string | undefined): string {
  if (!paramsPreview) return ''
  const trimmed = paramsPreview.trim()
  if (!trimmed || trimmed === '{}') return ''
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return trimmed
  }
}

/** 工具输出解包与摘要结果 */
export interface FormattedToolResult {
  summary: string
  formatted: string
}

/**
 * 解包 MCP 工具常见的 `[{"type":"text","text":"..."}]` 双重转义信封并格式化内层 JSON，
 * 同时提取一行简洁摘要，避免整屏原始转义字符串淹没正文回复。
 *
 * @param raw 工具结果原始预览字符串
 * @returns 简洁摘要与适合 Data Inset 展示的格式化内容
 */
export function formatToolResultDisplay(raw: string | undefined): FormattedToolResult {
  if (!raw || !raw.trim()) {
    return { summary: '执行完成', formatted: '' }
  }
  const trimmed = raw.trim()
  let unwrapped = trimmed

  // 尝试解包标准 MCP content 块数组（含尾部被截断的非完整 JSON 兜底）
  if (trimmed.startsWith('[{"type":"text","text":"')) {
    try {
      const parsed = JSON.parse(trimmed) as Array<{ type?: string; text?: string }>
      const texts = parsed
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text!)
      if (texts.length > 0) unwrapped = texts.join('\n')
    } catch {
      // 若已被服务端 1200 字符截断，尝试手动解包前缀与转义符
      const inner = trimmed.slice('[{"type":"text","text":"'.length)
      unwrapped = inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n')
    }
  }

  let formatted = unwrapped
  let summary = ''
  try {
    const jsonVal: unknown = JSON.parse(unwrapped)
    formatted = JSON.stringify(jsonVal, null, 2)
    if (Array.isArray(jsonVal)) {
      summary = `返回 ${jsonVal.length} 条记录`
    } else if (typeof jsonVal === 'object' && jsonVal !== null) {
      const rec = jsonVal as Record<string, unknown>
      if (Array.isArray(rec.cards)) summary = `返回 ${rec.cards.length} 张需求上下文卡`
      else if (Array.isArray(rec.bugs)) summary = `返回 ${rec.bugs.length} 条缺陷`
      else if (rec.bug && typeof rec.bug === 'object') {
        const b = rec.bug as Record<string, unknown>
        summary =
          `缺陷 #${String(b.id ?? '').slice(-7)} · ${String(b.statusLabel ?? b.status ?? '')}`.trim()
      } else if (
        rec.story &&
        typeof rec.story === 'object' &&
        typeof rec.tapdStoryId === 'string'
      ) {
        const s = rec.story as Record<string, unknown>
        summary = `需求 #${rec.tapdStoryId.slice(-7)} · ${String(s.title ?? '')}`.trim()
      } else if (Array.isArray(rec.workspaces)) summary = `返回 ${rec.workspaces.length} 个工作区`
      else if (Array.isArray(rec.stories)) summary = `返回 ${rec.stories.length} 条需求`
      else if (Array.isArray(rec.crons)) summary = `返回 ${rec.crons.length} 条定时巡检`
      else if (Array.isArray(rec.builds)) summary = `返回 ${rec.builds.length} 条构建记录`
      else {
        const keys = Object.keys(rec)
        summary = `返回结构化结果（${keys.slice(0, 3).join(' / ')}${keys.length > 3 ? ' 等' : ''}）`
      }
    }
  } catch {
    // JSON 解析失败：可能是被服务端截断的半截 JSON，也可能是纯文本（如 Bash Stdout）。
    // 半截 JSON 若直接取第一行当摘要，会变成「一串代码/JSON 字符串」，这里优先按顶层键
    // 提取语义摘要，并把 formatted 美化成可读的换行缩进，避免整屏转义串。
    const truncatedSummary = summarizeTruncatedJson(unwrapped)
    if (truncatedSummary) {
      summary = truncatedSummary
      formatted = prettifyTruncatedJson(unwrapped)
    } else {
      const firstLine =
        unwrapped
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? ''
      summary = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine || '执行完成'
    }
  }

  return {
    summary: summary || '执行完成',
    formatted,
  }
}

/**
 * 从被截断的半截 JSON 中提取语义摘要。
 *
 * 服务端会把工具结果截断到 1200 字符，导致 `JSON.parse` 失败；此时不能把原文当摘要。
 * 通过匹配顶层对象键，给出「N 张需求卡 / N 条 MR（已截断）」这类人话摘要。
 *
 * @param text 解包后仍无法解析的 JSON 文本
 * @returns 语义摘要，无法识别时返回 null
 */
function summarizeTruncatedJson(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  const keyLabels: Array<[RegExp, string]> = [
    [/"cards"\s*:\s*\[/, '张需求上下文卡'],
    [/"bugs"\s*:\s*\[/, '条缺陷'],
    [/"mergeRequests"\s*:\s*\[/, '个合并请求'],
    [/"projects"\s*:\s*\[/, '个项目'],
    [/"crons"\s*:\s*\[/, '条定时巡检'],
    [/"tasks"\s*:\s*\[/, '条定时巡检'],
    [/"workspaces"\s*:\s*\[/, '个工作区'],
    [/"stories"\s*:\s*\[/, '条需求'],
    [/"builds"\s*:\s*\[/, '条构建记录'],
    [/"issues"\s*:\s*\[/, '个问题'],
  ]
  for (const [pattern, label] of keyLabels) {
    if (pattern.test(trimmed)) {
      // 尽量从截断文本里数出已出现的元素个数（按 "cardId"/"id" 等典型键计数）
      const count = (trimmed.match(/"(?:cardId|id|tapdStoryId)"\s*:/g) ?? []).length
      const prefix = count > 0 ? `${count}+ ` : ''
      return `${prefix}${label}（结果过长已截断）`
    }
  }
  // 任意对象/数组形式的截断结果都不再把原始 JSON 当摘要
  if (trimmed.startsWith('[')) return '列表结果（过长已截断）'
  return '结构化结果（过长已截断）'
}

/**
 * 把被截断的半截 JSON 美化成可读的多行文本，便于在 Data Inset 区查看。
 * 不做完整解析，只在结构分隔符后插入换行与缩进，保证任意截断片段都能处理。
 *
 * @param text 解包后的半截 JSON 文本
 * @returns 换行缩进后的可读文本
 */
function prettifyTruncatedJson(text: string): string {
  let out = ''
  let indent = 0
  let inString = false
  let escaped = false
  const pad = () => '  '.repeat(indent)
  for (const ch of text.trim()) {
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '{' || ch === '[') {
      indent += 1
      out += ch + '\n' + pad()
    } else if (ch === '}' || ch === ']') {
      indent = Math.max(0, indent - 1)
      out += '\n' + pad() + ch
    } else if (ch === ',') {
      out += ',\n' + pad()
    } else if (ch === ':') {
      out += ': '
    } else {
      out += ch
    }
  }
  return out
}

/**
 * 将 SDK 报告的工具名解析为展示用「中文动作名 + 去前缀短名」。
 * @param toolName 原始工具名（如 `mcp__devtask__list_story_context_cards` 或 `Bash`）
 * @param catalogTools 服务端目录列表
 * @returns 中文名与规范短名
 */
export function resolveToolDisplayName(
  toolName: string,
  catalogTools: readonly AgentToolCatalogItem[],
): { labelZh: string; shortName: string } {
  const shortName = toolName.startsWith('mcp__devtask__')
    ? toolName.slice('mcp__devtask__'.length)
    : toolName
  const matched = catalogTools.find((t) => t.name === shortName || t.fullName === toolName)
  if (matched) return { labelZh: matched.labelZh, shortName: matched.name }
  if (shortName === 'Bash') return { labelZh: '执行 Shell 命令', shortName: 'Bash' }
  if (shortName === 'Read') return { labelZh: '读取文件', shortName: 'Read' }
  if (shortName === 'Edit' || shortName === 'MultiEdit') {
    return { labelZh: '编辑文件', shortName }
  }
  if (shortName === 'Write') return { labelZh: '写入文件', shortName: 'Write' }
  if (shortName === 'Glob' || shortName === 'Grep' || shortName === 'LS') {
    return { labelZh: '检索工作区文件', shortName }
  }
  if (shortName === 'AskUserQuestion') {
    return { labelZh: '向你提问确认', shortName: 'AskUserQuestion' }
  }
  return { labelZh: shortName, shortName }
}

/**
 * 从 `AskUserQuestion` 工具调用中解析结构化问题列表（优先使用服务端透传的 `approval.questions`，
 * 兼容旧记录回退解析 `paramsPreview` JSON）。
 * @param tc 工具调用记录
 * @returns 归一化后的问题列表
 */
export function resolveAskQuestions(
  tc: Pick<AgentToolCall, 'approval' | 'paramsPreview'>,
): AgentAskQuestion[] {
  const fromApproval = tc.approval?.questions
  if (Array.isArray(fromApproval) && fromApproval.length > 0) {
    return fromApproval.map((q) => ({
      question: q.question,
      header: q.header ?? '',
      options: (q.options ?? []).map((opt) => ({
        label: opt.label,
        description: opt.description ?? '',
      })),
      multiSelect: Boolean(q.multiSelect),
    }))
  }
  try {
    const raw = JSON.parse(tc.paramsPreview) as { questions?: unknown }
    if (!raw || !Array.isArray(raw.questions)) return []
    const parsed: AgentAskQuestion[] = []
    for (let idx = 0; idx < raw.questions.length; idx += 1) {
      const item = raw.questions[idx]
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const header = typeof record.header === 'string' ? record.header.trim() : ''
      const rawQuestion = typeof record.question === 'string' ? record.question.trim() : ''
      const question = rawQuestion || header || `Q${idx + 1}`
      const rawOptions = Array.isArray(record.options)
        ? record.options
        : Array.isArray(record.answers)
          ? record.answers
          : []
      const options: AgentAskQuestion['options'] = []
      for (const opt of rawOptions) {
        if (typeof opt === 'string') {
          const label = opt.trim()
          if (label) options.push({ label, description: '' })
        } else if (opt && typeof opt === 'object') {
          const optRecord = opt as Record<string, unknown>
          const label = typeof optRecord.label === 'string' ? optRecord.label.trim() : ''
          const description =
            typeof optRecord.description === 'string' ? optRecord.description.trim() : ''
          if (label) options.push({ label, description })
        }
      }
      parsed.push({
        question,
        header,
        options,
        multiSelect: Boolean(record.multiSelect),
      })
    }
    return parsed
  } catch {
    return []
  }
}
