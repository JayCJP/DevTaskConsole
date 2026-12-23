/**
 * 实例页路由查询参数辅助：把当前选中的 Story / 会话同步到 URL，刷新后可回到原会话。
 */
import type { LocationQuery, LocationQueryRaw } from 'vue-router'

/**
 * 计算同步选中 Story / 会话后的路由查询参数（保留其他无关参数）。
 * 参数已与当前选中一致时返回 null，避免无意义的路由替换与重复打开。
 * @param query 当前路由查询参数
 * @param storyId 选中的需求 ID
 * @param sessionId 选中的会话 ID（为空表示仅选中 Story，移除会话参数）
 * @returns 新的查询参数；无需变更时返回 null
 */
export function nextSelectionQuery(
  query: LocationQuery,
  storyId: string,
  sessionId = '',
): LocationQueryRaw | null {
  const current = {
    storyId: typeof query.storyId === 'string' ? query.storyId : '',
    sessionId: typeof query.sessionId === 'string' ? query.sessionId : '',
  }
  if (current.storyId === storyId && current.sessionId === sessionId) return null
  const nextQuery: LocationQueryRaw = { ...query, storyId }
  if (sessionId) nextQuery.sessionId = sessionId
  else delete nextQuery.sessionId
  return nextQuery
}
