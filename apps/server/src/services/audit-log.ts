import { randomUUID } from 'node:crypto'
import { type AuditAction, type AuditEntry } from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from '../storage/database.js'

/** 写入审计条目的输入 */
export interface AuditRecordInput {
  /** 动作类型 */
  action: AuditAction
  /** 动作目标标识 */
  target: string
  /** 关联 Story */
  storyId?: string
  /** 动作前状态快照 */
  before?: Record<string, unknown>
  /** 动作后状态快照 */
  after?: Record<string, unknown>
  /** 是否可撤销，缺省由动作类型推导 */
  reversible?: boolean
  /** 动作结果 */
  result?: 'succeeded' | 'failed'
  /** 失败原因摘要 */
  error?: string
}

/**
 * 可撤销动作白名单。
 * 删除任务、停止服务、删除/清理映射等动作无法通过 API 复原，永远不可撤销。
 */
const reversibleActions: readonly AuditAction[] = ['cron.update', 'cron.toggle', 'cron.owner']

/**
 * 判断某个动作是否属于可撤销白名单。
 * @param action 动作类型
 * @returns 可撤销返回 true
 */
export function isReversibleAction(action: AuditAction): boolean {
  return reversibleActions.includes(action)
}

/** `audit_entries` 表的一行（列名 snake_case，读出时还原为应用领域字段） */
interface AuditEntryRow {
  id: string
  action: string
  target: string
  story_id: string | null
  before_json: string | null
  after_json: string | null
  reversible: number
  undone: number
  undone_at: string | null
  result: 'succeeded' | 'failed'
  error: string | null
  created_at: string
}

/**
 * 把数据库行还原为应用领域审计条目；空列映射为 undefined，保持 public 返回形状。
 * `undone_at` 为 NULL 时不返回该字段（原实现删除字段，而非写 null）。
 * @param row 数据库行
 * @returns 应用领域审计条目
 */
function rowToAuditEntry(row: AuditEntryRow): AuditEntry {
  return {
    id: row.id,
    action: row.action as AuditAction,
    target: row.target,
    ...(row.story_id === null ? {} : { storyId: row.story_id }),
    ...(row.before_json === null
      ? {}
      : { before: JSON.parse(row.before_json) as Record<string, unknown> }),
    ...(row.after_json === null
      ? {}
      : { after: JSON.parse(row.after_json) as Record<string, unknown> }),
    reversible: row.reversible === 1,
    undone: row.undone === 1,
    ...(row.undone_at === null ? {} : { undoneAt: row.undone_at }),
    result: row.result,
    ...(row.error === null ? {} : { error: row.error }),
    createdAt: row.created_at,
  }
}

/**
 * 站点操作审计流水，记录落在共享 SQLite 的 `audit_entries` 表。
 * 500 条上限按插入顺序（rowid）裁剪，避免同一毫秒 createdAt 时误删最新条目。
 * 撤销占用在事务内检查标志与谓词后再更新，保证并发只有一个成功。
 */
export class AuditLog {
  private readonly dataDirectory: string
  private readonly maxEntries: number
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param dataDirectory 本地数据目录，默认使用控制台的私有数据目录
   * @param maxEntries 最大保留条数，最小 20
   */
  constructor(dataDirectory = getDataDirectory(), maxEntries = 500) {
    this.dataDirectory = dataDirectory
    this.maxEntries = Math.max(20, Math.trunc(maxEntries))
  }

  /**
   * 追加一条审计记录，超出上限时按插入顺序裁剪最旧条目。
   * @param input 审计输入
   * @returns 写入后的完整条目
   */
  async record(input: AuditRecordInput): Promise<AuditEntry> {
    return this.serialize(async () => {
      const entry: AuditEntry = {
        id: randomUUID(),
        action: input.action,
        target: input.target,
        ...(input.storyId ? { storyId: input.storyId } : {}),
        ...(input.before ? { before: input.before } : {}),
        ...(input.after ? { after: input.after } : {}),
        reversible: input.reversible ?? isReversibleAction(input.action),
        undone: false,
        result: input.result ?? 'succeeded',
        ...(input.error ? { error: input.error } : {}),
        createdAt: new Date().toISOString(),
      }
      getDatabase(this.dataDirectory)
        .prepare(
          `INSERT INTO audit_entries
             (id, action, target, story_id, before_json, after_json, reversible, undone, undone_at, result, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.action,
          entry.target,
          entry.storyId ?? null,
          entry.before ? JSON.stringify(entry.before) : null,
          entry.after ? JSON.stringify(entry.after) : null,
          entry.reversible ? 1 : 0,
          entry.result,
          entry.error ?? null,
          entry.createdAt,
        )
      // 按 rowid（插入顺序）裁剪，而非 created_at：同一毫秒插入时不能误删最新条目
      getDatabase(this.dataDirectory)
        .prepare(
          `DELETE FROM audit_entries
           WHERE rowid IN (
             SELECT rowid FROM audit_entries ORDER BY rowid ASC
             LIMIT MAX(0, (SELECT COUNT(*) FROM audit_entries) - ?)
           )`,
        )
        .run(this.maxEntries)
      return entry
    })
  }

  /**
   * 读取最近的审计记录，按插入顺序倒序返回。
   * @param limit 返回条数上限，默认 100，最大 500
   * @returns 按插入顺序倒序的条目数组
   */
  async list(limit = 100): Promise<AuditEntry[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare('SELECT * FROM audit_entries ORDER BY rowid DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as unknown as AuditEntryRow[]
    return rows.map(rowToAuditEntry)
  }

  /**
   * 按 ID 查询条目。
   * @param id 审计条目 ID
   * @returns 条目；不存在时返回 undefined
   */
  async find(id: string): Promise<AuditEntry | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare('SELECT * FROM audit_entries WHERE id = ?')
      .get(id) as AuditEntryRow | undefined
    return row ? rowToAuditEntry(row) : undefined
  }

  /**
   * 原子占用一次撤销：检查与置位在同一个 `BEGIN IMMEDIATE` 事务内完成（CAS）。
   *
   * 撤销要先占用再执行上游操作，否则并发请求都能通过 undone 检查并重复执行撤销。
   * 谓词 `isReversible` 在事务内对刚读出的条目求值，与置位同属一个事务；
   * 配合写队列串行化，同一条目并发撤销只有一个成功。
   *
   * @param id 审计条目 ID
   * @param isReversible 额外校验：条目当前是否允许撤销
   * @returns 占用成功返回更新后的条目；条目不存在返回 undefined；已被占用或谓词为假返回 null
   */
  async claimUndo(
    id: string,
    isReversible: (entry: AuditEntry) => boolean = () => true,
  ): Promise<AuditEntry | undefined | null> {
    return this.serialize(async () => {
      return withTransaction((database) => {
        const row = database.prepare('SELECT * FROM audit_entries WHERE id = ?').get(id) as
          AuditEntryRow | undefined
        if (!row) return undefined
        const current = rowToAuditEntry(row)
        if (current.undone || !isReversible(current)) return null
        const undoneAt = new Date().toISOString()
        database
          .prepare('UPDATE audit_entries SET undone = 1, undone_at = ? WHERE id = ?')
          .run(undoneAt, id)
        return { ...current, undone: true, undoneAt }
      }, this.dataDirectory)
    })
  }

  /**
   * 撤销执行失败时释放占用，让用户可以重试。
   *
   * `undone_at` 写回 NULL，读出时不返回该字段，保持 public API 形状不变。
   * @param id 审计条目 ID
   * @param error 失败原因摘要
   * @returns 释放后的条目；不存在时返回 undefined
   */
  async releaseUndo(id: string, error: string): Promise<AuditEntry | undefined> {
    return this.serialize(async () => {
      getDatabase(this.dataDirectory)
        .prepare('UPDATE audit_entries SET undone = 0, undone_at = NULL, error = ? WHERE id = ?')
        .run(error, id)
      return this.find(id)
    })
  }

  /**
   * 串行执行写操作，避免并发请求互相覆盖。
   * @param operation 待执行操作
   * @returns 操作结果
   */
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release: () => void = () => {}
    this.queue = new Promise((resolveQueue) => {
      release = resolveQueue
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
