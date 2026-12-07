import { join } from 'node:path'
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
import { JsonFileCache } from '../cache/json-file-cache.js'
import { resolveCacheDirectory } from '../settings/cache-directory.js'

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
 * 快照磁盘缓存。
 *
 * 只缓存「慢且稳定」的 local 扫描段与 TAPD 段；runtime、连通性与 viewer 不入缓存。
 * 读取走同步 I/O（调用方在单飞的临界区内使用，简单直接），写入的串行化与原子替换
 * 由 JsonFileCache 负责。
 */
export class SnapshotCache extends JsonFileCache {
  protected readonly filePath: string

  /**
   * @param directory 缓存文件所在目录；默认回落数据目录（与其它缓存口径一致），测试可注入临时目录
   */
  constructor(directory: string = resolveCacheDirectory()) {
    super()
    this.filePath = join(directory, 'snapshot-cache.json')
  }

  /**
   * 读取并校验缓存。文件不存在、JSON 损坏、schema 校验失败或工作区根目录不匹配时返回 undefined。
   * 任何异常都视为缓存未命中——缓存是加速手段，绝不能让坏缓存阻断快照。
   *
   * @param workspacesRoot 当前工作区根目录，用于防止缓存串味
   * @returns 合法缓存条目，或 undefined
   */
  read(workspacesRoot: string): SnapshotCacheFile | undefined {
    const raw = this.readFileRaw()
    if (raw === undefined) return undefined
    const parsed = snapshotCacheSchema.safeParse(raw)
    if (!parsed.success) return undefined
    if (parsed.data.workspacesRoot !== workspacesRoot) return undefined
    return parsed.data
  }

  /**
   * 原子写入整份缓存文件。
   * @param entry 待写入的缓存条目
   * @returns Promise<void>
   */
  async write(entry: SnapshotCacheFile): Promise<void> {
    await this.writeFileAtomic(entry)
  }
}
