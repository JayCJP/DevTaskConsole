import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodeBuddySessionListResponse } from '@devtask/shared'
import {
  LIVE_SESSION_CACHE_TTL_MS,
  SESSION_COST_CACHE_TTL_MS,
  SESSION_REPLAY_CACHE_TTL_MS,
  SESSIONS_CACHE_TTL_MS,
  invalidateLiveSession,
  invalidateSessionCost,
  invalidateSessionReplay,
  invalidateSessionsCache,
  invalidateStorySessionDetails,
  loadLiveSession,
  loadSessionCost,
  loadSessionReplay,
  loadSessionsPage,
  renameCachedSession,
  updateCachedPins,
} from './sessions-cache.js'

/** 构造一条最小会话列表响应，仅用于缓存测试 */
function makeSessions(id: string): CodeBuddySessionListResponse {
  return {
    sessions: [
      {
        id,
        name: `session-${id}`,
        createdAt: 1,
        isCurrent: false,
        messageCount: 1,
        updatedAt: 1,
        cwd: '/tmp/workspace',
        storyId: 'story-1',
        pinned: false,
      },
    ],
    pinned: [],
  }
}

describe('会话列表内存缓存', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    vi.restoreAllMocks()
  })

  it('TTL 为 3 小时，TTL 内重复读取命中缓存不重复调用 loader', async () => {
    const loader = vi.fn(async () => makeSessions('a'))
    const first = await loadSessionsPage('story-1', loader)
    const second = await loadSessionsPage('story-1', loader)

    expect(SESSIONS_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
  })

  it('不同 Story 的缓存互相隔离', async () => {
    const loader = vi.fn(async (id: string) => makeSessions(id))
    const a = await loadSessionsPage('story-1', () => loader('a'))
    const b = await loadSessionsPage('story-2', () => loader('b'))

    expect(loader).toHaveBeenCalledTimes(2)
    expect(a.sessions[0].id).toBe('a')
    expect(b.sessions[0].id).toBe('b')
  })

  it('force 强制绕开缓存并刷新缓存值', async () => {
    const loader = vi
      .fn()
      .mockResolvedValueOnce(makeSessions('a'))
      .mockResolvedValueOnce(makeSessions('b'))

    await loadSessionsPage('story-1', loader)
    const forced = await loadSessionsPage('story-1', loader, true)
    const afterForce = await loadSessionsPage('story-1', loader)

    expect(loader).toHaveBeenCalledTimes(2)
    expect(forced.sessions[0].id).toBe('b')
    expect(afterForce.sessions[0].id).toBe('b')
  })

  it('按 Story 失效后重新调用 loader', async () => {
    const loader = vi
      .fn()
      .mockResolvedValueOnce(makeSessions('a'))
      .mockResolvedValueOnce(makeSessions('b'))

    await loadSessionsPage('story-1', loader)
    invalidateSessionsCache('story-1')
    const refreshed = await loadSessionsPage('story-1', loader)

    expect(loader).toHaveBeenCalledTimes(2)
    expect(refreshed.sessions[0].id).toBe('b')
  })

  it('不传 storyId 时清空全部缓存', async () => {
    const loader = vi.fn(async () => makeSessions('a'))
    await loadSessionsPage('story-1', loader)
    await loadSessionsPage('story-2', loader)
    invalidateSessionsCache()
    await loadSessionsPage('story-1', loader)
    await loadSessionsPage('story-2', loader)

    expect(loader).toHaveBeenCalledTimes(4)
  })
})

describe('会话子接口缓存（live / replay / cost）', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    vi.restoreAllMocks()
  })

  it('live / replay / cost 命中缓存不重复调用 loader，TTL 常量符合约定', async () => {
    const live = vi.fn(async () => ({ sessionId: 's1' }))
    const replay = vi.fn(async () => ({ events: [] }))
    const cost = vi.fn(async () => ({ totalCost: 1 }))

    await loadLiveSession('story-1', live)
    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)
    await loadSessionCost('story-1', 'sess-1', cost)

    expect(LIVE_SESSION_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(SESSION_REPLAY_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(SESSION_COST_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(live).toHaveBeenCalledTimes(1)
    expect(replay).toHaveBeenCalledTimes(1)
    expect(cost).toHaveBeenCalledTimes(1)
  })

  it('invalidateSessionsCache(storyId) 同时清掉该 Story 的列表、实时、回放、用量缓存', async () => {
    const list = vi.fn(async () => makeSessions('a'))
    const live = vi.fn(async () => ({ sessionId: 's1' }))
    const replay = vi.fn(async () => ({ events: [] }))
    const cost = vi.fn(async () => ({ totalCost: 1 }))

    await loadSessionsPage('story-1', list)
    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)
    invalidateSessionsCache('story-1')
    await loadSessionsPage('story-1', list)
    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)

    expect(list).toHaveBeenCalledTimes(2)
    expect(live).toHaveBeenCalledTimes(2)
    expect(replay).toHaveBeenCalledTimes(2)
    expect(cost).toHaveBeenCalledTimes(2)
  })

  it('其他 Story 的会话缓存不受影响', async () => {
    const replayA = vi.fn(async () => ({ events: ['a'] }))
    const replayB = vi.fn(async () => ({ events: ['b'] }))

    await loadSessionReplay('story-1', 'sess-1', replayA)
    await loadSessionReplay('story-2', 'sess-1', replayB)
    invalidateSessionsCache('story-1')

    await loadSessionReplay('story-2', 'sess-1', replayB)
    expect(replayA).toHaveBeenCalledTimes(1)
    expect(replayB).toHaveBeenCalledTimes(1)
  })
})

describe('会话缓存就地更新与版本守卫', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    vi.restoreAllMocks()
  })

  /** 构造两个会话的列表响应，供就地更新断言 */
  function makeTwoSessions(): CodeBuddySessionListResponse {
    return {
      sessions: [
        {
          id: 'a',
          name: 'session-a',
          createdAt: 1,
          isCurrent: false,
          messageCount: 1,
          updatedAt: 200,
          cwd: '/tmp/workspace',
          storyId: 'story-1',
          pinned: false,
        },
        {
          id: 'b',
          name: 'session-b',
          createdAt: 1,
          isCurrent: false,
          messageCount: 1,
          updatedAt: 100,
          cwd: '/tmp/workspace',
          storyId: 'story-1',
          pinned: false,
        },
      ],
      pinned: [],
    }
  }

  it('renameCachedSession 就地改会话名，不触发重拉；缓存不存在时 no-op', async () => {
    const loader = vi.fn(async () => makeTwoSessions())
    await loadSessionsPage('story-1', loader)
    renameCachedSession('story-1', 'a', 'new-name')

    const cached = await loadSessionsPage('story-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cached.sessions.find((s) => s.id === 'a')?.name).toBe('new-name')
    // 不存在缓存的 Story：no-op 不抛错
    expect(() => renameCachedSession('story-x', 'a', 'x')).not.toThrow()
  })

  it('updateCachedPins 重算 pinned 并按置顶优先 + updatedAt 倒序重排', async () => {
    const loader = vi.fn(async () => makeTwoSessions())
    await loadSessionsPage('story-1', loader)
    updateCachedPins('story-1', ['b'])

    const cached = await loadSessionsPage('story-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cached.pinned).toEqual(['b'])
    expect(cached.sessions[0]?.id).toBe('b')
    expect(cached.sessions[0]?.pinned).toBe(true)
    expect(cached.sessions[1]?.pinned).toBe(false)
  })

  it('loader 在途期间发生失效，旧结果不写回缓存（版本守卫）', async () => {
    let resolveFirst: ((value: CodeBuddySessionListResponse) => void) | undefined
    const first = loadSessionsPage(
      'story-1',
      () =>
        new Promise<CodeBuddySessionListResponse>((resolve) => {
          resolveFirst = resolve
        }),
    )
    await Promise.resolve()
    invalidateSessionsCache('story-1')
    resolveFirst?.(makeTwoSessions())
    await first
    // 写前启动的 loader 回来后不得写回缓存：下次读取需重新调用 loader
    const secondLoader = vi.fn(async () => makeTwoSessions())
    await loadSessionsPage('story-1', secondLoader)
    expect(secondLoader).toHaveBeenCalledTimes(1)
  })

  it('invalidateSessionReplay / Cost / Live / StorySessionDetails 只清对应项', async () => {
    const live = vi.fn(async () => ({ sessionId: 's1' }))
    const replay = vi.fn(async () => ({ events: [] }))
    const cost = vi.fn(async () => ({ totalCost: 1 }))

    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)
    invalidateSessionReplay('story-1', 'sess-1')
    invalidateSessionCost('story-1', 'sess-1')
    invalidateLiveSession('story-1')
    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)
    expect(live).toHaveBeenCalledTimes(2)
    expect(replay).toHaveBeenCalledTimes(2)
    expect(cost).toHaveBeenCalledTimes(2)

    invalidateStorySessionDetails('story-1')
    await loadSessionReplay('story-1', 'sess-1', replay)
    expect(replay).toHaveBeenCalledTimes(3)
  })
})
