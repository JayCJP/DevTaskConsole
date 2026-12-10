import type {
  AgentPromptTemplate,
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
