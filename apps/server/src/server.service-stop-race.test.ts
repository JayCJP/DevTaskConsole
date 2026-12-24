import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { ServiceMonitor } from './services/service-monitor.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { resetDatabaseForTests } from './storage/database.js'

const accessToken = 's'.repeat(64)

let dataDirectory: string | undefined
let workspacesRoot: string | undefined
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

afterEach(async () => {
  await app?.close()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  resetDatabaseForTests()
  app = undefined
  upstream = undefined
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  if (workspacesRoot) await rm(workspacesRoot, { recursive: true, force: true })
  dataDirectory = undefined
  workspacesRoot = undefined
})

async function createUpstreamServer(): Promise<number> {
  upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    if (request.url?.startsWith('/api/v1/health')) {
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve, reject) => {
    upstream!.once('error', reject)
    upstream!.listen(0, '127.0.0.1', resolve)
  })
  return (upstream.address() as AddressInfo).port
}

async function createServerHarness() {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-stop-race-db-'))
  workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-stop-race-ws-'))
  const storyDir = join(workspacesRoot, '666opt', 'CustomerServiceSystem')
  await mkdir(storyDir, { recursive: true })

  const port = await createUpstreamServer()
  let running = false
  const launch = vi.fn(async () => {
    running = true
    return `t-${launch.mock.calls.length}`
  })
  const supervisor = new StoryServiceSupervisor({
    dataDirectory,
    portStart: port,
    portEnd: port,
    launch,
    killProcessTree: async () => {
      running = false
    },
    isPortAvailable: async () => !running,
    isHealthy: async () => running,
    wait: async () => {},
    startupTimeoutMs: 500,
    stopTimeoutMs: 500,
  })

  let snapshotGate: (() => void) | undefined
  let holdSnapshot = false
  let inspectGate: (() => void) | undefined
  let holdInspect = false
  const originalInspect = supervisor.inspect.bind(supervisor)
  vi.spyOn(supervisor, 'inspect').mockImplementation(async (storyId) => {
    const result = await originalInspect(storyId)
    if (holdInspect) {
      holdInspect = false
      await new Promise<void>((resolve) => {
        inspectGate = resolve
      })
    }
    return result
  })
  app = buildServer({
    token: accessToken,
    logger: false,
    dataDirectory,
    workspacesRoot,
    storyServiceSupervisor: supervisor,
    snapshotProvider: async () => {
      if (holdSnapshot) {
        await new Promise<void>((resolve) => {
          snapshotGate = resolve
        })
      }
      return {
        snapshotAt: '2026-01-01T00:00:00.000Z',
        channels: {},
        requirements: [
          {
            storyId: '666opt',
            title: '客服优化六期',
            workspacePath: '666opt\\CustomerServiceSystem',
          },
        ],
        bugs: [],
        harnessBugs: [],
        openQuestions: [],
        harnessActive: [],
        inbox: [],
        crons: [],
      }
    },
  })

  return {
    app,
    supervisor,
    launch,
    headers: { 'x-devtask-token': accessToken },
    pauseSnapshots: () => {
      holdSnapshot = true
    },
    releaseSnapshot: async () => {
      await vi.waitFor(() => expect(snapshotGate).toBeTypeOf('function'))
      holdSnapshot = false
      const release = snapshotGate!
      snapshotGate = undefined
      release()
    },
    waitForSnapshotEntry: () => vi.waitFor(() => expect(snapshotGate).toBeTypeOf('function')),
    pauseInspect: () => {
      holdInspect = true
    },
    releaseInspect: async () => {
      await vi.waitFor(() => expect(inspectGate).toBeTypeOf('function'))
      holdInspect = false
      const release = inspectGate!
      inspectGate = undefined
      release()
    },
    waitForInspectEntry: () => vi.waitFor(() => expect(inspectGate).toBeTypeOf('function')),
  }
}

describe('Story service stop vs concurrent read/restart race', () => {
  it('已停止的服务在只读 GET 请求下不得自动拉起', async () => {
    const { app: server, supervisor, launch, headers } = await createServerHarness()

    await server.inject({ method: 'POST', url: '/api/v1/stories/666opt/service', headers })
    await server.inject({ method: 'POST', url: '/api/v1/stories/666opt/service/stop', headers })

    const responses = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/stories/666opt/service', headers }),
      server.inject({ method: 'GET', url: '/api/v1/stories/services', headers }),
    ])

    // 停止后只读接口返回登记态 stopped，不得重新拉起服务（launch 调用次数保持 1）
    expect(responses[0]?.statusCode).toBe(200)
    expect(responses[0]?.json()).toMatchObject({ storyId: '666opt', status: 'stopped' })
    expect(responses[1]?.statusCode).toBe(200)
    expect(launch).toHaveBeenCalledTimes(1)
    await expect(supervisor.get('666opt')).resolves.toMatchObject({ status: 'stopped' })
  })

  it('在途上传请求（POST /uploads）卡在实例状态探测期间遇停服，不得在停服后把服务重新拉起', async () => {
    const {
      app: server,
      supervisor,
      launch,
      headers,
      pauseInspect,
      waitForInspectEntry,
      releaseInspect,
    } = await createServerHarness()

    await server.inject({ method: 'POST', url: '/api/v1/stories/666opt/service', headers })
    expect(launch).toHaveBeenCalledTimes(1)

    pauseInspect()
    const form = new FormData()
    form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt')
    const uploadPromise = server.inject({
      method: 'POST',
      url: '/api/v1/stories/666opt/uploads',
      headers,
      payload: form,
    })
    await waitForInspectEntry()

    const stopped = await server.inject({
      method: 'POST',
      url: '/api/v1/stories/666opt/service/stop',
      headers,
    })
    expect(stopped.statusCode).toBe(200)

    await releaseInspect()
    const uploadResponse = await uploadPromise
    expect(uploadResponse.statusCode).toBe(503)
    expect(launch).toHaveBeenCalledTimes(1)
    await expect(supervisor.get('666opt')).resolves.toMatchObject({ status: 'stopped' })
  })

  it('ServiceMonitor 重试退避期间若服务被停止，不得再次拉起', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-stop-monitor-db-'))
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-stop-monitor-ws-'))
    const storyDir = join(workspacesRoot, '666opt', 'CustomerServiceSystem')
    await mkdir(storyDir, { recursive: true })

    let healthy = true
    let portBusy = false
    const launch = vi.fn(async () => {
      portBusy = true
      healthy = true
      return 1234
    })
    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60450,
      portEnd: 60450,
      launch,
      killProcessTree: async () => {
        portBusy = false
        healthy = false
      },
      isPortAvailable: async () => !portBusy,
      isHealthy: async () => healthy,
      wait: async () => {},
      startupTimeoutMs: 500,
      stopTimeoutMs: 500,
    })

    await supervisor.ensureRunning('666opt', storyDir, workspacesRoot)
    healthy = false
    portBusy = false
    await supervisor.inspect('666opt')

    let releaseMonitorWait!: () => void
    let monitorWaitCount = 0
    const monitor = new ServiceMonitor({
      supervisor,
      workspacesRoot,
      retryDelays: [5_000],
      wait: async () => {
        monitorWaitCount += 1
        await new Promise<void>((resolve) => {
          releaseMonitorWait = resolve
        })
      },
    })

    const originalLaunch = launch.getMockImplementation()!
    launch.mockImplementationOnce(async () => {
      throw new Error('transient failure')
    })
    const tickPromise = monitor.tick()
    await vi.waitFor(() => expect(monitorWaitCount).toBe(1))

    await supervisor.stop('666opt')
    launch.mockImplementation(originalLaunch)
    releaseMonitorWait()
    await tickPromise

    await expect(supervisor.get('666opt')).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).toHaveBeenCalledTimes(2)
  })
})
