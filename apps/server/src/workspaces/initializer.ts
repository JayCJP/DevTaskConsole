import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Readable } from 'node:stream'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  workspaceInitializationRequestSchema,
  workspaceInitializationJobSchema,
  workspaceProjectRemoveRequestSchema,
  type WorkspaceInitializationJob,
  type WorkspaceInitializationRequest,
} from '@devtask/shared'
import { listRepositoryCandidates, resolveSourceRoot } from './repository-candidates.js'
import { getWorkspacesRoot } from '../aggregator/snapshot.js'
import { listWorkspaces } from './registry.js'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from '../storage/database.js'
import type { SettingsStore } from '../settings/settings-store.js'

/**
 * 实际干活的工作区脚本已内化到本仓库 apps/server/scripts/；外部 skill 脚本不再被引用。
 * dev（tsx 跑 src）与 build（node 跑 dist）目录层级不同，按候选顺序取第一个存在者。
 */
const scriptCandidates = [
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'create-workspace.ps1'),
  join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'create-workspace.ps1'),
]
const maximumLogLines = 5000
/** 初始化任务总数上限；running 任务不计入限额，也不被裁剪 */
const maximumJobs = 50

/** 解析本仓库内的工作区脚本路径；dev 与 dist 目录层级不同，取第一个存在者 */
async function resolveScriptPath(): Promise<string> {
  for (const candidate of scriptCandidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // 尝试下一个候选
    }
  }
  throw new WorkspaceDependencyError(
    `Workspace initialization script is unavailable: ${scriptCandidates.join(' | ')}`,
  )
}

interface WorkspaceInitializerOptions {
  dataDirectory?: string
  /** 控制台配置存储；用于解析源仓库根目录，未注入时使用环境变量/默认值 */
  settingsStore?: SettingsStore
  /** 脚本非零退出时复核工作区是否已创建；默认扫描真实工作区根目录，测试可注入替身 */
  listWorkspacesForVerification?: () => Promise<Array<{ name: string }>>
}

export interface WorkspacePreview {
  logs: string[]
  exitCode: number
}

export class WorkspaceInputError extends Error {}
export class WorkspaceDependencyError extends Error {}
export class WorkspaceConflictError extends Error {}
/** 初始化任务不存在 */
export class WorkspaceJobNotFoundError extends Error {
  constructor(message = 'Workspace initialization job was not found.') {
    super(message)
    this.name = 'WorkspaceJobNotFoundError'
  }
}

/** workspace_jobs 表的一行；列名 snake_case，读出时还原为应用领域字段 */
interface WorkspaceJobRow {
  id: string
  workspace_name: string
  status: WorkspaceInitializationJob['status']
  stage: WorkspaceInitializationJob['stage']
  started_at: string
  updated_at: string
  exit_code: number | null
  pid: number | null
  resume_count: number
  request_json: string | null
}

/**
 * 工作区初始化任务：主表存任务字段，日志子表按行存日志；公开 API 与错误类型保持不变。
 * 高频日志写入复用 serialize() 串行队列，按「已持久化行数」增量插行，避免重写整份数据。
 */
export class WorkspaceInitializer {
  private readonly dataDirectory: string
  /** 内存中的任务工作副本；进程内高频日志追加在此累积，再增量刷入数据库 */
  private readonly jobs = new Map<string, WorkspaceInitializationJob>()
  /** 每个任务已写入数据库 workspace_job_logs 的行数，用于增量追加 */
  private readonly persistedLogCounts = new Map<string, number>()
  private readonly settings?: SettingsStore
  private readonly listWorkspacesForVerification?: () => Promise<Array<{ name: string }>>
  private readonly ready: Promise<void>
  /** 所有数据库写操作的串行队列，兼作高频日志写入的批处理载体 */
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param options 数据目录、配置存储与工作区复核回调；数据目录缺省取控制台私有目录
   */
  constructor(options: WorkspaceInitializerOptions = {}) {
    this.dataDirectory = options.dataDirectory ?? getDataDirectory()
    this.settings = options.settingsStore
    this.listWorkspacesForVerification = options.listWorkspacesForVerification
    this.ready = this.loadPersistedJobs()
  }

  /**
   * 仅预演初始化脚本，不创建任务、不写数据库。
   * @param input 原始初始化参数
   * @returns 预演日志与退出码
   */
  async preview(input: unknown): Promise<WorkspacePreview> {
    const { request, sourceRoot, scriptPath } = await this.validate(input)
    const logs: string[] = []
    const exitCode = await this.runPowerShell(
      buildPowerShellArguments(request, true, sourceRoot, scriptPath),
      (line) => logs.push(line),
    )
    return { logs, exitCode }
  }

  /**
   * 启动一个初始化任务；同名工作区只能有一个 running（数据库部分唯一索引保证）。
   * @param input 原始初始化参数
   * @returns 进入 running 状态的任务快照
   */
  async start(input: unknown): Promise<WorkspaceInitializationJob> {
    return this.startWithMode(input)
  }

  /**
   * 以指定模式启动初始化任务；Add/Remove 与 Create 共用同一套 job 生命周期。
   * @param input 原始初始化参数
   * @returns 进入 running 状态的任务快照
   * @throws WorkspaceConflictError 同名工作区已有 running 任务
   */
  private async startWithMode(input: unknown): Promise<WorkspaceInitializationJob> {
    await this.ready
    const { request, sourceRoot, scriptPath } = await this.validate(input)
    const now = new Date().toISOString()
    const job = workspaceInitializationJobSchema.parse({
      id: randomUUID(),
      workspaceName: request.workspaceName,
      status: 'running',
      stage: 'worktree',
      logs: [],
      startedAt: now,
      updatedAt: now,
      exitCode: null,
      // 保存原始参数，服务重启后可用于以同一参数重放幂等脚本
      request,
    })

    // 直接在数据库插入：部分唯一索引 uq_ws_active 把同名 running 冲突下推到数据库，
    // 消除「先查再写」的竞态窗口；冲突映射回原有领域错误。
    try {
      await this.serialize(async () => {
        withTransaction((database) => {
          this.insertJobRow(database, job)
          this.pruneCompletedRows(database)
        }, this.dataDirectory)
      })
    } catch (error) {
      if (isActiveWorkspaceConflict(error)) {
        throw new WorkspaceConflictError(
          `Workspace ${request.workspaceName} already has an active initialization job.`,
          { cause: error },
        )
      }
      throw error
    }
    this.jobs.set(job.id, job)
    this.persistedLogCounts.set(job.id, 0)

    try {
      const child = spawn(
        'pwsh',
        buildPowerShellArguments(request, false, sourceRoot, scriptPath),
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      this.consumeChild(job, child)
    } catch (error) {
      this.finish(
        job,
        'failed',
        null,
        error instanceof Error ? error.message : 'Unable to start PowerShell.',
      )
    }

    return copyJob(job)
  }

  /**
   * 读取单个初始化任务（含按行存储的日志）。
   * @param id 任务 ID
   * @returns 任务快照；不存在时返回 undefined
   */
  async getJob(id: string): Promise<WorkspaceInitializationJob | undefined> {
    await this.ready
    const job = this.jobs.get(id)
    return job ? copyJob(job) : undefined
  }

  /**
   * 续跑一个失败或中断的初始化任务。
   * 说明：这里不能重新附着到原来的 PowerShell 子进程，也无法回放其 stdio；
   * 因此以同一参数重新执行幂等脚本（已存在的 worktree、已装依赖会被脚本跳过），
   * 并在日志中如实记录「从哪个阶段续跑」，绝不伪造连续性。
   *
   * 业务前置校验必须全部保留：job 不存在 / 仍在运行或孤儿 / 已成功 / 缺少原始参数
   * 都要拒绝。只做 UPDATE 会绕过这些拒绝分支，导致对已成功或仍在跑的任务误续跑。
   * @param id 初始化任务 ID
   * @returns 进入 running 状态的任务快照
   * @throws WorkspaceJobNotFoundError 任务不存在
   * @throws WorkspaceConflictError 任务仍在运行/已成功/缺少参数
   */
  async resume(id: string): Promise<WorkspaceInitializationJob> {
    await this.ready
    const job = this.jobs.get(id)
    if (!job) throw new WorkspaceJobNotFoundError()
    if (job.status === 'running' || job.status === 'orphaned') {
      throw new WorkspaceConflictError(
        '该任务仍有进程在运行（或已脱离本服务的外部进程），不能重复续跑。',
      )
    }
    if (job.status === 'succeeded') {
      throw new WorkspaceConflictError('该任务已成功完成，无需续跑。')
    }
    if (!job.request) {
      throw new WorkspaceConflictError('该任务没有保存原始参数，无法续跑。')
    }
    // 与首次启动相同的前置校验：脚本仍存在、仓库仍可用
    const { request, sourceRoot, scriptPath } = await this.validate(job.request)
    const stageBefore = job.stage
    const now = new Date().toISOString()
    const resumeCount = (job.resumeCount ?? 0) + 1
    const resumeLog = `从阶段 ${stageBefore} 开始第 ${resumeCount} 次续跑；脚本为幂等执行，已完成的步骤会被跳过。`
    // 前置校验全部通过后，才在同一事务内落状态变更与续跑日志
    try {
      await this.serialize(async () => {
        withTransaction((database) => {
          database
            .prepare(
              `UPDATE workspace_jobs
                 SET status = 'running', exit_code = NULL, resume_count = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(resumeCount, now, job.id)
          this.appendLogs(database, job.id, [resumeLog])
        }, this.dataDirectory)
      })
    } catch (error) {
      if (isActiveWorkspaceConflict(error)) {
        throw new WorkspaceConflictError(
          `Workspace ${job.workspaceName} already has an active initialization job.`,
          { cause: error },
        )
      }
      throw error
    }
    job.status = 'running'
    job.exitCode = null
    job.resumeCount = resumeCount
    job.updatedAt = now
    addLog(job, resumeLog)

    try {
      const child = spawn(
        'pwsh',
        buildPowerShellArguments(request, false, sourceRoot, scriptPath),
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      this.consumeChild(job, child)
    } catch (error) {
      this.finish(
        job,
        'failed',
        null,
        error instanceof Error ? error.message : 'Unable to start PowerShell.',
      )
    }
    return copyJob(job)
  }

  /**
   * 从工作区移除指定项目：校验目标工作区与项目存在后，以 Remove 模式复用 job 生命周期。
   * @param input 含 workspaceName / repositoryNames / confirmText 的原始请求
   * @returns 进入 running 状态的任务快照
   */
  async startRemoval(input: unknown): Promise<WorkspaceInitializationJob> {
    const body = z.object({
      workspaceName: workspaceInitializationRequestSchema.shape.workspaceName,
      ...workspaceProjectRemoveRequestSchema.shape,
    })
    const parsed = body.safeParse(input)
    if (!parsed.success) {
      throw new WorkspaceInputError(
        `Workspace removal parameters are invalid: ${parsed.error.message}`,
      )
    }
    const workspaces = await listWorkspaces(getWorkspacesRoot())
    const workspace = workspaces.find((item) => item.name === parsed.data.workspaceName)
    if (!workspace) {
      throw new WorkspaceInputError(`工作区不存在：${parsed.data.workspaceName}`)
    }
    const available = new Set(workspace.projects.map((project) => project.name))
    const missing = parsed.data.repositoryNames.filter((name) => !available.has(name))
    if (missing.length) {
      throw new WorkspaceInputError(`工作区中不存在以下项目：${missing.join(', ')}`)
    }
    return this.startWithMode({
      ...parsed.data,
      mode: 'Remove',
      skipInstall: true,
      skipGraphify: true,
    })
  }

  /**
   * 等待所有排队的数据库写入完成；供服务器关闭时调用，保证进度不丢。
   */
  async flush(): Promise<void> {
    await this.ready
    await this.queue
  }

  /**
   * 服务启动时从数据库恢复任务：读取全部行（含按行日志），对残留 running 行按 PID 判活，
   * 存活标 orphaned、死亡标 interrupted（并复位 stage/exit_code），最后按 50 上限裁剪。
   */
  private async loadPersistedJobs(): Promise<void> {
    const database = getDatabase(this.dataDirectory)
    const rows = database
      .prepare('SELECT * FROM workspace_jobs')
      .all() as unknown as WorkspaceJobRow[]
    const parsed = workspaceInitializationJobSchema.array().safeParse(rows.map(rowToJob))
    if (!parsed.success) throw new Error('初始化任务数据库行结构非法。', { cause: parsed.error })

    const logRows = database
      .prepare('SELECT job_id, line FROM workspace_job_logs ORDER BY job_id, seq')
      .all() as Array<{ job_id: string; line: string }>
    const logsByJob = new Map<string, string[]>()
    for (const row of logRows) {
      const lines = logsByJob.get(row.job_id) ?? []
      lines.push(row.line)
      logsByJob.set(row.job_id, lines)
    }

    for (const job of parsed.data) {
      job.logs = logsByJob.get(job.id) ?? []
      this.jobs.set(job.id, job)
      this.persistedLogCounts.set(job.id, job.logs.length)
    }

    // running 行是服务重启前的残留：按 PID 判活区分「外部仍在跑」与「进程已消失」
    const recovered = [...this.jobs.values()].filter((job) => job.status === 'running')
    if (recovered.length === 0) return
    await this.serialize(async () => {
      withTransaction((db) => {
        for (const job of recovered) {
          if (job.pid !== undefined && isProcessAlive(job.pid)) {
            job.status = 'orphaned'
            job.updatedAt = new Date().toISOString()
            addLog(
              job,
              `The server restarted while this job was running; process ${job.pid} is still alive but detached. ` +
                'Its output can no longer be captured, so this job is shown as an external process.',
            )
          } else {
            job.status = 'interrupted'
            job.stage = 'failed'
            job.exitCode = null
            job.updatedAt = new Date().toISOString()
            addLog(
              job,
              'The server restarted while this job was running and its process is gone; the job can be resumed.',
            )
          }
          // 恢复时新增的日志按当前行数之后追加，并同步更新已持久化计数
          const persisted = this.persistedLogCounts.get(job.id) ?? 0
          this.updateRecoveryRow(db, job)
          this.appendLogsFrom(db, job.id, job.logs, persisted)
          this.persistedLogCounts.set(job.id, job.logs.length)
        }
        this.pruneCompletedRows(db)
      }, this.dataDirectory)
    })
  }

  /**
   * 把一条新任务写入主表（日志行为空，后续由增量追加负责）。
   * @param database 数据库实例
   * @param job 待写入的任务
   */
  private insertJobRow(database: DatabaseSync, job: WorkspaceInitializationJob): void {
    database
      .prepare(
        `INSERT INTO workspace_jobs
          (id, workspace_name, status, stage, started_at, updated_at, exit_code, pid, resume_count, request_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.workspaceName,
        job.status,
        job.stage,
        job.startedAt,
        job.updatedAt,
        job.exitCode,
        job.pid ?? null,
        job.resumeCount ?? 0,
        job.request === undefined ? null : JSON.stringify(job.request),
      )
  }

  /**
   * 回写重启恢复后的任务状态字段（含 stage/exit_code 复位）。
   * @param database 数据库实例
   * @param job 已恢复的任务
   */
  private updateRecoveryRow(database: DatabaseSync, job: WorkspaceInitializationJob): void {
    database
      .prepare(
        `UPDATE workspace_jobs
           SET status = ?, stage = ?, updated_at = ?, exit_code = ?
         WHERE id = ?`,
      )
      .run(job.status, job.stage, job.updatedAt, job.exitCode, job.id)
  }

  /**
   * 增量追加日志行：只写入尚未持久化的部分，避免重写整份日志；按每任务 5000 行裁剪旧行。
   * @param database 数据库实例
   * @param jobId 任务 ID
   * @param lines 当前完整日志数组
   */
  private appendLogs(database: DatabaseSync, jobId: string, lines: string[]): void {
    const persisted = this.persistedLogCounts.get(jobId) ?? 0
    this.appendLogsFrom(database, jobId, lines, persisted)
    this.persistedLogCounts.set(jobId, lines.length)
  }

  /**
   * 从指定起始行数开始追加日志，并裁剪到上限。
   * @param database 数据库实例
   * @param jobId 任务 ID
   * @param lines 当前完整日志数组
   * @param from 已持久化的行数起点
   */
  private appendLogsFrom(
    database: DatabaseSync,
    jobId: string,
    lines: string[],
    from: number,
  ): void {
    for (let index = from; index < lines.length; index += 1) {
      database
        .prepare('INSERT INTO workspace_job_logs (job_id, line, seq) VALUES (?, ?, ?)')
        .run(jobId, lines[index], index)
    }
    // 每任务最多 5000 行，超出时删最旧的 seq
    database
      .prepare(
        `DELETE FROM workspace_job_logs WHERE job_id = ? AND seq < (
           SELECT MAX(seq) - ? FROM workspace_job_logs WHERE job_id = ?
         )`,
      )
      .run(jobId, maximumLogLines - 1, jobId)
  }

  /**
   * 50 任务上限：当总数 > 50 时，删最旧的非 running 任务；running 任务既不删除也不计入限额。
   * ON DELETE CASCADE 自动清理对应日志。
   * @param database 数据库实例
   */
  private pruneCompletedRows(database: DatabaseSync): void {
    database
      .prepare(
        `DELETE FROM workspace_jobs WHERE id IN (
           SELECT id FROM workspace_jobs WHERE status != 'running'
           ORDER BY updated_at ASC
           LIMIT (SELECT MAX(0, COUNT(*) - ?) FROM workspace_jobs)
         )`,
      )
      .run(maximumJobs)
  }

  /**
   * 把任务当前状态与增量日志写入数据库，复用 serialize() 队列串行化所有写操作。
   * @param job 待持久化的任务工作副本
   */
  private persistJob(job: WorkspaceInitializationJob): void {
    const status = job.status
    const stage = job.stage
    const updatedAt = job.updatedAt
    const exitCode = job.exitCode
    const pid = job.pid ?? null
    const resumeCount = job.resumeCount ?? 0
    void this.serialize(async () => {
      withTransaction((database) => {
        database
          .prepare(
            `UPDATE workspace_jobs
               SET status = ?, stage = ?, updated_at = ?, exit_code = ?, pid = ?, resume_count = ?
             WHERE id = ?`,
          )
          .run(status, stage, updatedAt, exitCode, pid, resumeCount, job.id)
        this.appendLogs(database, job.id, job.logs)
      }, this.dataDirectory)
    }).catch((error: unknown) => {
      addLog(
        job,
        `Unable to persist initialization progress: ${error instanceof Error ? error.message : 'unknown error'}`,
      )
      console.error('Unable to persist workspace initialization progress.', error)
    })
  }

  /**
   * 串行化写操作，避免并发请求/子进程回调互相覆盖，也作为高频日志写入的批处理载体。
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

  /**
   * 校验初始化参数并解析本次要使用的源仓库根目录。
   * 源根目录优先取持久化配置，确保"候选展示 / 初始化校验 / 实际建 worktree"三处一致。
   * @param input 原始初始化参数
   * @returns 校验后的请求与解析出的源根目录
   */
  private async validate(
    input: unknown,
  ): Promise<{ request: WorkspaceInitializationRequest; sourceRoot: string; scriptPath: string }> {
    const parsed = workspaceInitializationRequestSchema.safeParse(input)
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
        .join('; ')
      throw new WorkspaceInputError(`Workspace initialization parameters are invalid: ${details}`)
    }
    const { workspaceName, repositoryNames, branch, baseBranch } = parsed.data
    if (branch?.startsWith('-') || baseBranch?.startsWith('-')) {
      throw new WorkspaceInputError('Branch names must not start with a hyphen.')
    }
    const sourceRoot = await resolveSourceRoot(await this.settings?.get())
    // Remove 只操作已有工作区里的项目，不要求源仓库目录中仍有这些仓库
    if (parsed.data.mode !== 'Remove') {
      const candidates = await listRepositoryCandidates(sourceRoot)
      const availableNames = new Set(candidates.map((candidate) => candidate.name))
      const unselectedCandidates = repositoryNames.filter((name) => !availableNames.has(name))
      if (unselectedCandidates.length) {
        throw new WorkspaceInputError(
          `Selected repositories are no longer available: ${unselectedCandidates.join(', ')}.`,
        )
      }
    }
    const scriptPath = await resolveScriptPath()
    return { request: { ...parsed.data, workspaceName }, sourceRoot, scriptPath }
  }

  /**
   * 执行 PowerShell 并逐行回调（仅预演使用）。
   * @param args pwsh 进程参数
   * @param onLine 每行输出的回调
   * @returns 进程退出码
   */
  private runPowerShell(args: string[], onLine: (line: string) => void): Promise<number> {
    return new Promise((resolve, reject) => {
      let child: ChildProcessByStdio<null, Readable, Readable>
      try {
        child = spawn('pwsh', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        reject(error)
        return
      }

      consumeLines(child.stdout, onLine)
      consumeLines(child.stderr, onLine)
      child.once('error', reject)
      child.once('close', (code) => {
        if (code === null) reject(new Error('PowerShell exited without a status code.'))
        else resolve(code)
      })
    })
  }

  /**
   * 接管初始化子进程：记录 PID 并立即持久化（供重启判活），逐行记日志，按退出码收尾。
   * @param job 初始化任务
   * @param child 已启动的子进程
   */
  private consumeChild(
    job: WorkspaceInitializationJob,
    child: ChildProcessByStdio<null, Readable, Readable>,
  ): void {
    // 记录 PID 并立即持久化：服务重启后据此判断子进程是否仍存活
    if (child.pid !== undefined) {
      job.pid = child.pid
      this.persistJob(job)
    }
    consumeLines(child.stdout, (line) => this.recordLog(job, line))
    consumeLines(child.stderr, (line) => this.recordLog(job, line))
    child.once('error', (error) => this.finish(job, 'failed', null, error.message))
    child.once('close', (code) => {
      if (code === 0) {
        job.stage = 'complete'
        this.finish(job, 'succeeded', code)
      } else {
        // 脚本非零退出不等于工作区创建失败：npm install / graphify 是创建完成后的
        // 异步初始化步骤，其退出码不应污染创建状态。以「工作区是否已真实存在」为准
        // 做二次判定，避免前端因此跳过创建成功后的 TAPD 自动绑定。
        void this.resolveNonZeroExit(job, code)
      }
    })
  }

  /**
   * 脚本非零退出时的二次判定：若目标工作区已真实创建（Create/Add 模式），
   * 仍按 succeeded 处理，但如实记录脚本退出码与提示；否则维持 failed。
   * @param job 初始化任务
   * @param exitCode 脚本退出码
   * @returns Promise<void>
   */
  private async resolveNonZeroExit(
    job: WorkspaceInitializationJob,
    exitCode: number | null,
  ): Promise<void> {
    const notice = `PowerShell exited with code ${exitCode ?? 'unknown'}.`
    try {
      const mode = job.request?.mode ?? 'Create'
      if (mode !== 'Remove') {
        const workspaces = this.listWorkspacesForVerification
          ? await this.listWorkspacesForVerification()
          : await listWorkspaces(getWorkspacesRoot())
        if (workspaces.some((workspace) => workspace.name === job.workspaceName)) {
          addLog(job, `${notice} 工作区已创建成功，按 succeeded 处理（后台初始化不影响创建结果）。`)
          job.stage = 'complete'
          this.finish(job, 'succeeded', exitCode)
          return
        }
      }
    } catch (error) {
      addLog(
        job,
        `无法复核工作区创建状态：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.finish(job, 'failed', exitCode, notice)
  }

  /**
   * 收尾任务：仅在 running 时生效，写入终态与退出码并持久化。
   * @param job 初始化任务
   * @param status 终态
   * @param exitCode 脚本退出码
   * @param message 附加日志信息
   */
  private finish(
    job: WorkspaceInitializationJob,
    status: 'succeeded' | 'failed',
    exitCode: number | null,
    message?: string,
  ): void {
    if (job.status !== 'running') return
    if (message) addLog(job, message)
    job.status = status
    job.stage = status === 'succeeded' ? 'complete' : 'failed'
    job.exitCode = exitCode
    job.updatedAt = new Date().toISOString()
    this.persistJob(job)
  }

  /**
   * 记录一行日志并异步持久化（通过 serialize 队列批处理）。
   * @param job 初始化任务
   * @param line 日志行
   */
  private recordLog(job: WorkspaceInitializationJob, line: string): void {
    addLog(job, line)
    this.persistJob(job)
  }
}

/**
 * 构造 create-workspace.ps1 的 PowerShell 参数（EncodedCommand）。
 * 正式执行（非 DryRun）固定追加 -Async：install/graphify 转后台异步执行，
 * 脚本启动任务后即结束，初始化任务随之完成（前端弹窗可关闭），
 * install/graphify 由脱离脚本的后台进程继续执行，输出写工作区 .init-logs/ 日志。
 * @param request 校验后的初始化请求
 * @param dryRun 是否只做预演（-DryRun，预演保持同步打印计划）
 * @param sourceRoot 本次使用的源仓库根目录，由 validate 解析（配置优先）
 * @returns pwsh 进程参数数组
 */
function buildPowerShellArguments(
  request: WorkspaceInitializationRequest,
  dryRun: boolean,
  sourceRoot: string,
  scriptPath: string,
): string[] {
  const parameters = [
    `-Workspace ${quotePowerShell(request.workspaceName)}`,
    `-Repos ${quotePowerShell(request.repositoryNames.join(','))}`,
    `-Mode ${quotePowerShell(request.mode ?? 'Create')}`,
    `-SourceRoot ${quotePowerShell(sourceRoot)}`,
    `-TargetRoot ${quotePowerShell(getWorkspacesRoot())}`,
  ]
  if (request.branch) parameters.push(`-Branch ${quotePowerShell(request.branch)}`)
  if (request.baseBranch) parameters.push(`-BaseBranch ${quotePowerShell(request.baseBranch)}`)
  if (request.skipInstall) parameters.push('-SkipInstall')
  if (request.skipGraphify) parameters.push('-SkipGraphify')
  if (dryRun) parameters.push('-DryRun')
  else parameters.push('-Async') // 正式执行：install/graphify 转后台异步，脚本启动后即结束，弹窗可关闭
  const command = [
    '$utf8 = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = $utf8',
    `$OutputEncoding = $utf8; & ${quotePowerShell(scriptPath)} ${parameters.join(' ')}; exit $LASTEXITCODE`,
  ].join('; ')
  const encodedCommand = Buffer.from(command, 'utf16le').toString('base64')
  return ['-NoLogo', '-NoProfile', '-EncodedCommand', encodedCommand]
}

/** 转义 PowerShell 单引号参数 */
function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/** 把可读流按行切分并回调 */
function consumeLines(stream: Readable, onLine: (line: string) => void): void {
  let remainder = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    const lines = `${remainder}${chunk}`.split(/\r?\n/)
    remainder = lines.pop() ?? ''
    for (const line of lines) onLine(line)
  })
  stream.on('end', () => {
    if (remainder) onLine(remainder)
  })
}

/**
 * 追加一行日志：按行文本识别阶段并更新 stage；超过 5000 行时循环裁剪并插截断提示。
 */
function addLog(job: WorkspaceInitializationJob, line: string): void {
  const stage = stageFromLine(line)
  if (stage) job.stage = stage
  // 用 >= 并循环裁剪：历史版本在恰好 5000 行时会先删后插再追加，导致长度变成 5001，
  // 之后的 === 判断永远不命中、日志无限增长；循环裁剪可一次性把已超限的日志收回上限
  if (job.logs.length >= maximumLogLines) {
    while (job.logs.length >= maximumLogLines) job.logs.shift()
    if (job.logs[0] !== '[Older output truncated.]') job.logs.unshift('[Older output truncated.]')
  }
  job.logs.push(line)
  job.updatedAt = new Date().toISOString()
}

/** 从日志文本识别当前阶段 */
function stageFromLine(line: string): WorkspaceInitializationJob['stage'] | undefined {
  if (/阶段\s*1\/4/.test(line)) return 'worktree'
  if (/阶段\s*2\/4/.test(line)) return 'workspace_file'
  if (/阶段\s*3\/4|npm install/i.test(line)) return 'install'
  if (/阶段\s*4\/4|graphify/i.test(line)) return 'graphify'
  if (/结果复核/.test(line)) return 'verify'
  return undefined
}

/** 复制任务（含日志数组），避免外部修改内存工作副本 */
function copyJob(job: WorkspaceInitializationJob): WorkspaceInitializationJob {
  return { ...job, logs: [...job.logs] }
}

/**
 * 把数据库行还原为应用领域任务对象；空列映射为 undefined，保持 public 返回形状。
 * @param row 数据库行
 * @returns 任务对象（日志暂为空，由调用方填充）
 */
function rowToJob(row: WorkspaceJobRow): WorkspaceInitializationJob {
  return workspaceInitializationJobSchema.parse({
    id: row.id,
    workspaceName: row.workspace_name,
    status: row.status,
    stage: row.stage,
    logs: [],
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    exitCode: row.exit_code,
    ...(row.pid === null ? {} : { pid: row.pid }),
    ...(row.resume_count ? { resumeCount: row.resume_count } : {}),
    ...(row.request_json === null ? {} : { request: JSON.parse(row.request_json) as unknown }),
  })
}

/**
 * 判断错误是否为同名工作区 running 任务冲突（部分唯一索引 uq_ws_active）。
 * @param error 捕获到的错误
 * @returns 是否为唯一约束冲突
 */
function isActiveWorkspaceConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.startsWith('UNIQUE constraint failed: workspace_jobs.workspace_name') ||
    error.message.includes('uq_ws_active')
  )
}

/**
 * 通过 PID 判断进程是否存活。
 * 信号 0 只做权限与存在性检查，不会真的发送信号；
 * EPERM 表示进程存在但无权操作，同样视为存活。
 * @param pid 进程 ID
 * @returns 存活返回 true
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isNodeError(error, 'EPERM')
  }
}

/** 判断错误是否为指定 Node 系统错误码 */
function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code
}
