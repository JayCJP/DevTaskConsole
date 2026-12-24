import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CronExecutionPage, Snapshot } from '@devtask/shared'
import type { CronFacts } from './aggregator/snapshot.js'
import { buildServer } from './server.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { resetDatabaseForTests } from './storage/database.js'
import { CodeBuddyApi, CodeBuddyApiError } from './services/codebuddy-api.js'
import {
  StoryServiceRemoveError,
  StoryServiceSupervisor,
} from './services/story-service-supervisor.js'
import type { CronExecutionReader } from './services/cron-executions.js'
import type { ScheduledTaskClient } from './services/scheduled-tasks.js'

const accessToken = 'z'.repeat(64)
let server: ReturnType<typeof buildServer> | undefined
let dataDirectory: string | undefined

afterEach(async () => {
  // 先关闭 server 让其 onClose 队列冲刷完毕，再关闭 SQLite 单例并删除临时目录；
  // 反序会让后台写入落在已关闭的连接上，制造间歇性的状态错位
  await server?.close()
  resetDatabaseForTests()
  server = undefined
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

/** 当前用例使用的 Story 服务端口 */
const servicePort = 60299

/**
 * 构造快照：一个已归属 Story 的定时任务。
 * @returns 快照对象
 */
function snapshot(): Snapshot {
  return {
    snapshotAt: '2026-01-01T00:00:00.000Z',
    channels: {},
    // 快照必须携带工作区相对路径，/crons?storyId= 合并实时任务态时才不会把全部本地任务滤掉
    requirements: [{ storyId: 'STORY-1', title: 'Requirement', workspacePath: 'work-one/repo-a' }],
    bugs: [],
    harnessBugs: [],
    openQuestions: [],
    harnessActive: [],
    inbox: [],
    crons: [
      {
        id: 'task-1',
        storyId: 'STORY-1',
        storyTitle: 'Requirement',
        cron: '5,25,45 * * * *',
        enabled: true,
        workspacePath: 'work-one/repo-a',
        ownerSessionId: 'session-a',
      },
    ],
  }
}

/**
 * 构造假的服务注册表。
 * @param overrides 覆盖 inspect/stop/remove 行为
 * @returns 桩对象与方法引用
 */
function stubSupervisor(
  overrides: {
    inspect?: (storyId?: string) => Promise<unknown>
    ensureRunning?: (storyId?: string) => Promise<unknown>
    stop?: () => Promise<unknown>
    remove?: () => Promise<unknown>
  } = {},
): {
  supervisor: StoryServiceSupervisor
  inspect: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
} {
  const inspect = vi.fn(
    overrides.inspect ??
      (async () => ({
        storyId: 'STORY-1',
        port: servicePort,
        cwd: 'C:/workspaces/work-one/repo-a',
        status: 'running',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
  )
  const ensureRunning = vi.fn(
    overrides.ensureRunning ?? (async (storyId?: string) => inspect(storyId)),
  )
  const stop = vi.fn(
    overrides.stop ??
      (async () => ({
        storyId: 'STORY-1',
        port: servicePort,
        cwd: 'C:/workspaces/work-one/repo-a',
        status: 'stopped',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
  )
  const remove = vi.fn(
    overrides.remove ??
      (async () => ({
        storyId: 'STORY-1',
        port: servicePort,
        cwd: 'C:/workspaces/work-one/repo-a',
        status: 'stopped',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
  )
  const supervisor = {
    inspect,
    stop,
    remove,
    list: vi.fn(async () => []),
    ensureRunning,
  } as unknown as StoryServiceSupervisor
  return { supervisor, inspect, stop, remove }
}

/**
 * 构造假的定时任务客户端。
 * @param overrides 覆盖默认实现
 * @returns 桩客户端与方法引用
 */
function stubClient(overrides: Partial<Record<string, unknown>> = {}): {
  client: ScheduledTaskClient
  list: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  renew: ReturnType<typeof vi.fn>
  listExecutions: ReturnType<typeof vi.fn>
  listSessionIds: ReturnType<typeof vi.fn>
  resolveSessionId: ReturnType<typeof vi.fn>
  deleteExecutions: ReturnType<typeof vi.fn>
  renameSession: ReturnType<typeof vi.fn> | undefined
  deleteSession: ReturnType<typeof vi.fn> | undefined
} {
  const list = vi.fn().mockResolvedValue([{ id: 'task-1', cron: '5,25,45 * * * *', enabled: true }])
  const create = vi.fn().mockResolvedValue({ id: 'task-new' })
  const update = vi.fn().mockResolvedValue({ ok: true })
  const remove = vi.fn().mockResolvedValue(undefined)
  const renew = vi.fn().mockResolvedValue({ id: 'task-1', expiresAt: '2026-02-01T00:00:00.000Z' })
  const listExecutions = vi.fn().mockResolvedValue({ executions: [], hasMore: false })
  const listSessionIds = vi.fn().mockResolvedValue(['session-a'])
  const resolveSessionId = vi.fn(
    async (_port: number, _cwd: string, preferred?: string) => preferred ?? 'session-a',
  )
  const deleteExecutions = vi.fn().mockResolvedValue({ deleted: ['exec-1'], missing: [] })
  const client = {
    list,
    create,
    update,
    remove,
    renew,
    listExecutions,
    listSessionIds,
    resolveSessionId,
    deleteExecutions,
  } as unknown as ScheduledTaskClient
  // 覆盖项直接写回同一对象，保证返回值里的方法引用与 app 实际调用的是同一个桩
  Object.assign(client as unknown as Record<string, unknown>, overrides)
  return {
    client,
    list: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).list as ReturnType<
      typeof vi.fn
    >,
    create: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).create as ReturnType<
      typeof vi.fn
    >,
    update: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).update as ReturnType<
      typeof vi.fn
    >,
    remove: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).remove as ReturnType<
      typeof vi.fn
    >,
    renew: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).renew as ReturnType<
      typeof vi.fn
    >,
    listExecutions: (client as unknown as Record<string, ReturnType<typeof vi.fn>>)
      .listExecutions as ReturnType<typeof vi.fn>,
    listSessionIds: (client as unknown as Record<string, ReturnType<typeof vi.fn>>)
      .listSessionIds as ReturnType<typeof vi.fn>,
    resolveSessionId: (client as unknown as Record<string, ReturnType<typeof vi.fn>>)
      .resolveSessionId as ReturnType<typeof vi.fn>,
    deleteExecutions: (client as unknown as Record<string, ReturnType<typeof vi.fn>>)
      .deleteExecutions as ReturnType<typeof vi.fn>,
    renameSession: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).renameSession as
      ReturnType<typeof vi.fn> | undefined,
    deleteSession: (client as unknown as Record<string, ReturnType<typeof vi.fn>>).deleteSession as
      ReturnType<typeof vi.fn> | undefined,
  }
}

/**
 * 把快照桩转换成 cron 路由需要的本地事实。
 * @param value 快照桩
 * @returns 定时任务事实
 */
function toCronFacts(value: Snapshot): CronFacts {
  return {
    fetchedAt: value.snapshotAt,
    channel: { fetchedAt: value.snapshotAt, ok: true, stale: false },
    crons: value.crons,
    requirements: value.requirements,
    workspaces: [],
  }
}

/**
 * 构造 ACP JSON-RPC 请求对应的 SSE/NDJSON 响应文本。
 * 先输出一条无关 notification 帧（无 id）模拟真实流，再输出匹配 requestId 的 response 帧。
 * @param method JSON-RPC 方法名
 * @param requestId 请求 id
 * @param sessionId session/new 时返回的新会话 ID
 * @returns 可直接作为 Response body 的文本
 */
function acpStreamBody(method: string, requestId: string, sessionId: string): string {
  const notification = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'noise', update: { sessionUpdate: 'agent_message_chunk' } },
  })
  const result =
    method === 'session/new'
      ? { sessionId, models: { availableModels: [] } }
      : { protocolVersion: 1, serverInfo: { name: 'fake-acp', version: '1' } }
  const response = JSON.stringify({ jsonrpc: '2.0', id: requestId, result })
  return `${notification}\n${response}\n`
}

/**
 * 构造假的 CodeBuddy 原始 API 桩，供 ACP 创建专属会话与控制台会话删除使用。
 * request 按路径/方法分发：acp/connect 返回连接 ID；acp POST 依据 JSON-RPC method 回放 SSE；
 * DELETE /acp 记录断开；其余（如 sessions 重命名/删除由 ScheduledTaskClient 处理）原样回 {}。
 * @param overrides 覆盖项：acpSessionId 自定义 session/new 返回的会话 ID；onRequest 记录/改写单次请求
 * @returns 假 API 与 request 引用
 */
function stubCodeBuddyApi(
  overrides: {
    acpSessionId?: string
    onAcpPost?: (body: Record<string, unknown>) => void
    onRequest?: (port: number, path: string, method: string, body: unknown) => void
  } = {},
): {
  api: CodeBuddyApi
  request: ReturnType<typeof vi.fn>
} {
  const sessionId = overrides.acpSessionId ?? 'owner-session-new'
  const request = vi.fn(
    async (
      port: number,
      path: string,
      method: string,
      body?: unknown,
      options?: unknown,
    ): Promise<unknown> => {
      overrides.onRequest?.(port, path, method, body)
      if (path === '/api/v1/acp/connect' && method === 'POST') {
        return { connectionId: 'conn-1', sessionToken: 'token-1' }
      }
      // 与真实上游一致：/api/v1/acp 必须带 acp-connection-id 请求头
      const headers = (options as { headers?: Record<string, string> } | undefined)?.headers
      if (path === '/api/v1/acp' && !headers?.['acp-connection-id']) {
        throw new CodeBuddyApiError(
          400,
          'CodeBuddy request failed with HTTP 400: Missing acp-connection-id header',
        )
      }
      if (path === '/api/v1/acp' && method === 'POST') {
        const record = body as Record<string, unknown>
        overrides.onAcpPost?.(record)
        return acpStreamBody(String(record.method), String(record.id), sessionId)
      }
      if (method === 'DELETE') return undefined
      return {}
    },
  )
  const api = { request } as unknown as CodeBuddyApi
  return { api, request }
}

/**
 * 构造用于派发直发（ACP session/resume + session/prompt）的假 CodeBuddy API。
 * 记录每次 api.request 调用与 JSON-RPC 方法名；sessions/live 默认返回未被占用。
 * @param overrides 覆盖项：writerOccupied（sessions/live 返回的占用状态）；liveSessionId（当前活会话，默认 session-a）；
 *   resumeConflict（session/resume 返回 JSON-RPC error 模拟 409 占用）；promptError（session/prompt 返回 error）
 * @returns 假 API、调用记录与辅助断言方法
 */
function stubDispatchApi(
  overrides: {
    writerOccupied?: boolean
    liveSessionId?: string
    resumeConflict?: string
    promptError?: string
    /** session/new 时返回的新会话 ID（默认 owner-session-rebuilt，用于重建场景） */
    acpNewSessionId?: string
  } = {},
): {
  api: CodeBuddyApi
  request: ReturnType<typeof vi.fn>
  calls: Array<{
    port: number
    path: string
    httpMethod: string
    body?: unknown
    methodName?: string
    params?: Record<string, unknown>
  }>
  acpMethods: () => Array<string | undefined>
} {
  const calls: Array<{
    port: number
    path: string
    httpMethod: string
    body?: unknown
    methodName?: string
    params?: Record<string, unknown>
  }> = []
  const request = vi.fn(
    async (
      port: number,
      path: string,
      httpMethod: string,
      body?: unknown,
      options?: unknown,
    ): Promise<unknown> => {
      const record = body as Record<string, unknown> | undefined
      const reqHeaders = (options as { headers?: Record<string, string> } | undefined)?.headers
      if (path === '/api/v1/acp' && !reqHeaders?.['acp-connection-id']) {
        throw new CodeBuddyApiError(
          400,
          'CodeBuddy request failed with HTTP 400: Missing acp-connection-id header',
        )
      }
      const methodName =
        path === '/api/v1/acp' &&
        httpMethod === 'POST' &&
        record &&
        typeof record.method === 'string'
          ? record.method
          : undefined
      const params = (record?.params ?? undefined) as Record<string, unknown> | undefined
      calls.push({ port, path, httpMethod, body, methodName, params })
      if (path === '/api/v1/acp/connect' && httpMethod === 'POST') {
        return { connectionId: 'conn-1', sessionToken: 'token-1' }
      }
      if (path === '/api/v1/acp' && httpMethod === 'POST' && record) {
        if (methodName === 'session/resume' && overrides.resumeConflict) {
          return JSON.stringify({
            jsonrpc: '2.0',
            id: record.id,
            error: { code: -32000, message: overrides.resumeConflict },
          })
        }
        if (methodName === 'session/prompt' && overrides.promptError) {
          return JSON.stringify({
            jsonrpc: '2.0',
            id: record.id,
            error: { code: -32000, message: overrides.promptError },
          })
        }
        return acpStreamBody(
          String(record.method),
          String(record.id),
          overrides.acpNewSessionId ?? 'owner-session-rebuilt',
        )
      }
      if (path === '/api/v1/sessions/live' && httpMethod === 'GET') {
        return {
          data: {
            sessionId: overrides.liveSessionId ?? 'session-a',
            writerOccupied: overrides.writerOccupied ?? false,
          },
        }
      }
      if (httpMethod === 'DELETE') return undefined
      return {}
    },
  )
  const api = { request } as unknown as CodeBuddyApi
  return {
    api,
    request,
    calls,
    acpMethods: () => calls.map((call) => call.methodName),
  }
}

/**
 * 构造可用的 app，注入桩依赖。
 * @param options 覆盖项
 * @returns app 与桩引用
 */
async function buildApp(
  options: {
    supervisor?: ReturnType<typeof stubSupervisor>
    client?: ReturnType<typeof stubClient>
    executions?: CronExecutionReader
    api?: CodeBuddyApi
    cronLog?: (message: string) => void
    snapshotProvider?: () => Promise<Snapshot>
    /** 快照兜底读取失败时的日志桩 */
    logSnapshotError?: (message: string) => void
    /**
     * 覆盖 cron 路由的事实来源：默认与快照共用同一份桩；
     * 显式传入可模拟「快照可见但实时重扫找不到」的数据漂移场景。
     */
    cronFactsProvider?: () => Promise<CronFacts>
  } = {},
): Promise<{
  app: ReturnType<typeof buildServer>
  supervisor: ReturnType<typeof stubSupervisor>
  client: ReturnType<typeof stubClient>
  mappings: CronMappingStore
}> {
  // 同一用例内二次 buildApp 时先关闭上一个 app，避免其 onClose 队列与连接悬空
  if (server) {
    await server.close()
    server = undefined
  }
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-cron-routes-'))
  const supervisor = options.supervisor ?? stubSupervisor()
  const client = options.client ?? stubClient()
  const mappings = new CronMappingStore(dataDirectory)
  const snapshotProvider = options.snapshotProvider ?? (async () => snapshot())
  const app = buildServer({
    token: accessToken,
    logger: false,
    // 让 server 内部的 initializer / 缓存等默认 store 也使用本用例的临时目录，
    // 避免并行 worker 争用共享的默认数据目录（database is locked）
    dataDirectory,
    snapshotProvider,
    // cron 路由只读本地事实：默认用同一份快照桩顶替真实工作区扫描；
    // 显式注入时可让事实层与快照不一致，复现页面可见但写入 404 的场景
    cronFactsProvider:
      options.cronFactsProvider ?? (async () => toCronFacts(await snapshotProvider())),
    ...(options.logSnapshotError ? { cronLogSnapshotError: options.logSnapshotError } : {}),
    storyServiceSupervisor: supervisor.supervisor,
    scheduledTaskClient: client.client,
    cronMappingStore: mappings,
    ...(options.executions ? { cronExecutionReader: options.executions } : {}),
    ...(options.api ? { codeBuddyApi: options.api } : {}),
    ...(options.cronLog ? { cronLog: options.cronLog } : {}),
  })
  server = app
  return { app, supervisor, client, mappings }
}

/** 带令牌的请求头 */
const headers = { 'x-devtask-token': accessToken }

describe('cron control API', () => {
  it('拒绝分钟位落在 0/30 分的新建请求', async () => {
    const { app, client } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: { storyId: 'STORY-1', cron: '*/20 * * * *', prompt: '检查缺陷' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_EXPRESSION_INVALID' } })
    expect(client.create).not.toHaveBeenCalled()
  })

  it('创建任务时通过 ACP 新建专属会话并忽略调用方传入的 owner', async () => {
    const acpPosts: Array<Record<string, unknown>> = []
    const disconnects: Array<{ path: string; method: string }> = []
    const api = stubCodeBuddyApi({
      acpSessionId: 'owner-session-new',
      onAcpPost: (body) => acpPosts.push(body),
      onRequest: (_port, path, method) => {
        if (path === '/api/v1/acp' && method === 'DELETE') disconnects.push({ path, method })
      },
    })
    const client = stubClient({
      create: vi.fn().mockResolvedValue({ id: 'task-new' }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
        ownerSessionId: 'session-a',
      },
    })
    expect(response.statusCode).toBe(201)
    const body = response.json<{
      taskId: string
      ownerSessionId: string
      warnings: string[]
    }>()
    expect(body.taskId).toBe('task-new')
    // 调用方传入的 owner 被忽略，改用 ACP 新建的专属会话
    expect(body.ownerSessionId).toBe('owner-session-new')
    expect(body.warnings.join('')).toContain('ownerSessionId')
    expect(body.warnings.join('')).toContain('已忽略')
    // 不再解析当前活会话/最近会话
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    // ACP 通道统一复用 AcpConnectionOwner：仅建连/initialize 一次，随后在同一连接上完成 session/new 与初始化 prompt，
    // 不自行调用 DELETE /api/v1/acp（连接与回收由 AcpConnectionOwner 统一管理）
    expect(
      api.request.mock.calls.filter(
        ([, path, method]) => path === '/api/v1/acp/connect' && method === 'POST',
      ),
    ).toHaveLength(1)
    expect(acpPosts.map((post) => post.method)).toEqual([
      'initialize',
      'session/new',
      'session/resume',
      'session/prompt',
    ])
    expect(acpPosts[1]).toMatchObject({
      method: 'session/new',
      params: { cwd: 'C:/workspaces/work-one/repo-a', mcpServers: [] },
    })
    expect(disconnects).toEqual([])
    // 上游创建任务用专属会话作为 owner
    expect(client.create).toHaveBeenCalledWith(
      servicePort,
      expect.objectContaining({
        cron: '15,45 * * * *',
        ownerSessionId: 'owner-session-new',
      }),
    )
    // 临时名 _creating-{uuid} → 最终名 cron-{taskId}
    expect(client.renameSession).toHaveBeenCalledTimes(2)
    const firstRename = client.renameSession!.mock.calls[0]!
    expect(firstRename[1]).toBe('owner-session-new')
    expect(firstRename[2]).toMatch(/^_creating-/)
    expect(client.renameSession).toHaveBeenLastCalledWith(
      servicePort,
      'owner-session-new',
      'cron-task-new',
    )
    // 映射落库：owner 为专属会话，来源为 console
    expect(await mappings.find('task-new')).toMatchObject({
      taskId: 'task-new',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-session-new',
      mode: 'query_only',
      ownerOrigin: 'console',
    })
  })

  it('ACP session/new 失败时不留下孤儿会话且不调用上游创建任务', async () => {
    const api = stubCodeBuddyApi()
    api.request.mockImplementation(
      async (_port: number, path: string, method: string, body?: unknown, options?: unknown) => {
        if (path === '/api/v1/acp/connect' && method === 'POST') {
          return { connectionId: 'conn-1', sessionToken: 'token-1' }
        }
        const reqHeaders = (options as { headers?: Record<string, string> } | undefined)?.headers
        if (path === '/api/v1/acp' && !reqHeaders?.['acp-connection-id']) {
          throw new CodeBuddyApiError(
            400,
            'CodeBuddy request failed with HTTP 400: Missing acp-connection-id header',
          )
        }
        if (path === '/api/v1/acp' && method === 'POST') {
          const record = body as Record<string, unknown>
          if (record.method === 'session/new') {
            // session/new 返回 JSON-RPC error
            return JSON.stringify({
              jsonrpc: '2.0',
              id: record.id,
              error: { code: -32603, message: 'session/new failed' },
            })
          }
          return acpStreamBody(String(record.method), String(record.id), 'unused')
        }
        return undefined
      },
    )
    const client = stubClient({
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app } = await buildApp({ client, api: api.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      },
    })
    expect(response.statusCode).toBeGreaterThanOrEqual(500)
    expect(client.create).not.toHaveBeenCalled()
    expect(client.renameSession).not.toHaveBeenCalled()
  })

  it('任务创建失败时回滚删除刚建的专属会话', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-orphan' })
    const client = stubClient({
      create: vi.fn().mockRejectedValue(new Error('upstream create failed')),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      },
    })
    expect(response.statusCode).toBeGreaterThanOrEqual(500)
    expect(client.create).toHaveBeenCalled()
    expect(client.deleteSession).toHaveBeenCalledWith(
      servicePort,
      'owner-session-orphan',
      'C:/workspaces/work-one/repo-a',
    )
    expect(await mappings.list()).toEqual([])
  })

  it('映射保存失败时补偿删除任务与专属会话', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-2' })
    const client = stubClient({
      create: vi.fn().mockResolvedValue({ id: 'task-new' }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    // 映射保存失败：故障注入 store.save
    const { app, mappings } = await buildApp({ client, api: api.api })
    const saveSpy = vi
      .spyOn(mappings, 'save')
      .mockRejectedValueOnce(new Error('database is locked'))
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      },
    })
    saveSpy.mockRestore()
    expect(response.statusCode).toBeGreaterThanOrEqual(500)
    expect(client.remove).toHaveBeenCalledWith(servicePort, 'task-new', 'owner-session-2')
    expect(client.deleteSession).toHaveBeenCalledWith(
      servicePort,
      'owner-session-2',
      'C:/workspaces/work-one/repo-a',
    )
    expect(client.renameSession).toHaveBeenCalledTimes(1)
    expect(await mappings.list()).toEqual([])
  })

  it('映射保存失败且补偿也失败时返回明确错误码并记日志', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-3' })
    const client = stubClient({
      create: vi.fn().mockResolvedValue({ id: 'task-new' }),
      remove: vi.fn().mockRejectedValue(new Error('remove failed')),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockRejectedValue(new Error('delete failed')),
    })
    const cronLog = vi.fn()
    const { app, mappings } = await buildApp({ client, api: api.api, cronLog })
    const saveSpy = vi
      .spyOn(mappings, 'save')
      .mockRejectedValueOnce(new Error('database is locked'))
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      },
    })
    saveSpy.mockRestore()
    expect(response.statusCode).toBe(500)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_CREATE_ROLLBACK_FAILED' } })
    const logged = cronLog.mock.calls.map((call) => String(call[0])).join('\n')
    expect(logged).toContain('CRON_CREATE_ROLLBACK_FAILED')
  })

  it('任务与映射写入成功后重命名失败不视为创建失败，仅回告 warning', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-4' })
    const client = stubClient({
      create: vi.fn().mockResolvedValue({ id: 'task-new' }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    // 第一次（临时名）成功，第二次（最终名）失败
    client
      .renameSession!.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename failed'))
    const { app } = await buildApp({ client, api: api.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15,45 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json<{ warnings: string[] }>().warnings.join('')).toContain('cron-task-new')
  })

  it('既无映射也无绑定的任务启用和编辑时补建专属会话后成功，不兜底主会话', async () => {
    const unbound = snapshot()
    delete unbound.crons[0]?.ownerSessionId
    const api = stubCodeBuddyApi()
    const { app, client, mappings } = await buildApp({
      snapshotProvider: async () => unbound,
      api: api.api,
    })

    const enabled = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: true },
    })
    expect(enabled.statusCode).toBe(200)
    expect(enabled.json()).toMatchObject({ rebuilt: true, ownerSessionId: 'owner-session-new' })
    // 不读当前活会话/最近活跃会话（不兜底主会话）
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.update).toHaveBeenCalledWith(
      servicePort,
      'task-1',
      expect.objectContaining({ enabled: true, ownerSessionId: 'owner-session-new' }),
    )
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'owner-session-new',
      mode: 'query_only',
    })

    const edited = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { cron: '7 */4 * * *' },
    })
    expect(edited.statusCode).toBe(200)
    expect(client.update).toHaveBeenCalledWith(
      servicePort,
      'task-1',
      expect.objectContaining({ cron: '7 */4 * * *', ownerSessionId: 'owner-session-new' }),
    )
  })

  it('Story 未登记服务时返回 409 且不调用上游', async () => {
    const { app, client } = await buildApp({
      supervisor: stubSupervisor({ inspect: async () => undefined }),
    })
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'STORY_SERVICE_NOT_STARTED' } })
    expect(client.update).not.toHaveBeenCalled()
  })

  it('owner session 不属于该工作区时拒绝保存', async () => {
    const { app, client } = await buildApp({
      client: stubClient({ listSessionIds: vi.fn().mockResolvedValue(['session-b']) }),
    })
    const response = await app.inject({
      method: 'PUT',
      url: '/api/v1/crons/task-1/mapping',
      headers,
      payload: { storyId: 'STORY-1', ownerSessionId: 'session-x', mode: 'query_fix' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_OWNER_INVALID' } })
    expect(client.listSessionIds).toHaveBeenCalled()
  })

  it('启停只透传 enabled', async () => {
    const { app, client } = await buildApp()
    const toggled = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(toggled.statusCode).toBe(200)
    expect(client.update).toHaveBeenCalledWith(servicePort, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
  })

  it('快照可见但事实层没有的任务仍可启停（消除展示可见写入 404）', async () => {
    // 模拟快照来自缓存仍含上游实时任务，而实时重扫因服务瞬时不可用跳过了该任务
    const emptyFacts: CronFacts = {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
      crons: [],
      requirements: [],
      workspaces: [],
    }
    const { app, client } = await buildApp({
      cronFactsProvider: async () => emptyFacts,
      snapshotProvider: async () => snapshot(),
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(response.statusCode).toBe(200)
    expect(client.update).toHaveBeenCalledWith(servicePort, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
  })

  it('快照兜底任务归属的服务未登记时返回 409 且不调用上游', async () => {
    const emptyFacts: CronFacts = {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
      crons: [],
      requirements: [],
      workspaces: [],
    }
    const { app, client } = await buildApp({
      cronFactsProvider: async () => emptyFacts,
      // 快照任务归属 STORY-2，注册表里只有 STORY-1
      supervisor: stubSupervisor({
        inspect: async (storyId?: string) =>
          storyId === 'STORY-1'
            ? {
                storyId: 'STORY-1',
                port: servicePort,
                cwd: 'C:/workspaces/work-one/repo-a',
                status: 'running',
                updatedAt: '2026-01-01T00:00:00.000Z',
              }
            : undefined,
      }),
      snapshotProvider: async () => {
        const value = snapshot()
        value.crons = [{ ...value.crons[0]!, id: 'task-2', storyId: 'STORY-2' }]
        return value
      },
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-2',
      headers,
      payload: { enabled: true },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'STORY_SERVICE_NOT_STARTED' } })
    expect(client.update).not.toHaveBeenCalled()
  })

  it('事实层与快照都没有的任务仍返回 404', async () => {
    const emptyFacts: CronFacts = {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
      crons: [],
      requirements: [],
      workspaces: [],
    }
    const { app, client } = await buildApp({ cronFactsProvider: async () => emptyFacts })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/missing-task',
      headers,
      payload: { enabled: true },
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_TASK_NOT_FOUND' } })
    expect(client.update).not.toHaveBeenCalled()
  })

  it('快照读取失败时记录日志并仍返回 404', async () => {
    const emptyFacts: CronFacts = {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
      crons: [],
      requirements: [],
      workspaces: [],
    }
    const logSnapshotError = vi.fn()
    const { app, client } = await buildApp({
      cronFactsProvider: async () => emptyFacts,
      snapshotProvider: async () => {
        throw new Error('snapshot provider down')
      },
      logSnapshotError,
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: true },
    })
    expect(response.statusCode).toBe(404)
    expect(logSnapshotError).toHaveBeenCalledWith(expect.stringContaining('snapshot provider down'))
    expect(client.update).not.toHaveBeenCalled()
  })

  it('快照任务缺少归属时用本地映射补齐 storyId', async () => {
    const emptyFacts: CronFacts = {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
      crons: [],
      requirements: [],
      workspaces: [],
    }
    const { app, client, mappings } = await buildApp({
      cronFactsProvider: async () => emptyFacts,
      snapshotProvider: async () => {
        const value = snapshot()
        delete value.crons[0]?.storyId
        return value
      },
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: true },
    })
    expect(response.statusCode).toBe(200)
    expect(client.update).toHaveBeenCalledWith(servicePort, 'task-1', {
      enabled: true,
      ownerSessionId: 'session-a',
    })
  })

  it('删除任务时清理本地映射与轮次登记', async () => {
    const { app, client, mappings } = await buildApp()
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/crons/task-1',
      headers,
    })
    expect(response.statusCode).toBe(204)
    expect(client.remove).toHaveBeenCalledWith(servicePort, 'task-1', 'session-a')
    expect(await mappings.find('task-1')).toBeUndefined()
  })

  it('执行记录优先使用 API，并通过查询参数分页', async () => {
    const page: CronExecutionPage = {
      executions: [
        {
          id: 'exec-1',
          taskId: 'task-1',
          status: 'failed',
          startedAt: '2026-01-01T00:00:00.000Z',
          source: 'api',
          error: '模型超时',
        },
      ],
      hasMore: false,
      source: 'api',
    }
    const read = vi.fn().mockResolvedValue(page)
    const { app } = await buildApp({ executions: { read } as unknown as CronExecutionReader })
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons/task-1/executions?status=failed&limit=10',
      headers,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ source: 'api', executions: [{ id: 'exec-1' }] })
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        port: servicePort,
        query: expect.objectContaining({ status: 'failed', limit: 10 }),
      }),
    )
  })

  it('派发通过 ACP 直发专属会话（不创建 Job），立即返回 202 + dispatchId', async () => {
    const api = stubDispatchApi()
    const { app } = await buildApp({ api: api.api })
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(first.statusCode).toBe(202)
    const body = first.json<{
      taskId: string
      storyId: string
      ownerSessionId: string
      dispatchId: string
    }>()
    expect(body).toMatchObject({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      dispatchId: expect.any(String),
    })
    expect(body.dispatchId.length).toBeGreaterThan(0)
    expect(body).not.toHaveProperty('jobId')
    expect(body).not.toHaveProperty('roundId')
    // 不调用上游 Job 创建接口
    expect(api.calls.some((call) => call.path.startsWith('/api/v1/jobs'))).toBe(false)
    // 后台异步执行 resume + prompt
    await vi.waitFor(() => {
      expect(api.calls.some((call) => call.methodName === 'session/prompt')).toBe(true)
    })
    const methods = api.acpMethods()
    expect(methods).toEqual(
      expect.arrayContaining(['initialize', 'session/resume', 'session/prompt']),
    )
    const resumeCall = api.calls.find((call) => call.methodName === 'session/resume')
    expect(resumeCall?.params).toMatchObject({
      sessionId: 'session-a',
      cwd: 'C:/workspaces/work-one/repo-a',
    })
    const promptCall = api.calls.find((call) => call.methodName === 'session/prompt')
    expect(promptCall?.params).toMatchObject({
      sessionId: 'session-a',
      prompt: [{ type: 'text', text: '/start fixbugs STORY-1' }],
    })
  })

  it('停服前暂停关联任务，删映射要求已停止', async () => {
    const { app, client, supervisor, mappings } = await buildApp()
    // 关联任务来自显式 owner 映射，停服流程只处理已登记映射的任务
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })
    const stopped = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers,
    })
    expect(stopped.statusCode).toBe(200)
    expect(supervisor.stop).toHaveBeenCalledWith('STORY-1')
    expect(client.update).toHaveBeenCalledWith(servicePort, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
    expect(stopped.json()).toMatchObject({ status: 'stopped', pausedTasks: ['task-1'] })

    const removing = await buildApp({
      supervisor: stubSupervisor({
        remove: async () => {
          throw new StoryServiceRemoveError('Stop the Story service before removing its mapping.')
        },
      }),
    })
    const rejected = await removing.app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/service',
      headers,
    })
    expect(rejected.statusCode).toBe(409)
    expect(rejected.json()).toMatchObject({ error: { code: 'STORY_SERVICE_REMOVE_FAILED' } })
  })

  it('派发轮次列表与归档接口已移除，状态改由实时 Job 提供', async () => {
    const { app } = await buildApp()
    const list = await app.inject({ method: 'GET', url: '/api/v1/crons/dispatches', headers })
    expect(list.statusCode).toBe(404)
    expect(list.json().error).toBeDefined()

    const archived = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatches/round-1/archive',
      headers,
      payload: { outcome: 'succeeded' },
    })
    expect(archived.statusCode).toBe(404)
    expect(archived.json().error).toBeDefined()
  })

  it('更新任务时若本地映射不存在则新建，缺一半配置时明确拒绝', async () => {
    const { app, mappings } = await buildApp()
    const incomplete = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { ownerSessionId: 'session-a' },
    })
    expect(incomplete.statusCode).toBe(409)
    expect(incomplete.json()).toMatchObject({ error: { code: 'CRON_MAPPING_INCOMPLETE' } })
    expect(await mappings.find('task-1')).toBeUndefined()

    const saved = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { ownerSessionId: 'session-a', mode: 'query_only' },
    })
    expect(saved.statusCode).toBe(200)
    expect(await mappings.find('task-1')).toMatchObject({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })
  })

  it('已手动暂停的任务在停服时不会被标记为由停服暂停', async () => {
    const { app, mappings } = await buildApp({
      client: stubClient({
        list: vi
          .fn()
          .mockResolvedValue([{ id: 'task-1', cron: '5,25,45 * * * *', enabled: false }]),
      }),
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })
    const stopped = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers,
    })
    expect(stopped.statusCode).toBe(200)
    expect(stopped.json()).toMatchObject({ pausedTasks: [] })
    // 非 nullable 列：未因停服暂停时为 false，不再是 undefined 三态
    expect((await mappings.find('task-1'))?.pausedByServiceStop).toBe(false)
  })

  it('停服失败时把刚暂停的任务恢复回去', async () => {
    const { app, client, mappings } = await buildApp({
      supervisor: stubSupervisor({
        stop: async () => {
          throw new Error('process tree still alive')
        },
      }),
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers,
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'STORY_SERVICE_STOP_FAILED' } })
    expect(client.update).toHaveBeenLastCalledWith(servicePort, 'task-1', {
      enabled: true,
      ownerSessionId: 'session-a',
    })
    expect((await mappings.find('task-1'))?.pausedByServiceStop).toBe(false)
  })

  it('上游限流与鉴权失败给出可区分的错误码', async () => {
    const rateLimited = await buildApp({
      client: stubClient({
        update: vi.fn().mockRejectedValue(new CodeBuddyApiError(429, 'Too many requests.')),
      }),
    })
    const throttled = await rateLimited.app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(throttled.statusCode).toBe(503)
    expect(throttled.json()).toMatchObject({ error: { code: 'CODEBUDDY_RATE_LIMITED' } })

    const unauthorized = await buildApp({
      client: stubClient({
        update: vi.fn().mockRejectedValue(new CodeBuddyApiError(401, 'Unauthorized.')),
      }),
    })
    const rejected = await unauthorized.app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(rejected.statusCode).toBe(502)
    expect(rejected.json()).toMatchObject({ error: { code: 'CODEBUDDY_UNAUTHORIZED' } })
  })

  it('按 Story 查询任务时用实时字段覆盖，但保留归属信息', async () => {
    const seededClient = stubClient({
      list: vi.fn().mockResolvedValue([
        { id: 'task-1', cron: '15 * * * *', enabled: false, nextRun: '2026-02-01T00:00:00.000Z' },
        { id: 'task-new', cron: '7 */4 * * *', enabled: true, prompt: '检查缺陷\n第二行' },
      ]),
    })
    const { app } = await buildApp({ client: seededClient })
    const client = seededClient
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons?storyId=STORY-1',
      headers,
    })
    expect(response.statusCode).toBe(200)
    const body = response.json<{ source: string; tasks: Array<Record<string, unknown>> }>()
    expect(body.source).toBe('api')
    const updated = body.tasks.find((task) => task.id === 'task-1')
    expect(updated).toMatchObject({
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      cron: '15 * * * *',
      enabled: false,
    })
    const created = body.tasks.find((task) => task.id === 'task-new')
    expect(created).toMatchObject({ storyId: 'STORY-1', promptFirstLine: '检查缺陷' })
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('同一 Story 多个定时任务按各自 owner 查询并返回各自任务与执行记录，不串号', async () => {
    const multiSnapshot: Snapshot = {
      ...snapshot(),
      crons: [
        {
          id: 'task-1',
          storyId: 'STORY-1',
          storyTitle: 'Requirement',
          cron: '15 * * * *',
          enabled: true,
          workspacePath: 'work-one/repo-a',
          ownerSessionId: 'owner-a',
        },
        {
          id: 'task-2',
          storyId: 'STORY-1',
          storyTitle: 'Requirement',
          cron: '45 * * * *',
          enabled: true,
          workspacePath: 'work-one/repo-a',
          ownerSessionId: 'owner-b',
        },
      ],
    }
    const list = vi.fn(async (_port: number, query: { sessionId?: string }) =>
      query.sessionId === 'owner-a'
        ? [{ id: 'task-1', cron: '15 * * * *', enabled: true, sessionId: 'owner-a' }]
        : query.sessionId === 'owner-b'
          ? [{ id: 'task-2', cron: '45 * * * *', enabled: false, sessionId: 'owner-b' }]
          : [{ id: 'task-stray', cron: '5 * * * *', enabled: true }],
    )
    const client = stubClient({
      list,
      listSessionIds: vi.fn().mockResolvedValue(['owner-a', 'owner-b']),
    })
    const read = vi.fn(async (options: { taskId: string; query: { sessionId?: string } }) => ({
      executions: [
        {
          id: `exec-${options.taskId}`,
          taskId: options.taskId,
          status: 'succeeded' as const,
          startedAt: '2026-01-01T00:00:00.000Z',
          source: 'api' as const,
        },
      ],
      hasMore: false,
      source: 'api' as const,
    }))
    const { app, mappings } = await buildApp({
      client,
      snapshotProvider: async () => multiSnapshot,
      executions: { read } as unknown as CronExecutionReader,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-a',
      mode: 'query_only',
    })
    await mappings.save({
      taskId: 'task-2',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-b',
      mode: 'query_only',
    })

    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/crons?storyId=STORY-1',
      headers,
    })
    expect(listResponse.statusCode).toBe(200)
    const body = listResponse.json<{
      source: string
      tasks: Array<{ id: string; ownerSessionId?: string; cron: string }>
    }>()
    expect(body.source).toBe('api')
    expect(body.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2'])
    expect(body.tasks.find((task) => task.id === 'task-1')).toMatchObject({
      ownerSessionId: 'owner-a',
      cron: '15 * * * *',
    })
    expect(body.tasks.find((task) => task.id === 'task-2')).toMatchObject({
      ownerSessionId: 'owner-b',
      cron: '45 * * * *',
      enabled: false,
    })
    expect(list).toHaveBeenCalledWith(servicePort, { sessionId: 'owner-a' })
    expect(list).toHaveBeenCalledWith(servicePort, { sessionId: 'owner-b' })
    expect(list).not.toHaveBeenCalledWith(servicePort, {})
    expect(client.resolveSessionId).not.toHaveBeenCalled()

    const execOne = await app.inject({
      method: 'GET',
      url: '/api/v1/crons/task-1/executions',
      headers,
    })
    const execTwo = await app.inject({
      method: 'GET',
      url: '/api/v1/crons/task-2/executions',
      headers,
    })
    expect(execOne.statusCode).toBe(200)
    expect(execTwo.statusCode).toBe(200)
    expect(execOne.json()).toMatchObject({
      executions: [{ id: 'exec-task-1', taskId: 'task-1' }],
    })
    expect(execTwo.json()).toMatchObject({
      executions: [{ id: 'exec-task-2', taskId: 'task-2' }],
    })
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        query: expect.objectContaining({ sessionId: 'owner-a' }),
      }),
    )
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-2',
        query: expect.objectContaining({ sessionId: 'owner-b' }),
      }),
    )
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('专属会话已丢失的任务读路径返回 ownerState=owner_missing 且不重建、不兜底主会话', async () => {
    const missingSnapshot: Snapshot = {
      ...snapshot(),
      crons: [
        {
          id: 'task-1',
          storyId: 'STORY-1',
          storyTitle: 'Requirement',
          cron: '15 * * * *',
          enabled: true,
          workspacePath: 'work-one/repo-a',
          ownerSessionId: 'owner-missing',
        },
      ],
    }
    const list = vi.fn(async () => [])
    const createSession = vi.fn()
    const api = stubCodeBuddyApi()
    const client = stubClient({
      list,
      create: createSession,
      // 仅剩别的会话，映射里的 owner-missing 已不在该工作区
      listSessionIds: vi.fn().mockResolvedValue(['session-other']),
    })
    const { app, mappings } = await buildApp({
      client,
      api: api.api,
      snapshotProvider: async () => missingSnapshot,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-missing',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons?storyId=STORY-1',
      headers,
    })
    expect(response.statusCode).toBe(200)
    const body = response.json<{
      source: string
      tasks: Array<{ id: string; ownerState?: string; ownerSessionId?: string }>
    }>()
    expect(body.source).toBe('api')
    expect(body.tasks).toHaveLength(1)
    expect(body.tasks[0]).toMatchObject({
      id: 'task-1',
      ownerSessionId: 'owner-missing',
      ownerState: 'owner_missing',
    })
    expect(list).not.toHaveBeenCalledWith(servicePort, {
      sessionId: 'owner-missing',
    })
    expect(createSession).not.toHaveBeenCalled()
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    // 读路径不通过 ACP 新建会话
    expect(api.request).not.toHaveBeenCalledWith(servicePort, '/api/v1/acp/connect', 'POST', {})
  })
})

describe('cron owner 缺失状态机（写路径重建 / 读路径只标缺失）', () => {
  it('启停发现专属会话已丢失时自动重建并改绑任务与映射，响应带 rebuilt 与新会话', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-rebuilt' })
    const client = stubClient({
      // 工作区里只有主会话 session-a，专属会话 session-owner 已被删
      listSessionIds: vi.fn().mockResolvedValue(['session-a']),
      update: vi.fn().mockResolvedValue({ ok: true }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
      ownerOrigin: 'console',
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      updated: true,
      rebuilt: true,
      ownerSessionId: 'owner-session-rebuilt',
    })
    // 不兜底主会话：不读活会话/最近会话
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    // 上游任务改绑到新专属会话
    expect(client.update).toHaveBeenCalledWith(servicePort, 'task-1', {
      enabled: false,
      ownerSessionId: 'owner-session-rebuilt',
    })
    // 映射同步改绑，来源为 console
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'owner-session-rebuilt',
      ownerOrigin: 'console',
    })
  })

  it('续期发现专属会话已丢失时自动重建并返回新会话', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-rebuilt' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-a']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/renew',
      headers,
    })
    expect(response.statusCode).toBe(200)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.renew).toHaveBeenCalledWith(servicePort, 'task-1', 'owner-session-rebuilt')
    expect(response.json()).toMatchObject({
      rebuilt: true,
      ownerSessionId: 'owner-session-rebuilt',
    })
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'owner-session-rebuilt',
      ownerOrigin: 'console',
    })
  })

  it('写路径发现 owner 缺失且重建失败时返回 CRON_OWNER_SESSION_MISSING，不兜底主会话', async () => {
    const api = stubCodeBuddyApi()
    api.request.mockImplementation(async (_port: number, path: string, method: string) => {
      if (path === '/api/v1/acp/connect' && method === 'POST') {
        return { connectionId: 'conn-1', sessionToken: 'token-1' }
      }
      if (path === '/api/v1/acp' && method === 'POST') {
        return JSON.stringify({ jsonrpc: '2.0', id: 'x', error: { code: -1, message: 'acp down' } })
      }
      return undefined
    })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-a']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/crons/task-1',
      headers,
      payload: { enabled: false },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_OWNER_SESSION_MISSING' } })
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.update).not.toHaveBeenCalled()
    // 映射保持原值
    expect(await mappings.find('task-1')).toMatchObject({ ownerSessionId: 'session-owner' })
  })
})

describe('cron owner 读路径 ownerState 与删除会话守卫', () => {
  it('GET /crons 读路径发现归属会话缺失时只标 ownerState=owner_missing 且不重建、不兜底主会话', async () => {
    const api = stubCodeBuddyApi()
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main']),
      list: vi.fn().mockResolvedValue([]),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const factsSnapshot = snapshot()
    factsSnapshot.crons[0]!.ownerSessionId = 'session-main'
    const { app, mappings } = await buildApp({
      client,
      api: api.api,
      snapshotProvider: async () => factsSnapshot,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner-deleted',
      mode: 'query_only',
      ownerOrigin: 'console',
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons?storyId=STORY-1',
      headers,
    })
    expect(response.statusCode).toBe(200)
    const body = response.json<{ source: string; tasks: Array<Record<string, unknown>> }>()
    expect(body.source).toBe('api')
    expect(body.tasks[0]).toMatchObject({ id: 'task-1', ownerState: 'owner_missing' })
    // 不兜底主会话：不读系统会话解析、不按主会话查询、不调 ACP 重建
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.list).not.toHaveBeenCalled()
    expect(api.request).not.toHaveBeenCalled()
    // 不重建：映射保持原样
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'session-owner-deleted',
    })
  })

  it('GET /crons 归属会话存在时正常返回（不带 owner_missing）', async () => {
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-owner']),
      list: vi.fn().mockResolvedValue([{ id: 'task-1', cron: '15 * * * *', enabled: true }]),
    })
    const factsSnapshot = snapshot()
    const { app, mappings } = await buildApp({
      client,
      snapshotProvider: async () => factsSnapshot,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons?storyId=STORY-1',
      headers,
    })
    expect(response.statusCode).toBe(200)
    const body = response.json<{ tasks: Array<Record<string, unknown>> }>()
    expect(body.tasks[0]).toMatchObject({ id: 'task-1' })
    expect(body.tasks[0]).not.toHaveProperty('ownerState', 'owner_missing')
    expect(client.list).toHaveBeenCalledWith(servicePort, { sessionId: 'session-owner' })
  })

  it('删除专属会话未确认时返回受影响任务列表，确认后删除且不改绑其它会话', async () => {
    const client = stubClient({
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
      ownerOrigin: 'console',
    })
    await mappings.save({
      taskId: 'task-2',
      storyId: 'STORY-1',
      ownerSessionId: 'session-other',
      mode: 'query_only',
    })

    const guarded = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/session-owner',
      headers,
    })
    expect(guarded.statusCode).toBe(409)
    const guardedBody = guarded.json<{
      error: { code: string }
      affectedTasks: string[]
      requiresConfirm: boolean
    }>()
    expect(guardedBody.error.code).toBe('CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED')
    expect(guardedBody.requiresConfirm).toBe(true)
    expect(guardedBody.affectedTasks).toEqual(['task-1'])
    // 未确认不删除会话
    expect(client.deleteSession).not.toHaveBeenCalled()

    const confirmed = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/session-owner?confirm=true',
      headers,
    })
    expect(confirmed.statusCode).toBe(200)
    expect(confirmed.json()).toMatchObject({
      deleted: true,
      sessionId: 'session-owner',
      affectedTasks: ['task-1'],
    })
    expect(client.deleteSession).toHaveBeenCalledWith(
      servicePort,
      'session-owner',
      'C:/workspaces/work-one/repo-a',
    )
    // 确认后仍不自动改绑到任何其它会话（主会话或别的会话）
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'session-owner',
    })
    expect(await mappings.find('task-2')).toMatchObject({
      ownerSessionId: 'session-other',
    })
  })

  it('删除非专属会话直接透传删除，不受守卫影响', async () => {
    const client = stubClient({ deleteSession: vi.fn().mockResolvedValue(undefined) })
    const { app } = await buildApp({ client })
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/session-plain',
      headers,
    })
    expect(response.statusCode).toBe(200)
    expect(client.deleteSession).toHaveBeenCalledWith(
      servicePort,
      'session-plain',
      'C:/workspaces/work-one/repo-a',
    )
  })
})

describe('cron owner 写路径其余入口（删除任务 / 派发 / 执行记录）', () => {
  it('删除任务发现专属会话缺失时先重建再停用，仍返回 204 并保留清理语义', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-rebuilt' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/crons/task-1',
      headers,
    })
    expect(response.statusCode).toBe(204)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.remove).toHaveBeenCalledWith(servicePort, 'task-1', 'owner-session-rebuilt')
    expect(await mappings.find('task-1')).toBeUndefined()
  })

  it('派发发现专属会话缺失时重建后继续指派发，返回 202 带 rebuilt 与新会话', async () => {
    const dispatched = stubDispatchApi({ acpNewSessionId: 'owner-session-rebuilt' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: dispatched.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({
      taskId: 'task-1',
      rebuilt: true,
      ownerSessionId: 'owner-session-rebuilt',
      dispatchId: expect.any(String),
    })
    expect(response.json()).not.toHaveProperty('jobId')
    // 不调用 Job 创建接口
    expect(dispatched.request.mock.calls.some((call) => call[1] === '/api/v1/jobs')).toBe(false)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(dispatched.acpMethods()).toContain('session/prompt')
    })
    const promptCall = dispatched.calls.find((call) => call.methodName === 'session/prompt')
    // 直发目标为新重建的专属会话，而不是缺失的旧会话或主会话
    expect(promptCall?.params).toMatchObject({ sessionId: 'owner-session-rebuilt' })
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'owner-session-rebuilt',
      ownerOrigin: 'console',
    })
  })

  it('派发时专属会话正被占用返回 409 CRON_OWNER_BUSY，不取消/不提交 prompt/不建 Job/不兜底主会话', async () => {
    const dispatched = stubDispatchApi({ writerOccupied: true, liveSessionId: 'session-a' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-a']),
    })
    const { app } = await buildApp({ client, api: dispatched.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_OWNER_BUSY' } })
    // 被占用时立即返回：不发起 resume/prompt，不取消任何生成，不建 Job
    expect(dispatched.acpMethods()).not.toContain('session/resume')
    expect(dispatched.acpMethods()).not.toContain('session/prompt')
    expect(dispatched.acpMethods()).not.toContain('session/cancel')
    expect(dispatched.calls.some((call) => call.path === '/api/v1/jobs')).toBe(false)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.update).not.toHaveBeenCalled()
  })

  it('派发时 resume 报占用冲突同样返回 409 CRON_OWNER_BUSY，不派发到主会话、不取消别人', async () => {
    const dispatched = stubDispatchApi({ resumeConflict: 'session busy 409' })
    const { app } = await buildApp({ api: dispatched.api })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'CRON_OWNER_BUSY' } })
    // 异步直发未继续到 session/prompt，也没有取消通知或 Job 回退
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(dispatched.acpMethods()).not.toContain('session/prompt')
    expect(dispatched.acpMethods()).not.toContain('session/cancel')
    expect(dispatched.calls.some((call) => call.path === '/api/v1/jobs')).toBe(false)
  })

  it('多任务各自派发到自己的专属会话，不串号到其它任务或主会话', async () => {
    const dispatched = stubDispatchApi({ liveSessionId: 'session-main' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main', 'owner-1', 'owner-2']),
    })
    const facts = toCronFacts(snapshot())
    facts.crons.push({
      id: 'task-2',
      storyId: 'STORY-1',
      storyTitle: 'Requirement',
      cron: '35 * * * *',
      enabled: true,
      workspacePath: 'work-one/repo-a',
      ownerSessionId: 'owner-2',
    })
    const { app, mappings } = await buildApp({
      client,
      api: dispatched.api,
      cronFactsProvider: async () => facts,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-1',
      mode: 'query_only',
    })
    await mappings.save({
      taskId: 'task-2',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-2',
      mode: 'query_only',
    })
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: { prompt: '检查缺陷 A' },
    })
    expect(first.statusCode).toBe(202)
    expect(first.json()).toMatchObject({ taskId: 'task-1', ownerSessionId: 'owner-1' })
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-2/dispatch',
      headers,
      payload: { prompt: '检查缺陷 B' },
    })
    expect(second.statusCode).toBe(202)
    expect(second.json()).toMatchObject({ taskId: 'task-2', ownerSessionId: 'owner-2' })
    expect(first.json().dispatchId).not.toBe(second.json().dispatchId)
    await vi.waitFor(() => {
      expect(dispatched.calls.filter((call) => call.methodName === 'session/prompt')).toHaveLength(
        2,
      )
    })
    const prompts = dispatched.calls.filter((call) => call.methodName === 'session/prompt')
    // 每次 prompt 的目标与文本严格对应各自任务，不串号到对方专属会话或主会话
    expect(prompts[0]?.params).toMatchObject({
      sessionId: 'owner-1',
      prompt: [{ type: 'text', text: '检查缺陷 A' }],
    })
    expect(prompts[1]?.params).toMatchObject({
      sessionId: 'owner-2',
      prompt: [{ type: 'text', text: '检查缺陷 B' }],
    })
    expect(
      prompts.some(
        (call) => (call.params as { sessionId?: string } | undefined)?.sessionId === 'session-main',
      ),
    ).toBe(false)
  })

  it('派发不落任何本地派发记录：重复派发立即返回各自 202 与不同 dispatchId', async () => {
    const dispatched = stubDispatchApi()
    const { app } = await buildApp({ api: dispatched.api })
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(202)
    expect(first.json().dispatchId).not.toBe(second.json().dispatchId)
  })

  it('查询执行记录发现专属会话缺失时按票 04 写路径重建并用新 owner 查询', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-rebuilt' })
    const page: CronExecutionPage = { executions: [], hasMore: false, source: 'api' }
    const read = vi.fn().mockResolvedValue(page)
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({
      client,
      api: api.api,
      executions: { read } as unknown as CronExecutionReader,
    })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/crons/task-1/executions',
      headers,
    })
    expect(response.statusCode).toBe(200)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        query: expect.objectContaining({ sessionId: 'owner-session-rebuilt' }),
      }),
    )
    expect(await mappings.find('task-1')).toMatchObject({
      ownerSessionId: 'owner-session-rebuilt',
      ownerOrigin: 'console',
    })
  })

  it('批量删除执行记录发现专属会话缺失时重建并以新 owner 调用上游', async () => {
    const api = stubCodeBuddyApi({ acpSessionId: 'owner-session-rebuilt' })
    const client = stubClient({
      listSessionIds: vi.fn().mockResolvedValue(['session-main']),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app, mappings } = await buildApp({ client, api: api.api })
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-owner',
      mode: 'query_only',
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/executions/delete',
      headers,
      payload: { executionIds: ['exec-1'] },
    })
    expect(response.statusCode).toBe(200)
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.deleteExecutions).toHaveBeenCalledWith(
      servicePort,
      'task-1',
      ['exec-1'],
      'owner-session-rebuilt',
    )
    expect(response.json()).toMatchObject({
      rebuilt: true,
      ownerSessionId: 'owner-session-rebuilt',
    })
  })

  it('同 Story 有交互式 ACP 轮次在途时，创建与派发定时任务返回 409 CRON_OWNER_BUSY 且不打断在途流；unconfirmed 落定后恢复可用', async () => {
    let releasePromptStream: (() => void) | undefined
    const acpMethods: string[] = []
    const api = {
      request: vi.fn(
        async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
          if (path === '/api/v1/acp/connect' && method === 'POST') {
            return { connectionId: 'conn-shared', sessionToken: 'token-shared' }
          }
          if (path === '/api/v1/acp' && method === 'POST') {
            const record = body as Record<string, unknown>
            acpMethods.push(String(record.method))
            return acpStreamBody(
              String(record.method),
              String(record.id),
              'owner-after-unconfirmed',
            )
          }
          if (path === '/api/v1/sessions/live' && method === 'GET') {
            return { data: { sessionId: 'session-main', writerOccupied: false } }
          }
          return {}
        },
      ),
      openStream: vi.fn(
        async (
          _port: number,
          path: string,
          signal: AbortSignal,
          init?: { method?: string; body?: unknown },
        ) => {
          if (path === '/api/v1/acp' && (!init?.method || init.method === 'GET')) {
            return new Response(
              new ReadableStream({
                start(controller) {
                  signal.addEventListener('abort', () => {
                    try {
                      controller.close()
                    } catch {
                      // ignore
                    }
                  })
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              },
            )
          }
          const record = (
            typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? {})
          ) as { method?: string }
          acpMethods.push(String(record.method ?? ''))
          // 挂起无 stopReason 的 POST 流，模拟交互式在途轮次，随后以 EOF 落定为 unconfirmed（settled=true）
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              releasePromptStream = () => {
                controller.close()
              }
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        },
      ),
    } as unknown as CodeBuddyApi
    const client = stubClient({
      create: vi.fn().mockResolvedValue({ id: 'task-after' }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app } = await buildApp({ client, api })

    // 1) 在 STORY-1 下启动一个交互式 ACP 轮次
    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/session-main/prompt',
      headers,
      payload: { sendId: 'send-active-1', prompt: [{ type: 'text', text: '在途提问' }] },
    })
    expect(promptRes.statusCode).toBe(202)
    await vi.waitFor(() => {
      expect(acpMethods).toContain('session/prompt')
    })

    // 2) 同 Story 存在未落定轮次：派发与新建定时任务立即返回 409 CRON_OWNER_BUSY，不抢占连接也不新开 connect
    const busyDispatch = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(busyDispatch.statusCode).toBe(409)
    expect(busyDispatch.json()).toMatchObject({ error: { code: 'CRON_OWNER_BUSY' } })

    const busyCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15 * * * *',
        prompt: '巡检',
        mode: 'query_only',
      },
    })
    expect(busyCreate.statusCode).toBe(409)
    expect(busyCreate.json()).toMatchObject({ error: { code: 'CRON_OWNER_BUSY' } })
    expect(acpMethods).not.toContain('session/new')

    // 3) 交互轮次 POST 流无终态 EOF 落定为 unconfirmed（settled=true）：不再阻塞定时任务复用共享连接
    releasePromptStream?.()
    await vi.waitFor(async () => {
      const statusRes = await app.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/session-main/status',
        headers,
      })
      expect(statusRes.json<{ turn?: { state?: string } }>().turn?.state).toBe('unconfirmed')
    })

    const unblockedCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15 * * * *',
        prompt: '巡检',
        mode: 'query_only',
      },
    })
    expect(unblockedCreate.statusCode).toBe(201)
    expect(unblockedCreate.json()).toMatchObject({
      taskId: 'task-after',
      ownerSessionId: 'owner-after-unconfirmed',
    })
    expect(acpMethods).toContain('session/new')
  })

  it('定时巡检正在派发或预热专属会话时 /sessions/live 返回 writerOwner=cron，完成后恢复', async () => {
    let promptPending = false
    let releasePrompt: () => void = () => undefined
    let liveOccupied = false
    let liveSessionId = 'session-a'
    const api = {
      request: vi.fn(
        async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
          if (path === '/api/v1/acp/connect' && method === 'POST') {
            return { connectionId: 'conn-cron', sessionToken: 'token-cron' }
          }
          if (path === '/api/v1/acp' && method === 'POST') {
            const record = body as Record<string, unknown>
            if (record.method === 'session/prompt') {
              liveOccupied = true
              await new Promise<void>((resolve) => {
                promptPending = true
                releasePrompt = () => {
                  promptPending = false
                  resolve()
                }
              })
            }
            return acpStreamBody(String(record.method), String(record.id), 'owner-primed-1')
          }
          if (path === '/api/v1/sessions/live' && method === 'GET') {
            return { data: { sessionId: liveSessionId, writerOccupied: liveOccupied } }
          }
          return {}
        },
      ),
      openStream: vi.fn(),
    } as unknown as CodeBuddyApi
    const client = stubClient({
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: 'task-primed' }),
      renameSession: vi.fn().mockResolvedValue(undefined),
    })
    const { app } = await buildApp({ client, api })

    // 1) 派发期间：/sessions/live 返回 writerOwner='cron'
    const dispatchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(dispatchRes.statusCode).toBe(202)
    await vi.waitFor(() => {
      expect(promptPending).toBe(true)
    })

    const duringDispatch = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(duringDispatch.statusCode).toBe(200)
    expect(duringDispatch.json()).toEqual({
      sessionId: 'session-a',
      writerOccupied: true,
      writerOwner: 'cron',
    })

    releasePrompt()
    await vi.waitFor(async () => {
      const afterCron = await app!.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/live',
        headers,
      })
      expect(afterCron.json()).toEqual({
        sessionId: 'session-a',
        writerOccupied: true,
        writerOwner: 'self',
      })
    })

    // 2) 创建任务预热期间（primeCronOwnerSession）：/sessions/live 返回 writerOwner='cron'
    liveSessionId = 'owner-primed-1'
    const createPromise = app.inject({
      method: 'POST',
      url: '/api/v1/crons',
      headers,
      payload: {
        storyId: 'STORY-1',
        cron: '15 * * * *',
        prompt: '巡检',
        mode: 'query_only',
      },
    })
    await vi.waitFor(() => {
      expect(promptPending).toBe(true)
    })
    const duringPrime = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(duringPrime.json()).toEqual({
      sessionId: 'owner-primed-1',
      writerOccupied: true,
      writerOwner: 'cron',
    })

    releasePrompt()
    const createdRes = await createPromise
    expect(createdRes.statusCode).toBe(201)

    liveOccupied = false
    const afterRelease = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(afterRelease.json()).toEqual({
      sessionId: 'owner-primed-1',
      writerOccupied: false,
      writerOwner: 'none',
    })
  })

  it('定时巡检执行或预热期间，主会话发送/改设置/激活返回 409 STORY_TURN_BUSY（含占用会话与任务信息），且并发巡检返回 409 CRON_OWNER_BUSY；结束后主会话自动懒切回', async () => {
    let promptPending = false
    let releasePrompt: () => void = () => undefined
    const acpCalls: Array<{ method: string; sessionId?: string }> = []
    const api = {
      request: vi.fn(
        async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
          if (path === '/api/v1/acp/connect' && method === 'POST') {
            return { connectionId: 'conn-cron-mutex', sessionToken: 'token-cron-mutex' }
          }
          if (path === '/api/v1/acp' && method === 'POST') {
            const record = body as Record<string, unknown>
            const rpcMethod = String(record.method ?? '')
            const params = (record.params ?? {}) as Record<string, unknown>
            const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
            acpCalls.push({ method: rpcMethod, ...(sessionId ? { sessionId } : {}) })
            if (rpcMethod === 'session/prompt' && sessionId === 'session-a') {
              await new Promise<void>((resolve) => {
                promptPending = true
                releasePrompt = () => {
                  promptPending = false
                  resolve()
                }
              })
            }
            return acpStreamBody(rpcMethod, String(record.id), 'owner-created-1')
          }
          if (path === '/api/v1/sessions/live' && method === 'GET') {
            return { data: { sessionId: null, writerOccupied: false } }
          }
          return {}
        },
      ),
      openStream: vi.fn(
        async (
          _port: number,
          path: string,
          signal: AbortSignal,
          init?: { method?: string; body?: unknown },
        ) => {
          if (path === '/api/v1/acp' && (!init?.method || init.method === 'GET')) {
            return new Response(
              new ReadableStream({
                start(controller) {
                  signal.addEventListener('abort', () => {
                    try {
                      controller.close()
                    } catch {
                      // ignore
                    }
                  })
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            )
          }
          const record = (
            typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? {})
          ) as { method?: string; params?: { sessionId?: string } }
          const rpcMethod = String(record.method ?? '')
          const sessionId = record.params?.sessionId
          acpCalls.push({ method: rpcMethod, ...(sessionId ? { sessionId } : {}) })
          return new Response(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: { sessionUpdate: 'session_end', stopReason: 'end_turn' },
              },
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        },
      ),
    } as unknown as CodeBuddyApi
    const client = stubClient()
    const { app } = await buildApp({ client, api })

    // 1) 派发定时巡检 task-1（owner: session-a）并挂起上游 prompt
    const dispatch1 = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers,
      payload: {},
    })
    expect(dispatch1.statusCode).toBe(202)
    await vi.waitFor(() => {
      expect(promptPending).toBe(true)
    })

    // 2) 巡检执行期间：主会话发送 / 改设置 / 显式激活全部返回 409 STORY_TURN_BUSY（含 cron 占用详情）
    const [promptBusy, settingBusy, activateBusy, concurrentDispatch] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/session-main/prompt',
        headers,
        payload: { sendId: 'send-during-cron', prompt: [{ type: 'text', text: 'hello' }] },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/session-main/settings',
        headers,
        payload: { action: 'set_model', modelId: 'model-main' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/session-main/activate',
        headers,
        payload: {},
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/crons/task-1/dispatch',
        headers,
        payload: {},
      }),
    ])

    for (const mainRes of [promptBusy, settingBusy, activateBusy]) {
      expect(mainRes.statusCode).toBe(409)
      expect(mainRes.json()).toMatchObject({
        error: {
          code: 'STORY_TURN_BUSY',
          busyKind: 'cron',
          busySessionId: 'session-a',
          busyTaskId: 'task-1',
        },
      })
    }
    expect(concurrentDispatch.statusCode).toBe(409)
    expect(concurrentDispatch.json()).toMatchObject({
      error: { code: 'CRON_OWNER_BUSY' },
    })
    expect(acpCalls.some((item) => item.sessionId === 'session-main')).toBe(false)

    // 3) 放行定时巡检结束后：主会话发送成功并自动对 session-main 执行懒 session/resume
    releasePrompt()
    await vi.waitFor(async () => {
      const promptAfter = await app!.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/session-main/prompt',
        headers,
        payload: { sendId: 'send-after-cron', prompt: [{ type: 'text', text: 'hello after' }] },
      })
      expect(promptAfter.statusCode).toBe(202)
    })
    await vi.waitFor(() => {
      expect(
        acpCalls.some(
          (item) => item.method === 'session/prompt' && item.sessionId === 'session-main',
        ),
      ).toBe(true)
    })
    expect(
      acpCalls.some(
        (item) => item.method === 'session/resume' && item.sessionId === 'session-main',
      ),
    ).toBe(true)
  })
})
