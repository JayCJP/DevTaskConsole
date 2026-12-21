import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetDatabaseForTests } from '../storage/database.js'
import { StoryServiceSupervisor } from './story-service-supervisor.js'

let dataDirectory: string | undefined
let workspacesRoot: string | undefined

afterEach(async () => {
  if (dataDirectory) {
    resetDatabaseForTests()
    await rm(dataDirectory, { recursive: true, force: true })
  }
  if (workspacesRoot) await rm(workspacesRoot, { recursive: true, force: true })
  dataDirectory = undefined
  workspacesRoot = undefined
})

/**
 * 创建临时数据目录与工作区根目录并登记清理。
 * @returns 临时目录路径
 */
async function createDirs(): Promise<{ dataDirectory: string; workspacesRoot: string }> {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-supervisor-conc-data-'))
  workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-supervisor-conc-ws-'))
  return { dataDirectory, workspacesRoot }
}

/**
 * 等待条件成立（用短轮询避免依赖固定时序）。
 * @param check 条件检查
 * @param timeoutMs 最大等待毫秒
 */
async function waitUntil(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition not met before timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('StoryServiceSupervisor concurrency', () => {
  it('does not let a slow health check on story A block inspect/stop on story B', async () => {
    const dirs = await createDirs()
    let healthyImpl: (port: number) => Promise<boolean> = async () => true
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      portStart: 60500,
      portEnd: 60510,
      launch: async () => 1111,
      isPortAvailable: async () => true,
      isHealthy: (port) => healthyImpl(port),
      wait: async () => {},
      startupTimeoutMs: 100,
    })
    const a = await supervisor.ensureRunning('STORY-A', dirs.workspacesRoot, dirs.workspacesRoot)
    const b = await supervisor.ensureRunning('STORY-B', dirs.workspacesRoot, dirs.workspacesRoot)

    let releaseA: (() => void) | undefined
    let aStarted = false
    healthyImpl = (port) => {
      if (port === a.port) {
        aStarted = true
        return new Promise<boolean>((resolve) => {
          releaseA = () => resolve(true)
        })
      }
      return Promise.resolve(true)
    }
    const inspectA = supervisor.inspect(a.storyId)
    await waitUntil(() => aStarted)
    const inspectB = await Promise.race([
      supervisor.inspect(b.storyId),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 200)),
    ])
    expect(inspectB).not.toBe('timeout')
    expect(inspectB).toMatchObject({ storyId: b.storyId, status: 'running' })
    releaseA?.()
    await expect(inspectA).resolves.toMatchObject({ storyId: a.storyId, status: 'running' })
  })

  it('serializes concurrent starts for the same story to a single instance', async () => {
    const dirs = await createDirs()
    const healthyPorts = new Set<number>()
    const launch = vi.fn(async (_cwd: string, port: number) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      healthyPorts.add(port)
      return 2222
    })
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      portStart: 60520,
      portEnd: 60530,
      launch,
      isPortAvailable: async () => true,
      isHealthy: async (port) => healthyPorts.has(port),
      wait: async () => {},
      startupTimeoutMs: 100,
    })

    const [first, second] = await Promise.all([
      supervisor.ensureRunning('STORY-1', dirs.workspacesRoot, dirs.workspacesRoot),
      supervisor.ensureRunning('STORY-1', dirs.workspacesRoot, dirs.workspacesRoot),
    ])
    expect(launch).toHaveBeenCalledTimes(1)
    expect(first.port).toBe(second.port)
    expect(first.status).toBe('running')
    expect(second.status).toBe('running')
    expect(await supervisor.list()).toHaveLength(1)
  })

  it('bounds cross-story concurrent operations by maxConcurrency and env override/default', async () => {
    const dirs = await createDirs()
    const previousEnv = process.env.DEVTASK_INSTANCE_CONCURRENCY
    try {
      delete process.env.DEVTASK_INSTANCE_CONCURRENCY
      const defaultSupervisor = new StoryServiceSupervisor({ dataDirectory: dirs.dataDirectory })
      expect((defaultSupervisor as unknown as { maxConcurrency: number }).maxConcurrency).toBe(4)
      process.env.DEVTASK_INSTANCE_CONCURRENCY = '1'
      const envSupervisor = new StoryServiceSupervisor({ dataDirectory: dirs.dataDirectory })
      expect((envSupervisor as unknown as { maxConcurrency: number }).maxConcurrency).toBe(1)
      process.env.DEVTASK_INSTANCE_CONCURRENCY = '3'
      const envThreeSupervisor = new StoryServiceSupervisor({ dataDirectory: dirs.dataDirectory })
      expect((envThreeSupervisor as unknown as { maxConcurrency: number }).maxConcurrency).toBe(3)
    } finally {
      if (previousEnv === undefined) delete process.env.DEVTASK_INSTANCE_CONCURRENCY
      else process.env.DEVTASK_INSTANCE_CONCURRENCY = previousEnv
    }

    // 行为验证：并发上限为 2 时，批量检查峰值不超过 2
    let healthy = true
    let active = 0
    let peak = 0
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      portStart: 60540,
      portEnd: 60560,
      maxConcurrency: 2,
      launch: async () => 3333,
      isPortAvailable: async () => true,
      isHealthy: async () => {
        if (!healthy) return true
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 15))
        active -= 1
        return true
      },
      wait: async () => {},
      startupTimeoutMs: 100,
    })
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
      await supervisor.ensureRunning(id, dirs.workspacesRoot, dirs.workspacesRoot)
    }
    active = 0
    peak = 0
    await supervisor.inspectAll()
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(2)
    healthy = false
  })

  it('reserves distinct ports for concurrent starts of different stories', async () => {
    const dirs = await createDirs()
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      portStart: 60570,
      portEnd: 60580,
      launch: async (_cwd: string, port: number) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return port
      },
      isPortAvailable: async () => true,
      isHealthy: async () => true,
      wait: async () => {},
      startupTimeoutMs: 100,
    })
    const [a, b, c] = await Promise.all([
      supervisor.ensureRunning('A', dirs.workspacesRoot, dirs.workspacesRoot),
      supervisor.ensureRunning('B', dirs.workspacesRoot, dirs.workspacesRoot),
      supervisor.ensureRunning('C', dirs.workspacesRoot, dirs.workspacesRoot),
    ])
    expect(new Set([a.port, b.port, c.port]).size).toBe(3)
    expect([a.status, b.status, c.status]).toEqual(['running', 'running', 'running'])
  })

  it('recovers different stories in parallel so one slow recovery does not block others', async () => {
    const dirs = await createDirs()
    const healthyPorts = new Set<number>()
    const seed = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      portStart: 60590,
      portEnd: 60600,
      launch: async (_cwd: string, port: number) => {
        healthyPorts.add(port)
        return 4444
      },
      isPortAvailable: async () => true,
      isHealthy: async (port) => healthyPorts.has(port),
      wait: async () => {},
      startupTimeoutMs: 100,
    })
    await seed.ensureRunning('SLOW', dirs.workspacesRoot, dirs.workspacesRoot)
    await seed.ensureRunning('FAST', dirs.workspacesRoot, dirs.workspacesRoot)
    healthyPorts.clear()

    let releaseSlow: (() => void) | undefined
    let slowLaunchStarted = false
    const recovering = new StoryServiceSupervisor({
      dataDirectory: dirs.dataDirectory,
      launch: async (_cwd: string, port: number) => {
        const story = port === 60590 ? 'slow' : 'fast'
        if (story === 'slow') {
          slowLaunchStarted = true
          await new Promise<void>((resolve) => {
            releaseSlow = resolve
          })
        }
        healthyPorts.add(port)
        return story === 'slow' ? 5001 : 5002
      },
      isPortAvailable: async () => true,
      isHealthy: async (port) => healthyPorts.has(port),
      wait: async () => {},
      retryWait: async () => {},
      startupTimeoutMs: 100,
    })

    const recovery = recovering.recoverPersistedServices(dirs.workspacesRoot)
    await waitUntil(() => slowLaunchStarted)
    // FAST 不需要等待 SLOW：在 SLOW 的 launch 被挂起时已恢复为 running
    const deadline = Date.now() + 1_000
    let fastRunning = false
    while (Date.now() < deadline) {
      const fast = await recovering.get('FAST')
      if (fast?.status === 'running') {
        fastRunning = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(fastRunning).toBe(true)
    releaseSlow?.()
    await recovery
  })
})
