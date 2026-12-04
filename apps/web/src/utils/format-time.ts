/**
 * 把时间值格式化为本地可读字符串。
 * 统一各组件/ composable 里散落的 `new Date(x).toLocaleString()` + 空值兜底，
 * 避免因参数类型不同（ISO 字符串 / 毫秒时间戳 / Date）各写一份。
 *
 * @param value 时间值；ISO 字符串、毫秒时间戳或 Date
 * @param fallback 无值时的占位文案，默认「未知」
 * @returns 本地时间字符串；无值时返回 fallback
 */
export function formatTime(value?: string | number | Date, fallback = '未知'): string {
  if (value === undefined || value === null || value === '') return fallback
  return new Date(value).toLocaleString()
}

/**
 * 把毫秒时间戳格式化为相对当前时间的简短描述，用于会话列表等按新旧排序的场景。
 * 分档：1 分钟内「刚刚」、1 小时内「N 分钟前」、24 小时内「N 小时前」、
 * 30 天内「N 天前」，更早则退回绝对日期。
 *
 * @param value 毫秒时间戳（Unix 毫秒，可带小数）
 * @param now 参考当前时间，默认取系统时间；传入便于测试
 * @returns 相对时间文案；无值时返回「未知」
 */
export function formatRelativeTime(value?: number, now: number = Date.now()): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '未知'
  const diff = Math.max(0, now - value)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`
  return new Date(value).toLocaleDateString()
}
