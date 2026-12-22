import type { CodeBuddySession, CodeBuddySessionListResponse } from '@devtask/shared'

/** session 列表内存缓存有效期：3 小时；写操作成功后按 Story 主动更新或失效 */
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
 * 每个 Story 的写版本号：写操作（失效/删除/新增会话）递增，loader 写回前校验，
 * 避免写前启动的并发列表请求把旧值写回缓存（写后读回滚）。
 */
const genByStory = new Map<string, number>()
/**
 * 每个会话回放的独立版本号：`storyId|sessionId` → gen。
 * 与 Story 级 gen 隔离，只由回放清空/追加推进，避免在途回放 loader 把失效前的旧值写回缓存。
 * 版本号在回放读取/清空时按需登记（首次读取即登记 0），保证后续单个会话失效或按需求清空都能命中并推进。
 */
const replayGenBySession = new Map<string, number>()

/**
 * 每个 Story 的回放代次：按需求清空回放时递增，
 * genOfReplay 会把它的值叠加到该需求每个会话的版本号上，一次推进全部会话（含正在途、尚未登记过的会话）。
 */
const replayStoryGen = new Map<string, number>()

/** 全局清空版本：invalidateSessionsCache() 不传 storyId 时递增，用于拦截全部在途写回 */
let globalGen = 0

/**
 * 读取某 Story 当前的写版本号。
 * @param storyId Story ID
 * @returns 版本号
 */
function genOf(storyId: string): string {
  return `${globalGen}:${genByStory.get(storyId) ?? 0}`
}

/**
 * 读取某会话回放当前的写版本号（全局代次 + Story 回放代次 + 会话回放版本）。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 版本号
 */
function genOfReplay(key: string): string {
  const separator = key.indexOf('|')
  const storyId = separator < 0 ? key : key.slice(0, separator)
  return `${globalGen}:${replayStoryGen.get(storyId) ?? 0}:${replayGenBySession.get(key) ?? 0}`
}

/**
 * 登记某会话的回放版本（不存在时记为 0），确保后续单会话失效能命中对应版本记录。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 无返回值
 */
function registerReplayGen(key: string): void {
  if (!replayGenBySession.has(key)) replayGenBySession.set(key, 0)
}

/**
 * 递增某会话回放的写版本号（清空或追加回放后调用，让在途回放 loader 不回写旧值）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
function bumpReplayGen(storyId: string, sessionId: string): void {
  const key = `${storyId}|${sessionId}`
  replayGenBySession.set(key, (replayGenBySession.get(key) ?? 0) + 1)
}

/**
 * 递增某 Story 的回放代次（按需求清空回放时调用），让该需求全部会话版本一起前进。
 * @param storyId Story ID
 * @returns 无返回值
 */
function bumpStoryReplayGen(storyId: string): void {
  replayStoryGen.set(storyId, (replayStoryGen.get(storyId) ?? 0) + 1)
}

/**
 * 递增某 Story 的写版本号（写操作后调用，让在途 loader 不回写旧值）。
 * @param storyId Story ID
 * @returns 无返回值
 */
function bumpGen(storyId: string): void {
  genByStory.set(storyId, (genByStory.get(storyId) ?? 0) + 1)
}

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
    genByStory.clear()
    replayGenBySession.clear()
    replayStoryGen.clear()
    globalGen += 1
    return
  }
  cacheByStory.delete(storyId)
  liveByStory.delete(storyId)
  const prefix = `${storyId}|`
  for (const key of replayBySession.keys()) if (key.startsWith(prefix)) replayBySession.delete(key)
  // 推进该需求全部会话的回放版本；注意不能直接清空版本记录：清空等于版本回到 0，
  // 可能恰好等于失效前在途读取记下的版本号，导致旧值仍被写回。
  bumpStoryReplayGen(storyId)
  for (const key of costBySession.keys()) if (key.startsWith(prefix)) costBySession.delete(key)
  bumpGen(storyId)
}

/**
 * 只清某会话的历史回放缓存（reply / ACP 对话后调用；缓存不存在时 no-op）。
 * 同步推进该会话的回放版本，确保失效前启动的在途回放读取不会把旧值写回缓存。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
export function invalidateSessionReplay(storyId: string, sessionId: string): void {
  const key = `${storyId}|${sessionId}`
  replayBySession.delete(key)
  // 即使该会话从未被读取过（版本未登记），也先登记再递增，确保后续读取能看到版本变化
  registerReplayGen(key)
  bumpReplayGen(storyId, sessionId)
}

/**
 * 只清某会话的用量缓存（reply / ACP 对话后调用；缓存不存在时 no-op）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
export function invalidateSessionCost(storyId: string, sessionId: string): void {
  costBySession.delete(`${storyId}|${sessionId}`)
}

/**
 * 清某 Story 实时活会话缓存（ACP 会话结束/删除后调用；缓存不存在时 no-op）。
 * @param storyId Story ID
 * @returns 无返回值
 */
export function invalidateLiveSession(storyId: string): void {
  liveByStory.delete(storyId)
}

/**
 * 清某 Story 的全部历史回放与用量缓存（拿不到具体 sessionId 时兜底，如 ACP SSE 未解析出 sessionId）。
 * @param storyId Story ID
 * @returns 无返回值
 */
export function invalidateStorySessionDetails(storyId: string): void {
  const prefix = `${storyId}|`
  for (const key of replayBySession.keys()) if (key.startsWith(prefix)) replayBySession.delete(key)
  // 统一推进该需求下全部会话的回放版本（含在途、尚未拉取过的会话），拦截失效前启动的回放写回
  bumpStoryReplayGen(storyId)
  for (const key of costBySession.keys()) if (key.startsWith(prefix)) costBySession.delete(key)
}

/**
 * 会话列表排序比较器（与 loader 保持一致）：置顶优先，其次 updatedAt 倒序。
 * @param left 左侧会话
 * @param right 右侧会话
 * @returns 排序结果
 */
export function compareSessions(left: CodeBuddySession, right: CodeBuddySession): number {
  if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1
  return right.updatedAt - left.updatedAt
}

/**
 * 就地更新缓存里的会话名（rename 成功后调用；缓存不存在时 no-op，不触发重拉）。
 * 只改字段不重新 parse，也不触发重排（rename 不影响排序）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param name 新名称
 * @returns 无返回值
 */
export function renameCachedSession(storyId: string, sessionId: string, name: string): void {
  const cached = cacheByStory.get(storyId)
  if (!cached) return
  const target = cached.value.sessions.find((session) => session.id === sessionId)
  if (!target) return
  cached.value = {
    ...cached.value,
    sessions: cached.value.sessions.map((session) =>
      session.id === sessionId ? { ...session, name } : session,
    ),
  }
  cacheByStory.set(storyId, { at: cached.at, value: cached.value })
}

/**
 * 就地更新缓存里的置顶列表（pins 成功后调用；缓存不存在时 no-op，不触发重拉）。
 * 保留上游返回的 pinned 顺序，并按置顶优先 + updatedAt 倒序重排 sessions。
 * @param storyId Story ID
 * @param pinned 新的置顶会话 ID 数组（上游顺序）
 * @returns 无返回值
 */
export function updateCachedPins(storyId: string, pinned: string[]): void {
  const cached = cacheByStory.get(storyId)
  if (!cached) return
  const pinnedSet = new Set(pinned)
  const sessions = cached.value.sessions
    .map((session) => ({ ...session, pinned: pinnedSet.has(session.id) }))
    .sort(compareSessions)
  cacheByStory.set(storyId, { at: cached.at, value: { pinned, sessions } })
}

/**
 * 读取一个 TTL 内存缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入。
 * 写入前校验版本号：期间发生过失效/更新的（gen 变化）不回写旧值，返回本次 loader 结果。
 * @param map 缓存表
 * @param key 缓存键
 * @param loader 未命中时拉取上游的函数
 * @param ttlMs 有效期（毫秒）
 * @param genKey 版本号键（通常为 storyId；回放缓存传 `storyId|sessionId` 合成键）
 * @param genResolver 版本号解析器；缺省按 Story 级版本 genOf(genKey)，回放缓存传入 genOfReplay
 * @returns 缓存值
 */
async function readThrough<T>(
  map: Map<string, { at: number; value: unknown }>,
  key: string,
  loader: () => Promise<T>,
  ttlMs: number,
  genKey: string,
  genResolver: (genKey: string) => string = genOf,
): Promise<T> {
  const cached = map.get(key)
  if (cached && Date.now() - cached.at < ttlMs) return cached.value as T
  const before = genResolver(genKey)
  const fresh = await loader()
  // 版本号在 loader 期间变化（写操作/失效）：不写回旧值，避免覆盖新状态
  if (genResolver(genKey) === before) map.set(key, { at: Date.now(), value: fresh })
  return fresh
}

/**
 * 读取会话列表缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入缓存。
 * 写入前校验版本号，避免并发写操作（rename/pins/删除）被在途 loader 的结果回滚。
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
  const before = genOf(storyId)
  const fresh = await loader()
  if (genOf(storyId) === before) cacheByStory.set(storyId, { at: Date.now(), value: fresh })
  return fresh
}

/**
 * 读取实时活会话缓存（3 小时 TTL）。
 * @param storyId Story ID
 * @param loader 未命中时拉取上游的函数
 * @returns 实时活会话响应
 */
export async function loadLiveSession<T>(storyId: string, loader: () => Promise<T>): Promise<T> {
  return readThrough(liveByStory, storyId, loader, LIVE_SESSION_CACHE_TTL_MS, storyId)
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
  const replayKey = `${storyId}|${sessionId}`
  // 懒登记回放版本：首次读取即登记 0，之后的单会话失效（bump）与按需求清空（Story 偏移）都能拦住本次在途读取
  registerReplayGen(replayKey)
  return readThrough(
    replayBySession,
    replayKey,
    loader,
    SESSION_REPLAY_CACHE_TTL_MS,
    replayKey,
    genOfReplay,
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
  return readThrough(
    costBySession,
    `${storyId}|${sessionId}`,
    loader,
    SESSION_COST_CACHE_TTL_MS,
    `${storyId}|${sessionId}`,
  )
}
