import type { AgentModelCapability, AgentSessionUsage } from '@devtask/shared'

export type ContextThresholdLevel = 'normal' | 'warn' | 'danger'

export interface UsageCategorySegment {
  key: 'systemPrompt' | 'conversation' | 'tools' | 'mcp' | 'skills'
  label: string
  tokens: number
  percent: number
  colorVar: string
}

/**
 * 将 token 数格式化为紧凑可读短字符串（如 `850`、`12.4k`、`200k`、`1.25M`）。
 * @param tokens token 数量
 * @returns 紧凑字符串
 */
export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  const n = Math.trunc(tokens)
  if (n < 1_000) return String(n)
  if (n < 100_000) {
    const val = (n / 1_000).toFixed(1).replace(/\.0$/, '')
    return `${val}k`
  }
  if (n < 1_000_000) {
    return `${Math.round(n / 1_000)}k`
  }
  const val = (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')
  return `${val}M`
}

/**
 * 将积分数值格式化为稳定、无浮点毛刺的展示文本。
 * @param credits 积分数值
 * @returns 积分文本
 */
export function formatCreditsValue(credits: number): string {
  if (!Number.isFinite(credits) || credits <= 0) return '0'
  if (credits < 0.01) {
    return credits.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') || '0'
  }
  return credits.toFixed(2).replace(/\.?0+$/, '')
}

/**
 * 解析当前会话应展示的上下文窗口分母：
 * - 若未切换模型（`activeModel === usage.lastModelId` 或未指定模型），优先采信 SDK 实报 `usage.contextWindow`；
 * - 否则优先查目标模型在目录中的 `maxInputTokens`，找不到时才回退 `usage.contextWindow`。
 */
export function resolveEffectiveContextWindow(
  usage: AgentSessionUsage | undefined,
  activeModel: string | undefined,
  capabilities: readonly AgentModelCapability[],
): number | undefined {
  const targetModel = activeModel?.trim()
  const lookupCap = (modelId: string | undefined): number | undefined => {
    const id = modelId?.trim()
    if (!id || id === 'auto') return undefined
    return capabilities.find((item) => item.id === id)?.maxInputTokens
  }

  if (usage?.contextWindow !== undefined) {
    if (
      targetModel &&
      targetModel !== 'auto' &&
      usage.lastModelId &&
      targetModel !== usage.lastModelId
    ) {
      return lookupCap(targetModel) ?? usage.contextWindow
    }
    return usage.contextWindow
  }

  return lookupCap(usage?.lastModelId) ?? lookupCap(targetModel)
}

/**
 * 按占用比例计算视觉告警等级。
 * @param ratio `contextUsed / contextWindow`（0..1+）
 * @returns `'normal' | 'warn' | 'danger'`
 */
export function computeContextLevel(ratio: number | undefined): ContextThresholdLevel {
  if (ratio === undefined || !Number.isFinite(ratio)) return 'normal'
  if (ratio >= 0.9) return 'danger'
  if (ratio >= 0.75) return 'warn'
  return 'normal'
}

/**
 * 计算会话累计计费总 token 数。
 */
export function sumBilledTokens(usage: AgentSessionUsage | undefined): number {
  if (!usage) return 0
  const b = usage.billedTokens
  return b.inputTokens + b.outputTokens + b.cacheReadInputTokens + b.cacheCreationInputTokens
}

/**
 * 将 `usageByCategory` 转换为带占比与色板令牌的展示分项（按工程常用顺序排列）。
 */
export function buildUsageCategorySegments(
  usage: AgentSessionUsage | undefined,
): UsageCategorySegment[] {
  const cat = usage?.usageByCategory
  if (!cat) return []
  const items: Array<Omit<UsageCategorySegment, 'percent'>> = [
    { key: 'conversation', label: '对话历史', tokens: cat.conversation, colorVar: 'var(--brand)' },
    { key: 'systemPrompt', label: '系统提示', tokens: cat.systemPrompt, colorVar: 'var(--info)' },
    { key: 'tools', label: '内置工具', tokens: cat.tools, colorVar: 'var(--success)' },
    { key: 'mcp', label: 'MCP 工具', tokens: cat.mcp, colorVar: 'var(--warning)' },
    { key: 'skills', label: '技能摘要', tokens: cat.skills, colorVar: 'var(--text-muted)' },
  ]
  const total = items.reduce((sum, item) => sum + item.tokens, 0)
  if (total <= 0) return []
  return items
    .filter((item) => item.tokens > 0)
    .map((item) => ({
      ...item,
      percent: Math.round((item.tokens / total) * 1000) / 10,
    }))
}
