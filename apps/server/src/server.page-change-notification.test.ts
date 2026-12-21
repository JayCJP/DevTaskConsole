import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { SdkMcpServerResult } from '@tencent-ai/agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@devtask/shared'
import { CronMappingStore } from './aggregator/cron-data.js'
import { createPageChangeNotifier } from './aggregator/page-change-notifier.js'
import type { AgentSdkQueryHandle, AgentSdkQueryRequest, AgentSdkRuntime } from './agent/runtime.js'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import type { ScheduledTaskClient } from './services/scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import type { WorkspaceInitializer } from './workspaces/initializer.js'

const token = 'n'.repeat(64)
const headers = { 'x-devtask-token': token }
const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 构造用于验证本页字段挑选与缓存命中的最小页面快照。
 * @returns 快照对象
 */
function emptyPageSnapshot(): Snapshot {
  return {
    snapshotAt: '2026-01-01T00:00:00.000Z',
    channels: {},
    requirements: [],
    bugs: [],
    harnessBugs: [],
    openQuestions: [],
    harnessActive: [],
    inbox: [],
    crons: [],
    workspacePipelines: [],
  }
}

/**
 * 创建临时目录并登记清理。
 * @param prefix 目录前缀
 * @returns 临时目录绝对路径
 */
async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

/**
 * 在磁盘创建最小工作区。
 * @param root 工作区根目录
 * @param name 工作区名
 */
async function createWorkspace(root: string, name: string): Promise<void> {
  await mkdir(join(root, name, 'repo-a', '.git'), { recursive: true })
  await writeFile(join(root, name, 'repo-a', '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(
    join(root, name, `${name}.code-workspace`),
    JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    'utf8',
  )
}

describe('page change notifier mapping', () => {
  it('maps change categories to the centrally defined page sets', () => {
    const invalidate = vi.fn()
    const notifier = createPageChangeNotifier(invalidate)

    notifier.workspaceChanged()
    expect(invalidate).toHaveBeenLastCalledWith('inbox', 'instances', 'crons')
    notifier.serviceChanged()
    expect(invalidate).toHaveBeenLastCalledWith('instances', 'crons')
    notifier.cronChanged()
    expect(invalidate).toHaveBeenLastCalledWith('crons')
  })
})

describe('page cache invalidation through server actions', () => {
  it('invalidates inbox/instances/crons after workspace deletion', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      for (const page of ['inbox', 'instances', 'crons']) {
        const res = await server.inject({ method: 'GET', url: `/api/v1/pages/${page}`, headers })
        expect(res.statusCode).toBe(200)
      }
      expect(pageProvider).toHaveBeenCalledTimes(3)
      // 命中缓存：再次读取不重建
      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(3)

      const removed = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspaces/feature-x',
        headers,
        payload: { confirmText: '确认删除' },
      })
      expect(removed.statusCode).toBe(200)

      for (const page of ['inbox', 'instances', 'crons']) {
        await server.inject({ method: 'GET', url: `/api/v1/pages/${page}`, headers })
      }
      expect(pageProvider).toHaveBeenCalledTimes(6)
    } finally {
      await server.close()
    }
  })

  it('repeated unbind with no binding does not invalidate page cache', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    await bindings.upsert({ tapdStoryId: 'T-1', workspaceName: 'feature-x' })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const firstUnbind = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspace-bindings/T-1',
        headers,
      })
      expect(firstUnbind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      const secondUnbind = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspace-bindings/T-1',
        headers,
      })
      expect(secondUnbind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)
    } finally {
      await server.close()
    }
  })

  it('repeated bind with unchanged binding does not invalidate page cache; changed binding does', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const payload = { tapdStoryId: '1138260062001031810', workspaceName: 'feature-x' }
      const firstBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload,
      })
      expect(firstBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      // 完全相同的绑定重复保存：无实际变化，不失效页面缓存
      const repeatedBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload,
      })
      expect(repeatedBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      // 绑定字段实际变化：失效页面缓存
      const changedBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload: { ...payload, storyTitle: '需求标题变更' },
      })
      expect(changedBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(3)
    } finally {
      await server.close()
    }
  })

  it('initialize 202 and job terminal state do not trigger premature invalidation', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    const jobId = '11111111-1111-4111-8111-111111111111'
    const initializer = {
      start: vi.fn(async () => ({ id: jobId, status: 'running' })),
      getJob: vi.fn(async () => ({ id: jobId, status: 'succeeded' })),
      flush: vi.fn(async () => undefined),
    } as unknown as WorkspaceInitializer
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceInitializer: initializer,
      pageDataProvider: pageProvider,
    })
    try {
      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const start = await server.inject({
        method: 'POST',
        url: '/api/v1/workspaces/initialize',
        headers,
        payload: {},
      })
      expect(start.statusCode).toBe(202)
      const job = await server.inject({
        method: 'GET',
        url: `/api/v1/workspaces/initialize/${jobId}`,
        headers,
      })
      expect(job.statusCode).toBe(200)

      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })
})

describe('instance stop failure partial-change invalidation (R04)', () => {
  const servicePort = 60311

  /**
   * 构造停服失败场景的服务监督器桩：inspect 返回运行中实例，stop 固定抛错。
   * @param stopError stop 抛出的错误文案
   * @returns 监督器桩
   */
  function failingSupervisor(stopError: string): StoryServiceSupervisor {
    return {
      inspect: vi.fn(async () => ({
        storyId: 'STORY-1',
        port: servicePort,
        cwd: 'C:/workspaces/feature-x/repo-a',
        status: 'running',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      stop: vi.fn(async () => {
        throw new Error(stopError)
      }),
      remove: vi.fn(),
      list: vi.fn(async () => []),
      ensureRunning: vi.fn(),
    } as unknown as StoryServiceSupervisor
  }

  /**
   * 构造定时任务客户端桩：list 返回两个启用中的任务，update 是否失败由 failTaskIds 控制。
   * @param failTaskIds 恢复（enabled: true）时需要失败的 taskId 集合
   * @returns 客户端桩与 update 调用记录
   */
  function partialFailClient(failTaskIds: ReadonlySet<string>): {
    client: ScheduledTaskClient
    update: ReturnType<typeof vi.fn>
  } {
    const update = vi.fn(async (_port: number, taskId: string, patch: { enabled?: boolean }) => {
      if (patch.enabled === true && failTaskIds.has(taskId)) {
        throw new Error(`restore ${taskId} failed`)
      }
      return { ok: true }
    })
    const client = {
      list: vi.fn(async () => [
        { id: 'task-1', cron: '5,25,45 * * * *', enabled: true },
        { id: 'task-2', cron: '15 * * * *', enabled: true },
      ]),
      update,
      create: vi.fn(),
      remove: vi.fn(),
      renew: vi.fn(),
      listExecutions: vi.fn(),
      listSessionIds: vi.fn(),
      resolveSessionId: vi.fn(),
      deleteExecutions: vi.fn(),
    } as unknown as ScheduledTaskClient
    return { client, update }
  }

  /**
   * 构造带两个归属定时任务与可记录调用次数的页面 provider 的测试服务。
   * @param failRestoreTaskIds 恢复时需要失败的 taskId 集合
   * @returns 服务实例、页面 provider、任务映射存储与定时任务客户端桩
   */
  async function buildStopHarness(failRestoreTaskIds: ReadonlySet<string>): Promise<{
    server: ReturnType<typeof buildServer>
    pageProvider: ReturnType<typeof vi.fn>
    mappings: CronMappingStore
    update: ReturnType<typeof vi.fn>
  }> {
    const dataDirectory = await tempDir('devtask-stop-notify-data-')
    const workspacesRoot = await tempDir('devtask-stop-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const mappings = new CronMappingStore(dataDirectory)
    for (const taskId of ['task-1', 'task-2']) {
      await mappings.save({
        taskId,
        storyId: 'STORY-1',
        ownerSessionId: 'session-a',
        mode: 'query_only',
      })
    }
    const { client, update } = partialFailClient(failRestoreTaskIds)
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      storyServiceSupervisor: failingSupervisor('process tree still alive'),
      scheduledTaskClient: client,
      cronMappingStore: mappings,
      pageDataProvider: pageProvider,
    })
    return { server, pageProvider, mappings, update }
  }

  it('invalidates pages by changed facts when stop fails and only part of the paused tasks are restored', async () => {
    // 仅 task-1 恢复失败 → 恢复 1/2，task-1 仍保持本次停服暂停态：部分变更已生效
    const { server, pageProvider, mappings } = await buildStopHarness(new Set(['task-1']))
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const stopped = await server.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/service/stop',
        headers,
      })
      // 错误码/状态/文案格式保持不变（含恢复数量）
      expect(stopped.statusCode).toBe(409)
      expect(stopped.json()).toMatchObject({
        error: {
          code: 'STORY_SERVICE_STOP_FAILED',
          message: expect.stringContaining('已尝试恢复 1/2 个被暂停的定时任务'),
        },
      })
      // 任务事实：task-1 仍处于本次停服暂停态，task-2 已恢复
      expect((await mappings.find('task-1'))?.pausedByServiceStop).toBe(true)
      expect((await mappings.find('task-2'))?.pausedByServiceStop).toBe(false)

      // 按已改变事实失效页面缓存：下一次普通查询重新构建
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)
    } finally {
      await server.close()
    }
  })

  it('does not invalidate pages when stop fails but every paused task is restored', async () => {
    const { server, pageProvider } = await buildStopHarness(new Set())
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const stopped = await server.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/service/stop',
        headers,
      })
      expect(stopped.statusCode).toBe(409)
      expect(stopped.json()).toMatchObject({
        error: {
          code: 'STORY_SERVICE_STOP_FAILED',
          message: expect.stringContaining('已尝试恢复 2/2 个被暂停的定时任务'),
        },
      })

      // 全部恢复成功视为完全回滚、无实际变化：不失效页面缓存
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })
})

describe('page cache invalidation through MCP entry (R04)', () => {
  const mcpToken = 'm'.repeat(64)
  const mcpHeaders = { 'x-devtask-token': mcpToken }

  /**
   * 从 MCP 工具结果文本块中解析 JSON 载荷。
   * @param result MCP `callTool` 返回结果
   * @returns 解析后的 JSON
   */
  function parseMcpJson(result: unknown): unknown {
    const content = ((result as { content?: Array<{ type: string; text?: string }> }).content ??
      []) as Array<{
      type: string
      text?: string
    }>
    const text = content
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    return JSON.parse(text) as unknown
  }

  it('invalidates instances/crons after an MCP tool commits an instance state change', async () => {
    const dataDirectory = await tempDir('devtask-mcp-notify-data-')
    const workspacesRoot = await tempDir('devtask-mcp-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    const settings = new AppSettingsStore(dataDirectory)
    await settings.set('agentApiKey', 'sk-test-mcp-notify')

    const startedService: StoryService = {
      storyId: 'story-mcp-1',
      port: 4321,
      cwd: join(workspacesRoot, 'feature-x', 'repo-a'),
      pid: 99999,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const ensureRunning = vi.fn(async () => startedService)
    const supervisor = {
      ensureRunning,
      inspectAll: vi.fn(async () => []),
      inspect: vi.fn(async () => undefined),
      get: vi.fn(async () => undefined),
      stop: vi.fn(),
      remove: vi.fn(),
      list: vi.fn(async () => []),
    } as unknown as StoryServiceSupervisor

    const pageProvider = vi.fn(async () => emptyPageSnapshot())

    // 假 SDK 运行时：在唯一的对话轮次里直接连接 server 默认挂载的进程内 devtask MCP 并调用
    // 低风险（local_low、自动放行、无需审批）且会写入业务状态的 start_instance 工具。
    let mcpCallOutput: unknown
    let capturedMcpServer: SdkMcpServerResult | undefined
    const runtime: AgentSdkRuntime = {
      startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
        capturedMcpServer = request.mcpServers?.devtask as SdkMcpServerResult | undefined
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const serverConfig = request.mcpServers?.devtask as SdkMcpServerResult | undefined
            if (!serverConfig || serverConfig.type !== 'sdk') {
              throw new Error('Expected in-process devtask SDK MCP server to be mounted by default')
            }
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
            await serverConfig.instance.connect(serverTransport)
            const client = new Client({ name: 'test-mcp-notify-client', version: '1.0.0' })
            try {
              await client.connect(clientTransport)
              const called = await client.callTool({
                name: 'start_instance',
                arguments: { storyId: 'story-mcp-1' },
              })
              expect(called.isError).not.toBe(true)
              mcpCallOutput = parseMcpJson(called)
            } finally {
              await client.close()
              await serverConfig.instance.close()
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-mcp-notify',
              session_id: 'sdk-mcp-notify',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '已通过 MCP 启动实例。',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1 },
              permission_denials: [],
            } as never
          },
        }
      },
    }

    const server = buildServer({
      token: mcpToken,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      appSettingsStore: settings,
      storyServiceSupervisor: supervisor,
      agentRuntime: runtime,
      pageDataProvider: pageProvider,
      snapshotProvider: async () =>
        ({
          ...emptyPageSnapshot(),
          requirements: [
            {
              storyId: 'story-mcp-1',
              title: 'MCP 失效验证需求',
              workspacePath: 'feature-x/repo-a',
            },
          ],
        }) as Snapshot,
    })
    try {
      // 1) 预热缓存：三页各构建一次；再次读取命中缓存不重建
      for (const page of ['inbox', 'instances', 'crons']) {
        const res = await server.inject({
          method: 'GET',
          url: `/api/v1/pages/${page}`,
          headers: mcpHeaders,
        })
        expect(res.statusCode).toBe(200)
      }
      expect(pageProvider).toHaveBeenCalledTimes(3)
      await server.inject({ method: 'GET', url: '/api/v1/pages/instances', headers: mcpHeaders })
      expect(pageProvider).toHaveBeenCalledTimes(3)

      // 2) 经 Agent 会话触发进程内 devtask MCP 的 start_instance（写入实例登记 → 有效变化）
      const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 })
      const sessionRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'MCP 失效验证' }),
      })
      expect(sessionRes.status).toBe(201)
      const session = (await sessionRes.json()) as { id: string }
      const messageRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ content: '请启动 story-mcp-1 的实例' }),
      })
      expect(messageRes.status).toBe(200)
      // 读完 SSE 流等待轮次结束（含 MCP 调用与终态事件）
      await messageRes.text()

      expect(capturedMcpServer).toBeDefined()
      expect(ensureRunning).toHaveBeenCalledTimes(1)
      expect(mcpCallOutput).toMatchObject({ storyId: 'story-mcp-1', status: 'running' })

      // 3) 首次普通查询可见变化：实例有效状态变化按集中映射只失效 instances + crons，
      //    两页重新构建（3 → 5），未受影响的 inbox 仍命中缓存（保持 3 次，不再重建）。
      for (const page of ['instances', 'crons']) {
        const res = await server.inject({
          method: 'GET',
          url: `/api/v1/pages/${page}`,
          headers: mcpHeaders,
        })
        expect(res.statusCode).toBe(200)
      }
      expect(pageProvider).toHaveBeenCalledTimes(5)
      await server.inject({ method: 'GET', url: '/api/v1/pages/inbox', headers: mcpHeaders })
      expect(pageProvider).toHaveBeenCalledTimes(5)
    } finally {
      await server.close()
    }
  })
})
