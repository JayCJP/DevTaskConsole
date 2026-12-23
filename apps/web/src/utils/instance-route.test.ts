import { describe, expect, it, vi } from 'vitest'
import type { LocationQuery, LocationQueryRaw } from 'vue-router'
import { createInstanceRouteSync, nextSelectionQuery } from './instance-route'

describe('实例页选中态同步到路由查询参数（刷新后回到原会话）', () => {
  it('选中会话后写入 storyId 与 sessionId，并保留其他无关参数', () => {
    expect(nextSelectionQuery({ tab: 'all' }, 'story-1', 'session-1')).toEqual({
      tab: 'all',
      storyId: 'story-1',
      sessionId: 'session-1',
    })
  })

  it('仅选中 Story 时移除 sessionId', () => {
    expect(nextSelectionQuery({ storyId: 'story-0', sessionId: 'session-0' }, 'story-1')).toEqual({
      storyId: 'story-1',
    })
  })

  it('参数已一致时不产生变更（不触发重复打开）', () => {
    expect(
      nextSelectionQuery({ storyId: 'story-1', sessionId: 'session-1' }, 'story-1', 'session-1'),
    ).toBeNull()
    expect(nextSelectionQuery({ storyId: 'story-1' }, 'story-1')).toBeNull()
  })
})

describe('createInstanceRouteSync 路由与多会话切换防竞态', () => {
  function toLocationQuery(raw: LocationQueryRaw): LocationQuery {
    const out: LocationQuery = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  }

  it('快速连续切换会话 B -> C（含异步 replace 与延迟 openSession）不触发乒乓死循环', async () => {
    let query: LocationQuery = { storyId: 'story-1', sessionId: 'session-a' }
    let active = { storyId: 'story-1', sessionId: 'session-a' }
    const opened: string[] = []
    const replaced: string[] = []
    const postFlushCallbacks: Array<() => void> = []
    const resolvers = new Map<string, () => void>()

    const openSession = async (storyId: string, sessionId: string): Promise<void> => {
      opened.push(sessionId)
      active = { storyId, sessionId }
      sync.syncSelection(storyId, sessionId)
      await new Promise<void>((resolve) => {
        resolvers.set(`${sessionId}:${opened.length}`, resolve)
      })
    }

    const sync = createInstanceRouteSync({
      getQuery: () => query,
      getActiveSelection: () => active,
      replaceQuery: async (next) => {
        const sid = typeof next.sessionId === 'string' ? next.sessionId : ''
        replaced.push(sid)
        query = toLocationQuery(next)
        // 模拟 Vue watch 在路由变更后触发 openFromQuery
        void sync.openFromQuery()
      },
      openSession,
      selectStory: async (storyId) => {
        active = { storyId, sessionId: '' }
        sync.syncSelection(storyId, '')
      },
      schedulePostFlush: (fn) => {
        postFlushCallbacks.push(fn)
      },
    })

    // 连续快速点击 B、C（两者均未完成）
    const pB = openSession('story-1', 'session-b')
    const pC = openSession('story-1', 'session-c')

    // 即使 B 的旧异步打开先结束，也不得把 URL 回写为 B 或重新打开 B
    resolvers.get('session-b:1')?.()
    await pB
    await Promise.resolve()
    expect(active.sessionId).toBe('session-c')
    expect(query.sessionId).toBe('session-c')

    resolvers.get('session-c:2')?.()
    await pC
    for (const fn of postFlushCallbacks.splice(0)) fn()

    // B 和 C 各自只打开一次，没有重复刷接口或 URL 来回横跳
    expect(opened).toEqual(['session-b', 'session-c'])
    expect(replaced).toEqual(['session-b', 'session-c'])
  })

  it('旧编程式导航在途时切回当前 URL 对应会话，仍发起 replace 覆盖旧导航并忽略过期回调', async () => {
    let query: LocationQuery = { storyId: 'story-1', sessionId: 'session-a' }
    let active = { storyId: 'story-1', sessionId: 'session-a' }
    const replaced: string[] = []
    const openSpy = vi.fn(async (storyId: string, sessionId: string) => {
      active = { storyId, sessionId }
      sync.syncSelection(storyId, sessionId)
    })
    let releaseReplaceB: (() => void) | undefined

    const sync = createInstanceRouteSync({
      getQuery: () => query,
      getActiveSelection: () => active,
      replaceQuery: (next) => {
        const sid = typeof next.sessionId === 'string' ? next.sessionId : ''
        replaced.push(sid)
        if (sid === 'session-b') {
          return new Promise<void>((resolve) => {
            releaseReplaceB = () => {
              query = toLocationQuery(next)
              void sync.openFromQuery()
              resolve()
            }
          })
        }
        query = toLocationQuery(next)
        return Promise.resolve()
      },
      openSession: openSpy,
      selectStory: async () => undefined,
    })

    // 切到 B（replace 尚在途）后，立刻切回 A
    active = { storyId: 'story-1', sessionId: 'session-b' }
    sync.syncSelection('story-1', 'session-b')
    active = { storyId: 'story-1', sessionId: 'session-a' }
    sync.syncSelection('story-1', 'session-a')

    // 即使 B 的 replace 回调延迟到来，也不得反过来打开 B
    releaseReplaceB?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(openSpy).not.toHaveBeenCalled()
    expect(replaced).toEqual(['session-b', 'session-a'])
  })

  it('浏览器后退到仅含 storyId 的路由时，从当前会话退回 Story 草稿态', async () => {
    let query: LocationQuery = { storyId: 'story-1', sessionId: 'session-a' }
    let active = { storyId: 'story-1', sessionId: 'session-a' }
    const selectStory = vi.fn(async (storyId: string) => {
      active = { storyId, sessionId: '' }
    })

    const sync = createInstanceRouteSync({
      getQuery: () => query,
      getActiveSelection: () => active,
      replaceQuery: (next) => {
        query = toLocationQuery(next)
      },
      openSession: async () => undefined,
      selectStory,
    })

    // 模拟浏览器后退（popstate）移除 sessionId
    query = { storyId: 'story-1' }
    await sync.openFromQuery()
    expect(selectStory).toHaveBeenCalledWith('story-1')
    expect(active).toEqual({ storyId: 'story-1', sessionId: '' })
  })
})
