import type { CodeBuddySessionListResponse } from '@devtask/shared'

/** session 列表内存缓存有效期：8 小时；仅在删除会话时清理对应 Story 的缓存，其余写操作不清缓存 */
export const SESSIONS_CACHE_TTL_MS = 8 * 60 * 60 * 1000

/** 按 Story 分区的缓存值：只缓存列表响应，服务不可达时由调用方直接返回错误 */
interface SessionListCache {
  at: number
  value: CodeBuddySessionListResponse
}

/** Story ID → 会话列表缓存 */
const cacheByStory = new Map<string, SessionListCache>()

/**
 * 失效某 Story 的会话列表缓存：写操作成功后调用，下次读取重新拉取上游。
 * @param storyId Story ID；不传时清空全部（服务关闭等场景）
 * @returns 无返回值
 */
export function invalidateSessionsCache(storyId?: string): void {
  if (storyId) cacheByStory.delete(storyId)
  else cacheByStory.clear()
}

/**
 * 读取会话列表缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入缓存。
 * @param storyId Story ID，作为缓存分区键
 * @param loader 缓存未命中时拉取上游列表的函数
 * @param force 为 true 时绕开缓存并刷新缓存值
 * @returns 会话列表响应
 */
export async function loadSessionsPage(
  storyId: string,
  loader: () => Promise<CodeBuddySessionListResponse>,
  force = false,
): Promise<CodeBuddySessionListResponse> {
  const now = Date.now()
  const cached = cacheByStory.get(storyId)
  if (!force && cached && now - cached.at < SESSIONS_CACHE_TTL_MS) return cached.value
  const fresh = await loader()
  cacheByStory.set(storyId, { at: Date.now(), value: fresh })
  return fresh
}
