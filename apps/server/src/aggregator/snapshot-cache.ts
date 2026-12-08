import { z } from 'zod'
import {
  bugSchema,
  channelStateSchema,
  harnessActiveSchema,
  harnessBugSchema,
  openQuestionSchema,
  requirementSchema,
  workspaceSummarySchema,
} from '@devtask/shared'
import { readCacheEntry, writeCacheEntry } from '../cache/db-cache.js'
import { getDataDirectory } from '../security/token-store.js'

/**
 * 缓存文件格式版本；结构变更时递增，读取时版本不匹配即丢弃重建。
 * v2：本地段新增绑定表兜底的 tapdStoryId，递增版本让旧缓存强制重建。
 */
export const SNAPSHOT_CACHE_VERSION = 2

/**
 * 缓存文件的 zod schema。
 *
 * 必须用独立的 schema 校验缓存文件，不能用 `snapshotSchema`——后者校验的是整份快照，
 * 字段集合与缓存文件不同，直接套用会导致缓存永远校验失败（评审 P0-3）。
 */
export const snapshotCacheSchema = z.object({
  version: z.literal(SNAPSHOT_CACHE_VERSION),
  snapshotAt: z.string().datetime(),
  workspacesRoot: z.string(),
  segments: z.object({
    local: z.object({
      fetchedAt: z.string().datetime(),
      channel: channelStateSchema,
      requirements: z.array(requirementSchema),
      harnessBugs: z.array(harnessBugSchema),
      openQuestions: z.array(openQuestionSchema),
      harnessActive: z.array(harnessActiveSchema),
      workspaces: z.array(workspaceSummarySchema),
      localRootAvailable: z.boolean(),
    }),
    tapd: z.object({
      fetchedAt: z.string().datetime(),
      channel: channelStateSchema,
      /** tapdStoryId → 原始增强字段与缺陷；合并时以本地需求为骨架 */
      enrichment: z.record(
        z.string(),
        z.object({
          enrichment: z.object({
            title: z.string().optional(),
            status: z.string().optional(),
            priority: z.string().optional(),
            owner: z.string().optional(),
            iterationName: z.string().optional(),
            bugNew: z.number().int().nonnegative().optional(),
            bugReopened: z.number().int().nonnegative().optional(),
          }),
          bugs: z.array(bugSchema.omit({ storyId: true })),
        }),
      ),
    }),
  }),
})

/** 缓存文件完整结构 */
export type SnapshotCacheFile = z.infer<typeof snapshotCacheSchema>
/** 可缓存的本地扫描段 */
export type LocalSegment = SnapshotCacheFile['segments']['local']
/** 可缓存的 TAPD 段 */
export type TapdSegment = SnapshotCacheFile['segments']['tapd']

/**
 * 快照数据库缓存。
 *
 * 只缓存「慢且稳定」的 local 扫描段与 TAPD 段；runtime、连通性与 viewer 不入缓存。
 * 读写都走 `cache_entries` 表的同步 API（调用方在单飞临界区内使用）；整份快照值按
 * `(namespace, key)` 单行存取，版本与工作区根目录随条目保存，读取时参与校验。
 */
export class SnapshotCache {
  /** snapshot 缓存命名空间 */
  private static readonly NAMESPACE = 'snapshot'
  /** 整份快照缓存在命名空间内的固定键 */
  private static readonly KEY = 'latest'
  /** 数据目录；DatabaseSync 由该目录定位共享数据库文件 */
  private readonly dataDirectory: string

  /**
   * @param dataDirectory 数据目录；默认使用固定数据目录，测试可注入临时目录
   */
  constructor(dataDirectory: string = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 读取并校验缓存。条目不存在、值 JSON 损坏、schema 校验失败、版本不符或
   * 工作区根目录不匹配时返回 undefined。
   * 任何异常都视为缓存未命中——缓存是加速手段，绝不能让坏缓存阻断快照。
   *
   * @param workspacesRoot 当前工作区根目录，用于防止缓存串味
   * @returns 合法缓存条目，或 undefined
   */
  read(workspacesRoot: string): SnapshotCacheFile | undefined {
    const row = readCacheEntry(this.dataDirectory, SnapshotCache.NAMESPACE, SnapshotCache.KEY)
    if (!row || row.version !== String(SNAPSHOT_CACHE_VERSION)) return undefined
    const parsed = snapshotCacheSchema.safeParse(row.value)
    if (!parsed.success) return undefined
    if (parsed.data.workspacesRoot !== workspacesRoot) return undefined
    return parsed.data
  }

  /**
   * 写入整份快照缓存：值写 value_json，版本与工作区根目录写独立列。
   * @param entry 待写入的缓存条目
   * @returns Promise<void>
   */
  async write(entry: SnapshotCacheFile): Promise<void> {
    writeCacheEntry(this.dataDirectory, SnapshotCache.NAMESPACE, SnapshotCache.KEY, {
      value: entry,
      version: String(entry.version),
      workspaceRoot: entry.workspacesRoot,
    })
  }
}
