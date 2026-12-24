import { describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@devtask/shared'
import type { CronFacts } from '../../aggregator/snapshot.js'
import type { CronMappingStore, CronTaskMapping } from '../../aggregator/cron-data.js'
import { CronError, CronService, type CronServiceDeps } from './cron-service.js'
import { CRON_OWNER_PRIME_PROMPT } from './cron-owner.js'
import { AcpConnectionOwner } from '../acp-connection-owner.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'
import type { StoryServiceSupervisor } from '../story-service-supervisor.js'
import type { CronExecutionReader } from '../cron-executions.js'
import type { CodeBuddyApi } from '../codebuddy-api.js'

/** 运行中服务记录 */
const runningService = {
  storyId: 'STORY-1',
  port: 60299,
  cwd: 'C:/workspaces/work-one/repo-a',
  status: 'running' as const,
  updatedAt: '2026-01-01T00:00:00.000Z',
}

/**
 * 构造 Story 服务监督器替身。
 * @param running 是否返回运行中服务
 * @returns 监督器桩
 */
function stubSupervisor(running = true) {
  return {
    inspect: vi.fn().mockResolvedValue(running ? runningService : undefined),
    list: vi.fn().mockResolvedValue([]),
    stop: vi.fn(),
    remove: vi.fn(),
  } as unknown as StoryServiceSupervisor
}

/**
 * 构造定时任务客户端替身。
 * @param overrides 覆盖默认方法
 * @returns 客户端桩
 */
function stubClient(overrides: Record<string, unknown> = {}) {
  const client = {
    list: vi.fn().mockResolvedValue([{ id: 'task-1', cron: '15 * * * *', enabled: true }]),
    create: vi.fn().mockResolvedValue({ id: 'task-new' }),
    update: vi.fn().mockResolvedValue({ ok: true }),
    remove: vi.fn().mockResolvedValue(undefined),
    renew: vi.fn().mockResolvedValue({ id: 'task-1', expiresAt: '2026-02-01T00:00:00.000Z' }),
    resolveSessionId: vi.fn(
      async (_port: number, _cwd: string, preferred?: string) => preferred ?? 'session-a',
    ),
    listSessionIds: vi.fn().mockResolvedValue(['session-a']),
    listExecutions: vi.fn().mockResolvedValue({ executions: [], hasMore: false }),
    deleteExecutions: vi.fn().mockResolvedValue({ deleted: ['exec-1'], missing: [] }),
    renameSession: vi.fn().mockResolvedValue(undefined),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  return client as unknown as ScheduledTaskClient & Record<string, ReturnType<typeof vi.fn>>
}

/**
 * 构造用例服务依赖替身。
 * @param overrides 覆盖项
 * @returns 用例服务与各依赖桩
 */
function buildService(
  overrides: {
    supervisor?: StoryServiceSupervisor
    client?: ReturnType<typeof stubClient>
    facts?: Partial<CronFacts>
    mappings?: Partial<
      Record<'list' | 'find' | 'save' | 'update' | 'remove', ReturnType<typeof vi.fn>>
    >
    snapshotProvider?: CronServiceDeps['snapshotProvider']
    logSnapshotError?: CronServiceDeps['logSnapshotError']
    executions?: Partial<CronExecutionReader>
    api?: Partial<CodeBuddyApi>
    connectionOwner?: CronServiceDeps['connectionOwner']
    isStoryAcpBusy?: CronServiceDeps['isStoryAcpBusy']
    onSessionMutated?: CronServiceDeps['onSessionMutated']
  } = {},
) {
  const supervisor = overrides.supervisor ?? stubSupervisor()
  const client = overrides.client ?? stubClient()
  const facts: CronFacts = {
    fetchedAt: '2026-01-01T00:00:00.000Z',
    channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
    crons: [
      {
        id: 'task-1',
        storyId: 'STORY-1',
        storyTitle: 'Requirement',
        cron: '15 * * * *',
        enabled: true,
        workspacePath: 'work-one/repo-a',
        ownerSessionId: 'session-a',
      },
    ],
    requirements: [{ storyId: 'STORY-1', title: 'Requirement', workspacePath: 'work-one/repo-a' }],
    workspaces: [],
    ...overrides.facts,
  }
  const mappings = {
    list: vi.fn().mockResolvedValue([
      {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'session-a',
        mode: 'query_only',
      },
    ]),
    find: vi.fn().mockImplementation(async (taskId: string) =>
      taskId === 'task-1'
        ? {
            taskId: 'task-1',
            storyId: 'STORY-1',
            ownerSessionId: 'session-a',
            mode: 'query_only',
          }
        : undefined,
    ),
    save: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides.mappings,
  } as unknown as CronMappingStore
  const executions = {
    read: vi.fn().mockResolvedValue({ executions: [], hasMore: false, source: 'api' }),
    ...overrides.executions,
  } as unknown as CronExecutionReader & { read: ReturnType<typeof vi.fn> }
  const api = {
    request: vi.fn(async (_port: number, path: string, method: string, body?: unknown) => {
      if (path === '/api/v1/acp/connect' && method === 'POST') {
        return { connectionId: 'conn-1', sessionToken: 'token-1' }
      }
      if (path === '/api/v1/acp' && method === 'POST') {
        const record = body as Record<string, unknown>
        return {
          jsonrpc: '2.0',
          id: record.id,
          result:
            record.method === 'session/new'
              ? { sessionId: 'owner-session-new' }
              : record.method === 'session/prompt'
                ? { stopReason: 'end_turn' }
                : { protocolVersion: 1 },
        }
      }
      if (method === 'DELETE') return undefined
      return { data: { id: 'job-1', sessionId: 'job-session' } }
    }),
    ...overrides.api,
  } as unknown as CodeBuddyApi
  const service = new CronService({
    cronFacts: vi.fn().mockResolvedValue(facts),
    workspacesRoot: 'C:/workspaces',
    supervisor,
    client,
    api,
    executions,
    mappings,
    ...(overrides.snapshotProvider ? { snapshotProvider: overrides.snapshotProvider } : {}),
    ...(overrides.logSnapshotError ? { logSnapshotError: overrides.logSnapshotError } : {}),
    ...(overrides.connectionOwner ? { connectionOwner: overrides.connectionOwner } : {}),
    ...(overrides.isStoryAcpBusy ? { isStoryAcpBusy: overrides.isStoryAcpBusy } : {}),
    onSessionMutated: overrides.onSessionMutated ?? vi.fn(),
  })
  return { service, supervisor, client, mappings, facts, executions, api }
}

describe('CronService.listTasks', () => {
  it('未指定 storyId 时只返回本地文件任务', async () => {
    const { service, client } = buildService()
    const result = await service.listTasks()
    expect(result).toMatchObject({ source: 'file' })
    expect(result.tasks).toHaveLength(1)
    expect(client.list).not.toHaveBeenCalled()
  })

  it('服务未运行时回退本地文件并给出告警', async () => {
    const { service, client } = buildService({ supervisor: stubSupervisor(false) })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('file')
    expect(result.warning).toContain('未运行')
    expect(client.list).not.toHaveBeenCalled()
  })

  it('服务运行中时合并实时运行态字段并保留本地归属', async () => {
    const client = stubClient({
      list: vi
        .fn()
        .mockResolvedValue([
          { id: 'task-1', cron: '15 * * * *', enabled: false, nextRun: '2026-02-01T00:00:00.000Z' },
        ]),
    })
    const { service } = buildService({ client })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(result.tasks[0]).toMatchObject({
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      enabled: false,
    })
  })

  it('实时接口失败时回退本地文件', async () => {
    const client = stubClient({
      list: vi.fn().mockRejectedValue(new Error('upstream down')),
    })
    const { service } = buildService({ client })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('file')
    expect(result.warning).toContain('upstream down')
  })
})

describe('CronService per-task owner listing', () => {
  /** 多任务 Story 的本地事实：两个任务各自绑定不同归属会话 */
  const multiTaskCrons: CronFacts['crons'] = [
    {
      id: 'task-1',
      storyId: 'STORY-1',
      cron: '15 * * * *',
      enabled: true,
      workspacePath: 'work-one/repo-a',
      ownerSessionId: 'owner-a',
    },
    {
      id: 'task-2',
      storyId: 'STORY-1',
      cron: '45 * * * *',
      enabled: true,
      workspacePath: 'work-one/repo-a',
      ownerSessionId: 'owner-b',
    },
  ]

  /** 仅包含各任务闭包所需字段的映射存储替身，find 按 id 返回 */
  const mappingStore = () => {
    const byId: Record<string, CronTaskMapping> = {
      'task-1': {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'owner-a',
        mode: 'query_only',
      },
      'task-2': {
        taskId: 'task-2',
        storyId: 'STORY-1',
        ownerSessionId: 'owner-b',
        mode: 'query_only',
      },
    }
    return {
      list: vi.fn().mockResolvedValue(Object.values(byId)),
      find: vi.fn(async (taskId: string) => byId[taskId]),
      save: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    }
  }

  it('按每个任务各自的 owner 查询后合并，不取第一个任务且不调用兜底解析', async () => {
    const list = vi
      .fn()
      .mockImplementation(async (_port: number, query: { sessionId?: string }) =>
        query.sessionId === 'owner-a'
          ? [{ id: 'task-1', cron: '15 * * * *', enabled: true }]
          : query.sessionId === 'owner-b'
            ? [{ id: 'task-2', cron: '45 * * * *', enabled: false }]
            : [{ id: 'task-stray', cron: '5 * * * *', enabled: true }],
      )
    const client = stubClient({
      list,
      listSessionIds: vi.fn().mockResolvedValue(['owner-a', 'owner-b']),
    })
    const { service } = buildService({
      client,
      facts: { crons: multiTaskCrons },
      mappings: mappingStore(),
    })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(list).toHaveBeenCalledWith(runningService.port, { sessionId: 'owner-a' })
    expect(list).toHaveBeenCalledWith(runningService.port, { sessionId: 'owner-b' })
    expect(list).not.toHaveBeenCalledWith(
      runningService.port,
      expect.objectContaining({ sessionId: undefined }),
    )
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(result.tasks.map((cron) => cron.id)).toEqual(['task-1', 'task-2'])
  })

  it('本地已有任务时仍按映射查询并返回未写入本地文件的临时任务', async () => {
    const localFacts: CronFacts['crons'] = [
      {
        id: 'task-1',
        storyId: 'STORY-1',
        cron: '15 * * * *',
        enabled: true,
        workspacePath: 'work-one/repo-a',
        ownerSessionId: 'owner-a',
      },
    ]
    const list = vi.fn(async (_port: number, query: { sessionId?: string }) => {
      if (query.sessionId === 'owner-a') {
        return [{ id: 'task-1', cron: '15 * * * *', enabled: true }]
      }
      if (query.sessionId === 'owner-memory') {
        return [
          {
            id: 'task-memory',
            cron: '7 */4 * * *',
            enabled: true,
            durable: false,
            prompt: '临时检查\n第二行',
          },
          { id: 'task-stray', cron: '5 * * * *', enabled: true },
        ]
      }
      return []
    })
    const client = stubClient({
      list,
      listSessionIds: vi.fn().mockResolvedValue(['owner-a', 'owner-memory']),
    })
    const mappings = mappingStore()
    ;(mappings.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'owner-a',
        mode: 'query_only',
      },
      {
        taskId: 'task-memory',
        storyId: 'STORY-1',
        ownerSessionId: 'owner-memory',
        mode: 'query_fix',
      },
    ])
    const { service } = buildService({
      client,
      facts: { crons: localFacts },
      mappings,
    })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(list).toHaveBeenCalledWith(runningService.port, { sessionId: 'owner-memory' })
    expect(result.tasks.map((cron) => cron.id).sort()).toEqual(['task-1', 'task-memory'])
    expect(result.tasks.find((cron) => cron.id === 'task-memory')).toMatchObject({
      storyId: 'STORY-1',
      ownerSessionId: 'owner-memory',
      mode: 'query_fix',
      durable: false,
      promptFirstLine: '临时检查',
    })
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('无映射的任务不过滤查询且不触发 resolveSessionId', async () => {
    const localFacts: CronFacts['crons'] = [
      {
        id: 'task-unmapped',
        storyId: 'STORY-1',
        cron: '15 * * * *',
        enabled: true,
        workspacePath: 'work-one/repo-a',
      },
    ]
    const list = vi
      .fn()
      .mockResolvedValue([{ id: 'task-unmapped', cron: '15 * * * *', enabled: true }])
    const client = stubClient({ list, listSessionIds: vi.fn().mockResolvedValue(['owner-a']) })
    const { service } = buildService({
      client,
      facts: { crons: localFacts },
      mappings: mappingStore(),
    })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(list).toHaveBeenCalledWith(runningService.port, {})
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('映射的 owner 不在会话列表时该任务查询失败且结果不兜底主会话', async () => {
    const list = vi
      .fn()
      .mockImplementation(async (_port: number, query: { sessionId?: string }) =>
        query.sessionId === 'owner-b'
          ? [{ id: 'task-2', cron: '45 * * * *', enabled: false }]
          : [{ id: 'task-1', cron: '15 * * * *', enabled: true }],
      )
    const client = stubClient({
      list,
      listSessionIds: vi.fn().mockResolvedValue(['owner-a']),
    })
    const { service } = buildService({
      client,
      facts: { crons: multiTaskCrons },
      mappings: mappingStore(),
    })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalledWith(runningService.port, { sessionId: 'owner-b' })
    const missing = result.tasks.find((cron) => cron.id === 'task-2')
    expect(missing).toMatchObject({ ownerState: 'owner_missing' })
    const present = result.tasks.find((cron) => cron.id === 'task-1')
    expect(present?.ownerState).toBeUndefined()
  })

  it('映射缺失的任务不带会话过滤查询且不重建任何会话', async () => {
    const list = vi.fn().mockResolvedValue([{ id: 'task-1', cron: '15 * * * *', enabled: true }])
    const client = stubClient({ list })
    const { service } = buildService({
      client,
      facts: { crons: multiTaskCrons },
      mappings: {
        ...mappingStore(),
        list: vi.fn().mockResolvedValue([]),
        find: vi.fn().mockResolvedValue(undefined),
      },
    })
    const result = await service.listTasks('STORY-1')
    expect(result.source).toBe('api')
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.listSessionIds).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledWith(runningService.port, {})
  })
})

describe('CronService.createTask', () => {
  it('通过 ACP 新建专属会话并保存映射（忽略调用方传入的 owner）', async () => {
    const onSessionMutated = vi.fn()
    const { service, client, mappings, api } = buildService({ onSessionMutated })
    const result = await service.createTask({
      storyId: 'STORY-1',
      cron: '15,45 * * * *',
      prompt: '检查缺陷',
      mode: 'query_only',
      ownerSessionId: 'session-a',
    })
    expect(result).toMatchObject({ taskId: 'task-new', ownerSessionId: 'owner-session-new' })
    expect(result.warnings.join('')).toContain('已忽略')
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(api.request).toHaveBeenCalledWith(runningService.port, '/api/v1/acp/connect', 'POST', {})
    expect(client.create).toHaveBeenCalledWith(
      runningService.port,
      expect.objectContaining({ cron: '15,45 * * * *', ownerSessionId: 'owner-session-new' }),
    )
    expect(mappings.save).toHaveBeenCalledWith({
      taskId: 'task-new',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-session-new',
      mode: 'query_only',
      ownerOrigin: 'console',
    })
    // 新建专属会话后失效会话列表缓存，实例页才能看到 cron 会话
    expect(onSessionMutated).toHaveBeenCalledWith({
      storyId: 'STORY-1',
      sessionId: 'owner-session-new',
      created: true,
    })
    // 发过初始化 prompt，CodeBuddy 才会把该会话列入 /api/v1/sessions
    expect(api.request).toHaveBeenCalledWith(
      runningService.port,
      '/api/v1/acp',
      'POST',
      expect.objectContaining({
        method: 'session/prompt',
        params: expect.objectContaining({
          sessionId: 'owner-session-new',
          prompt: [{ type: 'text', text: CRON_OWNER_PRIME_PROMPT }],
        }),
      }),
      expect.anything(),
    )
  })

  it('未指定 durable/expiryDays 时按规格默认持久化 30 天', async () => {
    const { service, client } = buildService()
    await service.createTask({
      storyId: 'STORY-1',
      cron: '15,45 * * * *',
      prompt: '检查缺陷',
      mode: 'query_only',
    })
    expect(client.create).toHaveBeenCalledWith(
      runningService.port,
      expect.objectContaining({ durable: true, expiryDays: 30 }),
    )
  })

  it('显式 durable=false 与永不过期时保留调用方意图', async () => {
    const { service, client } = buildService()
    await service.createTask({
      storyId: 'STORY-1',
      cron: '15,45 * * * *',
      prompt: '检查缺陷',
      mode: 'query_only',
      durable: false,
      expiryDays: null,
    })
    expect(client.create).toHaveBeenCalledWith(
      runningService.port,
      expect.objectContaining({ durable: false, expiryDays: null }),
    )
  })

  it('未指定 mode 时按 query_only 落映射并给出告警', async () => {
    const { service, mappings } = buildService()
    const result = await service.createTask({
      storyId: 'STORY-1',
      cron: '15,45 * * * *',
      prompt: '检查缺陷',
    })
    expect(result.warnings[0]).toContain('query_only')
    expect(mappings.save).toHaveBeenCalledWith({
      taskId: 'task-new',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-session-new',
      mode: 'query_only',
      ownerOrigin: 'console',
    })
  })

  it('上游未返回任务 ID 时给出告警', async () => {
    const client = stubClient({ create: vi.fn().mockResolvedValue({}) })
    const onSessionMutated = vi.fn()
    const { service } = buildService({ client, onSessionMutated })
    const result = await service.createTask({
      storyId: 'STORY-1',
      cron: '15,45 * * * *',
      prompt: '检查缺陷',
      mode: 'query_only',
    })
    expect(result.taskId).toBeNull()
    expect(result.warnings[0]).toContain('上游未返回任务 ID')
    // 回滚删除了专属会话，不应通知缓存"新建"
    expect(onSessionMutated).not.toHaveBeenCalledWith(expect.objectContaining({ created: true }))
  })

  it('Story 未登记服务时抛出 STORY_SERVICE_NOT_STARTED', async () => {
    const { service, client } = buildService({ supervisor: stubSupervisor(false) })
    await expect(
      service.createTask({ storyId: 'STORY-1', cron: '15,45 * * * *', prompt: 'p' }),
    ).rejects.toMatchObject({ code: 'STORY_SERVICE_NOT_STARTED' })
    expect(client.create).not.toHaveBeenCalled()
  })
})

describe('CronService.updateTask', () => {
  it('启停透传 enabled 与现有 owner', async () => {
    const { service, client } = buildService()
    await service.updateTask('task-1', { enabled: false })
    expect(client.update).toHaveBeenCalledWith(runningService.port, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
  })

  it('快照可见而事实层缺失时仍能定位（不 404）', async () => {
    const emptyFacts: Partial<CronFacts> = { crons: [] }
    const snapshot: Snapshot = {
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [],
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
          cron: '15 * * * *',
          enabled: true,
          workspacePath: 'work-one/repo-a',
          ownerSessionId: 'session-a',
        },
      ],
    }
    const { service, client } = buildService({
      facts: emptyFacts,
      snapshotProvider: vi.fn().mockResolvedValue(snapshot),
    })
    await service.updateTask('task-1', { enabled: false })
    expect(client.update).toHaveBeenCalledWith(runningService.port, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
  })

  it('快照兜底任务缺省 storyId 时读取映射补齐', async () => {
    const emptyFacts: Partial<CronFacts> = { crons: [] }
    const snapshot: Snapshot = {
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [],
      bugs: [],
      harnessBugs: [],
      openQuestions: [],
      harnessActive: [],
      inbox: [],
      crons: [{ id: 'task-1', cron: '15 * * * *', enabled: true, ownerSessionId: 'session-a' }],
    }
    const mapping: CronTaskMapping = {
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
    }
    const { service, client } = buildService({
      facts: emptyFacts,
      snapshotProvider: vi.fn().mockResolvedValue(snapshot),
      mappings: { find: vi.fn().mockResolvedValue(mapping) },
    })
    await service.updateTask('task-1', { enabled: true })
    expect(client.update).toHaveBeenCalledWith(runningService.port, 'task-1', {
      enabled: true,
      ownerSessionId: 'session-a',
    })
  })

  it('事实层缺失时可按本地映射即时查询实例任务并定位（临时任务）', async () => {
    const mapping: CronTaskMapping = {
      taskId: 'task-memory',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-memory',
      mode: 'query_fix',
    }
    const list = vi.fn().mockResolvedValue([
      { id: 'task-memory', cron: '7 */4 * * *', enabled: true, durable: false },
      { id: 'task-other', cron: '5 * * * *', enabled: true },
    ])
    const client = stubClient({
      list,
      listSessionIds: vi.fn().mockResolvedValue(['owner-memory']),
    })
    const { service } = buildService({
      client,
      facts: { crons: [] },
      mappings: { find: vi.fn().mockResolvedValue(mapping) },
    })
    await service.updateTask('task-memory', { enabled: false })
    expect(client.resolveSessionId).not.toHaveBeenCalled()
    expect(client.listSessionIds).toHaveBeenCalledWith(runningService.port, runningService.cwd)
    expect(list).toHaveBeenCalledWith(runningService.port, { sessionId: 'owner-memory' })
    expect(client.update).toHaveBeenCalledWith(runningService.port, 'task-memory', {
      enabled: false,
      ownerSessionId: 'owner-memory',
    })
  })

  it('事实层与快照均无任务时抛 404', async () => {
    const { service } = buildService({
      facts: { crons: [] },
      snapshotProvider: vi.fn().mockRejectedValue(new Error('snapshot down')),
      logSnapshotError: vi.fn(),
    })
    await expect(service.updateTask('missing', { enabled: true })).rejects.toMatchObject({
      code: 'CRON_TASK_NOT_FOUND',
      status: 404,
    })
  })

  it('更新缺失完整映射时抛 CRON_MAPPING_INCOMPLETE', async () => {
    const { service, mappings } = buildService({
      mappings: { find: vi.fn().mockResolvedValue(undefined) },
    })
    await expect(
      service.updateTask('task-1', { ownerSessionId: 'session-a' }),
    ).rejects.toMatchObject({ code: 'CRON_MAPPING_INCOMPLETE' })
    expect(mappings.save).not.toHaveBeenCalled()
  })

  it('更新同时提供 owner 与 mode 时补建映射', async () => {
    const { service, mappings } = buildService()
    await service.updateTask('task-1', { ownerSessionId: 'session-a', mode: 'query_only' })
    expect(mappings.save).toHaveBeenCalledWith({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      mode: 'query_only',
      pausedByServiceStop: false,
    })
  })
})

describe('CronService.deleteTask / renewTask', () => {
  it('删除任务调用上游并移除映射', async () => {
    const { service, client, mappings } = buildService()
    await service.deleteTask('task-1')
    expect(client.remove).toHaveBeenCalledWith(runningService.port, 'task-1', 'session-a')
    expect(mappings.remove).toHaveBeenCalledWith('task-1')
  })

  it('续期返回上游结果，缺省时返回 renewed', async () => {
    const { service, client } = buildService()
    await expect(service.renewTask('task-1')).resolves.toEqual({
      id: 'task-1',
      expiresAt: '2026-02-01T00:00:00.000Z',
    })
    ;(client.renew as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    await expect(service.renewTask('task-1')).resolves.toEqual({ renewed: true })
  })
})

describe('CronService.listExecutions / deleteExecutions', () => {
  it('查询执行记录按任务 ID 透传过滤参数，只带映射 owner 且不调用兜底解析', async () => {
    const { service, executions, client } = buildService()
    await service.listExecutions('task-1', {
      status: 'failed',
      limit: 10,
      sessionId: 'caller-forged',
    })
    expect(executions.read).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        port: runningService.port,
        query: expect.objectContaining({ status: 'failed', limit: 10, sessionId: 'session-a' }),
      }),
    )
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('执行记录查询不带调用方传入的 sessionId，串号查询不会跨到其它任务', async () => {
    const { service, executions } = buildService({
      client: stubClient({ listSessionIds: vi.fn().mockResolvedValue(['owner-a', 'owner-b']) }),
      mappings: {
        find: vi.fn(async (taskId: string) =>
          taskId === 'task-1'
            ? {
                taskId: 'task-1',
                storyId: 'STORY-1',
                ownerSessionId: 'owner-a',
                mode: 'query_only',
              }
            : {
                taskId: 'task-2',
                storyId: 'STORY-1',
                ownerSessionId: 'owner-b',
                mode: 'query_only',
              },
        ),
      },
      facts: {
        crons: [
          {
            id: 'task-1',
            storyId: 'STORY-1',
            cron: '15 * * * *',
            enabled: true,
            workspacePath: 'work-one/repo-a',
            ownerSessionId: 'owner-a',
          },
          {
            id: 'task-2',
            storyId: 'STORY-1',
            cron: '45 * * * *',
            enabled: true,
            workspacePath: 'work-one/repo-a',
            ownerSessionId: 'owner-b',
          },
        ],
      },
    })
    await service.listExecutions('task-1', { sessionId: 'owner-b' })
    const first = executions.read.mock.calls.at(-1)?.[0] as {
      taskId: string
      query: { sessionId?: string }
    }
    expect(first.taskId).toBe('task-1')
    expect(first.query.sessionId).toBe('owner-a')
    await service.listExecutions('task-2', {})
    const second = executions.read.mock.calls.at(-1)?.[0] as {
      taskId: string
      query: { sessionId?: string }
    }
    expect(second.taskId).toBe('task-2')
    expect(second.query.sessionId).toBe('owner-b')
  })

  it('执行记录查询任务没有映射且无存量归属时补建专属会话并按新 owner 查询，不启用兜底解析', async () => {
    const { service, client, executions } = buildService({
      facts: {
        crons: [
          {
            id: 'task-1',
            storyId: 'STORY-1',
            storyTitle: 'Requirement',
            cron: '15 * * * *',
            enabled: true,
            workspacePath: 'work-one/repo-a',
          },
        ],
      },
      mappings: { find: vi.fn().mockResolvedValue(undefined) },
    })
    await service.listExecutions('task-1', { status: 'failed' })
    const readCall = executions.read.mock.calls.at(-1)?.[0] as {
      query: { sessionId?: string }
    }
    expect(readCall.query.sessionId).toBe('owner-session-new')
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('批量删除执行记录只带映射 owner，忽略调用方传入的 sessionId 且不启用兜底解析', async () => {
    const client = stubClient({ deleteExecutions: vi.fn().mockResolvedValue(undefined) })
    const { service } = buildService({ client })
    await expect(service.deleteExecutions('task-1', ['exec-1'], 'caller-forged')).resolves.toEqual({
      deleted: ['exec-1'],
    })
    expect(client.deleteExecutions).toHaveBeenCalledWith(
      runningService.port,
      'task-1',
      ['exec-1'],
      'session-a',
    )
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })

  it('批量删除执行记录在任务无映射且无存量归属时补建专属会话后用新 owner 删除，不启用兜底解析', async () => {
    const client = stubClient({ deleteExecutions: vi.fn().mockResolvedValue({ deleted: [] }) })
    const { service } = buildService({
      client,
      facts: {
        crons: [
          {
            id: 'task-1',
            storyId: 'STORY-1',
            storyTitle: 'Requirement',
            cron: '15 * * * *',
            enabled: true,
            workspacePath: 'work-one/repo-a',
          },
        ],
      },
      mappings: { find: vi.fn().mockResolvedValue(undefined) },
    })
    await expect(service.deleteExecutions('task-1', ['exec-1'])).resolves.toMatchObject({
      deleted: [],
      rebuilt: true,
      ownerSessionId: 'owner-session-new',
    })
    expect(client.deleteExecutions).toHaveBeenCalledWith(
      runningService.port,
      'task-1',
      ['exec-1'],
      'owner-session-new',
    )
    expect(client.resolveSessionId).not.toHaveBeenCalled()
  })
})

describe('CronService.dispatchTask / saveMapping', () => {
  it('派发通过 ACP 直发专属会话（不创建 Job），返回 202 回执字段与 dispatchId', async () => {
    const request = vi.fn(
      async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
        if (path === '/api/v1/acp/connect' && method === 'POST') {
          return { connectionId: 'conn-1', sessionToken: 'token-1' }
        }
        if (path === '/api/v1/acp' && method === 'POST') {
          const record = body as Record<string, unknown>
          return {
            jsonrpc: '2.0',
            id: record.id,
            result: record.method === 'session/new' ? { sessionId: 'unused' } : {},
          }
        }
        if (path === '/api/v1/sessions/live' && method === 'GET') {
          return { data: { sessionId: 'session-a', writerOccupied: false } }
        }
        if (method === 'DELETE') return undefined
        return {}
      },
    )
    const { service } = buildService({ api: { request } as unknown as CodeBuddyApi })
    const result = await service.dispatchTask('task-1')
    expect(result).toMatchObject({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'session-a',
      dispatchId: expect.any(String),
    })
    expect(result).not.toHaveProperty('jobId')
    expect(result).not.toHaveProperty('sessionId')
    // 不调用任何 Job 创建接口；后台 ACP 直发 resume + prompt
    expect(request.mock.calls.some((call) => call[1] === '/api/v1/jobs')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const acpCalls = request.mock.calls
      .filter((call) => call[1] === '/api/v1/acp' && call[2] === 'POST')
      .map((call) => (call[3] as Record<string, unknown>).method)
    expect(acpCalls).toEqual(
      expect.arrayContaining(['initialize', 'session/resume', 'session/prompt']),
    )
    const promptCall = request.mock.calls.find(
      (call) =>
        call[1] === '/api/v1/acp' &&
        call[2] === 'POST' &&
        (call[3] as Record<string, unknown>).method === 'session/prompt',
    )
    expect((promptCall?.[3] as Record<string, unknown>)?.params).toMatchObject({
      sessionId: 'session-a',
      prompt: [{ type: 'text', text: '/start fixbugs STORY-1' }],
    })
  })

  it('派发时专属会话 writer 被占用返回 CRON_OWNER_BUSY，不取消/不提交 prompt', async () => {
    const request = vi.fn(async (_port: number, path: string, method: string) => {
      if (path === '/api/v1/sessions/live' && method === 'GET') {
        return { data: { sessionId: 'session-a', writerOccupied: true } }
      }
      return {}
    })
    const { service } = buildService({ api: { request } as unknown as CodeBuddyApi })
    await expect(service.dispatchTask('task-1')).rejects.toMatchObject({
      code: 'CRON_OWNER_BUSY',
      status: 409,
    })
    expect(request.mock.calls.some((call) => call[1] === '/api/v1/acp')).toBe(false)
  })

  it('保存映射前校验 owner 属于该工作区', async () => {
    const client = stubClient({ listSessionIds: vi.fn().mockResolvedValue(['session-b']) })
    const { service } = buildService({ client })
    await expect(
      service.saveMapping('task-1', {
        storyId: 'STORY-1',
        ownerSessionId: 'session-x',
        mode: 'query_fix',
      }),
    ).rejects.toMatchObject({ code: 'CRON_OWNER_INVALID' })
    expect(client.listSessionIds).toHaveBeenCalled()
  })

  it('verify=false 时跳过校验并保存映射', async () => {
    const { service, client, mappings } = buildService({
      mappings: { find: vi.fn().mockResolvedValue({ pausedByServiceStop: true }) },
    })
    const saved = await service.saveMapping('task-1', {
      storyId: 'STORY-1',
      ownerSessionId: 'session-b',
      mode: 'query_only',
      verify: false,
    })
    expect(client.listSessionIds).not.toHaveBeenCalled()
    expect(saved).toMatchObject({ pausedByServiceStop: true, ownerSessionId: 'session-b' })
    expect(mappings.save).toHaveBeenCalled()
  })

  it('任务归属的 Story 与请求不一致时抛 404', async () => {
    const { service } = buildService()
    await expect(
      service.saveMapping('task-1', {
        storyId: 'STORY-2',
        ownerSessionId: 'session-a',
        mode: 'query_only',
      }),
    ).rejects.toMatchObject({ code: 'CRON_TASK_NOT_FOUND', status: 404 })
  })
})

describe('CronError', () => {
  it('默认状态码为 409', () => {
    const error = new CronError('CODE', 'msg')
    expect(error.status).toBe(409)
    expect(error.name).toBe('CronError')
    expect(error).toBeInstanceOf(Error)
  })
})

describe('CronService 共享 AcpConnectionOwner 与在途互斥守卫', () => {
  it('注入 connectionOwner 后 createTask 与 dispatchTask 复用单一共享连接且不自行 DELETE /acp', async () => {
    const calls: Array<{ path: string; method: string; rpcMethod?: string }> = []
    const api = {
      request: vi.fn(async (_port: number, path: string, method: string, body?: unknown) => {
        const rpcMethod =
          path === '/api/v1/acp' && method === 'POST' && typeof body === 'object' && body !== null
            ? String((body as { method?: unknown }).method ?? '')
            : undefined
        calls.push({ path, method, ...(rpcMethod ? { rpcMethod } : {}) })
        if (path === '/api/v1/acp/connect' && method === 'POST') {
          return { connectionId: 'shared-conn-1' }
        }
        if (path === '/api/v1/acp' && method === 'POST') {
          const record = body as { id: unknown; method: string }
          return {
            jsonrpc: '2.0',
            id: record.id,
            result:
              record.method === 'session/new'
                ? { sessionId: 'owner-shared-1' }
                : { stopReason: 'end_turn' },
          }
        }
        if (path === '/api/v1/sessions/live' && method === 'GET') {
          return { data: { sessionId: 'session-a', writerOccupied: false } }
        }
        return {}
      }),
    } as unknown as CodeBuddyApi
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue(runningService),
      api,
      idleReleaseMs: 0,
    })
    const savedMappings = new Map<
      string,
      { taskId: string; storyId: string; ownerSessionId: string; mode: 'query_only' }
    >()
    const { service } = buildService({
      api,
      connectionOwner,
      isStoryAcpBusy: () => false,
      client: stubClient({
        listSessionIds: vi.fn().mockResolvedValue(['owner-shared-1']),
      }),
      facts: {
        crons: [
          {
            id: 'task-new',
            storyId: 'STORY-1',
            storyTitle: 'Requirement',
            cron: '15 * * * *',
            enabled: true,
            workspacePath: 'work-one/repo-a',
            ownerSessionId: 'owner-shared-1',
          },
        ],
      },
      mappings: {
        save: vi.fn(async (record) => {
          savedMappings.set(record.taskId, record)
        }),
        find: vi.fn(async (taskId: string) => savedMappings.get(taskId)),
      },
    })

    const created = await service.createTask({
      storyId: 'STORY-1',
      cron: '15 * * * *',
      prompt: '检查缺陷',
      mode: 'query_only',
    })
    expect(created.taskId).toBe('task-new')
    expect(created.ownerSessionId).toBe('owner-shared-1')
    expect(created.warnings).toEqual([])

    await service.dispatchTask('task-new', '触发巡检')
    await vi.waitFor(() => {
      expect(calls.filter((c) => c.rpcMethod === 'session/prompt')).toHaveLength(2)
    })

    expect(calls.filter((c) => c.path === '/api/v1/acp/connect')).toHaveLength(1)
    expect(calls.filter((c) => c.rpcMethod === 'initialize')).toHaveLength(1)
    expect(calls.filter((c) => c.path === '/api/v1/acp' && c.method === 'DELETE')).toHaveLength(0)
    connectionOwner.releaseAll()
  })

  it('isStoryAcpBusy 为 true 时 dispatchTask 同步抛出 409 CRON_OWNER_BUSY，createTask 同样立即让路', async () => {
    const request = vi.fn()
    const api = { request } as unknown as CodeBuddyApi
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue(runningService),
      api,
      idleReleaseMs: 0,
    })
    const { service, client } = buildService({
      api,
      connectionOwner,
      isStoryAcpBusy: (storyId) => storyId === 'STORY-1',
    })

    await expect(service.dispatchTask('task-1')).rejects.toMatchObject({
      code: 'CRON_OWNER_BUSY',
      status: 409,
    })
    await expect(
      service.createTask({
        storyId: 'STORY-1',
        cron: '15 * * * *',
        prompt: '检查缺陷',
        mode: 'query_only',
      }),
    ).rejects.toMatchObject({
      code: 'CRON_OWNER_BUSY',
      status: 409,
    })
    expect(request).not.toHaveBeenCalled()
    expect(client.create).not.toHaveBeenCalled()
  })
})
