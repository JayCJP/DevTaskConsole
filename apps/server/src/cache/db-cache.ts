import { getDatabase } from '../storage/database.js'
import { getDataDirectory } from '../security/token-store.js'

/**
 * 一条缓存记录的仓储形态。
 *
 * `value` 是应用层的缓存值（由各缓存类自己做 zod 校验），
 * `version` / `workspaceRoot` / `generation` 分别映射到 cache_entries 表的
 * `version` / `workspace_root` / `generation` 列，读取时按各缓存语义参与校验。
 */
export interface CacheEntryRow {
  /** 应用层缓存值；写入时序列化为 JSON 文本 */
  value: unknown
  /** 缓存结构版本（快照/候选/看板各自的版本号） */
  version?: string
  /** 工作区根目录上下文，快照用来防止跨目录串味 */
  workspaceRoot?: string
  /** 看板数据代数，参与失效判定 */
  generation?: string
}

/**
 * 同步读取一条缓存记录；缺失或值 JSON 损坏时返回 undefined。
 *
 * 缓存是加速手段，任何读取异常都按未命中处理，绝不让坏缓存阻断业务接口。
 * @param dataDirectory 数据目录；缺省使用固定数据目录，测试可注入临时目录
 * @param namespace 缓存命名空间（snapshot / board / candidates）
 * @param key 命名空间内的缓存键
 * @returns 缓存行，或 undefined
 */
export function readCacheEntry(
  dataDirectory: string,
  namespace: string,
  key: string,
): CacheEntryRow | undefined {
  try {
    const row = getDatabase(dataDirectory)
      .prepare(
        'SELECT value_json, version, workspace_root, generation FROM cache_entries WHERE namespace = ? AND key = ?',
      )
      .get(namespace, key) as
      | {
          value_json: string
          version: string | null
          workspace_root: string | null
          generation: string | null
        }
      | undefined
    if (!row) return undefined
    return {
      value: JSON.parse(row.value_json) as unknown,
      ...(row.version === null ? {} : { version: row.version }),
      ...(row.workspace_root === null ? {} : { workspaceRoot: row.workspace_root }),
      ...(row.generation === null ? {} : { generation: row.generation }),
    }
  } catch {
    return undefined
  }
}

/**
 * 同步覆盖写入一条缓存记录（按 namespace + key 幂等 upsert）。
 *
 * 单一条目的写入只影响一行，成本恒定；缓存值由调用方负责 zod 校验，DB 只当存储。
 * @param dataDirectory 数据目录；缺省使用固定数据目录，测试可注入临时目录
 * @param namespace 缓存命名空间
 * @param key 命名空间内的缓存键
 * @param entry 待写入的缓存行
 */
export function writeCacheEntry(
  dataDirectory: string,
  namespace: string,
  key: string,
  entry: CacheEntryRow,
): void {
  getDatabase(dataDirectory)
    .prepare(
      `INSERT INTO cache_entries (namespace, key, value_json, version, workspace_root, generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace, key) DO UPDATE SET
         value_json = excluded.value_json,
         version = excluded.version,
         workspace_root = excluded.workspace_root,
         generation = excluded.generation,
         updated_at = excluded.updated_at`,
    )
    .run(
      namespace,
      key,
      JSON.stringify(entry.value),
      entry.version ?? null,
      entry.workspaceRoot ?? null,
      entry.generation ?? null,
      new Date().toISOString(),
    )
}

/**
 * 同步清空一个命名空间的全部缓存记录（单条 DELETE）。
 *
 * 缓存是派生数据，清空后下次请求自动重建。
 * @param dataDirectory 数据目录；缺省使用固定数据目录，测试可注入临时目录
 * @param namespace 要清空的命名空间
 */
export function deleteCacheNamespace(dataDirectory: string, namespace: string): void {
  getDatabase(dataDirectory).prepare('DELETE FROM cache_entries WHERE namespace = ?').run(namespace)
}

/**
 * 读取某个命名空间下所有缓存行，供需要跨条目汇总的缓存（如看板代数）使用。
 * @param dataDirectory 数据目录
 * @param namespace 命名空间
 * @returns 该命名空间下的全部缓存行
 */
export function readCacheNamespace(dataDirectory: string, namespace: string): CacheEntryRow[] {
  const rows = getDatabase(dataDirectory)
    .prepare(
      'SELECT value_json, version, workspace_root, generation FROM cache_entries WHERE namespace = ?',
    )
    .all(namespace) as Array<{
    value_json: string
    version: string | null
    workspace_root: string | null
    generation: string | null
  }>
  return rows.flatMap((row) => {
    try {
      return [
        {
          value: JSON.parse(row.value_json) as unknown,
          ...(row.version === null ? {} : { version: row.version }),
          ...(row.workspace_root === null ? {} : { workspaceRoot: row.workspace_root }),
          ...(row.generation === null ? {} : { generation: row.generation }),
        },
      ]
    } catch {
      return []
    }
  })
}

/**
 * 返回默认数据目录，供缓存类在不显式注入目录时使用。
 * @returns 固定数据目录绝对路径
 */
export function defaultCacheDataDirectory(): string {
  return getDataDirectory()
}
