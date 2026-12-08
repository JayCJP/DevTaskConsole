import { workspaceBindingSchema, type WorkspaceBinding } from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from '../storage/database.js'

/** 目标工作区已被其他 TAPD 需求占用 */
export class WorkspaceBindingConflictError extends Error {}

/** 绑定参数非法 */
export class WorkspaceBindingInputError extends Error {}

/**
 * 把 TAPD 需求链接或纯 ID 归一化为需求 ID。
 * 支持 `https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810` 这类链接。
 * @param value 用户输入的 TAPD 链接或需求 ID
 * @returns 纯数字需求 ID
 * @throws WorkspaceBindingInputError 无法提取需求 ID
 */
export function normalizeTapdStoryId(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new WorkspaceBindingInputError('TAPD 需求 ID 不能为空。')
  if (/^\d{1,32}$/.test(trimmed)) return trimmed
  // 链接形态：取路径中最后一段数字
  const match = /(\d{6,32})\/?(?:[?#].*)?$/.exec(trimmed)
  if (match?.[1]) return match[1]
  throw new WorkspaceBindingInputError('无法从输入中识别 TAPD 需求 ID，请粘贴需求链接或纯数字 ID。')
}

/** workspace_bindings 表的一行（列名 snake_case，读出时还原为应用领域字段） */
interface WorkspaceBindingRow {
  tapd_story_id: string
  workspace_name: string
  story_title: string | null
  tapd_url: string | null
  updated_at: string
}

/**
 * 把数据库行还原为应用领域绑定对象；空列映射为 undefined，保持 public 返回值形状。
 * @param row 数据库行
 * @returns 应用领域绑定对象
 */
function rowToBinding(row: WorkspaceBindingRow): WorkspaceBinding {
  return {
    tapdStoryId: row.tapd_story_id,
    workspaceName: row.workspace_name,
    ...(row.story_title === null ? {} : { storyTitle: row.story_title }),
    ...(row.tapd_url === null ? {} : { tapdUrl: row.tapd_url }),
    updatedAt: row.updated_at,
  }
}

/**
 * 判断错误是否为 SQLite 唯一约束冲突（工作区名或需求 ID 重复）。
 * @param error 捕获到的错误
 * @returns 是否为 UNIQUE 约束冲突
 */
function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.startsWith('UNIQUE constraint failed: workspace_bindings.')
  )
}

/**
 * 工作区 ↔ TAPD 需求绑定关系的本地持久化，记录落在共享 SQLite 的 workspace_bindings 表。
 * 唯一约束（需求 ID 主键、工作区名唯一）由数据库保证，冲突映射回 WorkspaceBindingConflictError。
 */
export class WorkspaceBindingStore {
  private readonly dataDirectory: string
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param dataDirectory 本地数据目录，默认使用控制台的私有数据目录
   */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 读取全部绑定关系（按需求 ID 排序）。
   * 数据库行经 zod 校验后返回，保证 public 返回值形状与文件版一致。
   * @returns 绑定关系数组；表为空时返回空数组
   * @throws Error 数据行结构不符合约定
   */
  async list(): Promise<WorkspaceBinding[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT tapd_story_id, workspace_name, story_title, tapd_url, updated_at FROM workspace_bindings ORDER BY tapd_story_id',
      )
      .all() as unknown as WorkspaceBindingRow[]
    const parsed = workspaceBindingSchema.array().safeParse(rows.map(rowToBinding))
    if (!parsed.success) throw new Error('绑定关系文件结构非法。', { cause: parsed.error })
    return parsed.data
  }

  /**
   * 新增或更新一条绑定关系。
   * 同一需求重复保存视为编辑（换工作区）；同一工作区被其他需求占用时由数据库唯一约束拒绝，
   * 并映射回 WorkspaceBindingConflictError。整个删除+插入放在事务内，冲突时回滚。
   * @param input 绑定内容（updatedAt 由本方法补齐）
   * @returns 写入后的完整绑定列表
   * @throws WorkspaceBindingConflictError 工作区已被其他需求占用
   */
  async upsert(
    input: Omit<WorkspaceBinding, 'updatedAt'> & { updatedAt?: string },
  ): Promise<WorkspaceBinding[]> {
    const parsed = workspaceBindingSchema.safeParse({
      ...input,
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    })
    if (!parsed.success) throw new WorkspaceBindingInputError('绑定参数非法。')
    const next = parsed.data
    return this.serialize(async () => {
      try {
        withTransaction((database) => {
          // 同需求重复保存是编辑：先移除旧行，再以新工作区插入。
          database
            .prepare('DELETE FROM workspace_bindings WHERE tapd_story_id = ?')
            .run(next.tapdStoryId)
          database
            .prepare(
              `INSERT INTO workspace_bindings (tapd_story_id, workspace_name, story_title, tapd_url, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(
              next.tapdStoryId,
              next.workspaceName,
              next.storyTitle ?? null,
              next.tapdUrl ?? null,
              next.updatedAt,
            )
        }, this.dataDirectory)
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new WorkspaceBindingConflictError(
            `工作区 ${next.workspaceName} 已被其他需求占用，请先解绑。`,
            { cause: error },
          )
        }
        throw error
      }
      return this.list()
    })
  }

  /**
   * 解除某个 TAPD 需求的绑定。
   * @param tapdStoryId TAPD 需求 ID
   * @returns 删除后的完整绑定列表
   */
  async remove(tapdStoryId: string): Promise<WorkspaceBinding[]> {
    return this.serialize(async () => {
      getDatabase(this.dataDirectory)
        .prepare('DELETE FROM workspace_bindings WHERE tapd_story_id = ?')
        .run(tapdStoryId)
      return this.list()
    })
  }

  /**
   * 串行化写操作，避免并发请求互相覆盖。
   * @param operation 待执行的写操作
   * @returns 操作结果
   */
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release: () => void = () => {}
    this.queue = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
