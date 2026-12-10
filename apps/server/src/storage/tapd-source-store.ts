import { type Bug } from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, isUniqueConstraintError, withTransaction } from './database.js'

/** 一条 TAPD 需求源数据的持久形状 */
export interface TapdSourceRow {
  tapdStoryId: string
  parentTapdStoryId?: string
  title?: string
  status?: string
  priority?: string
  owner?: string
  iterationName?: string
  /** 直接关联该 TAPD 需求、处理人为默认处理人、状态为 new 的缺陷数 */
  bugNew: number
  /** 直接关联该 TAPD 需求、处理人为默认处理人、状态为 reopened 的缺陷数 */
  bugReopened: number
  /** 关联缺陷明细（不含 storyId，storyId 由所属需求行提供） */
  bugsJson?: Array<Omit<Bug, 'storyId'>>
  fetchedAt: string
}

/** 写入一条 TAPD 源数据所需的字段（bug 数与 fetchedAt 必填） */
export interface TapdSourceInput {
  tapdStoryId: string
  parentTapdStoryId?: string
  title?: string
  status?: string
  priority?: string
  owner?: string
  iterationName?: string
  bugNew?: number
  bugReopened?: number
  /** 关联缺陷明细（不含 storyId），写入时序列化到 bugs_json 列 */
  bugsJson?: Array<Omit<Bug, 'storyId'>>
  fetchedAt: string
}

/** TAPD 源数据参数非法 */
export class TapdSourceInputError extends Error {}

/** TAPD 源数据写入冲突 */
export class TapdSourceConflictError extends Error {}

/** `tapd_source` 表的数据库行 */
interface SourceDbRow {
  tapd_story_id: string
  parent_tapd_story_id: string | null
  title: string | null
  status: string | null
  priority: string | null
  owner: string | null
  iteration_name: string | null
  bug_new: number
  bug_reopened: number
  bugs_json: string
  fetched_at: string
}

/**
 * 安全反序列化缺陷明细列：非法 JSON 时回退空数组，避免一条脏数据拖垮整表读取。
 * @param json bugs_json 列的原始字符串
 * @returns 缺陷明细数组
 */
function parseBugsJson(json: string): Array<Omit<Bug, 'storyId'>> {
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? (parsed as Array<Omit<Bug, 'storyId'>>) : []
  } catch {
    return []
  }
}

/**
 * 把数据库行还原为领域 TAPD 源数据，空列映射为 undefined。
 * @param row 数据库行
 * @returns 领域 TAPD 源数据行
 */
function rowToSource(row: SourceDbRow): TapdSourceRow {
  return {
    tapdStoryId: row.tapd_story_id,
    ...(row.parent_tapd_story_id === null ? {} : { parentTapdStoryId: row.parent_tapd_story_id }),
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.status === null ? {} : { status: row.status }),
    ...(row.priority === null ? {} : { priority: row.priority }),
    ...(row.owner === null ? {} : { owner: row.owner }),
    ...(row.iteration_name === null ? {} : { iterationName: row.iteration_name }),
    bugNew: row.bug_new,
    bugReopened: row.bug_reopened,
    bugsJson: parseBugsJson(row.bugs_json),
    fetchedAt: row.fetched_at,
  }
}

/**
 * `tapd_source` 表的持久化：每行一个 TAPD 需求，父子关系用自关联表达。
 *
 * 父行与子行各存各的 bug 数，不在写入或读取时做父子汇总。
 * 通过构造时注入的 `dataDirectory` 复用 `getDatabase` / `withTransaction` seam，
 * 生产使用全局数据目录，测试注入临时目录实现隔离。
 */
export class TapdSourceStore {
  private readonly dataDirectory: string

  /** @param dataDirectory 数据目录，默认使用控制台私有目录；测试可注入临时目录 */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 校验输入并返回 bug 计数（默认 0）。
   * @param input 调用方传入的源数据
   * @returns 校验后的计数字段
   * @throws TapdSourceInputError tapdStoryId 为空
   */
  private normalize(input: TapdSourceInput): { bugNew: number; bugReopened: number } {
    if (!input.tapdStoryId?.trim()) throw new TapdSourceInputError('tapdStoryId 不能为空。')
    return {
      bugNew: input.bugNew ?? 0,
      bugReopened: input.bugReopened ?? 0,
    }
  }

  /**
   * 批量幂等写入 TAPD 源数据（每行一个 tapdStoryId）。
   *
   * 同一 tapdStoryId 重复拉取视为刷新，覆盖标题/状态/缺陷数等字段；
   * 父子关系通过 parent_tapd_story_id 自关联，但不要求父行已存在：父需求可能
   * 不属于当前处理人、不在本次查询结果里，读回时由聚合层用父 ID 兜底造父行。
   * @param inputs 源数据数组
   * @returns 写入后的完整源数据列表（按 tapd_story_id 排序）
   * @throws TapdSourceInputError 参数非法
   * @throws TapdSourceConflictError 唯一约束冲突
   */
  async upsertMany(inputs: TapdSourceInput[]): Promise<TapdSourceRow[]> {
    const normalized = inputs.map((input) => ({ input, counts: this.normalize(input) }))
    try {
      withTransaction((database) => {
        const statement = database.prepare(
          `INSERT INTO tapd_source (
             tapd_story_id, parent_tapd_story_id, title, status, priority, owner,
             iteration_name, bug_new, bug_reopened, bugs_json, fetched_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tapd_story_id) DO UPDATE SET
             parent_tapd_story_id = excluded.parent_tapd_story_id,
             title = excluded.title,
             status = excluded.status,
             priority = excluded.priority,
             owner = excluded.owner,
             iteration_name = excluded.iteration_name,
             bug_new = excluded.bug_new,
             bug_reopened = excluded.bug_reopened,
             bugs_json = excluded.bugs_json,
             fetched_at = excluded.fetched_at`,
        )
        for (const { input, counts } of normalized) {
          statement.run(
            input.tapdStoryId,
            input.parentTapdStoryId ?? null,
            input.title ?? null,
            input.status ?? null,
            input.priority ?? null,
            input.owner ?? null,
            input.iterationName ?? null,
            counts.bugNew,
            counts.bugReopened,
            JSON.stringify(input.bugsJson ?? []),
            input.fetchedAt,
          )
        }
      }, this.dataDirectory)
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new TapdSourceConflictError('TAPD 源数据写入冲突。', { cause: error })
      }
      throw error
    }
    return this.list()
  }

  /**
   * 写入单条 TAPD 源数据。
   * @param input 源数据
   * @returns 写入后的完整源数据列表
   */
  async upsert(input: TapdSourceInput): Promise<TapdSourceRow[]> {
    return this.upsertMany([input])
  }

  /**
   * 读取全部 TAPD 源数据（按 tapd_story_id 排序）。
   * @returns 源数据行数组
   */
  async list(): Promise<TapdSourceRow[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT tapd_story_id, parent_tapd_story_id, title, status, priority, owner,
                iteration_name, bug_new, bug_reopened, bugs_json, fetched_at
         FROM tapd_source ORDER BY tapd_story_id`,
      )
      .all() as unknown as SourceDbRow[]
    return rows.map(rowToSource)
  }

  /**
   * 按 TAPD 需求 ID 查询一行。
   * @param tapdStoryId TAPD 需求 ID
   * @returns 源数据行；不存在时返回 undefined
   */
  async find(tapdStoryId: string): Promise<TapdSourceRow | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT tapd_story_id, parent_tapd_story_id, title, status, priority, owner,
                iteration_name, bug_new, bug_reopened, bugs_json, fetched_at
         FROM tapd_source WHERE tapd_story_id = ?`,
      )
      .get(tapdStoryId) as unknown as SourceDbRow | undefined
    return row ? rowToSource(row) : undefined
  }

  /**
   * 查询某个父需求的直接子需求（仅一层，不递归）。
   * @param parentTapdStoryId 父 TAPD 需求 ID
   * @returns 直接子需求行数组
   */
  async findByParent(parentTapdStoryId: string): Promise<TapdSourceRow[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT tapd_story_id, parent_tapd_story_id, title, status, priority, owner,
                iteration_name, bug_new, bug_reopened, bugs_json, fetched_at
         FROM tapd_source WHERE parent_tapd_story_id = ? ORDER BY tapd_story_id`,
      )
      .all(parentTapdStoryId) as unknown as SourceDbRow[]
    return rows.map(rowToSource)
  }

  /**
   * 统计源数据行数。
   * @returns 行数
   */
  async count(): Promise<number> {
    const row = getDatabase(this.dataDirectory)
      .prepare('SELECT COUNT(*) AS count FROM tapd_source')
      .get() as { count: number }
    return row.count
  }

  /**
   * 删除一条 TAPD 源数据（子行仍在，父子逻辑由上层维护）。
   * @param tapdStoryId TAPD 需求 ID
   * @returns 删除后的完整源数据列表
   */
  async remove(tapdStoryId: string): Promise<TapdSourceRow[]> {
    withTransaction((database) => {
      database.prepare('DELETE FROM tapd_source WHERE tapd_story_id = ?').run(tapdStoryId)
    }, this.dataDirectory)
    return this.list()
  }
}
