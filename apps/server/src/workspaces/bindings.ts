import {
  workspaceBindingSchema,
  workspaceSummarySchema,
  workspaceProjectSchema,
  type WorkspaceBinding,
  type WorkspaceSummary,
} from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, isUniqueConstraintError, withTransaction } from '../storage/database.js'

/** 目标工作区已被其他 TAPD 需求占用（或该需求已绑定其他工作区） */
export class WorkspaceBindingConflictError extends Error {}

/** 绑定参数非法 */
export class WorkspaceBindingInputError extends Error {}

/**
 * 绑定写入入参（HTTP 与 MCP 共用的请求形状，不含 `updatedAt`）。
 *
 * 字段与 `WorkspaceBinding` 保持一致，仅省略由存储层补齐的 `updatedAt`；
 * 各协议入口显式标注该类型，避免在多处重复声明同一形状。
 */
export type WorkspaceBindingWriteInput = Omit<WorkspaceBinding, 'updatedAt'>

/**
 * 把 TAPD 需求链接或纯 ID 归一化为需求 ID。
 * 支持 `https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810` 这类链接。
 * @param value 用户输入的 TAPD 链接或需求 ID
 * @param options 可选行为：allowRaw 为 true 时无法识别的输入按原始标识透传（解绑兼容历史 ID）
 * @returns 纯数字需求 ID，或 allowRaw 下的原始标识
 * @throws WorkspaceBindingInputError 输入为空或无法提取需求 ID（且未启用 allowRaw）
 */
export function normalizeTapdStoryId(value: string, options: { allowRaw?: boolean } = {}): string {
  const trimmed = value.trim()
  if (!trimmed) throw new WorkspaceBindingInputError('TAPD 需求 ID 不能为空。')
  if (/^\d{1,32}$/.test(trimmed)) return trimmed
  // 链接形态：取路径中最后一段数字
  const match = /(\d{6,32})\/?(?:[?#].*)?$/.exec(trimmed)
  if (match?.[1]) return match[1]
  // 解绑等按既有标识查找的场景允许保留无法解析的原始标识（兼容历史/外部 ID）
  if (options.allowRaw) return trimmed
  throw new WorkspaceBindingInputError('无法从输入中识别 TAPD 需求 ID，请粘贴需求链接或纯数字 ID。')
}

/** `workspaces` 表的一行（列名 snake_case，读出时还原为应用领域字段） */
interface WorkspaceRow {
  name: string
  path: string
  workspace_file: string | null
  tapd_story_id: string | null
  projects_json: string | null
  missing_projects_json: string | null
  updated_at: string
}

/** 工作区扫描结果写入参数（时间由调用方提供，缺省由 store 补齐） */
export interface WorkspaceScanInput {
  /** 工作区名（派生自 *.code-workspace 文件名，可能因同名加前缀） */
  name: string
  /** 工作区目录绝对路径；才是工作区的可靠键 */
  path: string
  /** 工作区配置文件绝对路径；无配置文件时为 undefined */
  workspaceFile?: string
  /** WorkspaceProject[] 的 JSON 序列化结果 */
  projectsJson?: string
  /** string[]（声明但目录缺失的项目名）的 JSON 序列化结果 */
  missingProjectsJson?: string
  /** 扫描时间（ISO 字符串）；缺省由 store 补齐 */
  updatedAt?: string
}

/** 工作区扫描结果与绑定的持久形状 */
export interface WorkspaceRecord {
  name: string
  path: string
  workspaceFile?: string
  tapdStoryId?: string
  projectsJson?: string
  missingProjectsJson?: string
  updatedAt: string
}

/**
 * 把数据库行还原为工作区记录；空列映射为 undefined，保持 public 返回值形状。
 * @param row 数据库行
 * @returns 工作区记录
 */
function rowToWorkspace(row: WorkspaceRow): WorkspaceRecord {
  return {
    name: row.name,
    path: row.path,
    ...(row.workspace_file === null ? {} : { workspaceFile: row.workspace_file }),
    ...(row.tapd_story_id === null ? {} : { tapdStoryId: row.tapd_story_id }),
    ...(row.projects_json === null ? {} : { projectsJson: row.projects_json }),
    ...(row.missing_projects_json === null
      ? {}
      : { missingProjectsJson: row.missing_projects_json }),
    updatedAt: row.updated_at,
  }
}

/**
 * 把数据库工作区记录还原为 `WorkspaceSummary`。
 *
 * 工作区列表已改为常规读 DB，扫描时把 projects / missingProjects 序列化进表，
 * 这里做反向解析与 schema 校验。单条坏数据只让该行降级为 undefined，不影响整个列表。
 * projects 保持原顺序：folders 声明顺序是流水线锚点，不能被排序打乱。
 * @param record 数据库工作区记录
 * @returns 工作区摘要；JSON 非法或 schema 校验失败时返回 undefined
 */
export function workspaceRecordToSummary(record: WorkspaceRecord): WorkspaceSummary | undefined {
  let projects: unknown = []
  let missingProjects: unknown = []
  try {
    if (record.projectsJson) projects = JSON.parse(record.projectsJson) as unknown
  } catch {
    return undefined
  }
  try {
    if (record.missingProjectsJson)
      missingProjects = JSON.parse(record.missingProjectsJson) as unknown
  } catch {
    return undefined
  }
  const parsedProjects = workspaceProjectSchema.array().safeParse(projects)
  if (!parsedProjects.success) return undefined
  const parsedMissing = workspaceSummarySchema.shape.missingProjects.safeParse(missingProjects)
  if (!parsedMissing.success) return undefined
  const summary: WorkspaceSummary = {
    name: record.name,
    path: record.path,
    ...(record.workspaceFile ? { workspaceFile: record.workspaceFile } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    missingProjects: parsedMissing.data,
    projects: parsedProjects.data,
  }
  const parsed = workspaceSummarySchema.safeParse(summary)
  return parsed.success ? parsed.data : undefined
}

/**
 * 把工作区记录还原为对外绑定形状。
 *
 * 新 `workspaces` 表没有 `story_title` / `tapd_url` 两列，这两个 optional 字段不再持久化；
 * 看板对缺标题/链接的绑定已有 `tapdStoryId` 与 URL 模板兜底。
 * @param row 工作区记录
 * @returns 绑定对象
 */
function workspaceToBinding(row: WorkspaceRecord): WorkspaceBinding {
  if (!row.tapdStoryId) {
    throw new Error(`工作区 ${row.name} 没有绑定 TAPD 需求，不能转成绑定对象。`)
  }
  return {
    tapdStoryId: row.tapdStoryId,
    workspaceName: row.name,
    updatedAt: row.updatedAt,
  }
}

/**
 * 工作区扫描结果与「工作区 ↔ TAPD 需求」一对一绑定的持久化。
 *
 * 唯一权威表是 `workspaces`：`name` 主键保证一个工作区只有一行，
 * `tapd_story_id` UNIQUE 保证一个 Story 最多绑定一个工作区。
 * 对外沿用 `WorkspaceBindingStore` 名称与 `list`/`upsert`/`remove` 语义，调用方无需改动。
 * 通过构造时注入的 `dataDirectory` 复用 `getDatabase` / `withTransaction` seam。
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
   * 读取全部已绑定工作区（按 TAPD 需求 ID 排序）。
   * @returns 绑定关系数组；表为空时返回空数组
   * @throws Error 数据行结构不符合约定
   */
  async list(): Promise<WorkspaceBinding[]> {
    const rows = await this.listWorkspaces()
    const bindings = rows
      .filter((row) => row.tapdStoryId !== undefined)
      .sort((left, right) => left.tapdStoryId!.localeCompare(right.tapdStoryId!))
      .map(workspaceToBinding)
    const parsed = workspaceBindingSchema.array().safeParse(bindings)
    if (!parsed.success) throw new Error('绑定关系数据结构非法。', { cause: parsed.error })
    return parsed.data
  }

  /**
   * 读取全部工作区扫描结果（按 name 排序）。
   * @returns 工作区记录数组；表为空时返回空数组
   */
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT name, path, workspace_file, tapd_story_id, projects_json, missing_projects_json, updated_at FROM workspaces ORDER BY name',
      )
      .all() as unknown as WorkspaceRow[]
    return rows.map(rowToWorkspace)
  }

  /**
   * 读取工作区列表摘要（常规读路径，不触发文件系统扫描）。
   *
   * 工作区列表已从「每次扫盘」改为「读 DB」：启动与手动刷新时把扫描结果写入本表，
   * 其余场景统一通过本方法读取。单条反序列化失败的工作区会被跳过，不影响整体列表。
   * @returns 工作区摘要数组（按 name 排序）
   */
  async listWorkspaceSummaries(): Promise<WorkspaceSummary[]> {
    const records = await this.listWorkspaces()
    return records
      .map(workspaceRecordToSummary)
      .filter((summary): summary is WorkspaceSummary => summary !== undefined)
  }

  /**
   * 按工作区名查绑定；不触发文件系统扫描。
   * @param workspaceName 工作区名
   * @returns 该工作区的绑定；不存在或未绑定时返回 undefined
   */
  async findByWorkspace(workspaceName: string): Promise<WorkspaceBinding | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT name, path, workspace_file, tapd_story_id, projects_json, missing_projects_json, updated_at FROM workspaces WHERE name = ?',
      )
      .get(workspaceName) as unknown as WorkspaceRow | undefined
    return row?.tapd_story_id ? workspaceToBinding(rowToWorkspace(row)) : undefined
  }

  /**
   * 按 TAPD 需求 ID 反查绑定；供 Story 骨架创建时回填来源。
   * @param tapdStoryId TAPD 需求 ID
   * @returns 该需求的绑定；不存在时返回 undefined
   */
  async findByTapdStory(tapdStoryId: string): Promise<WorkspaceBinding | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT name, path, workspace_file, tapd_story_id, projects_json, missing_projects_json, updated_at FROM workspaces WHERE tapd_story_id = ?',
      )
      .get(tapdStoryId) as unknown as WorkspaceRow | undefined
    return row?.tapd_story_id ? workspaceToBinding(rowToWorkspace(row)) : undefined
  }

  /**
   * 新增或更新一条绑定关系。
   *
   * 同一需求重复保存视为编辑：先清除旧工作区的 `tapd_story_id`，再把新工作区指向该需求。
   * 目标工作区不存在时创建占位行（路径留空字符串），随后扫描结果会用真实 path 覆盖。
   * 同名工作区被其他需求占用、或该需求已绑定其他工作区时，数据库 UNIQUE 约束拒绝并回滚，
   * 映射为 WorkspaceBindingConflictError。
   * @param input 绑定内容（updatedAt 由本方法补齐）
   * @returns 写入后的完整绑定列表
   * @throws WorkspaceInputError 参数非法
   * @throws WorkspaceBindingConflictError 任一侧已有绑定冲突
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
          // 双向唯一的第一侧：目标工作区已被其他需求占用时必须冲突，不能静默抢绑。
          const existing = database
            .prepare('SELECT tapd_story_id FROM workspaces WHERE name = ?')
            .get(next.workspaceName) as { tapd_story_id: string | null } | undefined
          if (existing?.tapd_story_id && existing.tapd_story_id !== next.tapdStoryId) {
            throw new WorkspaceBindingConflictError(
              `工作区 ${next.workspaceName} 已被需求 ${existing.tapd_story_id} 占用，请先解绑。`,
            )
          }
          // 同一需求换工作区：先解除旧行，避免新行插入时撞 tapd_story_id UNIQUE。
          database
            .prepare(
              'UPDATE workspaces SET tapd_story_id = NULL, updated_at = ? WHERE tapd_story_id = ?',
            )
            .run(next.updatedAt, next.tapdStoryId)
          // 目标工作区不存在时先建占位行，再赋绑定；存在时直接更新绑定列。
          database
            .prepare(
              `INSERT INTO workspaces (name, path, tapd_story_id, updated_at)
               VALUES (?, '', ?, ?)
               ON CONFLICT(name) DO UPDATE SET
                 tapd_story_id = excluded.tapd_story_id,
                 updated_at = excluded.updated_at`,
            )
            .run(next.workspaceName, next.tapdStoryId, next.updatedAt)
        }, this.dataDirectory)
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new WorkspaceBindingConflictError(
            `工作区 ${next.workspaceName} 或需求 ${next.tapdStoryId} 已被占用，请先解绑。`,
            { cause: error },
          )
        }
        throw error
      }
      return this.list()
    })
  }

  /**
   * 幂等写入工作区扫描结果，只更新扫描元信息，不触碰绑定列。
   *
   * `name` 是主键，`tapd_story_id` 是绑定列；扫描是数据刷新而非归属操作，
   * 因此同名重复扫描保留既有绑定，改名/换路径也不会隐式清理旧行或迁移绑定。
   * 绑定的增删改统一由 `upsert` / `remove` 负责。
   * @param input 工作区扫描结果
   * @returns 写入后的完整工作区记录列表
   */
  async upsertScan(input: WorkspaceScanInput): Promise<WorkspaceRecord[]> {
    const name = input.name.trim()
    const path = input.path.trim()
    if (!name || !path) {
      throw new WorkspaceBindingInputError('工作区 name 与 path 不能为空。')
    }
    const updatedAt = input.updatedAt ?? new Date().toISOString()
    return this.serialize(async () => {
      withTransaction((database) => {
        database
          .prepare(
            `INSERT INTO workspaces (name, path, workspace_file, tapd_story_id, projects_json, missing_projects_json, updated_at)
             VALUES (?, ?, ?, NULL, ?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET
               path = excluded.path,
               workspace_file = excluded.workspace_file,
               projects_json = excluded.projects_json,
               missing_projects_json = excluded.missing_projects_json,
               updated_at = excluded.updated_at`,
          )
          .run(
            name,
            path,
            input.workspaceFile ?? null,
            input.projectsJson ?? null,
            input.missingProjectsJson ?? null,
            updatedAt,
          )
      }, this.dataDirectory)
      return this.listWorkspaces()
    })
  }

  /**
   * 删除一条工作区及其绑定（按 TAPD 需求 ID）。
   * @param tapdStoryId TAPD 需求 ID
   * @returns 删除后的完整绑定列表
   */
  async remove(tapdStoryId: string): Promise<WorkspaceBinding[]> {
    return this.serialize(async () => {
      withTransaction((database) => {
        // 删除绑定时一并移除占位/已绑定行，避免残留无意义的工作区记录。
        database.prepare('DELETE FROM workspaces WHERE tapd_story_id = ?').run(tapdStoryId)
      }, this.dataDirectory)
      return this.list()
    })
  }

  /**
   * 用一次扫描结果整体同步 DB 工作区行：删除本次未扫到的行，再写入扫描元信息。
   *
   * 用于启动与手动刷新，使 DB 与磁盘目录保持一致；ON CONFLICT 只更新扫描列，
   * 保留仍有工作区的 `tapd_story_id` 绑定，磁盘已删除的工作区连同绑定一起移除。
   * 例外：`path=''` 的占位绑定行（绑定时尚未扫描到 worktree）会被保留，
   * 待后续扫描到同名工作区时再补上真实路径，避免启动扫描误删绑定。
   * @param rows 本次扫描到的工作区列表
   * @returns 同步后的完整工作区记录列表
   */
  async syncScanRows(rows: WorkspaceScanInput[]): Promise<WorkspaceRecord[]> {
    const normalized = rows.map((row) => ({
      ...row,
      name: row.name.trim(),
      path: row.path.trim(),
      updatedAt: row.updatedAt ?? new Date().toISOString(),
    }))
    if (normalized.some((row) => !row.name || !row.path)) {
      throw new WorkspaceBindingInputError('工作区 name 与 path 不能为空。')
    }
    return this.serialize(async () => {
      withTransaction((database) => {
        const names = normalized.map((row) => row.name)
        if (names.length) {
          const placeholders = names.map(() => '?').join(', ')
          // 保留 path='' 的占位绑定行：它代表「已绑定但 worktree 尚未扫描到」，
          // 不能因本次启动扫描未覆盖而误判为「磁盘已删除」并连同绑定一起清理。
          database
            .prepare(`DELETE FROM workspaces WHERE name NOT IN (${placeholders}) AND path <> ''`)
            .run(...names)
        } else {
          database.prepare("DELETE FROM workspaces WHERE path <> ''").run()
        }
        const statement = database.prepare(
          `INSERT INTO workspaces (name, path, workspace_file, tapd_story_id, projects_json, missing_projects_json, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             path = excluded.path,
             workspace_file = excluded.workspace_file,
             projects_json = excluded.projects_json,
             missing_projects_json = excluded.missing_projects_json,
             updated_at = excluded.updated_at`,
        )
        for (const row of normalized) {
          statement.run(
            row.name,
            row.path,
            row.workspaceFile ?? null,
            row.projectsJson ?? null,
            row.missingProjectsJson ?? null,
            row.updatedAt!,
          )
        }
      }, this.dataDirectory)
      return this.listWorkspaces()
    })
  }

  /**
   * 按工作区名删除 DB 行（工作区目录已被物理删除后的定点同步）。
   * @param workspaceName 工作区名
   * @returns 删除后的完整工作区记录列表
   */
  async deleteWorkspaceByName(workspaceName: string): Promise<WorkspaceRecord[]> {
    return this.serialize(async () => {
      withTransaction((database) => {
        database.prepare('DELETE FROM workspaces WHERE name = ?').run(workspaceName)
      }, this.dataDirectory)
      return this.listWorkspaces()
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
