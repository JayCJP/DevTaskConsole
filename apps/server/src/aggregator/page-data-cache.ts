import type { PageKind } from './snapshot.js'

/** 页面数据缓存的可选上下文（详情页传入需求 ID 等） */
export interface PageDataCacheContext {
  /** 需求 ID：详情页按需求收窄聚合与并发去重时使用 */
  storyId?: string
}

/** 页面数据构建器（未包缓存/去重的原始构建函数） */
export type PageDataBuildFn<T> = (
  page: PageKind,
  force?: boolean,
  context?: PageDataCacheContext,
) => Promise<T>

/** 对外暴露的页面数据 provider：附带按页主动失效能力 */
export type PageDataProvider<T> = ((
  page: PageKind,
  force?: boolean,
  context?: PageDataCacheContext,
) => Promise<T>) & {
  /**
   * 主动失效页面缓存：递增对应页面代次并清除缓存，不传参数时失效全部可缓存页面。
   * @param pages 要失效的页面
   * @returns 无返回值
   */
  invalidate: (...pages: PageKind[]) => void
}

/** 可缓存页面：只有这三页允许进程内 TTL 缓存，其余每次实时构建 */
export const PAGE_CACHEABLE_PAGES: readonly PageKind[] = ['inbox', 'crons', 'instances']

/** 页面数据缓存配置 */
export interface PageDataCacheOptions {
  /** 允许 TTL 缓存的页面 */
  cacheablePages: readonly PageKind[]
  /** 页面缓存有效期（毫秒） */
  ttlMs: number
  /** 时钟（测试可注入固定时钟；缺省 Date.now） */
  now?: () => number
  /** 后台重建失败回调（保留旧值并继续命中） */
  onError?: (page: PageKind, error: unknown) => void
}

/** 可缓存页面的缓存项 */
interface PageCacheEntry<T> {
  /** 写入时间 */
  at: number
  /** 缓存的页面数据 */
  value: T
}

/** 当前代次下的在途普通/后台构建 */
interface NormalBuild<T> {
  /** 构建 Promise */
  promise: Promise<T>
  /** 所属页面代次 */
  generation: number
}

/** 当前代次下的在途强制刷新构建 */
interface ForceBuild<T> {
  /** 构建 Promise */
  promise: Promise<T>
  /** 所属页面代次 */
  generation: number
}

/**
 * 创建页面数据缓存：统一负责 TTL、同代在途去重、按页代次与主动失效。
 *
 * 行为约定：
 * - 可缓存页面（`inbox`/`crons`/`instances`）：未过期普通读直接命中；过期先返回旧值并触发当前代次
 *   的后台重建（同代只构建一次）；`force=1` 穿透缓存并推进代次，旧后台结果因代次不符被丢弃。
 * - 主动失效删除对应页面缓存并递增代次，失效前启动的构建不能写回、不能被新请求复用、
 *   也不能清掉新代在途记录；失效后无有效缓存时首次重建失败返回错误，下一次读取重试。
 * - 未主动失效时强刷或后台重建失败保留旧值及原始 `snapshotAt`（强刷失败直接返回旧缓存）。
 * - 非可缓存页面（`detail`/`release-gate`）不缓存，仅按 `page + force + storyId` 合并同参在途请求。
 *
 * @param provider 原始页面数据构建函数
 * @param options 可缓存页面、TTL、时钟与后台重建错误回调
 * @returns 带 `invalidate` 的页面数据 provider
 */
export function createPageDataCache<T>(
  provider: PageDataBuildFn<T>,
  options: PageDataCacheOptions,
): PageDataProvider<T> {
  const now = options.now ?? (() => Date.now())
  const cache = new Map<PageKind, PageCacheEntry<T>>()
  const generations = new Map<PageKind, number>()
  const normalBuilds = new Map<PageKind, NormalBuild<T>>()
  const forceBuilds = new Map<PageKind, ForceBuild<T>>()
  const passthroughBuilds = new Map<string, Promise<T>>()

  /**
   * 读取页面当前代次。
   * @param page 页面类型
   * @returns 当前代次（从 0 开始）
   */
  const generationOf = (page: PageKind): number => generations.get(page) ?? 0

  /**
   * 判断页面是否启用 TTL 缓存。
   * @param page 页面类型
   * @returns 是否可缓存
   */
  const isCacheable = (page: PageKind): boolean => options.cacheablePages.includes(page)

  /**
   * 为非可缓存页面生成在途去重键（含需求 ID 等上下文）。
   * @param page 页面类型
   * @param force 是否强制刷新
   * @param context 页面构建上下文
   * @returns 去重键
   */
  const passthroughKey = (page: PageKind, force: boolean, context?: PageDataCacheContext): string =>
    JSON.stringify([page, force, context?.storyId ?? null])

  /**
   * 非可缓存页面：不缓存结果，只合并同参在途请求。
   * @param page 页面类型
   * @param force 是否强制刷新
   * @param context 页面构建上下文
   * @returns 页面数据
   */
  const readPassThrough = (
    page: PageKind,
    force: boolean,
    context?: PageDataCacheContext,
  ): Promise<T> => {
    const key = passthroughKey(page, force, context)
    const existing = passthroughBuilds.get(key)
    if (existing) return existing
    const promise = provider(page, force, context).finally(() => {
      if (passthroughBuilds.get(key) === promise) passthroughBuilds.delete(key)
    })
    passthroughBuilds.set(key, promise)
    return promise
  }

  /**
   * 启动当前代次的普通/后台构建并登记在途记录。
   * @param page 页面类型
   * @param generation 构建所属代次
   * @param mode 前台读取或过期后台重建
   * @returns 构建 Promise（后台模式已附加错误回调，不会产生未处理拒绝）
   */
  const startNormalBuild = (
    page: PageKind,
    generation: number,
    mode: 'foreground' | 'background',
  ): Promise<T> => {
    const base = provider(page, false).then(
      (value) => {
        // 仅同代结果可写回缓存；失效/强刷推进代次后旧结果被丢弃
        if (generationOf(page) === generation) {
          cache.set(page, { at: now(), value })
        }
        return value
      },
      (error) => {
        throw error
      },
    )
    const tracked = base.finally(() => {
      const current = normalBuilds.get(page)
      if (current?.promise === tracked) normalBuilds.delete(page)
    })
    normalBuilds.set(page, { promise: tracked, generation })
    if (mode === 'background') {
      void tracked.catch((error: unknown) => options.onError?.(page, error))
    }
    return tracked
  }

  /**
   * 启动当前代次的强制刷新构建。
   * @param page 页面类型
   * @param generation 本次强刷推进后的代次
   * @returns 强刷构建 Promise
   */
  const startForceBuild = (page: PageKind, generation: number): Promise<T> => {
    const base = provider(page, true).then(
      (value) => {
        if (generationOf(page) === generation) {
          cache.set(page, { at: now(), value })
        }
        return value
      },
      (error) => {
        throw error
      },
    )
    const tracked = base.finally(() => {
      const current = forceBuilds.get(page)
      if (current?.promise === tracked) forceBuilds.delete(page)
    })
    forceBuilds.set(page, { promise: tracked, generation })
    return tracked
  }

  /**
   * 主动失效页面缓存并递增页面代次。
   * @param pages 要失效的页面；不传时失效全部可缓存页面
   * @returns 无返回值
   */
  const invalidate = (...pages: PageKind[]): void => {
    const targets = pages.length > 0 ? pages : options.cacheablePages
    for (const page of targets) {
      if (!isCacheable(page)) continue
      cache.delete(page)
      generations.set(page, generationOf(page) + 1)
    }
  }

  /**
   * 读取可缓存页面数据。
   * @param page 页面类型
   * @param force 是否强制刷新
   * @returns 页面数据
   */
  const readCacheable = async (page: PageKind, force: boolean): Promise<T> => {
    if (force) {
      const nextGeneration = generationOf(page) + 1
      generations.set(page, nextGeneration)
      try {
        return await startForceBuild(page, nextGeneration)
      } catch (error) {
        // 未被主动失效的旧缓存仍作为失败降级值返回（原始 snapshotAt 不变）
        const fallback = cache.get(page)
        if (fallback) return fallback.value
        throw error
      }
    }

    const generation = generationOf(page)
    const cached = cache.get(page)
    if (cached) {
      if (now() - cached.at < options.ttlMs) return cached.value
      // 过期：先返回旧值并在当前代次触发一次后台重建；已有强刷在途时由强刷回写
      const activeNormal = normalBuilds.get(page)
      if (activeNormal && activeNormal.generation === generation) {
        return cached.value
      }
      const activeForce = forceBuilds.get(page)
      if (!activeForce || activeForce.generation !== generation) {
        startNormalBuild(page, generation, 'background')
      }
      return cached.value
    }

    // 未命中缓存（首次读取或主动失效后）：同代普通读取共享一次重建
    const existing = normalBuilds.get(page)
    if (existing && existing.generation === generation) {
      return existing.promise
    }
    return startNormalBuild(page, generation, 'foreground')
  }

  /**
   * 读取页面数据入口。
   * @param page 页面类型
   * @param force 是否强制穿透缓存
   * @param context 页面构建上下文（详情页需求 ID 等）
   * @returns 页面数据
   */
  const read = ((page: PageKind, force = false, context?: PageDataCacheContext): Promise<T> => {
    if (!isCacheable(page)) return readPassThrough(page, force, context)
    return readCacheable(page, force)
  }) as PageDataProvider<T>

  read.invalidate = invalidate
  return read
}
