import { join } from 'node:path'
import {
  BOARD_CACHE_VERSION,
  boardCacheSchema,
  type BoardCacheFile,
  type BoardResponse,
} from '@devtask/shared'
import { JsonFileCache } from '../cache/json-file-cache.js'
import { createCachedProvider } from '../cache/cached-provider.js'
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

/** 看板缓存存储接口，便于测试注入内存替身 */
export interface BoardCacheStore {
  read(key: string): BoardResponse | undefined
  write(key: string, response: BoardResponse): Promise<void>
}

/**
 * 构造带文件缓存的看板 provider：普通请求命中缓存直接返回（零 MCP），未命中/force 回源并写盘。
 * 缓存不设 TTL——只要缓存文件存在且合法就一直命中；数据更新完全靠 force（手动刷新/写操作）
 * 穿透重建。TAPD 失败（ok=false）的结果不写缓存，避免把故障固化，旧缓存保留。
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
  return createCachedProvider<[string, boolean], BoardResponse>({
    label: 'board cache',
    arity: 2,
    read: (owner, includeReleased) => options.cache.read(boardCacheKey(owner, includeReleased)),
    write: (board, owner, includeReleased) =>
      options.cache.write(boardCacheKey(owner, includeReleased), board),
    build: (owner, includeReleased) => options.build(owner, includeReleased),
    shouldCache: (board) => board.ok,
    logError: options.logError,
  })
}

/**
 * 看板文件缓存。
 *
 * 以「文件缓存」替代内存缓存：整个 BoardResponse 按 cacheKey（owner|includeReleased）
 * 缓存在单个 JSON 文件中，命中时零 MCP 调用。读取走同步 I/O（调用方在单飞临界区内
 * 使用，简单直接），写入的串行化与原子替换由 JsonFileCache 负责。
 * 任何缓存异常都视为未命中，绝不让坏缓存阻断看板接口。
 */
export class BoardCache extends JsonFileCache implements BoardCacheStore {
  protected readonly filePath: string

  /**
   * @param directory 缓存文件所在目录；默认回落数据目录（与其它缓存口径一致），测试可注入临时目录
   */
  constructor(directory: string = resolveCacheDirectory()) {
    super()
    this.filePath = join(directory, BOARD_CACHE_FILENAME)
  }

  /**
   * 读取并校验指定 key 的缓存。不设 TTL：文件存在、版本/schema 合法且含该 key 即命中；
   * 文件缺失、损坏、版本不符或 schema 非法时返回 undefined（触发回源重建）。
   * @param key 缓存键（`${normalizedOwner}|${includeReleased ? '1' : '0'}`）
   * @returns 命中的看板响应，或 undefined
   */
  read(key: string): BoardResponse | undefined {
    return this.readAll()?.entries[key]?.response
  }

  /**
   * 写入（覆盖）指定 key 的缓存，保留文件中其它 key。
   * 写失败时原错误由调用方记日志降级；缓存是加速手段，不是真相源。
   * @param key 缓存键
   * @param response 要缓存的看板响应
   * @returns Promise<void>
   */
  async write(key: string, response: BoardResponse): Promise<void> {
    const current = this.readAll()
    const fetchedAt = response.fetchedAt ?? new Date().toISOString()
    const entry: BoardCacheFile = {
      version: BOARD_CACHE_VERSION,
      entries: {
        ...current?.entries,
        [key]: { fetchedAt, response },
      },
    }
    await this.writeFileAtomic(entry)
  }

  /**
   * 读取完整缓存文件（不做 TTL 判定），用于写入前合并其它 key。
   * 文件不存在或损坏时返回 undefined，由调用方按空缓存处理。
   * @returns 完整缓存文件结构，或 undefined
   */
  private readAll(): BoardCacheFile | undefined {
    const raw = this.readFileRaw()
    if (raw === undefined) return undefined
    const parsed = boardCacheSchema.safeParse(raw)
    return parsed.success ? parsed.data : undefined
  }
}
