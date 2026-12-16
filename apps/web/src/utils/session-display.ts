import type { CodeBuddySessionCost } from '@devtask/shared'

/**
 * 把会话更新时间（Unix 毫秒）格式化为紧凑的相对/绝对时间。
 * @param timestamp Unix 毫秒
 * @param now 当前时间（测试注入）
 * @returns 如「刚刚」「5 分钟前」「14:02」「12-03」
 */
export function formatSessionTime(timestamp: number, now: number = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '未知'
  const diff = now - timestamp
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  const date = new Date(timestamp)
  const today = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (date.toDateString() === today.toDateString()) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 生成会话成本摘要文案（积分 / token / 模型调用次数）。
 * @param cost 会话成本账本
 * @returns 展示文案与悬停说明；无数据时返回 null
 */
export function summarizeSessionCost(
  cost: CodeBuddySessionCost | null | undefined,
): { label: string; title: string } | null {
  if (!cost) return null
  const total = cost.total
  const usage = total.usage ?? {}
  const tokens =
    typeof usage.totalTokens === 'number'
      ? usage.totalTokens
      : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
  const parts: string[] = []
  if (total.hasCredits) parts.push(`${Number(total.credits.toFixed(2))} 积分`)
  if (tokens > 0) parts.push(`${formatTokens(tokens)} tokens`)
  if (total.modelCalls > 0) parts.push(`${total.modelCalls} 次调用`)
  if (!parts.length) return null
  return {
    label: parts.join(' · '),
    title: `会话成本（${cost.source === 'live' ? '实时' : '已持久化'}）：${parts.join('，')}`,
  }
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}
