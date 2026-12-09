import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'
import {
  StoryServicePortConflictError,
  StoryServiceSupervisor,
} from './story-service-supervisor.js'

let dataDirectory: string | undefined
let workspacesRoot: string | undefined

afterEach(async () => {
  if (dataDirectory) {
    // 关闭 SQLite 单例再删目录，避免 Windows 上删除被 WAL 文件占用的目录
    resetDatabaseForTests()
    await rm(dataDirectory, { recursive: true, force: true })
  }
  if (workspacesRoot) await rm(workspacesRoot, { recursive: true, force: true })
  dataDirectory = undefined
  workspacesRoot = undefined
})

describe('StoryServiceSupervisor', () => {
  it('reserves one stable port per story and adopts healthy services after reconstruction', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    const healthyPorts = new Set<number>()
    const launch = vi.fn(async (_cwd: string, port: number) => {
      healthyPorts.add(port)
      return 1234
    })
    const options = {
      dataDirectory,
      portStart: 60250,
      portEnd: 60251,
      launch,
      isPortAvailable: async () => true,
      isHealthy: async (port: number) => healthyPorts.has(port),
      wait: async () => {},
      startupTimeoutMs: 100,
    }
    const supervisor = new StoryServiceSupervisor(options)

    const first = await supervisor.ensureRunning('STORY-1', workspacesRoot, workspacesRoot)
    const second = await supervisor.ensureRunning('STORY-2', workspacesRoot, workspacesRoot)
    const afterRestart = new StoryServiceSupervisor({ ...options, launch: vi.fn() })

    expect(first).toMatchObject({ storyId: 'STORY-1', port: 60250, status: 'running', pid: 1234 })
    expect(second).toMatchObject({ storyId: 'STORY-2', port: 60251, status: 'running' })
    await expect(
      afterRestart.ensureRunning('STORY-1', workspacesRoot, workspacesRoot),
    ).resolves.toMatchObject({ port: first.port, status: 'running' })
    expect(launch).toHaveBeenCalledTimes(2)
    healthyPorts.delete(first.port)
    // 健康探测的失败原因随返回值给出，但不写入 story_services（表已无 error 列）
    const unhealthy = await afterRestart.inspect('STORY-1')
    expect(unhealthy).toMatchObject({
      status: 'failed',
      error: 'CodeBuddy service is not responding to health checks.',
    })
    expect(await afterRestart.get('STORY-1')).not.toHaveProperty('error')
    await expect(afterRestart.list()).resolves.toHaveLength(2)
  })

  it('keeps failed port reservations and rejects workspaces outside the configured root', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60260,
      portEnd: 60260,
      launch: async () => {
        throw new Error('spawn failed')
      },
      isPortAvailable: async () => true,
      isHealthy: async () => false,
      startupTimeoutMs: 1,
      wait: async () => {},
    })

    await expect(
      supervisor.ensureRunning('STORY-1', workspacesRoot, workspacesRoot),
    ).rejects.toThrow('spawn failed')
    await expect(
      supervisor.ensureRunning('STORY-2', workspacesRoot, workspacesRoot),
    ).rejects.toThrow('No free Story service port')
    await expect(
      supervisor.ensureRunning('STORY-3', join(workspacesRoot, '..', 'outside'), workspacesRoot),
    ).rejects.toThrow('inside the configured workspaces root')
    await expect(supervisor.get('STORY-1')).resolves.toMatchObject({
      status: 'failed',
      port: 60260,
    })
  })

  it('启动后健康检查超时时结束进程并保留 PID', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    let portBusy = false
    const killProcessTree = vi.fn(async () => {
      portBusy = false
    })
    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60280,
      portEnd: 60280,
      launch: async () => {
        portBusy = true
        return 5678
      },
      isPortAvailable: async () => !portBusy,
      isHealthy: async () => false,
      wait: async () => {},
      startupTimeoutMs: 1,
      killProcessTree,
    })

    await expect(
      supervisor.ensureRunning('STORY-1', workspacesRoot, workspacesRoot),
    ).rejects.toThrow('startup timeout')
    // 已拉起的进程必须被结束，否则端口一直被占用、停止与重启都无从下手
    expect(killProcessTree).toHaveBeenCalledWith(5678, 'STORY-1')
    // 启动失败原因只在内存/返回值中保留，不持久化到 story_services
    await expect(supervisor.get('STORY-1')).resolves.toMatchObject({
      status: 'failed',
      pid: 5678,
    })
    expect(await supervisor.get('STORY-1')).not.toHaveProperty('error')
  })

  it('清理后端口仍未释放时保留 PID 并如实记录原因', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    let portBusy = false
    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60290,
      portEnd: 60290,
      launch: async () => {
        portBusy = true
        return 6789
      },
      isPortAvailable: async () => !portBusy,
      isHealthy: async () => false,
      wait: async () => {},
      startupTimeoutMs: 1,
      stopTimeoutMs: 1,
      killProcessTree: async () => {},
    })

    await expect(
      supervisor.ensureRunning('STORY-1', workspacesRoot, workspacesRoot),
    ).rejects.toThrow('startup timeout')
    // 清理未完成的原因不再入库：只保留 failed 状态与 PID 供后续停止/排查
    await expect(supervisor.get('STORY-1')).resolves.toMatchObject({
      status: 'failed',
      pid: 6789,
    })
    expect(await supervisor.get('STORY-1')).not.toHaveProperty('error')
  })

  it('重启后仍能以保留的 PID 停止残留进程', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    let portBusy = false
    const failing = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60300,
      portEnd: 60300,
      launch: async () => {
        portBusy = true
        return 7890
      },
      isPortAvailable: async () => !portBusy,
      isHealthy: async () => false,
      wait: async () => {},
      startupTimeoutMs: 1,
      stopTimeoutMs: 1,
      killProcessTree: async () => {},
    })
    await expect(failing.ensureRunning('STORY-1', workspacesRoot, workspacesRoot)).rejects.toThrow()

    const restarted = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60300,
      portEnd: 60300,
      launch: async () => 1,
      isPortAvailable: async () => !portBusy,
      isHealthy: async () => false,
      wait: async () => {},
      stopTimeoutMs: 1,
      killProcessTree: async (pid: number | string) => {
        expect(pid).toBe(7890)
        portBusy = false
      },
    })
    await expect(restarted.stop('STORY-1')).resolves.toMatchObject({ status: 'stopped', pid: 7890 })
  })

  it('restarts persisted unhealthy services with the configured backoff', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-services-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    const healthyPorts = new Set<number>()
    const initialSupervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60270,
      portEnd: 60270,
      launch: async (_cwd, port) => {
        healthyPorts.add(port)
        return 1234
      },
      isPortAvailable: async () => true,
      isHealthy: async (port) => healthyPorts.has(port),
      wait: async () => {},
    })
    await initialSupervisor.ensureRunning('STORY-1', workspacesRoot, workspacesRoot)
    healthyPorts.clear()

    let launchAttempts = 0
    const retryWait = vi.fn(async () => {})
    const recoveringSupervisor = new StoryServiceSupervisor({
      dataDirectory,
      launch: async (_cwd, port) => {
        launchAttempts += 1
        if (launchAttempts === 1) throw new Error('temporary spawn failure')
        healthyPorts.add(port)
        return 4321
      },
      isPortAvailable: async () => true,
      isHealthy: async (port) => healthyPorts.has(port),
      wait: async () => {},
      retryWait,
    })

    await recoveringSupervisor.recoverPersistedServices(workspacesRoot)

    expect(launchAttempts).toBe(2)
    expect(retryWait).toHaveBeenCalledWith(5_000)
    await expect(recoveringSupervisor.get('STORY-1')).resolves.toMatchObject({
      status: 'running',
      port: 60270,
      pid: 4321,
    })
  })
})

describe('StoryServiceSupervisor 数据库注册表', () => {
  /**
   * 构造使用临时目录的监督器；launch 返回的句柄写入注册表，isHealthy 始终为 true。
   * @param handle launch 返回的进程标识（数字 PID 或 hc address）
   * @returns 监督器实例与临时工作区根目录
   */
  async function createSupervisor(handle: number | string): Promise<{
    supervisor: StoryServiceSupervisor
    workspace: string
    options: Record<string, unknown>
  }> {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-db-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    const options = {
      dataDirectory,
      portStart: 60400,
      portEnd: 60410,
      launch: async () => handle,
      isPortAvailable: async () => true,
      isHealthy: async () => true,
      wait: async () => {},
      startupTimeoutMs: 100,
    }
    return { supervisor: new StoryServiceSupervisor(options), workspace: workspacesRoot, options }
  }

  it('字符串进程标识（hc address）跨实例无损还原', async () => {
    const { supervisor, workspace, options } = await createSupervisor('t1w')
    await supervisor.ensureRunning('STORY-STR', workspace, workspace)

    // 持久化必须落在共享 SQLite 的 story_services 表，并按 kind 分列保存
    const rows = getDatabase(dataDirectory!)
      .prepare(
        'SELECT port, pid_kind, pid_number, pid_string, status FROM story_services WHERE story_id = ?',
      )
      .all('STORY-STR') as unknown as Array<Record<string, unknown>>
    expect(rows).toEqual([
      {
        port: 60400,
        pid_kind: 'string',
        pid_number: null,
        pid_string: 't1w',
        status: 'running',
      },
    ])

    const restored = new StoryServiceSupervisor(options)
    await expect(restored.get('STORY-STR')).resolves.toMatchObject({
      storyId: 'STORY-STR',
      port: 60400,
      pid: 't1w',
      status: 'running',
    })
  })

  it('数字进程标识跨实例无损还原', async () => {
    const { supervisor, workspace, options } = await createSupervisor(4321)
    await supervisor.ensureRunning('STORY-NUM', workspace, workspace)

    const rows = getDatabase(dataDirectory!)
      .prepare('SELECT pid_kind, pid_number, pid_string FROM story_services WHERE story_id = ?')
      .all('STORY-NUM') as unknown as Array<Record<string, unknown>>
    expect(rows).toEqual([{ pid_kind: 'number', pid_number: 4321, pid_string: null }])

    const restored = new StoryServiceSupervisor(options)
    await expect(restored.get('STORY-NUM')).resolves.toMatchObject({
      pid: 4321,
      status: 'running',
    })
  })

  it('stop 后仍保留进程标识且写入 stopped 状态', async () => {
    const { supervisor, workspace } = await createSupervisor('t2x')
    await supervisor.ensureRunning('STORY-STOP', workspace, workspace)
    await expect(supervisor.stop('STORY-STOP')).resolves.toMatchObject({
      status: 'stopped',
      pid: 't2x',
    })

    const rows = getDatabase(dataDirectory!)
      .prepare('SELECT pid_kind, pid_string, status FROM story_services WHERE story_id = ?')
      .all('STORY-STOP') as unknown as Array<Record<string, unknown>>
    expect(rows).toEqual([{ pid_kind: 'string', pid_string: 't2x', status: 'stopped' }])
  })

  it('两个实例争用同一端口时映射为领域错误而非 SQLite 错误', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-story-db-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
    // 闸门让两个实例都读到空注册表并选出同一端口后，再同时写入，触发数据库唯一约束
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    let gateHits = 0
    const options = {
      dataDirectory,
      portStart: 60420,
      portEnd: 60420,
      launch: async () => 1111,
      isPortAvailable: async () => {
        gateHits += 1
        await gate
        return true
      },
      isHealthy: async () => true,
      wait: async () => {},
      startupTimeoutMs: 100,
    }
    const first = new StoryServiceSupervisor(options)
    const second = new StoryServiceSupervisor(options)

    const resultsPromise = Promise.allSettled([
      first.ensureRunning('STORY-A', workspacesRoot, workspacesRoot),
      second.ensureRunning('STORY-B', workspacesRoot, workspacesRoot),
    ])
    // 等到两个实例都到达闸门后再放行
    await vi.waitFor(() => expect(gateHits).toBeGreaterThanOrEqual(2))
    openGate()
    const results = await resultsPromise

    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toBeInstanceOf(StoryServicePortConflictError)
    expect(String(rejected[0].reason.message)).toContain('Port 60420')
  })
})
