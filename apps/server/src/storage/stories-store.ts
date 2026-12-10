import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, isUniqueConstraintError, withTransaction } from './database.js'

/** 本地 Story 的启动模式 */
export type StoryMode = 'run' | 'fixbugs'

/** 本地 Story 在 `stories` 表中的持久形状（createdAt / updatedAt 为完整 ISO 时间） */
export interface StoryIndexRow {
  storyId: string
  tapdStoryId?: string
  title: string
  mode?: StoryMode
  phase?: number
  createdAt: string
  updatedAt: string
}

/** 写入一条 Story 索引所需的字段（时间由 store 补齐） */
export interface StoryIndexInput {
  storyId: string
  tapdStoryId?: string
  title: string
  mode?: StoryMode
  phase?: number
}

/** Story 索引参数非法（如 mode 不在允许枚举内） */
export class StoryIndexInputError extends Error {}

/** Story 索引写入冲突（主键/唯一约束冲突） */
export class StoryIndexConflictError extends Error {}

/** `stories` 表的数据库行（snake_case 列名） */
interface StoryRow {
  story_id: string
  tapd_story_id: string | null
  title: string
  mode: StoryMode | null
  phase: number | null
  created_at: string
  updated_at: string
}

/**
 * 把数据库行还原为应用领域 Story 索引，空列映射为 undefined。
 * @param row 数据库行
 * @returns 领域 Story 索引行
 */
function rowToStory(row: StoryRow): StoryIndexRow {
  return {
    storyId: row.story_id,
    ...(row.tapd_story_id === null ? {} : { tapdStoryId: row.tapd_story_id }),
    title: row.title,
    ...(row.mode === null ? {} : { mode: row.mode }),
    ...(row.phase === null ? {} : { phase: row.phase }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 校验写入参数，返回合法输入。
 * @param input 调用方传入的 Story 索引输入
 * @returns 校验通过的输入
 * @throws StoryIndexInputError storyId/title 为空或 mode 非法
 */
function validateInput(input: StoryIndexInput): StoryIndexInput {
  if (!input.storyId?.trim() || !input.title?.trim()) {
    throw new StoryIndexInputError('storyId 与 title 不能为空。')
  }
  if (input.mode !== undefined && input.mode !== 'run' && input.mode !== 'fixbugs') {
    throw new StoryIndexInputError(`非法 mode: ${String(input.mode)}`)
  }
  return input
}

/**
 * 本地 `stories` 索引的持久化：身份来自 `story-info.json`，每次扫描幂等 upsert。
 *
 * 通过构造时注入的 `dataDirectory` 复用 `getDatabase` / `withTransaction` seam，
 * 生产使用全局数据目录，测试注入临时目录实现隔离。
 */
export class StoryStore {
  private readonly dataDirectory: string

  /** @param dataDirectory 数据目录，默认使用控制台私有目录；测试可注入临时目录 */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 幂等写入一条 Story 索引：storyId 已存在则更新其余字段，createdAt 保持不变。
   * 同一 storyId 重复扫描是正常路径（每次快照都会触发），因此不能简单 INSERT。
   * @param input Story 索引输入
   * @returns 写入后的完整索引列表
   * @throws StoryIndexInputError 参数非法
   * @throws StoryIndexConflictError 唯一约束冲突
   */
  async upsert(input: StoryIndexInput): Promise<StoryIndexRow[]> {
    const value = validateInput(input)
    const now = new Date().toISOString()
    try {
      withTransaction((database) => {
        database
          .prepare(
            `INSERT INTO stories (story_id, tapd_story_id, title, mode, phase, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(story_id) DO UPDATE SET
               tapd_story_id = excluded.tapd_story_id,
               title = excluded.title,
               mode = excluded.mode,
               phase = excluded.phase,
               updated_at = excluded.updated_at`,
          )
          .run(
            value.storyId,
            value.tapdStoryId ?? null,
            value.title,
            value.mode ?? null,
            value.phase ?? null,
            now,
            now,
          )
      }, this.dataDirectory)
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new StoryIndexConflictError(`Story ${value.storyId} 索引写入冲突。`, { cause: error })
      }
      throw error
    }
    return this.list()
  }

  /**
   * 批量幂等写入 Story 索引（供每次快照的扫描结果重建索引用）。
   * 逐条走与 upsert 相同的冲突语义，全部写入在一个事务内完成。
   * @param inputs Story 索引输入数组
   * @returns 写入后的完整索引列表
   * @throws StoryIndexInputError 任一输入非法
   * @throws StoryIndexConflictError 唯一约束冲突
   */
  async upsertMany(inputs: StoryIndexInput[]): Promise<StoryIndexRow[]> {
    const values = inputs.map(validateInput)
    const now = new Date().toISOString()
    try {
      withTransaction((database) => {
        const statement = database.prepare(
          `INSERT INTO stories (story_id, tapd_story_id, title, mode, phase, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(story_id) DO UPDATE SET
             tapd_story_id = excluded.tapd_story_id,
             title = excluded.title,
             mode = excluded.mode,
             phase = excluded.phase,
             updated_at = excluded.updated_at`,
        )
        for (const value of values) {
          statement.run(
            value.storyId,
            value.tapdStoryId ?? null,
            value.title,
            value.mode ?? null,
            value.phase ?? null,
            now,
            now,
          )
        }
      }, this.dataDirectory)
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new StoryIndexConflictError('Story 索引批量写入冲突。', { cause: error })
      }
      throw error
    }
    return this.list()
  }

  /**
   * 读取全部 Story 索引（按 story_id 排序）。
   * @returns Story 索引行数组
   */
  async list(): Promise<StoryIndexRow[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT story_id, tapd_story_id, title, mode, phase, created_at, updated_at FROM stories ORDER BY story_id',
      )
      .all() as unknown as StoryRow[]
    return rows.map(rowToStory)
  }

  /**
   * 按本地 storyId 查一条索引。
   * @param storyId 本地 Story ID
   * @returns 索引行；不存在时返回 undefined
   */
  async find(storyId: string): Promise<StoryIndexRow | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT story_id, tapd_story_id, title, mode, phase, created_at, updated_at FROM stories WHERE story_id = ?',
      )
      .get(storyId) as unknown as StoryRow | undefined
    return row ? rowToStory(row) : undefined
  }

  /**
   * 读取原始数据库行（含 created_at / updated_at 的 snake_case 列），供时间稳定性测试观察。
   * @param storyId 本地 Story ID
   * @returns 原始数据库行；不存在时返回 undefined
   */
  async getRow(storyId: string): Promise<StoryRow | undefined> {
    return getDatabase(this.dataDirectory)
      .prepare(
        'SELECT story_id, tapd_story_id, title, mode, phase, created_at, updated_at FROM stories WHERE story_id = ?',
      )
      .get(storyId) as unknown as StoryRow | undefined
  }

  /**
   * 统计索引行数。
   * @returns 行数
   */
  async count(): Promise<number> {
    const row = getDatabase(this.dataDirectory)
      .prepare('SELECT COUNT(*) AS count FROM stories')
      .get() as { count: number }
    return row.count
  }

  /**
   * 删除一条 Story 索引。
   * @param storyId 本地 Story ID
   * @returns 删除后的完整索引列表
   */
  async remove(storyId: string): Promise<StoryIndexRow[]> {
    withTransaction((database) => {
      database.prepare('DELETE FROM stories WHERE story_id = ?').run(storyId)
    }, this.dataDirectory)
    return this.list()
  }
}
