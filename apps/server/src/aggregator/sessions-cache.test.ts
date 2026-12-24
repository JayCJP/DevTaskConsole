import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodeBuddySessionListResponse } from '@devtask/shared'
import {
  LIVE_SESSION_CACHE_TTL_MS,
  PENDING_REPLAY_TTL_MS,
  REPLAY_APPEND_LOG,
  REPLAY_MAX_BYTES,
  REPLAY_MAX_EVENTS,
  REPLAY_MAX_SESSIONS,
  REPLAY_SEEN_MAX,
  REPLAY_SEEN_TTL_MS,
  SESSION_COST_CACHE_TTL_MS,
  SESSION_REPLAY_CACHE_TTL_MS,
  SESSIONS_CACHE_TTL_MS,
  appendSessionReplayEvents,
  getReplayCacheStats,
  getReplayLogSink,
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
  resetReplayCacheStats,
  setReplayLogSink,
  updateCachedPins,
  type ReplayLogSink,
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

  it('replay / cost 命中缓存不重复调用 loader，TTL 常量符合约定；live 取消 3 小时长期缓存改为实时单飞', async () => {
    const live = vi.fn(async () => ({ sessionId: 's1' }))
    const replay = vi.fn(async () => ({ events: [] }))
    const cost = vi.fn(async () => ({ totalCost: 1 }))

    await loadLiveSession('story-1', live)
    await loadLiveSession('story-1', live)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionReplay('story-1', 'sess-1', replay)
    await loadSessionCost('story-1', 'sess-1', cost)
    await loadSessionCost('story-1', 'sess-1', cost)

    expect(LIVE_SESSION_CACHE_TTL_MS).toBe(0)
    expect(SESSION_REPLAY_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(SESSION_COST_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(live).toHaveBeenCalledTimes(2)
    expect(replay).toHaveBeenCalledTimes(1)
    expect(cost).toHaveBeenCalledTimes(1)
  })

  it('loadLiveSession 并发调用仍合并为单飞请求', async () => {
    let resolveLive: ((value: { sessionId: string }) => void) | undefined
    const live = vi.fn(
      () =>
        new Promise<{ sessionId: string }>((resolve) => {
          resolveLive = resolve
        }),
    )

    const p1 = loadLiveSession('story-1', live)
    const p2 = loadLiveSession('story-1', live)
    await Promise.resolve()
    expect(live).toHaveBeenCalledTimes(1)
    resolveLive?.({ sessionId: 's-concurrent' })
    expect(await Promise.all([p1, p2])).toEqual([
      { sessionId: 's-concurrent' },
      { sessionId: 's-concurrent' },
    ])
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

/** 记录事件形态的回放结果（ticket 02 回放追加测试使用） */
type FakeRecordReplay = { sessionId: string; events: Record<string, unknown>[] }

/**
 * 构造一个手动控制完成时机的记录事件回放 loader（与 `createControlledReplayLoader` 同思路，
 * 但事件类型为记录对象，便于回放追加相关用例断言）。
 * @returns `loader` 交给被测读取函数；`resolveAll` 统一完成当前所有挂起调用并返回给定事件数组
 */
function createControlledRecordReplayLoader(): {
  loader: ReturnType<typeof vi.fn<() => Promise<FakeRecordReplay>>>
  resolveAll: (events: Record<string, unknown>[]) => void
} {
  const resolvers: Array<(value: FakeRecordReplay) => void> = []
  const loader = vi.fn(
    () =>
      new Promise<FakeRecordReplay>((resolve) => {
        resolvers.push(resolve)
      }),
  )
  return {
    loader,
    resolveAll: (events: Record<string, unknown>[]) => {
      for (const resolve of resolvers.splice(0)) resolve({ sessionId: 'sess-1', events })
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

    const costAgain = vi.fn(async () => ({ totalCost: -1 }))
    expect(await loadCostResult()).toEqual({ totalCost: 42 })
    expect(costAgain).not.toHaveBeenCalled()

    async function loadCostResult() {
      return loadSessionCost('story-1', 'sess-1', costAgain)
    }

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

  it('同一版本并发读取 replay 与 cost 时单飞合并，只调用一次上游 loader', async () => {
    const controlledReplay = createControlledReplayLoader()
    const r1 = loadSessionReplay('story-1', 'sess-1', controlledReplay.loader)
    const r2 = loadSessionReplay('story-1', 'sess-1', controlledReplay.loader)
    await Promise.resolve()
    expect(controlledReplay.loader).toHaveBeenCalledTimes(1)
    controlledReplay.resolveAll(['single-flight'])
    expect(await Promise.all([r1, r2])).toEqual([
      { events: ['single-flight'] },
      { events: ['single-flight'] },
    ])

    let resolveCost: ((value: { totalCost: number }) => void) | undefined
    const costLoader = vi.fn(
      () =>
        new Promise<{ totalCost: number }>((resolve) => {
          resolveCost = resolve
        }),
    )
    const c1 = loadSessionCost('story-1', 'sess-1', costLoader)
    const c2 = loadSessionCost('story-1', 'sess-1', costLoader)
    await Promise.resolve()
    expect(costLoader).toHaveBeenCalledTimes(1)
    resolveCost?.({ totalCost: 88 })
    expect(await Promise.all([c1, c2])).toEqual([{ totalCost: 88 }, { totalCost: 88 }])
  })
})

/**
 * 构造一次回放加载结果：带 `events` 数组的响应，与游标 `cwd` 便于断言完整性。
 * @param events 回放事件数组
 * @returns 回放响应对象
 */
function makeReplay(events: Record<string, unknown>[]): {
  sessionId: string
  events: Record<string, unknown>[]
} {
  return { sessionId: 'sess-1', events }
}

/**
 * 构造一条规范的历史回放事件（全量读取结果里的形态）。
 * @param id 事件唯一文本
 * @returns 回放事件对象
 */
function replayEvent(id: string): Record<string, unknown> {
  return {
    type: 'sessionUpdate',
    sessionId: 'sess-1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: id } },
  }
}

/**
 * 构造一条带稳定消息 ID 的消息分片事件。
 * @param messageId 消息 ID
 * @param text 文本分片内容
 * @param metaKey 消息 ID 使用的元数据键（裸 `messageId` 或 `codebuddy.ai/messageId`）
 * @returns 回放事件对象
 */
function chunkEvent(
  messageId: string,
  text: string,
  metaKey: 'messageId' | 'codebuddy.ai/messageId' = 'codebuddy.ai/messageId',
): Record<string, unknown> {
  return {
    type: 'sessionUpdate',
    sessionId: 'sess-1',
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: { [metaKey]: messageId },
    },
  }
}

/**
 * 构造一条工具调用事件。
 * @param toolCallId 工具调用 ID
 * @param text 工具标题/输入文本
 * @param kind `tool_call` 或 `tool_call_update`
 * @returns 回放事件对象
 */
function toolEvent(
  toolCallId: string,
  text: string,
  kind: 'tool_call' | 'tool_call_update' = 'tool_call',
): Record<string, unknown> {
  return {
    type: 'sessionUpdate',
    sessionId: 'sess-1',
    update: {
      sessionUpdate: kind,
      toolCallId,
      toolName: 'Bash',
      title: text,
    },
  }
}

/** 提取事件数组里文本内容，便于断言顺序与内容 */
function textsOf(events: Record<string, unknown>[]): string[] {
  return events.map((event) => {
    const update = event.update as { content?: { text?: string }; title?: string } | undefined
    return update?.content?.text ?? update?.title ?? ''
  })
}

describe('回放缓存增量追加（append / pending / 上限 / 统计 / 日志）', () => {
  afterEach(() => {
    vi.useRealTimers()
    setReplayLogSink(undefined)
  })

  beforeEach(() => {
    invalidateSessionsCache()
    resetReplayCacheStats()
    setReplayLogSink(undefined)
    vi.restoreAllMocks()
  })

  it('导出上限常量符合设计约定', () => {
    expect(REPLAY_MAX_EVENTS).toBe(5000)
    expect(REPLAY_MAX_BYTES).toBe(2 * 1024 * 1024)
    expect(REPLAY_MAX_SESSIONS).toBe(50)
    expect(REPLAY_SEEN_TTL_MS).toBe(30 * 60 * 1000)
    expect(REPLAY_SEEN_MAX).toBe(2000)
    expect(PENDING_REPLAY_TTL_MS).toBe(60 * 1000)
    expect(SESSION_REPLAY_CACHE_TTL_MS).toBe(3 * 60 * 60 * 1000)
    expect(REPLAY_APPEND_LOG).toEqual({
      ok: 'REPLAY_APPEND_OK',
      pending: 'REPLAY_APPEND_PENDING',
      dedupDropped: 'REPLAY_APPEND_DEDUP_DROPPED',
      fallback: 'REPLAY_APPEND_FALLBACK',
      loaderSkippedWrite: 'REPLAY_APPEND_LOADER_SKIPPED_WRITE',
      // ticket 04：轻量回复确认超时日志码（设计 §3.8 / §7 P5）
      replyConfirmTimeout: 'REPLAY_REPLY_CONFIRM_TIMEOUT',
    })
  })

  it('缓存命中时按序追加事件，刷新最近写入时间与估算字节，并输出 OK 日志', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    const seed = replayEvent('history')
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([seed]))
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    const before = getReplayCacheStats()
    vi.advanceTimersByTime(1_000)
    const first = replayEvent('first')
    const second = replayEvent('second')
    const result = appendSessionReplayEvents('story-1', 'sess-1', [first, second], {
      source: 'acp',
    })

    expect(result).toEqual({ status: 'appended', appended: 2, dropped: 0 })
    expect(logs.map((entry) => entry.code)).toEqual([REPLAY_APPEND_LOG.ok])
    expect(logs[0]?.payload).toMatchObject({
      storyId: 'story-1',
      sessionId: 'sess-1',
      source: 'acp',
      count: 2,
      dropped: 0,
    })
    expect(Number(logs[0]?.payload.bytes)).toBeGreaterThan(0)

    // 追加后回放内容按序累加；再次读取命中缓存，不再调用上游
    const loader = vi.fn(async () => makeReplay([replayEvent('unexpected')]))
    const replay = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).not.toHaveBeenCalled()
    expect(replay.events).toHaveLength(3)
    expect(textsOf(replay.events)).toEqual(['history', 'first', 'second'])

    // 统计：条目数、估算字节、追加次数
    const after = getReplayCacheStats()
    expect(after.entries).toBe(1)
    expect(after.appended).toBe(1)
    expect(after.appendedEvents).toBe(2)
    expect(after.pendingSessions).toBe(0)
    expect(after.bytes).toBe(
      before.bytes +
        Buffer.byteLength(JSON.stringify(first)) +
        Buffer.byteLength(JSON.stringify(second)),
    )
  })

  it('缓存未命中只写待合并队列，不创建回放缓存并推进回放版本；下次读取合并后写回并清空队列', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    const pendingEvent = replayEvent('pending-1')
    const result = appendSessionReplayEvents('story-1', 'sess-1', [pendingEvent], {
      source: 'acp',
    })
    expect(result).toEqual({ status: 'pending', appended: 1, dropped: 0 })
    expect(logs.map((entry) => entry.code)).toEqual([REPLAY_APPEND_LOG.pending])
    expect(logs[0]?.payload).toMatchObject({
      storyId: 'story-1',
      sessionId: 'sess-1',
      source: 'acp',
      count: 1,
      dropped: 0,
    })
    // 未命中不创建回放缓存，只留待合并队列
    let stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.bytes).toBe(0)
    expect(stats.pendingSessions).toBe(1)
    expect(stats.pendingEvents).toBe(1)

    // 未命中期间读取：loader 仅调用一次，结果包含合并后的待合并事件，并写回缓存、清空队列
    const loader = vi.fn(async () => makeReplay([replayEvent('history')]))
    const first = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(first.events)).toEqual(['history', 'pending-1'])

    stats = getReplayCacheStats()
    expect(stats.entries).toBe(1)
    expect(stats.pendingSessions).toBe(0)
    expect(stats.pendingEvents).toBe(0)

    // 再次读取命中缓存，loader 不再调用；待合并事件只出现一次
    const second = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(second.events)).toEqual(['history', 'pending-1'])
  })

  it('待合并队列 60 秒过期后清理：过期事件不并入下一次全量读取', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('expired-event')], {
      source: 'acp',
    })
    expect(getReplayCacheStats().pendingSessions).toBe(1)

    vi.advanceTimersByTime(PENDING_REPLAY_TTL_MS)
    const loader = vi.fn(async () => makeReplay([replayEvent('history')]))
    const result = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(textsOf(result.events)).toEqual(['history'])
    expect(getReplayCacheStats().pendingSessions).toBe(0)
    expect(getReplayCacheStats().pendingExpired).toBe(1)
  })

  it('待合并队列在窗口内跨多次追加按事件身份去重', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    const event = chunkEvent('msg-dup', 'hello')
    const first = appendSessionReplayEvents('story-1', 'sess-1', [event], { source: 'post' })
    const second = appendSessionReplayEvents('story-1', 'sess-1', [event], { source: 'get' })
    expect(first).toEqual({ status: 'pending', appended: 1, dropped: 0 })
    expect(second).toEqual({ status: 'pending', appended: 0, dropped: 1 })
    expect(getReplayCacheStats().pendingEvents).toBe(1)

    const loader = vi.fn(async () => makeReplay([]))
    const result = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(result.events).toHaveLength(1)
  })

  it('全量读取期间发生追加：回放版本变化，本次旧值不写回、不清待合并队列；后续读取重新拉取并合并', async () => {
    const controlled = createControlledRecordReplayLoader()
    const first = loadSessionReplay('story-1', 'sess-1', controlled.loader)
    await Promise.resolve()
    expect(controlled.loader).toHaveBeenCalledTimes(1)

    // 在途读取期间追加增量：未命中缓存 → 写待合并队列并推进回放版本
    const appended = appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('inflight')], {
      source: 'acp',
    })
    expect(appended).toEqual({ status: 'pending', appended: 1, dropped: 0 })
    expect(getReplayCacheStats().loaderSkippedWrites).toBe(0)

    const logs: string[] = []
    setReplayLogSink((code) => logs.push(code))
    controlled.resolveAll([replayEvent('stale-history')])
    const staleResult = (await first) as { events: Record<string, unknown>[] }
    // 本次结果仍返回给调用方（包含读到时的待合并快照，不含加载期间新追加的 inflight 事件）
    expect(textsOf(staleResult.events)).toEqual(['stale-history'])
    expect(logs).toContain(REPLAY_APPEND_LOG.loaderSkippedWrite)
    expect(getReplayCacheStats().loaderSkippedWrites).toBe(1)
    // 未写回缓存，待合并队列仍保留
    expect(getReplayCacheStats().entries).toBe(0)
    expect(getReplayCacheStats().pendingSessions).toBe(1)

    // 下一次读取重新调用上游，并把保留的待合并事件合并进来
    const loader = vi.fn(async () => makeReplay([replayEvent('fresh-history')]))
    const fresh = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(fresh.events)).toEqual(['fresh-history', 'inflight'])
  })

  it('扩容：缓存过期后进入在途读取期间又有追加，在途 loader 结果不覆盖待合并追加且不写回缓存', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([replayEvent('seed')]))
    // 先追加命中缓存，再把缓存推进到过期：追加仅写待合并、不刷新过期条目
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('cached-a')], { source: 'acp' })
    vi.advanceTimersByTime(SESSION_REPLAY_CACHE_TTL_MS)
    expect(getReplayCacheStats().pendingSessions).toBe(0)

    const controlled = createControlledRecordReplayLoader()
    const inFlight = loadSessionReplay('story-1', 'sess-1', controlled.loader)
    await Promise.resolve()
    // 过期后追加按未命中写待合并
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('cached-b')], { source: 'acp' })
    controlled.resolveAll([replayEvent('history-2')])
    await inFlight
    // 读取期间版本变化 → 不写回
    expect(getReplayCacheStats().entries).toBe(0)
    const finalLoader = vi.fn(async () => makeReplay([replayEvent('history-3')]))
    const finalResult = await loadSessionReplay('story-1', 'sess-1', finalLoader)
    expect(finalLoader).toHaveBeenCalledTimes(1)
    expect(textsOf(finalResult.events)).toEqual(['history-3', 'cached-b'])
    // 写回后待合并队列清空，缓存条目恢复
    expect(getReplayCacheStats().entries).toBe(1)
    expect(getReplayCacheStats().pendingSessions).toBe(0)
  })

  it('缓存命中时不破坏回放版本：读取命中后版本不变，后续追加能正常推进版本', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([replayEvent('seed')]))
    // 命中读取
    const hit = await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    expect(textsOf(hit.events)).toEqual(['seed'])
    // 追加命中
    const appended = appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('next')], {
      source: 'acp',
    })
    expect(appended).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const loader = vi.fn(async () => makeReplay([]))
    const result = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).not.toHaveBeenCalled()
    expect(textsOf(result.events)).toEqual(['seed', 'next'])
  })

  it('归并失败（loader 返回非回放形状或非法事件）时清空该会话并回退，不写回缓存', async () => {
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))
    // 待合并事件存在
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('pending-x')], { source: 'acp' })
    const badLoader = vi.fn(
      async () =>
        ({ sessionId: 'sess-1' }) as unknown as {
          events: Record<string, unknown>[]
        },
    )
    const result = await loadSessionReplay('story-1', 'sess-1', badLoader)
    // 结果仍是 loader 原样返回（不抛错）
    expect(result).toEqual({ sessionId: 'sess-1' })
    expect(logs.some((entry) => entry.code === REPLAY_APPEND_LOG.fallback)).toBe(true)
    expect(logs.find((entry) => entry.code === REPLAY_APPEND_LOG.fallback)?.payload.fallback).toBe(
      'invalid_replay_shape',
    )
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.pendingSessions).toBe(0)
    expect(stats.fallback).toBe(1)

    // 下次读取重新全量拉取
    const goodLoader = vi.fn(async () => makeReplay([replayEvent('fresh')]))
    const fresh = await loadSessionReplay('story-1', 'sess-1', goodLoader)
    expect(goodLoader).toHaveBeenCalledTimes(1)
    expect(textsOf(fresh.events)).toEqual(['fresh'])
  })

  it('待合并事件含归一化失败项时归并失败（invalid_pending_event）：回退清空不写回，不静默跳过丢失事件', async () => {
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('pending-ok')], { source: 'acp' })
    // 同一待合并事件对象：待快照取出后损坏（例如外部复用/改写对象），合并阶段归一化得到 missing_session_update
    const corrupting = replayEvent('pending-corrupt')
    appendSessionReplayEvents('story-1', 'sess-1', [corrupting], { source: 'acp' })
    // 另一会话的正常待合并事件，确认回退只影响当前会话
    appendSessionReplayEvents('story-1', 'sess-2', [replayEvent('other-ok')], { source: 'acp' })
    expect(getReplayCacheStats().pendingEvents).toBe(3)

    const loader = vi.fn(async () => {
      // 加载期间损坏待合并事件对象（append 校验之后的视图被破坏）
      ;(corrupting.update as Record<string, unknown>).sessionUpdate = undefined
      return makeReplay([replayEvent('history')])
    })
    const result = await loadSessionReplay('story-1', 'sess-1', loader)
    // 返回 loader 原样结果（不把缺失事件的合并结果写回缓存）
    expect(textsOf((result as { events: Record<string, unknown>[] }).events)).toEqual(['history'])
    const fallbackLog = logs.find((entry) => entry.code === REPLAY_APPEND_LOG.fallback)
    expect(fallbackLog?.payload).toMatchObject({
      storyId: 'story-1',
      sessionId: 'sess-1',
      fallback: 'invalid_pending_event',
    })
    // 回退：当前会话缓存与待合并队列清空、统计计数，另一会话不受影响
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.pendingSessions).toBe(1)
    expect(stats.pendingEvents).toBe(1)
    expect(stats.fallback).toBe(1)
    // 下次读取当前会话重新全量拉取，返回上游结果
    const retryLoader = vi.fn(async () => makeReplay([replayEvent('fresh')]))
    const retried = await loadSessionReplay('story-1', 'sess-1', retryLoader)
    expect(retryLoader).toHaveBeenCalledTimes(1)
    expect(textsOf(retried.events)).toEqual(['fresh'])
  })

  it('追加前检查回放 TTL：超过 3 小时按未命中写待合并，不刷新过期条目', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([replayEvent('old')]))
    expect(getReplayCacheStats().entries).toBe(1)

    vi.advanceTimersByTime(SESSION_REPLAY_CACHE_TTL_MS)
    const result = appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('new')], {
      source: 'acp',
    })
    expect(result).toEqual({ status: 'pending', appended: 1, dropped: 0 })
    // 过期条目未被刷新，也没有被追加内容
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.pendingSessions).toBe(1)

    const loader = vi.fn(async () => makeReplay([replayEvent('history')]))
    const replay = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(replay.events)).toEqual(['history', 'new'])
  })

  it('相同事件身份重复追加被丢弃；兼容裸 messageId 与 codebuddy.ai/messageId；相同内容不同消息 ID 不误删', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    // 同一条消息的同一分片：两种 meta key 读写位置都识别为同一身份
    const bare = chunkEvent('msg-1', 'hello', 'codebuddy.ai/messageId')
    const bare2 = chunkEvent('msg-1', 'hello', 'messageId')
    const first = appendSessionReplayEvents('story-1', 'sess-1', [bare], { source: 'acp' })
    const duplicate = appendSessionReplayEvents('story-1', 'sess-1', [bare2], { source: 'acp' })
    expect(first).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    expect(duplicate).toEqual({ status: 'appended', appended: 0, dropped: 1 })
    expect(logs.filter((entry) => entry.code === REPLAY_APPEND_LOG.dedupDropped)).toHaveLength(1)
    const dedupLog = logs.find((entry) => entry.code === REPLAY_APPEND_LOG.dedupDropped)
    expect(dedupLog?.payload).toMatchObject({ storyId: 'story-1', sessionId: 'sess-1', dropped: 1 })

    // 相同内容不同消息 ID：合法重复文本，不能误删
    const anotherMessage = chunkEvent('msg-2', 'hello', 'codebuddy.ai/messageId')
    const appendedOther = appendSessionReplayEvents('story-1', 'sess-1', [anotherMessage], {
      source: 'acp',
    })
    expect(appendedOther).toEqual({ status: 'appended', appended: 1, dropped: 0 })

    // 同一批内重复身份也只追加一次
    const duplicateInSameBatch = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [chunkEvent('msg-3', 'x'), chunkEvent('msg-3', 'x')],
      { source: 'acp' },
    )
    expect(duplicateInSameBatch).toEqual({ status: 'appended', appended: 1, dropped: 1 })

    const replay = await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    expect(textsOf(replay.events)).toEqual(['hello', 'hello', 'x'])
    expect(getReplayCacheStats().dropped).toBe(2)
  })

  it('工具调用优先 toolCallId：同 toolCallId 重复更新丢弃，不同 toolCallId 即使内容相同也保留', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const first = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [toolEvent('call-1', 'Bash', 'tool_call')],
      { source: 'acp' },
    )
    const duplicate = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [toolEvent('call-1', 'Bash', 'tool_call')],
      { source: 'acp' },
    )
    const other = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [toolEvent('call-2', 'Bash', 'tool_call')],
      { source: 'acp' },
    )
    const update = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [toolEvent('call-1', 'Bash', 'tool_call_update')],
      { source: 'acp' },
    )
    expect(first.appended).toBe(1)
    expect(duplicate).toEqual({ status: 'appended', appended: 0, dropped: 1 })
    expect(other.appended).toBe(1)
    // 同 toolCallId 但事件类型不同（tool_call vs tool_call_update）：身份包含 sessionUpdate，不误判为同一事件
    expect(update.appended).toBe(1)
  })

  it('无稳定 ID 的相同文本：按窗口内出现序号区分，不误删连续重复发送', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const plain = () => ({
      type: 'sessionUpdate',
      sessionId: 'sess-1',
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '你好' } },
    })
    // 无稳定 ID：相同文本的连续合法发送按出现序号区分，第二次出现是合法新消息，不误删
    const first = appendSessionReplayEvents('story-1', 'sess-1', [plain()], { source: 'acp' })
    expect(first).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const second = appendSessionReplayEvents('story-1', 'sess-1', [plain()], { source: 'acp' })
    expect(second).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    // 同批内出现两条相同文本：也按出现序号各自保留
    const batch = appendSessionReplayEvents('story-1', 'sess-1', [plain(), plain()], {
      source: 'acp',
    })
    expect(batch).toEqual({ status: 'appended', appended: 2, dropped: 0 })
    const replay = await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    expect(textsOf(replay.events)).toEqual(['你好', '你好', '你好', '你好'])
    expect(getReplayCacheStats().dropped).toBe(0)
  })

  it('归一化失败的事件导致整批回退清空该会话，返回 fallback 原因并推进版本', async () => {
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([replayEvent('seed')]))
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('more')], { source: 'acp' })
    expect(getReplayCacheStats().entries).toBe(1)

    const result = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [replayEvent('ok'), { type: 'sessionUpdate' }],
      { source: 'acp' },
    )
    expect(result).toEqual({
      status: 'fallback',
      appended: 0,
      dropped: 0,
      fallback: 'missing_update',
    })
    expect(logs.map((entry) => entry.code)).toContain(REPLAY_APPEND_LOG.fallback)
    expect(logs.find((entry) => entry.code === REPLAY_APPEND_LOG.fallback)?.payload.fallback).toBe(
      'missing_update',
    )
    // 回退清空该会话回放与待合并队列
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.pendingSessions).toBe(0)
    expect(stats.bytes).toBe(0)
    expect(stats.fallback).toBe(1)

    // 下一次读取需要重新拉上游
    const loader = vi.fn(async () => makeReplay([replayEvent('fresh')]))
    const replay = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(replay.events)).toEqual(['fresh'])
  })

  it('去重集合 30 分钟窗口淘汰：窗口外的同一事件身份可再次追加', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const event = chunkEvent('msg-window', 'hello')
    const first = appendSessionReplayEvents('story-1', 'sess-1', [event], { source: 'acp' })
    expect(first).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const inWindow = appendSessionReplayEvents('story-1', 'sess-1', [event], { source: 'get' })
    expect(inWindow).toEqual({ status: 'appended', appended: 0, dropped: 1 })

    // 超过 30 分钟窗口：去重集合淘汰该身份，同一事件可再次追加（不在窗口内的重复不是重复）
    vi.advanceTimersByTime(REPLAY_SEEN_TTL_MS)
    const afterWindow = appendSessionReplayEvents('story-1', 'sess-1', [event], { source: 'acp' })
    expect(afterWindow).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const replay = await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    expect(textsOf(replay.events)).toEqual(['hello', 'hello'])
  })

  it('去重集合 2000 条上限：超出时淘汰最旧条目（不影响回放事件内容）', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const events = Array.from({ length: REPLAY_SEEN_MAX + 1 }, (_, index) =>
      chunkEvent(`msg-${index}`, `text-${index}`),
    )
    const appended = appendSessionReplayEvents('story-1', 'sess-1', events, { source: 'acp' })
    expect(appended.appended).toBe(REPLAY_SEEN_MAX + 1)
    const replay = await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    expect(replay.events).toHaveLength(REPLAY_SEEN_MAX + 1)

    // 最旧的身份 msg-0 已被淘汰（窗口内再次到达不再视为重复），最新的 msg-2000 仍被去重
    const reOld = appendSessionReplayEvents('story-1', 'sess-1', [events[0]!], { source: 'get' })
    expect(reOld).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const reNew = appendSessionReplayEvents('story-1', 'sess-1', [events[REPLAY_SEEN_MAX]!], {
      source: 'get',
    })
    expect(reNew).toEqual({ status: 'appended', appended: 0, dropped: 1 })
  })

  it('单会话事件数上限 5000：超限时回退清空该会话回放/待合并/去重集合，不做头部静默截断', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    // 先追加到刚好达到上限
    const toLimit = Array.from({ length: REPLAY_MAX_EVENTS }, (_, index) =>
      chunkEvent(`id-${index}`, `t-${index}`),
    )
    const fill = appendSessionReplayEvents('story-1', 'sess-1', toLimit, { source: 'acp' })
    expect(fill).toEqual({ status: 'appended', appended: REPLAY_MAX_EVENTS, dropped: 0 })
    expect(getReplayCacheStats().entries).toBe(1)

    // 再追加 1 条：触发事件数上限，整会话回退
    const overflow = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [chunkEvent('id-overflow', 'overflow')],
      { source: 'acp' },
    )
    expect(overflow).toEqual({
      status: 'fallback',
      appended: 0,
      dropped: 0,
      fallback: 'max_events',
    })
    expect(logs.find((entry) => entry.code === REPLAY_APPEND_LOG.fallback)?.payload).toMatchObject({
      storyId: 'story-1',
      sessionId: 'sess-1',
      fallback: 'max_events',
    })
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.bytes).toBe(0)
    expect(stats.pendingSessions).toBe(0)
    expect(stats.fallback).toBe(1)

    // 不做静默截断：下次读取必须重新全量加载（loader 被调用），且旧事件没有残留
    const loader = vi.fn(async () => makeReplay([replayEvent('fresh')]))
    const replay = await loadSessionReplay('story-1', 'sess-1', loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(textsOf(replay.events)).toEqual(['fresh'])
  })

  it('单会话估算字节上限 2MB：超限时回退清空该会话回放并返回 max_bytes', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    // 单条事件约 256KB（不含 JSON 元数据），追加 7 条约 1.75MB 在 2MB 内；再追加 1 条超限
    const bigText = 'x'.repeat(256 * 1024)
    const bigEvents = Array.from({ length: 7 }, (_, index) => chunkEvent(`big-${index}`, bigText))
    const fill = appendSessionReplayEvents('story-1', 'sess-1', bigEvents, { source: 'acp' })
    expect(fill.status).toBe('appended')
    expect(fill.appended).toBe(7)
    expect(getReplayCacheStats().bytes).toBeLessThanOrEqual(REPLAY_MAX_BYTES)

    const overflow = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [chunkEvent('big-overflow', bigText), chunkEvent('big-overflow-2', bigText)],
      { source: 'acp' },
    )
    expect(overflow).toEqual({ status: 'fallback', appended: 0, dropped: 0, fallback: 'max_bytes' })
    expect(logs.find((entry) => entry.code === REPLAY_APPEND_LOG.fallback)?.payload.fallback).toBe(
      'max_bytes',
    )
    const stats = getReplayCacheStats()
    expect(stats.entries).toBe(0)
    expect(stats.bytes).toBe(0)
    expect(stats.fallback).toBe(1)
  })

  it('全局会话数上限 50：超出时按 LRU 淘汰最久未访问的回放会话', async () => {
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    // 填满 50 个会话（按写入顺序，sess-0 最旧）
    for (let index = 0; index < REPLAY_MAX_SESSIONS; index += 1) {
      await loadSessionReplay('story-1', `sess-${index}`, async () =>
        makeReplay([replayEvent(`e-${index}`)]),
      )
    }
    expect(getReplayCacheStats().entries).toBe(REPLAY_MAX_SESSIONS)

    // 访问 sess-0 刷新其 LRU 顺序，使 sess-1 成为最久未访问
    await loadSessionReplay('story-1', 'sess-0', async () =>
      makeReplay([replayEvent('unexpected')]),
    )

    // 新增第 51 个会话：淘汰 sess-1（而非刚访问的 sess-0）
    await loadSessionReplay('story-1', 'sess-50', async () => makeReplay([replayEvent('e-50')]))
    expect(getReplayCacheStats().entries).toBe(REPLAY_MAX_SESSIONS)
    expect(getReplayCacheStats().evicted).toBe(1)
    expect(
      logs.some(
        (entry) =>
          entry.code === REPLAY_APPEND_LOG.fallback && entry.payload.fallback === 'lru_evicted',
      ),
    ).toBe(true)

    // sess-0 仍在缓存（命中不调用 loader）
    const hitLoader = vi.fn(async () => makeReplay([replayEvent('unexpected')]))
    const stillCached = await loadSessionReplay('story-1', 'sess-0', hitLoader)
    expect(hitLoader).not.toHaveBeenCalled()
    expect(textsOf(stillCached.events)).toEqual(['e-0'])

    // sess-1 已被淘汰：再次读取需要重新调用 loader
    const reloadLoader = vi.fn(async () => makeReplay([replayEvent('reloaded')]))
    const reloaded = await loadSessionReplay('story-1', 'sess-1', reloadLoader)
    expect(reloadLoader).toHaveBeenCalledTimes(1)
    expect(textsOf(reloaded.events)).toEqual(['reloaded'])
  })

  it('日志载荷只含元信息，不含消息正文或凭据（补充：日志回调异常不影响缓存流程）', async () => {
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))

    const secret = 'SECRET-CONTENT-TOKEN-should-not-leak'
    await loadSessionReplay('story-1', 'sess-1', async () =>
      makeReplay([chunkEvent('m-secret', secret)]),
    )
    appendSessionReplayEvents('story-1', 'sess-1', [chunkEvent('m-new', secret)], {
      source: 'acp',
    })
    const pending = appendSessionReplayEvents('story-2', 'sess-2', [chunkEvent('m-2', secret)], {
      source: 'acp',
    })
    expect(pending.status).toBe('pending')
    // 同时触发一次去重丢弃日志
    appendSessionReplayEvents('story-1', 'sess-1', [chunkEvent('m-new', secret)], {
      source: 'get',
    })

    expect(logs.length).toBeGreaterThan(0)
    const codes = new Set(logs.map((entry) => entry.code))
    expect(codes.has(REPLAY_APPEND_LOG.pending)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.dedupDropped)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.ok)).toBe(true)
    const serialized = JSON.stringify(logs)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('SECRET')
    // 载荷字段范围：只允许元信息键
    const allowedKeys = new Set([
      'storyId',
      'sessionId',
      'source',
      'count',
      'dropped',
      'bytes',
      'fallback',
    ])
    for (const entry of logs) {
      for (const key of Object.keys(entry.payload)) expect(allowedKeys.has(key)).toBe(true)
    }

    // 日志回调抛错不得影响追加主流程
    setReplayLogSink(() => {
      throw new Error('log sink exploded')
    })
    const stillWorks = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [chunkEvent('m-after-sink-error', 'ok')],
      { source: 'acp' },
    )
    expect(stillWorks).toEqual({ status: 'appended', appended: 1, dropped: 0 })
  })

  it('日志码覆盖：REPLAY_APPEND_OK / PENDING / DEDUP_DROPPED / FALLBACK / LOADER_SKIPPED_WRITE', async () => {
    const codes = new Set<string>()
    setReplayLogSink((code) => codes.add(code))

    // OK
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([]))
    appendSessionReplayEvents('story-1', 'sess-1', [chunkEvent('code-1', 'a')], { source: 'acp' })
    // DEDUP_DROPPED
    appendSessionReplayEvents('story-1', 'sess-1', [chunkEvent('code-1', 'a')], { source: 'get' })
    // PENDING
    appendSessionReplayEvents('story-2', 'sess-2', [chunkEvent('code-2', 'b')], { source: 'acp' })
    // FALLBACK
    appendSessionReplayEvents('story-1', 'sess-1', [{ type: 'sessionUpdate' }], { source: 'acp' })
    // LOADER_SKIPPED_WRITE
    const controlled = createControlledRecordReplayLoader()
    const inFlight = loadSessionReplay('story-3', 'sess-3', controlled.loader)
    await Promise.resolve()
    appendSessionReplayEvents('story-3', 'sess-3', [chunkEvent('code-3', 'c')], { source: 'acp' })
    controlled.resolveAll([replayEvent('stale')])
    await inFlight

    expect(codes.has(REPLAY_APPEND_LOG.ok)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.pending)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.dedupDropped)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.fallback)).toBe(true)
    expect(codes.has(REPLAY_APPEND_LOG.loaderSkippedWrite)).toBe(true)
  })

  it('统计接口：resetReplayCacheStats 只清计数不清条目；全局失效清空条目与待合并', async () => {
    await loadSessionReplay('story-1', 'sess-1', async () => makeReplay([replayEvent('seed')]))
    appendSessionReplayEvents('story-1', 'sess-1', [replayEvent('next')], { source: 'acp' })
    appendSessionReplayEvents('story-2', 'sess-2', [replayEvent('pending')], { source: 'acp' })
    const before = getReplayCacheStats()
    expect(before.entries).toBe(1)
    expect(before.pendingSessions).toBe(1)
    expect(before.appended).toBe(1)
    expect(before.pendingAppends).toBe(1)
    expect(before.bytes).toBeGreaterThan(0)

    resetReplayCacheStats()
    const afterReset = getReplayCacheStats()
    expect(afterReset.entries).toBe(1)
    expect(afterReset.pendingSessions).toBe(1)
    expect(afterReset.appended).toBe(0)
    expect(afterReset.pendingAppends).toBe(0)
    expect(afterReset.dropped).toBe(0)
    expect(afterReset.fallback).toBe(0)

    invalidateSessionsCache()
    const afterClear = getReplayCacheStats()
    expect(afterClear.entries).toBe(0)
    expect(afterClear.bytes).toBe(0)
    expect(afterClear.pendingSessions).toBe(0)
    expect(afterClear.pendingEvents).toBe(0)
  })

  it('getReplayLogSink 返回当前 sink；setReplayLogSink 可安装/替换/清空（供多实例关闭守卫使用）', () => {
    const sinkA: ReplayLogSink = () => {}
    const sinkB: ReplayLogSink = () => {}
    expect(getReplayLogSink()).toBeUndefined()
    setReplayLogSink(sinkA)
    expect(getReplayLogSink()).toBe(sinkA)
    setReplayLogSink(sinkB)
    expect(getReplayLogSink()).toBe(sinkB)
    // 当前 sink 已不是 A：A 的关闭守卫不应清空，B 仍生效
    if (getReplayLogSink() === sinkA) setReplayLogSink(undefined)
    expect(getReplayLogSink()).toBe(sinkB)
    setReplayLogSink(undefined)
    expect(getReplayLogSink()).toBeUndefined()
  })
})
