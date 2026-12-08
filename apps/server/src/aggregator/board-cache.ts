import { BOARD_CACHE_VERSION, boardResponseSchema, type BoardResponse } from '@devtask/shared'
import { readCacheEntry, writeCacheEntry } from '../cache/db-cache.js'
import { getDataDirectory } from '../security/token-store.js'
import { defaultBoardOwner } from './board.js'

/**
 * 计算看板缓存键：`归一化owner|includeReleased`。
 * owner 先 trim、空则回落默认处理人，与 buildBoard 的归一化保持一致，避免空格产生多份缓存。
 * @param owner 处理人姓名
 * @param includeReleased 是否包含已发布需求
 * @returns 缓存键
 */
export function boardCacheKey(owner: string, includeReleased: boolean): string {
  const normalizedOwner = owner.trim() || defaultBoardOwner
  return `${normalizedOwner}|${includeReleased ? '1' : '0'}`
}

/** 一次带代数标记的缓存命中结果 */
export interface BoardCacheEntry {
  /** 命中的看板响应 */
  response: BoardResponse
  /** 该 entry 写入时的数据代数；写回时须仍等于当前代数 */
  generation: number
}

/**
 * 看板缓存存储接口，便于测试注入内存替身。
 * 读写都带 generation：读时过滤过期 entry，写时拒绝失效前后的旧结果回写。
 */
export interface BoardCacheStore {
  /** 返回当前数据代数；调用方在回源前取一次，写回时原样传回 */
  currentGeneration(): number
  /** 读取指定键；entry 代数与当前代数不一致时视为未命中 */
  read(key: string): BoardCacheEntry | undefined
  /** 以构建开始时代的数写入；代数已变则拒绝写入（并发失效防护） */
  write(key: string, response: BoardResponse, generation: number): Promise<void>
}

/**
 * 看板缓存失效接口：绑定等写操作完成后递增代数，
 * 使所有旧 entry 在下次读取时自动过期，无需删除条目。
 */
export interface BoardCacheInvalidator {
  invalidate(): Promise<void>
}

/** BoardCache 对外完整契约：读写 + 失效，集中在一处以保持一致 */
export type BoardCacheLike = BoardCacheStore & BoardCacheInvalidator

/**
 * 构造带缓存的看板 provider：普通请求命中缓存直接返回（零 MCP），未命中/force 回源并写缓存。
 * 缓存不设 TTL——只要缓存条目存在且合法就一直命中；数据更新完全靠 force（手动刷新/写操作）
 * 穿透重建。TAPD 失败（ok=false）的结果不写缓存，避免把故障固化，旧缓存保留。
 *
 * 代数协议：回源前取一次 generation，写回时带上它；若期间发生绑定失效导致代数递增，
 * 写回会被拒绝，避免「构建期间读到旧绑定」的结果被固化成新缓存。
 *
 * @param options.cache 缓存存储（BoardCache 实例或测试替身）
 * @param options.build 看板构建器，测试可注入替身
 * @param options.logError 写盘失败时的日志回调
 * @returns 带缓存的 provider，接收 owner / includeReleased / force
 */
export function createCachedBoardProvider(options: {
  cache: BoardCacheStore
  build: (owner: string, includeReleased: boolean) => Promise<BoardResponse>
  logError?: (message: string) => void
}): (owner: string, includeReleased: boolean, force?: boolean) => Promise<BoardResponse> {
  return async (owner, includeReleased, force) => {
    const key = boardCacheKey(owner, includeReleased)
    // 回源前取代数快照：失效若发生在构建期间，写回时会被拒绝
    const generation = options.cache.currentGeneration()
    if (!force) {
      const hit = options.cache.read(key)
      if (hit !== undefined) return hit.response
    }
    const result = await options.build(owner, includeReleased)
    if (result.ok) {
      try {
        await options.cache.write(key, result, generation)
      } catch (error) {
        options.logError?.(
          `Failed to write board cache: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return result
  }
}

/**
 * 看板数据库缓存。
 *
 * 整个 BoardResponse 按 cacheKey（owner|includeReleased）作为一行存入 `cache_entries` 的
 * `board` 命名空间；命中时零 MCP 调用。读写走同步 API（调用方在单飞临界区内使用）。
 *
 * 代数（generation）语义：
 * - 每条目记录写入时的数据代数；invalidate 只递增命名空间代数标记，使旧 entry 过期且不删条目。
 * - 内存代数兜底：取数据库值与本值的较大者，保证失效写库失败时仍能阻止旧缓存命中。
 * - write 校验传入代数：构建期间若发生失效则拒绝写入（竞态防护）。
 *
 * 任何缓存异常都视为未命中，绝不让坏缓存阻断看板接口。
 */
export class BoardCache implements BoardCacheLike {
  /** 看板缓存命名空间 */
  private static readonly NAMESPACE = 'board'
  /** 命名空间内保存当前代数的固定键；invalidate 只更新这一行，不触碰各条目 */
  private static readonly GENERATION_KEY = '__generation__'
  /** 内存代数兜底：取数据库值与本值的较大者，保证失效写库失败时仍能阻止旧缓存命中 */
  private memoryGeneration = 0
  /** 数据目录；DatabaseSync 由该目录定位共享数据库文件 */
  private readonly dataDirectory: string

  /**
   * @param dataDirectory 数据目录；默认使用固定数据目录，测试可注入临时目录
   */
  constructor(dataDirectory: string = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 返回当前数据代数：取命名空间中最大代数与内存代数的较大者。
   * @returns 当前代数
   */
  currentGeneration(): number {
    let stored = 0
    try {
      const row = readCacheEntry(
        this.dataDirectory,
        BoardCache.NAMESPACE,
        BoardCache.GENERATION_KEY,
      )
      const value = Number(row?.value)
      if (Number.isFinite(value)) stored = value
    } catch {
      // 读取失败时以内存值为准，保证失效后本进程内不再命中旧缓存
    }
    return Math.max(stored, this.memoryGeneration)
  }

  /**
   * 读取并校验指定 key 的缓存；entry 代数与当前代数不一致时视为未命中。
   * 条目缺失、值损坏、版本不符或 schema 非法时同样返回 undefined（触发回源重建）。
   * @param key 缓存键（`${normalizedOwner}|${includeReleased ? '1' : '0'}`）
   * @returns 带代数的命中结果，或 undefined
   */
  read(key: string): BoardCacheEntry | undefined {
    const row = readCacheEntry(this.dataDirectory, BoardCache.NAMESPACE, key)
    if (!row || row.version !== String(BOARD_CACHE_VERSION)) return undefined
    const generation = this.currentGeneration()
    if (Number(row.generation ?? 0) !== generation) return undefined
    const stored = row.value as { response?: unknown }
    const normalized = boardResponseSchema.safeParse(stored.response)
    if (!normalized.success) return undefined
    return { response: normalized.data, generation }
  }

  /**
   * 写入（覆盖）指定 key 的缓存。
   * 若传入代数已不等于当前代数（构建期间发生失效），拒绝写入，避免旧绑定数据被固化。
   * 写失败时原错误由调用方记日志降级；缓存是加速手段，不是真相源。
   * @param key 缓存键
   * @param response 要缓存的看板响应
   * @param generation 回源前取得的数据代数
   * @returns Promise<void>
   */
  async write(key: string, response: BoardResponse, generation: number): Promise<void> {
    if (generation !== this.currentGeneration()) return
    writeCacheEntry(this.dataDirectory, BoardCache.NAMESPACE, key, {
      value: {
        version: BOARD_CACHE_VERSION,
        fetchedAt: response.fetchedAt ?? new Date().toISOString(),
        generation,
        response,
      },
      version: String(BOARD_CACHE_VERSION),
      generation: String(generation),
    })
  }

  /**
   * 递增数据代数，使所有旧 entry 在下次读取时过期。
   * 先递增内存代数（失败补偿），再把命名空间内所有条目的代数更新到新值；
   * 不删条目，其它 key 的条目保留，只有被实际请求时才回源一次。
   * @returns Promise<void>
   * @throws 数据库写入失败时抛出，由调用方记日志；内存代数仍已递增
   */
  async invalidate(): Promise<void> {
    const next = this.currentGeneration() + 1
    this.memoryGeneration = next
    writeCacheEntry(this.dataDirectory, BoardCache.NAMESPACE, BoardCache.GENERATION_KEY, {
      value: next,
      version: String(BOARD_CACHE_VERSION),
      generation: String(next),
    })
  }
}
