import { randomUUID } from 'node:crypto'
import { cronDispatchSchema, type CronDispatch } from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from '../storage/database.js'

/** 同一任务已存在未归档轮次时抛出，用于阻断重复派发 */
export class CronDispatchConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CronDispatchConflictError'
  }
}

/** 创建轮次登记的输入 */
export interface CronDispatchInput {
  /** 定时任务 ID */
  taskId: string
  /** 关联 Story */
  storyId: string
  /** 派发使用的 owner session */
  ownerSessionId?: string
  /** CodeBuddy 返回的 Job ID */
  jobId?: string
  /** 轮次备注 */
  label?: string
}

/**
 * 站点自有的定时任务派发轮次登记表。
 * CodeBuddy 的 cron 能力本身不提供「终态归档 / 同 Story 新轮次」语义，
 * 因此这里只维护站点登记的轮次：同一任务存在 open 轮次时禁止重复派发，
 * 归档后允许开启新轮次。所有判断都基于本站记录，不臆造上游状态。
 */
/** cron_dispatches 表的一行（列名 snake_case，读出时还原为应用领域字段） */
interface CronDispatchRow {
  round_id: string
  task_id: string
  story_id: string
  owner_session_id: string | null
  job_id: string | null
  state: 'open' | 'archived'
  outcome: 'succeeded' | 'failed' | 'stopped' | null
  label: string | null
  created_at: string
  updated_at: string
}

/** SELECT 列清单，供 list / openFor / find 共用 */
const SELECT_COLUMNS = `round_id, task_id, story_id, owner_session_id, job_id, state, outcome, label, created_at, updated_at`

/**
 * 把数据库行还原为应用领域派发轮次对象；空列映射为 undefined，保持 public 返回值形状。
 * @param row 数据库行
 * @returns 应用领域派发轮次对象
 */
function rowToDispatch(row: CronDispatchRow): CronDispatch {
  return {
    roundId: row.round_id,
    taskId: row.task_id,
    storyId: row.story_id,
    ...(row.owner_session_id === null ? {} : { ownerSessionId: row.owner_session_id }),
    ...(row.job_id === null ? {} : { jobId: row.job_id }),
    state: row.state,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(row.label === null ? {} : { label: row.label }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 通过 zod 校验数据库行还原出的轮次对象，保持与文件版相同的结构校验语义。
 * @param value 待校验对象
 * @returns 校验后的轮次对象
 * @throws Error 结构非法
 */
function parseDispatch(value: unknown): CronDispatch {
  const result = cronDispatchSchema.safeParse(value)
  if (!result.success)
    throw new Error('Cron dispatch registry has an invalid shape.', { cause: result.error })
  return result.data
}

/**
 * 判断错误是否为 SQLite 唯一约束冲突（同一任务的 open 轮次已被占用）。
 * @param error 捕获到的错误
 * @returns 是否为 UNIQUE 约束冲突
 */
function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.startsWith('UNIQUE constraint failed: cron_dispatches.')
  )
}

/**
 * 站点自有的定时任务派发轮次登记表，记录落在共享 SQLite 的 cron_dispatches 表。
 * 「同一任务同时只有一个 open 轮次」由部分唯一索引 uq_open_dispatch 原子保证，
 * 冲突映射回 CronDispatchConflictError；public 方法签名保持与文件版一致。
 */
export class CronDispatchStore {
  private readonly dataDirectory: string

  /**
   * @param dataDirectory 本地数据目录，默认使用控制台的私有数据目录
   */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 列出全部轮次登记（按创建时间排序，与文件版追加顺序一致）。
   * @returns 轮次数组
   */
  async list(): Promise<CronDispatch[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(`SELECT ${SELECT_COLUMNS} FROM cron_dispatches ORDER BY created_at, rowid`)
      .all() as unknown as CronDispatchRow[]
    return rows.map((row) => parseDispatch(rowToDispatch(row)))
  }

  /**
   * 按轮次 ID 读取一条记录。
   * @param roundId 轮次 ID
   * @returns 轮次对象；不存在时返回 undefined
   */
  private findRound(roundId: string): CronDispatch | undefined {
    const row = getDatabase(this.dataDirectory)
      .prepare(`SELECT ${SELECT_COLUMNS} FROM cron_dispatches WHERE round_id = ?`)
      .get(roundId) as unknown as CronDispatchRow | undefined
    return row ? parseDispatch(rowToDispatch(row)) : undefined
  }

  /**
   * 查询某任务当前未归档的轮次。
   * @param taskId 定时任务 ID
   * @returns 未归档轮次；不存在时返回 undefined
   */
  async openFor(taskId: string): Promise<CronDispatch | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(`SELECT ${SELECT_COLUMNS} FROM cron_dispatches WHERE task_id = ? AND state = 'open'`)
      .get(taskId) as unknown as CronDispatchRow | undefined
    return row ? parseDispatch(rowToDispatch(row)) : undefined
  }

  /**
   * 原子预占一个轮次：在事务内先查已有 open 轮次（给出友好错误信息），再 INSERT。
   * 即使两个实例绕过进程内串行同时进入，数据库部分唯一索引也会拒绝第二个 INSERT，
   * 此处把 SQLite 唯一约束错误映射回 CronDispatchConflictError，绝不外泄原始错误。
   * @param input 派发信息
   * @returns 新建的轮次（此时还没有 jobId）
   * @throws CronDispatchConflictError 同任务已有未归档轮次
   */
  async reserve(input: CronDispatchInput): Promise<CronDispatch> {
    // 每个实例生成独立 roundId，避免跨实例并发预占时主键冲突干扰唯一索引的语义
    const dispatch: CronDispatch = {
      roundId: randomUUID(),
      taskId: input.taskId,
      storyId: input.storyId,
      ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.label ? { label: input.label } : {}),
      state: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    try {
      withTransaction((database) => {
        const open = database
          .prepare(
            `SELECT ${SELECT_COLUMNS} FROM cron_dispatches WHERE task_id = ? AND state = 'open'`,
          )
          .get(input.taskId) as unknown as CronDispatchRow | undefined
        if (open) {
          const existing = parseDispatch(rowToDispatch(open))
          throw new CronDispatchConflictError(
            `定时任务 ${input.taskId} 还有未归档的轮次 ${existing.roundId}，请先归档再派发新一轮。`,
          )
        }
        database
          .prepare(
            `INSERT INTO cron_dispatches
             (round_id, task_id, story_id, owner_session_id, job_id, state, outcome, label, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            dispatch.roundId,
            dispatch.taskId,
            dispatch.storyId,
            dispatch.ownerSessionId ?? null,
            dispatch.jobId ?? null,
            dispatch.state,
            null,
            dispatch.label ?? null,
            dispatch.createdAt,
            dispatch.updatedAt,
          )
      }, this.dataDirectory)
    } catch (error) {
      if (error instanceof CronDispatchConflictError) throw error
      // 唯一索引冲突：另一个实例抢先预占，映射回领域错误
      if (isUniqueConstraintError(error)) {
        throw new CronDispatchConflictError(
          `定时任务 ${input.taskId} 已有未归档的轮次，请先归档再派发新一轮。`,
        )
      }
      throw error
    }
    return dispatch
  }

  /**
   * 回填预占轮次的上游 Job ID。
   * @param roundId 轮次 ID
   * @param jobId 上游 Job ID
   * @returns 更新后的轮次；轮次不存在时返回 undefined
   */
  async attachJob(roundId: string, jobId: string): Promise<CronDispatch | undefined> {
    const current = this.findRound(roundId)
    if (!current) return undefined
    const updated: CronDispatch = { ...current, jobId, updatedAt: new Date().toISOString() }
    getDatabase(this.dataDirectory)
      .prepare('UPDATE cron_dispatches SET job_id = ?, updated_at = ? WHERE round_id = ?')
      .run(jobId, updated.updatedAt, roundId)
    return updated
  }

  /**
   * 归档一个轮次。
   * @param roundId 轮次 ID
   * @param outcome 终态
   * @returns 归档后的轮次；不存在时返回 undefined
   */
  async archive(
    roundId: string,
    outcome: CronDispatch['outcome'],
  ): Promise<CronDispatch | undefined> {
    if (!outcome) return undefined
    const current = this.findRound(roundId)
    if (!current) return undefined
    const updated: CronDispatch = {
      ...current,
      state: 'archived',
      outcome,
      updatedAt: new Date().toISOString(),
    }
    getDatabase(this.dataDirectory)
      .prepare(
        'UPDATE cron_dispatches SET state = ?, outcome = ?, updated_at = ? WHERE round_id = ?',
      )
      .run('archived', outcome, updated.updatedAt, roundId)
    return updated
  }

  /**
   * 删除某任务的全部轮次登记（任务被删除时清理）。
   * @param taskId 定时任务 ID
   * @returns 删除的条数
   */
  async removeByTask(taskId: string): Promise<number> {
    const result = getDatabase(this.dataDirectory)
      .prepare('DELETE FROM cron_dispatches WHERE task_id = ?')
      .run(taskId)
    return Number(result.changes)
  }
}
