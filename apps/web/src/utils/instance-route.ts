/**
 * 实例页路由查询参数辅助：把当前选中的 Story / 会话同步到 URL，刷新后可回到原会话。
 */
import type { LocationQuery, LocationQueryRaw } from 'vue-router'

/** 路由选中的 Story 与会话标识 */
export interface InstanceRouteSelection {
  storyId: string
  sessionId: string
}

/** 构造与目标选中态对应的查询参数对象（保留其他无关参数） */
function buildSelectionQuery(
  query: LocationQuery,
  storyId: string,
  sessionId = '',
): LocationQueryRaw {
  const nextQuery: LocationQueryRaw = { ...query, storyId }
  if (sessionId) nextQuery.sessionId = sessionId
  else delete nextQuery.sessionId
  return nextQuery
}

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
  return buildSelectionQuery(query, storyId, sessionId)
}

/** 路由 ↔ 会话选中态双向同步协调器依赖 */
export interface InstanceRouteSyncDeps {
  getQuery: () => LocationQuery
  getActiveSelection: () => InstanceRouteSelection
  replaceQuery: (query: LocationQueryRaw) => Promise<unknown> | void
  openSession: (storyId: string, sessionId: string) => Promise<void>
  selectStory: (storyId: string) => Promise<void>
  schedulePostFlush?: (fn: () => void) => void
}

/**
 * 创建实例页路由与当前选中会话的防竞态同步协调器。
 * - 状态 → URL：由外层在选中态变化时立即同步（不再在异步打开结束后延迟回写旧目标）；
 * - 编程式 `router.replace` 期间记录最新的 `pendingSync` 目标，防止旧路由异步提交或微任务时序差
 *   反向把 `openFromQuery` 拉回过期会话而引发乒乓死循环；
 * - 若有旧的编程式导航尚在途中而用户又切回当前 URL 对应会话，仍显式发起一次 `replace` 覆盖旧导航。
 */
export function createInstanceRouteSync(deps: InstanceRouteSyncDeps) {
  let syncToken = 0
  let pendingSync: InstanceRouteSelection | null = null
  const schedulePostFlush = deps.schedulePostFlush ?? ((fn: () => void) => queueMicrotask(fn))

  function syncSelection(storyId: string, sessionId = ''): void {
    if (!storyId) return
    const currentQuery = deps.getQuery()
    const nextQuery = nextSelectionQuery(currentQuery, storyId, sessionId)
    if (!nextQuery && !pendingSync) return
    const targetQuery = nextQuery ?? buildSelectionQuery(currentQuery, storyId, sessionId)
    const token = ++syncToken
    pendingSync = { storyId, sessionId }
    Promise.resolve(deps.replaceQuery(targetQuery))
      .catch(() => undefined)
      .finally(() => {
        schedulePostFlush(() => {
          if (token === syncToken) pendingSync = null
        })
      })
  }

  async function openFromQuery(): Promise<void> {
    const query = deps.getQuery()
    const storyId = typeof query.storyId === 'string' ? query.storyId : ''
    const sessionId = typeof query.sessionId === 'string' ? query.sessionId : ''
    if (!storyId) return
    if (pendingSync && (pendingSync.storyId !== storyId || pendingSync.sessionId !== sessionId)) {
      return
    }
    const active = deps.getActiveSelection()
    if (sessionId) {
      if (active.storyId === storyId && active.sessionId === sessionId) return
      await deps.openSession(storyId, sessionId)
    } else {
      if (active.storyId === storyId && !active.sessionId) return
      await deps.selectStory(storyId)
    }
  }

  return {
    syncSelection,
    openFromQuery,
  }
}
