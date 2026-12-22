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

/** 回放测试用例里手动控制完成时机的 loader 结果类型 */
type FakeReplay = { events: string[] }

/**
 * 创建按会话 ID 区分结果的手动加载器：每次调用挂起，测试按 sessionId 逐个完成，避免并发读取结果串号。
 * @returns `loaderFor(sessionId)` 返回对应会话的 loader；`resolve(sessionId, events)` 完成该会话最近一次挂起读取
 */
function createPerSessionControlledReplay(): {
  loaderFor: (sessionId: string) => () => Promise<FakeReplay>
  resolve: (sessionId: string, events: string[]) => void
} {
  const pendingBySession = new Map<string, Array<(value: FakeReplay) => void>>()
  const loaderFor = (sessionId: string) => () => {
    return new Promise<FakeReplay>((resolve) => {
      const queue = pendingBySession.get(sessionId) ?? []
      queue.push(resolve)
      pendingBySession.set(sessionId, queue)
    })
  }
  const resolve = (sessionId: string, events: string[]) => {
    const next = pendingBySession.get(sessionId)?.shift()
    if (!next) throw new Error(`测试预期会话 ${sessionId} 有挂起中的在途回放读取`)
    next({ events })
  }
  return { loaderFor, resolve }
}

/**
 * 构造一个手动控制完成时机的回放 loader：每次调用都会挂起，直到测试显式 resolve，便于模拟在途读取。
 * @returns `loader` 交给被测读取函数；`resolveAll` 统一完成当前所有挂起调用并返回给定结果
 */
function createControlledReplayLoader(): {
  loader: ReturnType<typeof vi.fn<() => Promise<FakeReplay>>>
  resolveAll: (events: string[]) => void
} {
  const resolvers: Array<(value: FakeReplay) => void> = []
  const loader = vi.fn(
    () =>
      new Promise<FakeReplay>((resolve) => {
        resolvers.push(resolve)
      }),
  )
  return {
    loader,
    resolveAll: (events: string[]) => {
      for (const resolve of resolvers.splice(0)) resolve({ events })
    },
  }
}

describe('会话回放独立版本与在途写回竞态', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    vi.restoreAllMocks()
  })

  it('在途回放读取期间清空该会话回放，旧结果不写回缓存，下次读取重新调用上游', async () => {
    const inFlight = createControlledReplayLoader()
    const first = loadSessionReplay('story-1', 'sess-1', inFlight.loader)
    await Promise.resolve()
    expect(inFlight.loader).toHaveBeenCalledTimes(1)

    // 读取在途期间发消息/失效：清空该会话回放并推进版本
    invalidateSessionReplay('story-1', 'sess-1')
    inFlight.resolveAll(['stale'])
    const staleResult = await first
    // 本次结果仍返回给调用方，但不写回缓存
    expect(staleResult).toEqual({ events: ['stale'] })

    const refreshed = vi.fn(async () => ({ events: ['fresh'] }))
    const second = await loadSessionReplay('story-1', 'sess-1', refreshed)
    expect(refreshed).toHaveBeenCalledTimes(1)
    expect(second).toEqual({ events: ['fresh'] })
  })

  it('按需求清空会话明细时，推进该需求下所有会话的回放版本', async () => {
    const controlled = createPerSessionControlledReplay()
    const firstA = loadSessionReplay('story-1', 'sess-a', controlled.loaderFor('sess-a'))
    const firstB = loadSessionReplay('story-1', 'sess-b', controlled.loaderFor('sess-b'))
    await Promise.resolve()

    invalidateStorySessionDetails('story-1')
    controlled.resolve('sess-a', ['stale-a'])
    controlled.resolve('sess-b', ['stale-b'])
    await Promise.all([firstA, firstB])

    const reloadA = vi.fn(async () => ({ events: ['fresh-a'] }))
    const reloadB = vi.fn(async () => ({ events: ['fresh-b'] }))
    const freshA = await loadSessionReplay('story-1', 'sess-a', reloadA)
    const freshB = await loadSessionReplay('story-1', 'sess-b', reloadB)
    expect(freshA).toEqual({ events: ['fresh-a'] })
    expect(freshB).toEqual({ events: ['fresh-b'] })
    expect(reloadA).toHaveBeenCalledTimes(1)
    expect(reloadB).toHaveBeenCalledTimes(1)
  })

  it('按需求清空全部会话缓存时，拦截该需求下所有在途回放写回', async () => {
    const controlled = createPerSessionControlledReplay()
    const firstA = loadSessionReplay('story-1', 'sess-a', controlled.loaderFor('sess-a'))
    const firstB = loadSessionReplay('story-1', 'sess-b', controlled.loaderFor('sess-b'))
    await Promise.resolve()

    invalidateSessionsCache('story-1')
    controlled.resolve('sess-a', ['stale-a'])
    controlled.resolve('sess-b', ['stale-b'])
    await Promise.all([firstA, firstB])

    const reloadA = vi.fn(async () => ({ events: ['fresh-a'] }))
    const reloadB = vi.fn(async () => ({ events: ['fresh-b'] }))
    const freshA = await loadSessionReplay('story-1', 'sess-a', reloadA)
    const freshB = await loadSessionReplay('story-1', 'sess-b', reloadB)
    expect(freshA).toEqual({ events: ['fresh-a'] })
    expect(freshB).toEqual({ events: ['fresh-b'] })
    expect(reloadA).toHaveBeenCalledTimes(1)
    expect(reloadB).toHaveBeenCalledTimes(1)
  })

  it('全局清空拦截所有需求、所有会话的在途回放写回', async () => {
    const inFlightA = createControlledReplayLoader()
    const inFlightB = createControlledReplayLoader()
    const firstA = loadSessionReplay('story-1', 'sess-a', inFlightA.loader)
    const firstB = loadSessionReplay('story-2', 'sess-b', inFlightB.loader)
    await Promise.resolve()

    // 不传 storyId：全局清空
    invalidateSessionsCache()
    inFlightA.resolveAll(['stale-a'])
    inFlightB.resolveAll(['stale-b'])
    await Promise.all([firstA, firstB])

    const reloadA = vi.fn(async () => ({ events: ['fresh-a'] }))
    const reloadB = vi.fn(async () => ({ events: ['fresh-b'] }))
    await loadSessionReplay('story-1', 'sess-a', reloadA)
    await loadSessionReplay('story-2', 'sess-b', reloadB)
    expect(reloadA).toHaveBeenCalledTimes(1)
    expect(reloadB).toHaveBeenCalledTimes(1)
  })

  it('清空或失效一个会话的回放版本，不影响同需求其它会话的回放版本', async () => {
    const controlled = createPerSessionControlledReplay()
    const firstA = loadSessionReplay('story-1', 'sess-a', controlled.loaderFor('sess-a'))
    const firstB = loadSessionReplay('story-1', 'sess-b', controlled.loaderFor('sess-b'))
    await Promise.resolve()

    // 只清 sess-a：sess-b 的在途结果仍应正常写回
    invalidateSessionReplay('story-1', 'sess-a')
    controlled.resolve('sess-a', ['stale-a'])
    controlled.resolve('sess-b', ['fresh-b'])
    await Promise.all([firstA, firstB])

    // sess-b 已写回缓存，命中不再调用上游
    const afterB = vi.fn(async () => ({ events: ['unexpected'] }))
    const cachedB = await loadSessionReplay('story-1', 'sess-b', afterB)
    expect(afterB).not.toHaveBeenCalled()
    expect(cachedB).toEqual({ events: ['fresh-b'] })

    // sess-a 未写回，需要重新调用上游
    const reloadA = vi.fn(async () => ({ events: ['fresh-a'] }))
    const freshA = await loadSessionReplay('story-1', 'sess-a', reloadA)
    expect(reloadA).toHaveBeenCalledTimes(1)
    expect(freshA).toEqual({ events: ['fresh-a'] })
  })

  it('回放版本与实时会话、用量缓存版本隔离：失效回放不拦截 live/cost 在途写回，反之亦然', async () => {
    let resolveLive: ((value: { sessionId: string }) => void) | undefined
    const liveLoader = vi.fn(
      () =>
        new Promise<{ sessionId: string }>((resolve) => {
          resolveLive = resolve
        }),
    )
    let resolveCost: ((value: { totalCost: number }) => void) | undefined
    const costLoader = vi.fn(
      () =>
        new Promise<{ totalCost: number }>((resolve) => {
          resolveCost = resolve
        }),
    )
    const livePending = loadLiveSession('story-1', liveLoader)
    const costPending = loadSessionCost('story-1', 'sess-1', costLoader)
    await Promise.resolve()

    // 只失效回放（推进回放版本）：不应影响 live / cost 的在途写回
    invalidateSessionReplay('story-1', 'sess-1')
    resolveLive?.({ sessionId: 'live-fresh' })
    resolveCost?.({ totalCost: 42 })
    await Promise.all([livePending, costPending])

    const liveAgain = vi.fn(async () => ({ sessionId: 'live-unexpected' }))
    const costAgain = vi.fn(async () => ({ totalCost: -1 }))
    expect(await loadLiveSession('story-1', liveAgain)).toEqual({ sessionId: 'live-fresh' })
    expect(await loadSessionCost('story-1', 'sess-1', costAgain)).toEqual({ totalCost: 42 })
    expect(liveAgain).not.toHaveBeenCalled()
    expect(costAgain).not.toHaveBeenCalled()

    // 反向：只失效 live/cost，不应影响回放的在途写回（story 级 gen 不变）
    const inFlightReplay = createControlledReplayLoader()
    const firstReplay = loadSessionReplay('story-1', 'sess-1', inFlightReplay.loader)
    await Promise.resolve()
    invalidateLiveSession('story-1')
    invalidateSessionCost('story-1', 'sess-1')
    inFlightReplay.resolveAll(['replay-fresh'])
    await firstReplay

    const replayAgain = vi.fn(async () => ({ events: ['unexpected'] }))
    const cachedReplay = await loadSessionReplay('story-1', 'sess-1', replayAgain)
    expect(replayAgain).not.toHaveBeenCalled()
    expect(cachedReplay).toEqual({ events: ['replay-fresh'] })
  })
})
