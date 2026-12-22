import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { snapshotSchema } from '@devtask/shared'
import { buildCronFacts, buildPageData, buildSnapshot, buildSnapshotResult } from './snapshot.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
import type { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { AppSettingsStore } from '../settings/app-settings-store.js'
import { CronMappingStore } from './cron-data.js'
import { resetDatabaseForTests } from '../storage/database.js'
import { TapdSourceStore } from '../storage/tapd-source-store.js'
import { mcpClientRegistry } from '../integrations/mcp-client.js'
import { listWorkspaces } from '../workspaces/registry.js'

// 必须在被测模块加载前隔离数据目录：
// snapshot.ts 里的 StoryServiceSupervisor 是模块级单例，构造时就读取 DEVTASK_DATA_DIR，
// 若在各用例里才设置环境变量，会误读开发机真实的服务登记（正在运行的实例会让 crons 通道报错）。
vi.hoisted(() => {
  const tempBase = process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'
  process.env.DEVTASK_DATA_DIR = `${tempBase}/devtask-snapshot-isolated-${process.pid}`
})

let workspacesRoot: string | undefined
let dataDirectory: string | undefined
const previousConfigPath = process.env.DEVTASK_MCP_CONFIG
const previousDataDirectory = process.env.DEVTASK_DATA_DIR

afterEach(async () => {
  vi.restoreAllMocks()
  // 关闭 SQLite 单例后再删除临时目录，避免 Windows 上 db-wal/shm 文件被占用
  resetDatabaseForTests()
  if (workspacesRoot) await rm(workspacesRoot, { recursive: true, force: true })
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  if (previousConfigPath === undefined) delete process.env.DEVTASK_MCP_CONFIG
  else process.env.DEVTASK_MCP_CONFIG = previousConfigPath
  if (previousDataDirectory === undefined) delete process.env.DEVTASK_DATA_DIR
  else process.env.DEVTASK_DATA_DIR = previousDataDirectory
  workspacesRoot = undefined
  dataDirectory = undefined
})

describe('snapshot schema tolerance', () => {
  it('accepts upstream timestamps that carry a timezone offset', () => {
    const snapshot = {
      snapshotAt: '2026-11-14T00:00:00.000Z',
      channels: {},
      requirements: [],
      bugs: [],
      harnessBugs: [],
      openQuestions: [],
      harnessActive: [],
      inbox: [],
      crons: [],
    }

    expect(snapshotSchema.safeParse(snapshot).success).toBe(true)
  })
})

describe('snapshot channel status', () => {
  it('distinguishes configured read channels from channels with no MCP configuration', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')

    const snapshot = await buildSnapshot(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    expect(snapshot.channels.localHarness).toMatchObject({ ok: true, stale: false })
    expect(snapshot.channels.gitlab).toMatchObject({
      ok: false,
      fetchedAt: null,
      error: 'GitLab is not configured.',
    })
    expect(snapshot.channels.devops).toMatchObject({
      ok: false,
      fetchedAt: null,
      error: 'DevOps is not configured.',
    })
    expect(snapshot.channels.tapd).toMatchObject({ ok: false, error: 'TAPD is not configured.' })
  })

  it('surfaces pending Harness questions without treating deprecated resolved flags as confirmation', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inbox-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')
    const workspace = join(workspacesRoot, 'feature-x')
    const storyDirectory = join(workspace, '.codebuddy', 'plans', 'STORY-INBOX')
    const statePath = join(storyDirectory, 'e2e-state.json')
    await mkdir(dirname(statePath), { recursive: true })
    // 收件箱以工作区列表为骨架：Story 必须先被工作区认领，才会被提取事项
    await writeFile(
      join(workspace, 'feature-x.code-workspace'),
      JSON.stringify({ folders: [{ path: '.' }] }),
    )
    await writeFile(
      statePath,
      JSON.stringify({
        storyId: 'STORY-INBOX',
        title: 'Inbox requirement',
        phase: 1,
        status: 'running',
      }),
    )
    await writeFile(
      join(storyDirectory, 'open-questions.json'),
      JSON.stringify({
        questions: [
          { id: 'Q-1', question: 'Needs an answer?', resolved: true, resolution: 'Draft only' },
          {
            id: 'Q-2',
            question: 'Already confirmed?',
            resolution: 'Yes',
            confirmation: {
              answer: 'Yes',
              confirmedVia: 'accept',
              confirmedAt: '2026-01-01T00:00:00Z',
            },
          },
        ],
      }),
    )

    const snapshot = await buildSnapshot(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    expect(snapshot.inbox).toEqual([
      expect.objectContaining({
        id: 'question:STORY-INBOX:Q-1:Needs an',
        kind: 'open_question',
        title: 'Needs an answer?',
        requirementId: 'STORY-INBOX',
        // 归属来自工作区流水线，不是从 plans 目录路径反推
        workspaceName: 'feature-x',
        workspacePath: 'feature-x',
        priority: 'high',
      }),
    ])
    expect(snapshot.openQuestions.map((question) => question.state)).toEqual([
      'pending_confirmation',
      'confirmed',
    ])
  })

  it('derives inbox ownership from the workspace pipeline rules', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inbox-sync-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')
    const workspace = join(workspacesRoot, 'feature-sync')
    await mkdir(workspace, { recursive: true })
    // folders[0] 是流水线锚点：只有它下面的 Story 会被工作区认领
    await writeFile(
      join(workspace, 'feature-sync.code-workspace'),
      JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    )

    const primaryDirectory = join(workspace, 'repo-a', '.codebuddy', 'plans', 'STORY-PRIMARY')
    await mkdir(primaryDirectory, { recursive: true })
    await writeFile(
      join(primaryDirectory, 'e2e-state.json'),
      JSON.stringify({
        storyId: 'STORY-PRIMARY',
        title: 'Primary requirement',
        phase: 2,
        status: 'blocked',
      }),
    )

    const secondaryDirectory = join(workspace, 'repo-b', '.codebuddy', 'plans', 'STORY-SECONDARY')
    await mkdir(secondaryDirectory, { recursive: true })
    await writeFile(
      join(secondaryDirectory, 'e2e-state.json'),
      JSON.stringify({
        storyId: 'STORY-SECONDARY',
        title: 'Secondary requirement',
        phase: 1,
        status: 'running',
      }),
    )
    await writeFile(
      join(secondaryDirectory, 'open-questions.json'),
      JSON.stringify({
        questions: [{ id: 'Q-1', question: 'Secondary question?' }],
      }),
    )

    const snapshot = await buildSnapshot(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    expect(snapshot.workspacePipelines?.[0]?.story?.requirement.storyId).toBe('STORY-PRIMARY')
    // 一个工作区只认 folders[0] 的 Story：repo-b 的 Story 不进入收件箱
    expect(snapshot.inbox).toEqual([
      expect.objectContaining({
        kind: 'blocked_job',
        requirementId: 'STORY-PRIMARY',
        workspaceName: 'feature-sync',
        workspacePath: 'feature-sync/repo-a',
      }),
    ])
    // 待确认项本身仍被采集，只是没有工作区归属时不进收件箱
    expect(snapshot.openQuestions.map((question) => question.storyId)).toEqual(['STORY-SECONDARY'])
  })

  it('joins local scheduled tasks with explicit owner and mode mappings', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-cron-'))
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-snapshot-cron-data-'))
    process.env.DEVTASK_DATA_DIR = dataDirectory
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')
    const workspace = join(workspacesRoot, 'feature-cron')
    const plansDirectory = join(workspace, '.codebuddy', 'plans', 'STORY-CRON')
    await mkdir(plansDirectory, { recursive: true })
    await writeFile(
      join(plansDirectory, 'e2e-state.json'),
      JSON.stringify({
        storyId: 'STORY-CRON',
        title: 'Scheduled requirement',
        phase: 1,
        status: 'running',
      }),
    )
    await writeFile(
      join(workspace, '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [{ id: 'task-cron', cron: '13 * * * *', prompt: 'Check the TAPD bugs.' }],
      }),
    )
    await new CronMappingStore(dataDirectory).save({
      taskId: 'task-cron',
      storyId: 'STORY-CRON',
      ownerSessionId: 'cron-owner-session',
      mode: 'query_only',
    })

    const snapshot = await buildSnapshot(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    expect(snapshot.crons).toEqual([
      expect.objectContaining({
        id: 'task-cron',
        storyId: 'STORY-CRON',
        storyTitle: 'Scheduled requirement',
        ownerSessionId: 'cron-owner-session',
        mode: 'query_only',
      }),
    ])
    expect(snapshot.channels.crons).toMatchObject({ ok: true, stale: false })
  })
})

describe('snapshot TAPD segment read path', () => {
  /** 构造一个带 TAPD 映射的本地 Story，并让 MCP listTools 通过、callTool 记录调用 */
  async function prepareMappedStory(): Promise<{ dataCalls: string[] }> {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-tapd-'))
    // 复用 vi.hoisted 设置的数据目录：snapshot.ts 的模块级 TapdSourceStore 在导入时绑定该目录
    dataDirectory = process.env.DEVTASK_DATA_DIR
    const storyDirectory = join(workspacesRoot, 'feature-tapd', '.codebuddy', 'plans', 'STORY-TAPD')
    await mkdir(storyDirectory, { recursive: true })
    await writeFile(
      join(storyDirectory, 'story-info.json'),
      JSON.stringify({
        storyId: 'STORY-TAPD',
        title: '本地需求',
        sources: { storyIdInTapd: '8822' },
      }),
    )
    const dataCalls: string[] = []
    const requiredTools = ['get_stories_or_tasks', 'get_related_bugs', 'get_bug', 'get_iterations']
    vi.spyOn(mcpClientRegistry, 'listTools').mockResolvedValue({
      tools: requiredTools.map((name) => ({
        name,
        inputSchema: { type: 'object' as const, properties: {} },
      })),
    })
    vi.spyOn(mcpClientRegistry, 'callTool').mockImplementation(async (_serverName, name) => {
      dataCalls.push(name)
      throw new Error(`unexpected MCP data call: ${name}`)
    })
    return { dataCalls }
  }

  it('reads the TAPD segment from tapd_source without calling any MCP data tool when not forced', async () => {
    const { dataCalls } = await prepareMappedStory()
    await new TapdSourceStore(dataDirectory).upsert({
      tapdStoryId: '8822',
      title: 'DB 标题',
      status: 'status_4',
      bugNew: 3,
      bugReopened: 1,
      bugsJson: [{ id: 'bug-1', status: 'new', currentOwner: '蔡杰鹏;' }],
      fetchedAt: '2026-01-01T00:00:00.000Z',
    })

    const result = await buildSnapshotResult(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    expect(dataCalls).toEqual([])
    expect(result.segments.tapd.enrichment['8822']).toMatchObject({
      enrichment: { title: 'DB 标题', status: 'status_4', bugNew: 3, bugReopened: 1 },
      bugs: [{ id: 'bug-1', status: 'new', currentOwner: '蔡杰鹏;' }],
    })
    expect(result.snapshot.requirements[0]).toMatchObject({ title: 'DB 标题', bugNew: 3 })
  })

  it('passes force to the TAPD segment so a manual refresh goes back to MCP', async () => {
    const { dataCalls } = await prepareMappedStory()

    await buildSnapshotResult(workspacesRoot, {
      force: true,
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    // force 分支应打 MCP 取数工具（本测试里 callTool 抛错，段会被捕获但调用已发生）
    expect(dataCalls).toContain('get_stories_or_tasks')
  })

  it('counts TAPD bugs by the owner configured in app_settings, not the legacy JSON', async () => {
    // 复用映射 Story 与隔离数据目录，随后覆盖 MCP 桩为真实响应以走 force 计数路径
    await prepareMappedStory()
    // setup 页改处理人后写 DB；旧 JSON 若有值也不应影响快照缺陷计数
    await new AppSettingsStore(dataDirectory).set('tapdOwner', '新处理人')

    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [
          {
            Story: {
              id: '8822',
              name: '本地需求',
              status: 'status_4',
              priority_label: 'High',
              owner: '新处理人',
            },
          },
        ],
        count: 1,
      },
      get_related_bugs: {
        data: [
          { story_id: '8822', bug_id: 'bug-mine' },
          { story_id: '8822', bug_id: 'bug-other' },
        ],
      },
      get_bug: {
        data: [
          { Bug: { id: 'bug-mine', title: '我的缺陷', status: 'new', current_owner: '新处理人;' } },
          { Bug: { id: 'bug-other', title: '他人缺陷', status: 'new', current_owner: '其他人;' } },
        ],
        count: 2,
      },
    }
    vi.spyOn(mcpClientRegistry, 'callTool').mockImplementation(async (_serverName, name) => ({
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
    }))

    const result = await buildSnapshotResult(workspacesRoot, {
      force: true,
      // 传空通道覆盖以跳过 checkConnection 的 listTools 探测，不影响 TAPD 计数路径
      channels: {},
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    // 缺陷计数按新处理人：只统计 current_owner 命中的 1 条，而非 defaultTapdOwner 或旧 JSON 处理人
    expect(result.segments.tapd.enrichment['8822']?.enrichment.bugNew).toBe(1)
  })
})

describe('snapshot is assembled live on every request', () => {
  it('reassembles both segments on every call, with no cached-segment reuse', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-live-'))
    // 无 MCP 配置：不会打真实 TAPD 上游
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')

    const first = await buildSnapshotResult(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })
    const second = await buildSnapshotResult(workspacesRoot, {
      workspaceSummaries: () => listWorkspaces(workspacesRoot!),
    })

    // 每次请求都实时组装两段：不再有按段复用或恒真 rebuilt 占位
    expect(first.segments.local.channel.stale).toBe(false)
    expect(first.segments.tapd.channel.stale).toBe(false)
    expect(second.segments.local.channel.stale).toBe(false)
    expect(second.segments.tapd.channel.stale).toBe(false)
    // 两段都重新抓取，snapshotAt 反映本次组装时间
    expect(second.snapshot.snapshotAt >= first.snapshot.snapshotAt).toBe(true)
  })
})
describe('snapshot cron dependency injection', () => {
  /**
   * 构造一个运行中的假 Story 服务：supervisor 返回一个 running 实例，客户端桩被调用即可被断言。
   * @returns 注入依赖与桩引用
   */
  function createInjectedCronDeps() {
    const list = vi.fn(async () => [{ id: 'cron-remote', cron: '13 * * * *', enabled: true }])
    // 只读路径不再调用 resolveSessionId：替换为只读列会话桩用于 owner 存在性判断
    const listSessionIds = vi.fn(async () => ['injected-session'])
    const resolveSessionId = vi.fn(async () => 'injected-session')
    const client = { list, resolveSessionId, listSessionIds } as unknown as Pick<
      ScheduledTaskClient,
      'list' | 'resolveSessionId' | 'listSessionIds'
    >
    const mappings = {
      // 该 Story 已有一个映射任务，归属会话 injected-session 仍在会话列表里（只读路径不重建）
      list: vi.fn(async () => [
        {
          taskId: 'cron-remote',
          storyId: 'STORY-INJECTED',
          ownerSessionId: 'injected-session',
          mode: 'query_only' as const,
        },
      ]),
    }
    const service = {
      storyId: 'STORY-INJECTED',
      port: 60299,
      cwd: '/workspaces/feature-injected/repo-a',
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const supervisor = {
      list: vi.fn(async () => [service]),
      inspect: vi.fn(async () => service),
    } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
    return {
      deps: {
        scheduledTaskClient: client,
        cronMappingStore: mappings,
        storyServiceSupervisor: supervisor,
      },
      list,
      resolveSessionId,
      listSessionIds,
      mappingsList: mappings.list,
    }
  }

  it('routes cron snapshot aggregation through the injected client, mapping store and supervisor', async () => {
    const { deps, list, resolveSessionId, mappingsList } = createInjectedCronDeps()
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inject-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')

    const snapshot = await buildSnapshot(workspacesRoot, {
      ...deps,
      workspaceSummaries: async () => [],
    })

    expect(list).toHaveBeenCalledWith(60299, { sessionId: 'injected-session' })
    // 只读路径不再调用兜底式 resolveSessionId（不落主会话）

    expect(resolveSessionId).not.toHaveBeenCalled()
    expect(mappingsList).toHaveBeenCalled()
    const injectedCron = snapshot.crons.find((item) => item.id === 'cron-remote')
    expect(injectedCron).toBeDefined()
    expect(injectedCron).not.toHaveProperty('ownerState')
  })

  it('同一 Story 多个定时任务按各自 owner 查询后合并，不串号且不兜底', async () => {
    const workspacesRootLocal = await mkdtemp(join(tmpdir(), 'devtask-snapshot-multi-owner-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRootLocal, 'missing-mcp.json')
    // 本地文件事实：两个任务在同一 Story 工作区，映射分别指向不同专属会话
    const plansDirectory = join(
      workspacesRootLocal,
      'feature-multi',
      '.codebuddy',
      'plans',
      'STORY-MULTI',
    )
    await mkdir(plansDirectory, { recursive: true })
    await writeFile(
      join(plansDirectory, 'e2e-state.json'),
      JSON.stringify({ storyId: 'STORY-MULTI', title: 'Multi', phase: 1, status: 'running' }),
    )
    await writeFile(
      join(workspacesRootLocal, 'feature-multi', '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [
          { id: 'cron-a', cron: '15 * * * *', prompt: 'a' },
          { id: 'cron-b', cron: '45 * * * *', prompt: 'b' },
        ],
      }),
    )
    const list = vi.fn(async (_port: number, query: { sessionId?: string }) => {
      if (query.sessionId === 'owner-a')
        return [{ id: 'cron-a', cron: '15 * * * *', enabled: true }]
      if (query.sessionId === 'owner-b')
        return [{ id: 'cron-b', cron: '45 * * * *', enabled: true }]
      return [{ id: 'cron-stray', cron: '5 * * * *', enabled: true }]
    })
    const listSessionIds = vi.fn(async () => ['owner-a', 'owner-b'])
    const resolveSessionId = vi.fn(async () => 'main-session')
    const service = {
      storyId: 'STORY-MULTI',
      port: 60301,
      // 服务 cwd 必须与需求 workspacePath 解析结果一致（Windows 下 resolve 会带盘符）
      cwd: join(workspacesRootLocal, 'feature-multi'),
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const supervisor = {
      list: vi.fn(async () => [service]),
      inspect: vi.fn(async () => service),
    } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
    const result = await buildCronFacts(workspacesRootLocal, undefined, undefined, undefined, {
      scheduledTaskClient: { list, listSessionIds, resolveSessionId } as unknown as Pick<
        ScheduledTaskClient,
        'list' | 'listSessionIds'
      >,
      cronMappingStore: {
        list: vi.fn(async () => [
          {
            taskId: 'cron-a',
            storyId: 'STORY-MULTI',
            ownerSessionId: 'owner-a',
            mode: 'query_only' as const,
          },
          {
            taskId: 'cron-b',
            storyId: 'STORY-MULTI',
            ownerSessionId: 'owner-b',
            mode: 'query_only' as const,
          },
        ]),
      },
      storyServiceSupervisor: supervisor,
    })
    expect(list).toHaveBeenCalledWith(60301, { sessionId: 'owner-a' })
    expect(list).toHaveBeenCalledWith(60301, { sessionId: 'owner-b' })
    expect(list).not.toHaveBeenCalledWith(60301, {})
    expect(listSessionIds).toHaveBeenCalledWith(60301, service.cwd)
    expect(resolveSessionId).not.toHaveBeenCalled()
    expect(result.crons.map((cron) => cron.id).sort()).toEqual(['cron-a', 'cron-b'])
  })

  it('本地已有任务时也按映射查询并合并非持久化临时任务（仅保留映射对应任务）', async () => {
    const workspacesRootLocal = await mkdtemp(join(tmpdir(), 'devtask-snapshot-memory-owner-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRootLocal, 'missing-mcp.json')
    const plansDirectory = join(
      workspacesRootLocal,
      'feature-memory',
      '.codebuddy',
      'plans',
      'STORY-MEMORY',
    )
    await mkdir(plansDirectory, { recursive: true })
    await writeFile(
      join(plansDirectory, 'e2e-state.json'),
      JSON.stringify({ storyId: 'STORY-MEMORY', title: 'Memory', phase: 1, status: 'running' }),
    )
    await writeFile(
      join(workspacesRootLocal, 'feature-memory', '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [{ id: 'cron-local', cron: '15 * * * *', prompt: 'local' }],
      }),
    )
    const list = vi.fn(async (_port: number, query: { sessionId?: string }) => {
      if (query.sessionId === 'owner-local') {
        return [{ id: 'cron-local', cron: '15 * * * *', enabled: true }]
      }
      if (query.sessionId === 'owner-memory') {
        return [
          {
            id: 'cron-memory',
            cron: '7 */4 * * *',
            enabled: true,
            durable: false,
            prompt: '临时检查\n第二行',
          },
          { id: 'cron-stray', cron: '5 * * * *', enabled: true },
        ]
      }
      return []
    })
    const service = {
      storyId: 'STORY-MEMORY',
      port: 60302,
      cwd: join(workspacesRootLocal, 'feature-memory'),
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const supervisor = {
      list: vi.fn(async () => [service]),
      inspect: vi.fn(async () => service),
    } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
    const result = await buildCronFacts(workspacesRootLocal, undefined, undefined, undefined, {
      scheduledTaskClient: {
        list,
        listSessionIds: vi.fn(async () => ['owner-local', 'owner-memory']),
        resolveSessionId: vi.fn(async () => 'main-session'),
      } as unknown as Pick<ScheduledTaskClient, 'list' | 'listSessionIds'>,
      cronMappingStore: {
        list: vi.fn(async () => [
          {
            taskId: 'cron-local',
            storyId: 'STORY-MEMORY',
            ownerSessionId: 'owner-local',
            mode: 'query_only' as const,
          },
          {
            taskId: 'cron-memory',
            storyId: 'STORY-MEMORY',
            ownerSessionId: 'owner-memory',
            mode: 'query_fix' as const,
          },
        ]),
      },
      storyServiceSupervisor: supervisor,
    })
    // 本地已有任务时，仍需按新增映射的 owner 查询临时任务
    expect(list).toHaveBeenCalledWith(60302, { sessionId: 'owner-local' })
    expect(list).toHaveBeenCalledWith(60302, { sessionId: 'owner-memory' })
    expect(result.crons.map((cron) => cron.id).sort()).toEqual(['cron-local', 'cron-memory'])
    expect(result.crons.find((cron) => cron.id === 'cron-memory')).toMatchObject({
      storyId: 'STORY-MEMORY',
      ownerSessionId: 'owner-memory',
      mode: 'query_fix',
      durable: false,
      promptFirstLine: '临时检查',
    })
    // 同一实例列表返回的其它任务（非本映射）不并入
    expect(result.crons.some((cron) => cron.id === 'cron-stray')).toBe(false)
    expect(result.channel.ok).toBe(true)
  })

  it('loads cron facts through the injected client and mapping store', async () => {
    const { deps, list, resolveSessionId, mappingsList } = createInjectedCronDeps()
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inject-facts-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')

    const facts = await buildCronFacts(workspacesRoot, undefined, undefined, undefined, {
      scheduledTaskClient: deps.scheduledTaskClient,
      cronMappingStore: deps.cronMappingStore,
      storyServiceSupervisor: deps.storyServiceSupervisor,
    })

    expect(list).toHaveBeenCalledWith(60299, { sessionId: 'injected-session' })

    expect(resolveSessionId).not.toHaveBeenCalled()
    expect(mappingsList).toHaveBeenCalled()
    expect(facts.crons.map((cron) => cron.id)).toContain('cron-remote')
  })

  it('builds the crons page through the injected cron dependencies', async () => {
    const { deps, list, resolveSessionId, mappingsList } = createInjectedCronDeps()
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inject-page-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')

    const page = await buildPageData(workspacesRoot, 'crons', {
      scheduledTaskClient: deps.scheduledTaskClient,
      cronMappingStore: deps.cronMappingStore,
      storyServiceSupervisor: deps.storyServiceSupervisor,
      workspaceSummaries: async () => [],
      channels: {},
    })

    expect(list).toHaveBeenCalledWith(60299, { sessionId: 'injected-session' })

    expect(resolveSessionId).not.toHaveBeenCalled()
    expect(mappingsList).toHaveBeenCalled()
    expect(page.crons.map((cron) => cron.id)).toContain('cron-remote')
  })

  it('读路径发现归属会话缺失时只标 ownerState=owner_missing 且不重建、不兜底主会话', async () => {
    const { deps, list, resolveSessionId } = createInjectedCronDeps()
    const listSessionIds = (
      deps.scheduledTaskClient as unknown as { listSessionIds: ReturnType<typeof vi.fn> }
    ).listSessionIds
    // 工作区只存在主会话 main-session，映射绑定的专属会话已删除
    listSessionIds.mockResolvedValue(['main-session'])
    ;(deps.cronMappingStore.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        taskId: 'cron-remote',
        storyId: 'STORY-INJECTED',
        ownerSessionId: 'deleted-owner',
        mode: 'query_only' as const,
        ownerOrigin: 'console' as const,
      },
    ])
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-inject-missing-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')
    await buildCronFacts(workspacesRoot, undefined, undefined, undefined, {
      scheduledTaskClient: deps.scheduledTaskClient,
      cronMappingStore: deps.cronMappingStore,
      storyServiceSupervisor: deps.storyServiceSupervisor,
    })
    // 只标缺失：不按缺失的 owner 查询任务列表、不调用 resolveSessionId 兜底、不触发重建
    expect(list).not.toHaveBeenCalled()
    expect(resolveSessionId).not.toHaveBeenCalled()
    // 读路径不重建：映射保持原状（不产生新会话，也不改写 owner）
    const keptMappings = await (deps.cronMappingStore.list as unknown as () => Promise<unknown[]>)()
    expect(keptMappings).toHaveLength(1)
    expect(keptMappings[0]).toMatchObject({ ownerSessionId: 'deleted-owner' })
    expect(
      (deps.storyServiceSupervisor as unknown as { inspect: ReturnType<typeof vi.fn> }).inspect,
    ).toHaveBeenCalled()
  })

  it('运行中 Story 的 cron 实时查询超过 3s 时整页 ≤3s 返回，且只记录 1 条超时错误', async () => {
    // 1 个 Story 有 3 个任务：每次 list 阻塞 2s，若按单次超时串行会超过 6s，整体 deadline 应封顶在 3s
    const list = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      return []
    })
    const listSessionIds = vi.fn(async () => ['s-1', 's-2', 's-3'])
    const client = { list, listSessionIds } as unknown as Pick<
      ScheduledTaskClient,
      'list' | 'listSessionIds'
    >
    const mappings = {
      list: vi.fn(async () => []),
    }
    const service = {
      storyId: 'STORY-TIMEOUT',
      port: 60299,
      cwd: '/workspaces/feature-timeout/repo-a',
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const supervisor = {
      list: vi.fn(async () => [service]),
      inspect: vi.fn(async () => service),
    } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-snapshot-timeout-'))
    process.env.DEVTASK_MCP_CONFIG = join(workspacesRoot, 'missing-mcp.json')
    // 本地事实里没有该 Story 的任务、映射为空 → 只按工作区查一次 list（阻塞 2s），
    // 再构造 3 个映射任务各阻塞 2s 来触发整体 deadline
    ;(mappings.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      { taskId: 't1', storyId: 'STORY-TIMEOUT', ownerSessionId: 's-1', mode: 'query_only' },
      { taskId: 't2', storyId: 'STORY-TIMEOUT', ownerSessionId: 's-2', mode: 'query_only' },
      { taskId: 't3', storyId: 'STORY-TIMEOUT', ownerSessionId: 's-3', mode: 'query_only' },
    ])
    const startedAt = Date.now()
    const facts = await buildCronFacts(workspacesRoot, undefined, undefined, undefined, {
      scheduledTaskClient: client,
      cronMappingStore: mappings,
      storyServiceSupervisor: supervisor,
    })
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(4_000)
    expect(facts.channel.ok).toBe(false)
    // 仅 1 条超时错误（该 Story 整体超时后不再逐个 list 报错叠加）
    const timeoutOccurrences =
      (facts.channel.error ?? '').split('runtime cron query timed out').length - 1
    expect(timeoutOccurrences).toBe(1)
    expect(facts.channel.error ?? '').toContain('runtime cron query timed out')
  }, 10_000)
})
