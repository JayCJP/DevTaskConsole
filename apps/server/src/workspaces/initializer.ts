import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import {
  workspaceInitializationRequestSchema,
  workspaceInitializationJobSchema,
  workspaceProjectRemoveRequestSchema,
  type WorkspaceInitializationJob,
  type WorkspaceInitializationRequest,
  type WorkspaceSummary,
} from '@devtask/shared'
import { listRepositoryCandidates, resolveSourceRoot } from './repository-candidates.js'
import { getWorkspacesRoot } from '../aggregator/snapshot.js'
import { listWorkspaces } from './registry.js'
import { getDataDirectory } from '../security/token-store.js'
import type { ConsoleSettingsView } from '../settings/console-settings-adapter.js'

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
/** 初始化任务持久化文件名（位于数据目录）；任务与日志同文件，接受 .tmp 孤儿风险 */
const jobsFileName = 'workspace-initialization-jobs.json'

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

/** 初始化任务成功后的派生同步上下文（供区分模式做全量或单工作区增量刷新） */
export interface WorkspaceInitSyncContext {
  /** 任务所属工作区名 */
  workspaceName: string
  /** 任务模式；旧任务缺少原始参数时按 Create 处理 */
  mode: NonNullable<WorkspaceInitializationRequest['mode']>
}

interface WorkspaceInitializerOptions {
  dataDirectory?: string
  /** 控制台配置存储；用于解析源仓库根目录，未注入时使用环境变量/默认值 */
  settingsStore?: ConsoleSettingsView
  /** 脚本非零退出时复核工作区是否已创建；默认扫描真实工作区根目录，测试可注入替身 */
  listWorkspacesForVerification?: () => Promise<Array<{ name: string }>>
  /** 工作区列表读取器（常规走 DB）；未注入时回退扫盘，兼容既有测试 */
  listWorkspaces?: () => Promise<WorkspaceSummary[]>
  /** job 成功后同步派生数据的回调；失败只记录日志，不改变 job 终态 */
  syncWorkspacesAfterInit?: (context: WorkspaceInitSyncContext) => Promise<void>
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

/**
 * 工作区初始化任务：任务与日志统一持久化在数据目录的 JSON 文件；公开 API 与错误类型保持不变。
 * 高频日志写入复用 serialize() 串行队列，保证文件写入不互相覆盖。
 */
export class WorkspaceInitializer {
  private readonly dataDirectory: string
  /** 任务持久化文件绝对路径 */
  private readonly jobsFilePath: string
  /** 内存中的任务工作副本；进程内高频日志追加在此累积，再整体刷入文件 */
  private readonly jobs = new Map<string, WorkspaceInitializationJob>()
  private readonly settings?: ConsoleSettingsView
  private readonly listWorkspacesForVerification?: () => Promise<Array<{ name: string }>>
  private readonly listWorkspacesReader?: () => Promise<WorkspaceSummary[]>
  /** 初始化成功后同步派生数据的回调 */
  private readonly syncWorkspacesAfterInit?: (context: WorkspaceInitSyncContext) => Promise<void>
  private readonly ready: Promise<void>
  /** 所有文件写操作的串行队列，兼作高频日志写入的批处理载体 */
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param options 数据目录、配置存储与工作区复核回调；数据目录缺省取控制台私有目录
   */
  constructor(options: WorkspaceInitializerOptions = {}) {
    this.dataDirectory = options.dataDirectory ?? getDataDirectory()
    this.jobsFilePath = join(this.dataDirectory, jobsFileName)
    this.settings = options.settingsStore
    this.listWorkspacesForVerification = options.listWorkspacesForVerification
    this.listWorkspacesReader = options.listWorkspaces
    this.syncWorkspacesAfterInit = options.syncWorkspacesAfterInit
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
   * 启动一个初始化任务；同名工作区只能有一个 running（序列化写入时检查保证）。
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

    // 在 serialize 队列内完成「检查同名 running → 写入文件」，消除竞态窗口；
    // 冲突映射回原有领域错误。
    await this.serialize(async () => {
      const active = [...this.jobs.values()].some(
        (existing) =>
          existing.workspaceName === request.workspaceName && existing.status === 'running',
      )
      if (active) {
        throw new WorkspaceConflictError(
          `Workspace ${request.workspaceName} already has an active initialization job.`,
        )
      }
      this.jobs.set(job.id, job)
      this.pruneCompletedJobs()
      await this.writeJobsFile()
    })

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
    // 前置校验全部通过后，才在 serialize 队列内落状态变更与续跑日志
    await this.serialize(async () => {
      const active = [...this.jobs.values()].some(
        (existing) => existing.workspaceName === job.workspaceName && existing.status === 'running',
      )
      if (active) {
        throw new WorkspaceConflictError(
          `Workspace ${job.workspaceName} already has an active initialization job.`,
        )
      }
      job.status = 'running'
      job.exitCode = null
      job.resumeCount = resumeCount
      job.updatedAt = now
      addLog(job, resumeLog)
      await this.writeJobsFile()
    })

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
    const workspaces = this.listWorkspacesReader
      ? await this.listWorkspacesReader()
      : await listWorkspaces(getWorkspacesRoot())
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
   * 等待所有排队的文件写入完成；供服务器关闭时调用，保证进度不丢。
   */
  async flush(): Promise<void> {
    await this.ready
    await this.queue
  }

  /**
   * 服务启动时从 JSON 文件恢复任务：对残留 running 任务按 PID 判活，
   * 存活标 orphaned、死亡标 interrupted（并复位 stage/exit_code），最后按 50 上限裁剪。
   */
  private async loadPersistedJobs(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.jobsFilePath, 'utf8')
    } catch {
      // 文件不存在视为空任务列表；其它读取错误同样降级为空，不让初始化阻塞启动
      return
    }
    let rawJobs: unknown
    try {
      rawJobs = (JSON.parse(text) as { jobs?: unknown }).jobs
    } catch {
      return
    }
    const parsed = workspaceInitializationJobSchema.array().safeParse(rawJobs ?? [])
    if (!parsed.success) throw new Error('初始化任务文件结构非法。', { cause: parsed.error })

    for (const job of parsed.data) this.jobs.set(job.id, job)

    // running 任务是服务重启前的残留：按 PID 判活区分「外部仍在跑」与「进程已消失」
    const recovered = [...this.jobs.values()].filter((job) => job.status === 'running')
    if (recovered.length === 0) return
    await this.serialize(async () => {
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
      }
      this.pruneCompletedJobs()
      await this.writeJobsFile()
    })
  }

  /**
   * 50 任务上限：当总数 > 50 时，删最旧的非 running 任务；running 任务既不删除也不计入限额。
   */
  private pruneCompletedJobs(): void {
    const completed = [...this.jobs.values()]
      .filter((job) => job.status !== 'running')
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    const overflow = Math.max(0, this.jobs.size - maximumJobs)
    for (let index = 0; index < Math.min(overflow, completed.length); index += 1) {
      this.jobs.delete(completed[index].id)
    }
  }

  /**
   * 把当前全部任务（含日志）原子写入 JSON 文件：先写 .tmp 再 rename。
   * 接受进程在 rename 前崩溃留下 .tmp 孤儿文件的风险——下次启动只读正式文件。
   * @returns Promise<void>
   */
  private async writeJobsFile(): Promise<void> {
    const temporaryPath = `${this.jobsFilePath}.tmp`
    await writeFile(
      temporaryPath,
      JSON.stringify({ jobs: [...this.jobs.values()] }, null, 2),
      'utf8',
    )
    // Windows 上 rename 不允许覆盖已存在的目标文件，先移除旧文件再原子换名
    await rm(this.jobsFilePath, { force: true })
    await rename(temporaryPath, this.jobsFilePath)
  }

  /**
   * 把任务当前状态与日志写入 JSON 文件，复用 serialize() 队列串行化所有写操作。
   * @param job 待持久化的任务工作副本
   */
  private persistJob(job: WorkspaceInitializationJob): void {
    // 写入前同步更新内存副本的 map 键，保证并发写读到的是同一份引用
    this.jobs.set(job.id, job)
    void this.serialize(async () => {
      await this.writeJobsFile()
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
          : this.listWorkspacesReader
            ? await this.listWorkspacesReader()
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
    // 派生写不能改变 job 终态：异步触发同步，失败只追加日志并落盘。
    if (status === 'succeeded' && this.syncWorkspacesAfterInit) {
      const context: WorkspaceInitSyncContext = {
        workspaceName: job.workspaceName,
        mode: job.request?.mode ?? 'Create',
      }
      void this.syncWorkspacesAfterInit(context).catch((error: unknown) => {
        addLog(
          job,
          `同步工作区扫描结果失败：${error instanceof Error ? error.message : String(error)}`,
        )
        this.persistJob(job)
      })
    }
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
