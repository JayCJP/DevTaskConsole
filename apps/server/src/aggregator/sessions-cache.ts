import type { CodeBuddySessionListResponse } from '@devtask/shared'

/** session 列表内存缓存有效期：3 小时；仅在删除会话时清理对应 Story 的缓存，其余写操作不清缓存 */
export const SESSIONS_CACHE_TTL_MS = 3 * 60 * 60 * 1000

/** 实时活会话缓存有效期：3 小时 */
export const LIVE_SESSION_CACHE_TTL_MS = 3 * 60 * 60 * 1000
/** 历史会话回放缓存有效期：3 小时 */
export const SESSION_REPLAY_CACHE_TTL_MS = 3 * 60 * 60 * 1000
/** 会话用量缓存有效期：3 小时 */
export const SESSION_COST_CACHE_TTL_MS = 3 * 60 * 60 * 1000

/** 按 Story 分区的缓存值：只缓存列表响应，服务不可达时由调用方直接返回错误 */
interface SessionListCache {
  at: number
  value: CodeBuddySessionListResponse
}

/** Story ID → 会话列表缓存 */
const cacheByStory = new Map<string, SessionListCache>()
/** Story ID → 实时活会话缓存 */
const liveByStory = new Map<string, { at: number; value: unknown }>()
/** `storyId|sessionId` → 历史回放缓存 */
const replayBySession = new Map<string, { at: number; value: unknown }>()
/** `storyId|sessionId` → 会话用量缓存 */
const costBySession = new Map<string, { at: number; value: unknown }>()

/**
 * 失效某 Story 的会话缓存（列表、实时、回放、用量一起清）。
 * @param storyId Story ID；不传时清空全部（服务关闭等场景）
 * @returns 无返回值
 */
export function invalidateSessionsCache(storyId?: string): void {
  if (!storyId) {
    cacheByStory.clear()
    liveByStory.clear()
    replayBySession.clear()
    costBySession.clear()
    return
  }
  cacheByStory.delete(storyId)
  liveByStory.delete(storyId)
  const prefix = `${storyId}|`
  for (const key of replayBySession.keys()) if (key.startsWith(prefix)) replayBySession.delete(key)
  for (const key of costBySession.keys()) if (key.startsWith(prefix)) costBySession.delete(key)
}

/**
 * 读取一个 TTL 内存缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入。
 * @param map 缓存表
 * @param key 缓存键
 * @param loader 未命中时拉取上游的函数
 * @param ttlMs 有效期（毫秒）
 * @returns 缓存值
 */
async function readThrough<T>(
  map: Map<string, { at: number; value: unknown }>,
  key: string,
  loader: () => Promise<T>,
  ttlMs: number,
): Promise<T> {
  const cached = map.get(key)
  if (cached && Date.now() - cached.at < ttlMs) return cached.value as T
  const fresh = await loader()
  map.set(key, { at: Date.now(), value: fresh })
  return fresh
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

/**
 * 读取实时活会话缓存（3 小时 TTL）。
 * @param storyId Story ID
 * @param loader 未命中时拉取上游的函数
 * @returns 实时活会话响应
 */
export async function loadLiveSession<T>(storyId: string, loader: () => Promise<T>): Promise<T> {
  return readThrough(liveByStory, storyId, loader, LIVE_SESSION_CACHE_TTL_MS)
}

/**
 * 读取历史回放缓存（3 小时 TTL）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param loader 未命中时拉取上游的函数
 * @returns 回放响应
 */
export async function loadSessionReplay<T>(
  storyId: string,
  sessionId: string,
  loader: () => Promise<T>,
): Promise<T> {
  return readThrough(
    replayBySession,
    `${storyId}|${sessionId}`,
    loader,
    SESSION_REPLAY_CACHE_TTL_MS,
  )
}

/**
 * 读取会话用量缓存（3 小时 TTL）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param loader 未命中时拉取上游的函数
 * @returns 用量响应
 */
export async function loadSessionCost<T>(
  storyId: string,
  sessionId: string,
  loader: () => Promise<T>,
): Promise<T> {
  return readThrough(costBySession, `${storyId}|${sessionId}`, loader, SESSION_COST_CACHE_TTL_MS)
}
