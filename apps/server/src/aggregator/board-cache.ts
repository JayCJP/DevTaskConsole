import { join } from 'node:path'
import {
  BOARD_CACHE_VERSION,
  boardCacheSchema,
  type BoardCacheFile,
  type BoardResponse,
} from '@devtask/shared'
import { JsonFileCache } from '../cache/json-file-cache.js'
import { resolveCacheDirectory } from '../settings/cache-directory.js'
import { defaultBoardOwner } from './board.js'

/** 看板缓存文件默认文件名（位于缓存目录下） */
const BOARD_CACHE_FILENAME = 'board-cache.json'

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
 * 使所有旧 entry 在下次读取时自动过期，无需删除文件。
 */
export interface BoardCacheInvalidator {
  invalidate(): Promise<void>
}

/** BoardCache 对外完整契约：读写 + 失效，集中在一处以保持一致 */
export type BoardCacheLike = BoardCacheStore & BoardCacheInvalidator

/**
 * 构造带文件缓存的看板 provider：普通请求命中缓存直接返回（零 MCP），未命中/force 回源并写盘。
 * 缓存不设 TTL——只要缓存文件存在且合法就一直命中；数据更新完全靠 force（手动刷新/写操作）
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
 * 看板文件缓存。
 *
 * 以「文件缓存」替代内存缓存：整个 BoardResponse 按 cacheKey（owner|includeReleased）
 * 缓存在单个 JSON 文件中，命中时零 MCP 调用。读取走同步 I/O（调用方在单飞临界区内
 * 使用，简单直接），写入的串行化与原子替换由 JsonFileCache 负责。
 *
 * 代数（generation）语义：
 * - 文件级 generation 表示当前数据代数；entry 记录写入时的代数。
 * - read 只接受代数匹配的 entry；invalidate 递增代数使所有旧 entry 过期，不删文件，
 *   其它 key 的条目保留，避免无谓的全量重建。
 * - invalidate 先递增内存代数再落盘：即使写盘失败，本进程内旧缓存也不会再命中（失败补偿）。
 * - write 校验传入代数：构建期间若发生失效则拒绝写入（竞态防护）。
 *
 * 任何缓存异常都视为未命中，绝不让坏缓存阻断看板接口。
 */
export class BoardCache extends JsonFileCache implements BoardCacheLike {
  protected readonly filePath: string
  /** 内存代数兜底：取文件值与本值的较大者，保证失效写盘失败时仍能阻止旧缓存命中 */
  private memoryGeneration = 0

  /**
   * @param directory 缓存文件所在目录；默认回落数据目录（与其它缓存口径一致），测试可注入临时目录
   */
  constructor(directory: string = resolveCacheDirectory()) {
    super()
    this.filePath = join(directory, BOARD_CACHE_FILENAME)
  }

  /**
   * 返回当前数据代数：取文件值与内存值的较大者。
   * 文件损坏或缺失时以内存值为准，保证失效后本进程内不再命中旧缓存。
   * @returns 当前代数
   */
  currentGeneration(): number {
    return Math.max(this.readAll()?.generation ?? 0, this.memoryGeneration)
  }

  /**
   * 读取并校验指定 key 的缓存；entry 代数与当前代数不一致时视为未命中。
   * 文件缺失、损坏、版本不符或 schema 非法时同样返回 undefined（触发回源重建）。
   * @param key 缓存键（`${normalizedOwner}|${includeReleased ? '1' : '0'}`）
   * @returns 带代数的命中结果，或 undefined
   */
  read(key: string): BoardCacheEntry | undefined {
    const file = this.readAll()
    if (!file) return undefined
    const generation = Math.max(file.generation, this.memoryGeneration)
    const entry = file.entries[key]
    if (!entry || entry.generation !== generation) return undefined
    return { response: entry.response, generation }
  }

  /**
   * 写入（覆盖）指定 key 的缓存，保留文件中其它 key 与当前 generation。
   * 若传入代数已不等于当前代数（构建期间发生失效），拒绝写入，避免旧绑定数据被固化。
   * 写失败时原错误由调用方记日志降级；缓存是加速手段，不是真相源。
   * @param key 缓存键
   * @param response 要缓存的看板响应
   * @param generation 回源前取得的数据代数
   * @returns Promise<void>
   */
  async write(key: string, response: BoardResponse, generation: number): Promise<void> {
    if (generation !== this.currentGeneration()) return
    const fetchedAt = response.fetchedAt ?? new Date().toISOString()
    // 传函数让读-改-写在串行临界区内完成，避免与 invalidate 交错导致 generation 回退
    await this.writeFileAtomic((raw: unknown) => {
      const current = this.parseFile(raw)
      const updated: BoardCacheFile = {
        version: BOARD_CACHE_VERSION,
        generation,
        entries: {
          ...current?.entries,
          [key]: { fetchedAt, generation, response },
        },
      }
      return updated
    })
  }

  /**
   * 递增数据代数，使所有旧 entry 在下次读取时过期。
   * 先递增内存代数（失败补偿），再尝试持久化到文件；跨进程场景下依赖文件代数生效。
   * 不删条目：其它 key 的条目保留，只有被实际请求时才回源一次。
   * @returns Promise<void>
   * @throws 文件写盘失败时抛出，由调用方记日志；内存代数仍已递增
   */
  async invalidate(): Promise<void> {
    const next = this.currentGeneration() + 1
    this.memoryGeneration = next
    const current = this.readAll()
    if (!current) return
    await this.writeFileAtomic((raw: unknown) => {
      const file = this.parseFile(raw)
      return file
        ? { ...file, generation: next }
        : { version: BOARD_CACHE_VERSION, generation: next, entries: {} }
    })
  }

  /**
   * 解析并校验完整缓存文件；文件不存在或损坏时返回 undefined。
   * @param raw readFileRaw 的原始结果
   * @returns 校验通过的缓存文件结构，或 undefined
   */
  private parseFile(raw: unknown): BoardCacheFile | undefined {
    if (raw === undefined) return undefined
    const parsed = boardCacheSchema.safeParse(raw)
    return parsed.success ? parsed.data : undefined
  }

  /**
   * 读取完整缓存文件（不做 TTL 判定）。
   * @returns 完整缓存文件结构，或 undefined
   */
  private readAll(): BoardCacheFile | undefined {
    return this.parseFile(this.readFileRaw())
  }
}
