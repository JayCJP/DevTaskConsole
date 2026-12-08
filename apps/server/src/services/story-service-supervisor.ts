import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from '../storage/database.js'

/**
 * Story 服务状态。
 * `stopped` 表示由控制台主动停止：进程树已结束且端口已释放，
 * 恢复流程不会把它当作需要重启的服务。
 */
export type StoryServiceStatus = 'starting' | 'running' | 'failed' | 'stopped'

export interface StoryService {
  storyId: string
  port: number
  cwd: string
  /** 进程句柄：内置/spawn 实现是数字 PID，herdr-app+hc 实现是终端 address 字符串 */
  pid?: number | string
  status: StoryServiceStatus
  updatedAt: string
  error?: string
}

/** 服务无法停止时的错误：端口仍被占用或无法定位进程 */
export class StoryServiceStopError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoryServiceStopError'
  }
}

/** 服务映射无法删除时的错误 */
export class StoryServiceRemoveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoryServiceRemoveError'
  }
}

/** story_services 表的一行（列名 snake_case，读出时还原领域对象） */
interface StoryServiceRow {
  story_id: string
  port: number
  cwd: string
  pid_kind: 'number' | 'string' | null
  pid_number: number | null
  pid_string: string | null
  status: StoryServiceStatus
  error: string | null
  updated_at: string
}

/** 端口被其他 Story 占用时的领域错误（由 SQLite UNIQUE 约束映射而来） */
export class StoryServicePortConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoryServicePortConflictError'
  }
}

interface StoryServiceSupervisorOptions {
  dataDirectory?: string
  portStart?: number
  portEnd?: number
  /** 启动实现；第三个参数为 Story 标识，供 herdr / herdr-app 等外部托管方式定位专属工作区 */
  launch?: (cwd: string, port: number, storyId: string) => Promise<number | string>
  isPortAvailable?: (port: number) => Promise<boolean>
  isHealthy?: (port: number) => Promise<boolean>
  wait?: (milliseconds: number) => Promise<void>
  retryWait?: (milliseconds: number) => Promise<void>
  startupTimeoutMs?: number
  /** 结束进程树的实现；默认 Windows 用 taskkill /T /F，外部托管方式用字符串句柄终止终端 */
  killProcessTree?: (pid: number | string, storyId?: string) => Promise<void>
  /** 停止后等待端口释放的超时时间 */
  stopTimeoutMs?: number
}

export class StoryServiceSupervisor {
  private readonly dataDirectory: string
  private readonly portStart: number
  private readonly portEnd: number
  private readonly launch: (cwd: string, port: number, storyId: string) => Promise<number | string>
  private readonly isPortAvailable: (port: number) => Promise<boolean>
  private readonly isHealthy: (port: number) => Promise<boolean>
  private readonly wait: (milliseconds: number) => Promise<void>
  private readonly retryWait: (milliseconds: number) => Promise<void>
  private readonly killProcessTree: (pid: number | string, storyId?: string) => Promise<void>
  private readonly startupTimeoutMs: number
  private readonly stopTimeoutMs: number
  private queue: Promise<void> = Promise.resolve()

  constructor(options: StoryServiceSupervisorOptions = {}) {
    this.dataDirectory = options.dataDirectory ?? getDataDirectory()
    this.portStart = options.portStart ?? 60200
    this.portEnd = options.portEnd ?? 65535
    if (
      !Number.isInteger(this.portStart) ||
      !Number.isInteger(this.portEnd) ||
      this.portStart < 1 ||
      this.portEnd > 65535 ||
      this.portStart > this.portEnd
    ) {
      throw new Error('Story service port range must be valid and end at or below 65535.')
    }
    this.launch = options.launch ?? launchCodeBuddy
    this.isPortAvailable = options.isPortAvailable ?? portIsAvailable
    this.isHealthy = options.isHealthy ?? checkHealth
    this.wait = options.wait ?? delay
    this.retryWait = options.retryWait ?? delay
    // 默认实现只处理数字 PID；字符串句柄属于外部 launcher，应由其注入自己的 stop 实现
    this.killProcessTree =
      options.killProcessTree ??
      (async (pid) => {
        if (typeof pid === 'number') await killProcessTree(pid)
      })
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000
    this.stopTimeoutMs = options.stopTimeoutMs ?? 10_000
  }

  /**
   * 服务重启后恢复已登记的服务。
   * 被控制台主动停止（status = stopped）的服务不会自动重启，避免覆盖用户意图。
   * @param workspacesRoot 工作区根目录
   * @returns Promise<void>
   */
  async recoverPersistedServices(workspacesRoot: string): Promise<void> {
    const services = await this.readRegistry()
    const retryDelays = [5_000, 15_000, 30_000]
    for (const service of services) {
      if (service.status === 'stopped') continue
      let lastError: unknown
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        const retryDelay = retryDelays[attempt - 1]
        if (retryDelay !== undefined) await this.retryWait(retryDelay)
        try {
          await this.ensureRunning(service.storyId, service.cwd, workspacesRoot)
          lastError = undefined
          break
        } catch (error) {
          lastError = error
        }
      }
      if (lastError !== undefined) {
        await this.markFailed(service.storyId, lastError)
      }
    }
  }

  async list(): Promise<StoryService[]> {
    return this.readRegistry()
  }

  async inspectAll(): Promise<StoryService[]> {
    const services = await this.readRegistry()
    const inspected = await Promise.all(services.map((service) => this.inspect(service.storyId)))
    return inspected.filter((service): service is StoryService => service !== undefined)
  }

  async get(storyId: string): Promise<StoryService | undefined> {
    return (await this.readRegistry()).find((service) => service.storyId === storyId)
  }

  /**
   * 停止 Story 服务：结束整棵进程树并轮询端口释放。
   * 端口未在超时内释放时抛错并保持原登记不变，绝不谎报「已停止」。
   * @param storyId Story 标识
   * @returns 停止后的服务登记（status = stopped）
   */
  async stop(storyId: string): Promise<StoryService> {
    return this.serialize(async () => {
      const services = await this.readRegistry()
      const service = services.find((item) => item.storyId === storyId)
      if (!service) throw new StoryServiceStopError('The Story service is not registered.')
      if (service.status === 'stopped') return service

      if (!(await this.isPortAvailable(service.port))) {
        if (service.pid === undefined) {
          throw new StoryServiceStopError(
            `Port ${service.port} is still in use but no PID is recorded; refusing to report the service as stopped.`,
          )
        }
        await this.killProcessTree(service.pid, service.storyId)
      }
      const released = await this.waitUntilPortReleased(service.port)
      if (!released) {
        throw new StoryServiceStopError(
          `Port ${service.port} was not released before the stop timeout.`,
        )
      }

      // 保留 pid：便于排查与「端口意外复活」时再次停止，避免丢失唯一可定位进程的线索
      const stopped: StoryService = {
        storyId: service.storyId,
        port: service.port,
        cwd: service.cwd,
        ...(service.pid !== undefined ? { pid: service.pid } : {}),
        status: 'stopped',
        updatedAt: new Date().toISOString(),
      }
      await this.upsert(services, stopped)
      return stopped
    })
  }

  /**
   * 删除服务映射。只有确认已停止且端口已释放时才允许删除，
   * 避免「映射没了、端口仍被占用」的谎报状态。
   * @param storyId Story 标识
   * @returns 被删除的服务登记
   */
  async remove(storyId: string): Promise<StoryService> {
    return this.serialize(async () => {
      const services = await this.readRegistry()
      const service = services.find((item) => item.storyId === storyId)
      if (!service) throw new StoryServiceRemoveError('The Story service is not registered.')
      if (service.status !== 'stopped') {
        throw new StoryServiceRemoveError('Stop the Story service before removing its mapping.')
      }
      if (!(await this.isPortAvailable(service.port))) {
        throw new StoryServiceRemoveError(
          `Port ${service.port} is still in use; keeping the mapping.`,
        )
      }
      getDatabase(this.dataDirectory)
        .prepare('DELETE FROM story_services WHERE story_id = ?')
        .run(storyId)
      return service
    })
  }

  /**
   * 轮询等待端口释放。
   * @param port 端口号
   * @returns 释放返回 true；超时返回 false
   */
  private async waitUntilPortReleased(port: number): Promise<boolean> {
    const deadline = Date.now() + this.stopTimeoutMs
    while (Date.now() < deadline) {
      if (await this.isPortAvailable(port)) return true
      await this.wait(250)
    }
    return this.isPortAvailable(port)
  }

  async inspect(storyId: string): Promise<StoryService | undefined> {
    return this.serialize(async () => {
      const services = await this.readRegistry()
      const service = services.find((item) => item.storyId === storyId)
      if (!service) return undefined
      // 主动停止的服务不参与健康检查：不响应是预期状态，不能改写成 failed
      if (service.status === 'stopped') return service
      const healthy = await this.isHealthy(service.port)
      const status: StoryServiceStatus = healthy ? 'running' : 'failed'
      const error = healthy ? undefined : 'CodeBuddy service is not responding to health checks.'
      if (service.status === status && service.error === error) return service
      const updated: StoryService = {
        ...service,
        status,
        updatedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
      }
      if (healthy) delete updated.error
      await this.upsert(services, updated)
      return updated
    })
  }

  async ensureRunning(storyId: string, cwd: string, workspacesRoot: string): Promise<StoryService> {
    if (!storyId.trim()) throw new Error('Story ID is required.')
    const workspace = await validateWorkspace(cwd, workspacesRoot)
    return this.serialize(async () => {
      const services = await this.readRegistry()
      let service = services.find((item) => item.storyId === storyId)
      if (service && resolve(service.cwd).toLowerCase() !== workspace.toLowerCase()) {
        throw new Error(`Story ${storyId} is already mapped to a different workspace.`)
      }
      if (service && (await this.isHealthy(service.port))) {
        if (service.status !== 'running') {
          service = {
            ...service,
            status: 'running',
            updatedAt: new Date().toISOString(),
            error: undefined,
          }
          await this.upsert(services, service)
        }
        return service
      }

      if (!service) {
        const port = await this.allocatePort(services)
        service = {
          storyId,
          port,
          cwd: workspace,
          status: 'starting',
          updatedAt: new Date().toISOString(),
        }
        await this.upsert(services, service)
      } else {
        service = {
          ...service,
          status: 'starting',
          updatedAt: new Date().toISOString(),
          error: undefined,
        }
        await this.upsert(services, service)
      }

      // 已启动进程的句柄必须在失败分支可见：局部变量 service 永远不会带上 pid
      let launchedPid: number | string | undefined
      try {
        launchedPid = await this.launch(service.cwd, service.port, service.storyId)
        service = { ...service, pid: launchedPid, updatedAt: new Date().toISOString() }
        await this.upsert(services, service)
        await this.waitUntilHealthy(service.port)
        const running: StoryService = {
          ...service,
          pid: launchedPid,
          status: 'running',
          updatedAt: new Date().toISOString(),
        }
        await this.upsert(services, running)
        return running
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'CodeBuddy service failed to start.'
        // 启动失败（含健康检查超时）时必须清理已拉起的进程树，
        // 否则端口一直被占用，停止流程无从下手，重启也会不断叠出新进程
        const leftover = await this.cleanupFailedLaunch(service.port, launchedPid, service.storyId)
        const failed: StoryService = {
          ...service,
          ...(launchedPid !== undefined ? { pid: launchedPid } : {}),
          status: 'failed',
          updatedAt: new Date().toISOString(),
          error: leftover ? `${reason} 启动失败后进程清理未完成：${leftover}` : reason,
        }
        await this.upsert(services, failed)
        throw error
      }
    })
  }

  /**
   * 清理启动失败后遗留的进程树。
   * 端口已释放时直接跳过，避免误杀已被系统回收并复用的 PID。
   * @param port 服务端口
   * @param pid 已启动的进程句柄（数字 PID 或终端 address）；未启动成功时为 undefined
   * @param storyId Story 标识，供外部托管实现定位专属工作区
   * @returns 清理失败时的原因；清理成功或无需清理时返回 undefined
   */
  private async cleanupFailedLaunch(
    port: number,
    pid: number | string | undefined,
    storyId: string,
  ): Promise<string | undefined> {
    if (pid === undefined) return undefined
    if (await this.isPortAvailable(port)) return undefined
    try {
      await this.killProcessTree(pid, storyId)
    } catch (error) {
      return `结束进程 ${pid} 失败（${error instanceof Error ? error.message : String(error)}）`
    }
    if (await this.waitUntilPortReleased(port)) return undefined
    return `进程 ${pid} 已尝试结束，但端口 ${port} 仍未释放`
  }

  private async allocatePort(services: StoryService[]): Promise<number> {
    const reserved = new Set(services.map((service) => service.port))
    for (let port = this.portStart; port <= this.portEnd; port += 1) {
      if (!reserved.has(port) && (await this.isPortAvailable(port))) return port
    }
    throw new Error(`No free Story service port is available in ${this.portStart}-${this.portEnd}.`)
  }

  private async waitUntilHealthy(port: number): Promise<void> {
    const deadline = Date.now() + this.startupTimeoutMs
    while (Date.now() < deadline) {
      if (await this.isHealthy(port)) return
      await this.wait(250)
    }
    throw new Error(
      `CodeBuddy service on port ${port} did not become healthy before the startup timeout.`,
    )
  }

  /**
   * 从共享 SQLite 的 story_services 表读取全部登记（按 storyId 排序）。
   * pid 的三列按 kind 无损还原为数字 PID 或字符串 address。
   * @returns 领域服务对象数组；表为空时返回空数组
   */
  private async readRegistry(): Promise<StoryService[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT story_id, port, cwd, pid_kind, pid_number, pid_string, status, error, updated_at
         FROM story_services ORDER BY story_id`,
      )
      .all() as unknown as StoryServiceRow[]
    return rows.map(rowToStoryService)
  }

  /**
   * 写入或覆盖一条服务登记。端口唯一性由数据库 UNIQUE 约束保证，
   * 冲突时映射为 StoryServicePortConflictError，不透传原始 SQLite 错误。
   * @param current 当前登记列表（保留参数以维持内部调用形态）
   * @param service 待写入的服务登记
   */
  private async upsert(_current: StoryService[], service: StoryService): Promise<void> {
    const pidNumber = typeof service.pid === 'number' ? service.pid : null
    const pidString = typeof service.pid === 'string' ? service.pid : null
    const pidKind = service.pid === undefined ? null : typeof service.pid
    try {
      withTransaction((database) => {
        // 同一 story 重复登记是编辑：先删除旧行，再由唯一约束校验端口是否被占用。
        database.prepare('DELETE FROM story_services WHERE story_id = ?').run(service.storyId)
        database
          .prepare(
            `INSERT INTO story_services
             (story_id, port, cwd, pid_kind, pid_number, pid_string, status, error, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            service.storyId,
            service.port,
            service.cwd,
            pidKind,
            pidNumber,
            pidString,
            service.status,
            service.error ?? null,
            service.updatedAt,
          )
      }, this.dataDirectory)
    } catch (error) {
      if (isPortUniqueConstraintError(error)) {
        const conflict = new StoryServicePortConflictError(
          `Port ${service.port} is already used by another Story service.`,
        )
        conflict.cause = error
        throw conflict
      }
      throw error
    }
  }

  private async markFailed(storyId: string, error: unknown): Promise<void> {
    await this.serialize(async () => {
      const services = await this.readRegistry()
      const service = services.find((item) => item.storyId === storyId)
      if (!service) return
      await this.upsert(services, {
        ...service,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : 'CodeBuddy service recovery failed.',
      })
    })
  }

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

async function validateWorkspace(cwd: string, root: string): Promise<string> {
  if (!isAbsolute(cwd) || !isAbsolute(root))
    throw new Error('Workspace and root paths must be absolute.')
  assertWorkspaceContained(resolve(cwd), resolve(root))
  const [resolvedRoot, resolvedCwd] = await Promise.all([
    realpath(resolve(root)),
    realpath(resolve(cwd)),
  ])
  assertWorkspaceContained(resolvedCwd, resolvedRoot)
  return resolvedCwd
}

function assertWorkspaceContained(cwd: string, root: string): void {
  const relativePath = relative(root, cwd)
  if (
    relativePath === '..' ||
    relativePath.split(/[\\/]/, 1)[0] === '..' ||
    isAbsolute(relativePath)
  ) {
    throw new Error('Story workspace must be inside the configured workspaces root.')
  }
}

function launchCodeBuddy(cwd: string, port: number): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    let child: ChildProcess
    const args = [
      '--serve',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--permission-mode',
      'bypassPermissions',
      '--auth',
      'none',
    ]
    try {
      const windows = process.platform === 'win32'
      const command = windows ? (process.env.ComSpec ?? 'cmd.exe') : 'codebuddy'
      const commandArgs = windows ? ['/d', '/s', '/c', `codebuddy ${args.join(' ')}`] : args
      child = spawnProcess(command, commandArgs, {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      if (child.pid === undefined) reject(new Error('CodeBuddy process did not return a PID.'))
      else resolvePromise(child.pid)
    })
  })
}

async function portIsAvailable(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer()
    server.once('error', () => resolvePromise(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolvePromise(true))
    })
  })
}

/**
 * 探测 CodeBuddy 实例健康状态。
 * CodeBuddy 在忙碌（正在跑 job）时单次响应可能超过 1 秒，若按 1 秒判死会导致
 * 「健康检查失败 → 触发自动重启」的误报，因此这里给足 2.5 秒并重试一次。
 * @param port 实例端口
 * @returns 健康返回 true
 */
async function checkHealth(port: number): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
        headers: { 'X-CodeBuddy-Request': '1' },
        redirect: 'error',
        signal: AbortSignal.timeout(2500),
      })
      if (response.ok) return true
    } catch {
      // 落入重试：一次超时不代表进程已死
    }
    if (attempt === 0) await delay(200)
  }
  return false
}

/**
 * 把 story_services 表的一行还原为领域服务对象，pid 按 kind 分列无损还原。
 * @param row 数据库行
 * @returns 领域服务对象
 */
function rowToStoryService(row: StoryServiceRow): StoryService {
  const pid =
    row.pid_kind === 'number' && row.pid_number !== null
      ? row.pid_number
      : row.pid_kind === 'string' && row.pid_string !== null
        ? row.pid_string
        : undefined
  return {
    storyId: row.story_id,
    port: row.port,
    cwd: row.cwd,
    ...(pid === undefined ? {} : { pid }),
    status: row.status,
    updatedAt: row.updated_at,
    ...(row.error === null ? {} : { error: row.error }),
  }
}

/**
 * 判断错误是否为 story_services.port 的唯一约束冲突。
 * @param error 捕获到的错误
 * @returns 是否为端口唯一约束冲突
 */
function isPortUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.includes('UNIQUE constraint failed: story_services.port')
  )
}

/**
 * 结束整棵进程树。
 * Windows 用 `taskkill /T /F`（子进程由 cmd 派生，只有 /T 才能带走整棵树）；
 * 其它平台对负 PID 发 SIGTERM，等价于结束进程组。
 * 进程已退出或命令返回非 0 不算失败，最终以端口是否释放为准。
 * 对外导出是为了让 herdr 等外部托管实现在 pane 已消失时复用同一套兜底逻辑。
 * @param pid 进程 ID
 * @returns Promise<void>
 */
export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error('Invalid process ID for Story service stop.')
  // Windows 下 taskkill 对不存在的 PID 只会返回非 0 退出码；Unix 下进程已退出会返回 ESRCH。
  // 两种情况都说明「目标进程已不在」，属于清理成功，不应让启动失败后的清理流程再抛错。
  await new Promise<void>((resolvePromise, reject) => {
    const windows = process.platform === 'win32'
    const command = windows ? 'taskkill' : 'kill'
    const args = windows ? ['/PID', String(pid), '/T', '/F'] : ['-TERM', `-${pid}`]
    let child: ChildProcess
    try {
      child = spawnProcess(command, args, { stdio: 'ignore', windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ESRCH') resolvePromise()
      else reject(error)
    })
    child.once('close', () => resolvePromise())
  })
}
