import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { storyContextCardListResponseSchema } from '@devtask/shared'
import { buildServer } from './server.js'
import {
  buildStoryContextCards,
  loadStoryContextCardsByIds,
} from './aggregator/story-context-cards.js'
import { resetDatabaseForTests } from './storage/database.js'
import { StoryStore } from './storage/stories-store.js'
import { TapdSourceStore } from './storage/tapd-source-store.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import type { CodeBuddyApi } from './services/codebuddy-api.js'
import type { ScheduledTaskClient } from './services/scheduled-tasks.js'

const token = 'a'.repeat(64)

describe('GET /api/v1/agent/cards', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    resetDatabaseForTests()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function createSandbox() {
    const root = await mkdtemp(join(tmpdir(), 'devtask-agent-cards-'))
    tempDirs.push(root)
    const dataDirectory = join(root, 'data')
    const workspacesRoot = join(root, 'workspaces')
    return { root, dataDirectory, workspacesRoot }
  }

  it('requires authentication and returns an empty card list on a fresh database', async () => {
    const { dataDirectory, workspacesRoot } = await createSandbox()
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
    })
    try {
      const unauth = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
      })
      expect(unauth.statusCode).toBe(401)

      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      const parsed = storyContextCardListResponseSchema.parse(response.json())
      expect(parsed.cards).toEqual([])
      expect(parsed.snapshotAt).toBeTruthy()
    } finally {
      await server.close()
    }
  })

  it('emits tapd_unbound cards with independent parent, child, and standalone hierarchy', async () => {
    const { dataDirectory, workspacesRoot } = await createSandbox()
    const tapdSource = new TapdSourceStore(dataDirectory)
    const fetchedAt = '2026-12-10T08:00:00.000Z'
    await tapdSource.upsertMany([
      {
        tapdStoryId: '1001',
        title: '直播间连麦弱网重连',
        status: '开发中',
        priority: 'High',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 3,
        bugReopened: 1,
        fetchedAt,
      },
      {
        tapdStoryId: '1002',
        parentTapdStoryId: '1001',
        title: 'RTC 信令退避重试',
        status: '开发中',
        priority: 'High',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 1,
        bugReopened: 0,
        fetchedAt,
      },
      {
        tapdStoryId: '1003',
        parentTapdStoryId: '1001',
        title: '弱网提示条样式适配',
        status: '待测试',
        priority: 'Middle',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 0,
        bugReopened: 0,
        fetchedAt,
      },
      {
        tapdStoryId: '2001',
        parentTapdStoryId: '0',
        title: '优惠券边界提示改造',
        status: '规划中',
        priority: 'Low',
        owner: '蔡杰鹏',
        iterationName: '2026-W51',
        bugNew: 0,
        bugReopened: 0,
        fetchedAt,
      },
    ])

    const server = buildServer({ token, logger: false, dataDirectory, workspacesRoot })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      const parsed = storyContextCardListResponseSchema.parse(response.json())
      expect(parsed.cards).toHaveLength(4)

      const byId = new Map(parsed.cards.map((card) => [card.cardId, card]))

      const parent = byId.get('tapd:1001')
      expect(parent).toMatchObject({
        cardId: 'tapd:1001',
        kind: 'tapd_unbound',
        tapd: {
          tapdStoryId: '1001',
          title: '直播间连麦弱网重连',
          status: '开发中',
          iterationName: '2026-W50',
          owner: '蔡杰鹏',
          priority: 'High',
          bugNew: 3,
          bugReopened: 1,
          hierarchy: 'parent',
          childrenSummary: [
            { tapdStoryId: '1002', title: 'RTC 信令退避重试', status: '开发中' },
            { tapdStoryId: '1003', title: '弱网提示条样式适配', status: '待测试' },
          ],
        },
        crons: [],
        snapshotAt: parsed.snapshotAt,
      })
      expect(parent?.tapd?.parentTapdStoryId).toBeUndefined()
      expect(parent?.workspace).toBeUndefined()
      expect(parent?.story).toBeUndefined()
      expect(parent?.instance).toBeUndefined()

      const child = byId.get('tapd:1002')
      expect(child).toMatchObject({
        cardId: 'tapd:1002',
        kind: 'tapd_unbound',
        tapd: {
          tapdStoryId: '1002',
          title: 'RTC 信令退避重试',
          hierarchy: 'child',
          parentTapdStoryId: '1001',
          bugNew: 1,
          bugReopened: 0,
        },
        crons: [],
      })
      expect(child?.tapd?.childrenSummary).toBeUndefined()

      const standalone = byId.get('tapd:2001')
      expect(standalone?.tapd?.hierarchy).toBe('standalone')
      expect(standalone?.tapd?.parentTapdStoryId).toBeUndefined()
      expect(standalone?.tapd?.childrenSummary).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it('emits bound_no_story and workspace_only cards with localPath, repos, missingProjects, and local story cardId', async () => {
    const { dataDirectory, workspacesRoot } = await createSandbox()
    const tapdSource = new TapdSourceStore(dataDirectory)
    const bindings = new WorkspaceBindingStore(dataDirectory)
    const fetchedAt = '2026-12-10T08:00:00.000Z'

    await tapdSource.upsert({
      tapdStoryId: '3001',
      title: '后台导出 CSV 流式下载',
      status: '测试中',
      priority: 'Middle',
      owner: '蔡杰鹏',
      iterationName: '2026-W50',
      bugNew: 2,
      bugReopened: 0,
      fetchedAt,
    })

    const boundWsPath = join(workspacesRoot, 'ws-3001-csv')
    await bindings.upsertScan({
      name: 'ws-3001-csv',
      path: boundWsPath,
      projectsJson: JSON.stringify([
        {
          name: 'vzan-admin-web',
          path: join(boundWsPath, 'vzan-admin-web'),
          branch: 'fix/3001-csv',
          worktree: true,
        },
        {
          name: 'vzan-order-bff',
          path: join(boundWsPath, 'vzan-order-bff'),
          branch: 'fix/3001-csv',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })
    await bindings.upsert({
      tapdStoryId: '3001',
      workspaceName: 'ws-3001-csv',
    })

    // Unbound pure local workspace without story-info.json -> ws:<workspaceName>
    const localOnlyWsPath = join(workspacesRoot, 'local-perf-hotfix')
    await bindings.upsertScan({
      name: 'local-perf-hotfix',
      path: localOnlyWsPath,
      projectsJson: JSON.stringify([
        {
          name: 'vzan-live-web',
          path: join(localOnlyWsPath, 'vzan-live-web'),
          branch: 'hotfix/memory-leak',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify(['vzan-shared-ui']),
    })

    // Unbound local workspace WITH local story-info.json (no TAPD ID) -> story:<storyId>
    const localStoryWsPath = join(workspacesRoot, 'local-with-story')
    const localStoryProjectPath = join(localStoryWsPath, 'vzan-tool-web')
    await mkdir(join(localStoryProjectPath, '.codebuddy', 'plans', 'local-s1'), {
      recursive: true,
    })
    await writeFile(
      join(localStoryProjectPath, '.codebuddy', 'plans', 'local-s1', 'story-info.json'),
      JSON.stringify({
        storyId: 'local-s1',
        title: '本地实验需求',
        mode: 'run',
        initialPhase: 2,
      }),
      'utf8',
    )
    await bindings.upsertScan({
      name: 'local-with-story',
      path: localStoryWsPath,
      projectsJson: JSON.stringify([
        {
          name: 'vzan-tool-web',
          path: localStoryProjectPath,
          branch: 'feat/local-s1',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })

    const server = buildServer({ token, logger: false, dataDirectory, workspacesRoot })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      const parsed = storyContextCardListResponseSchema.parse(response.json())
      expect(parsed.cards).toHaveLength(3)

      const byId = new Map(parsed.cards.map((card) => [card.cardId, card]))

      const boundNoStory = byId.get('tapd:3001')
      expect(boundNoStory).toMatchObject({
        cardId: 'tapd:3001',
        kind: 'bound_no_story',
        tapd: {
          tapdStoryId: '3001',
          title: '后台导出 CSV 流式下载',
          bugNew: 2,
          bugReopened: 0,
          hierarchy: 'standalone',
        },
        workspace: {
          name: 'ws-3001-csv',
          localPath: boundWsPath,
          repos: [
            { name: 'vzan-admin-web', branch: 'fix/3001-csv' },
            { name: 'vzan-order-bff', branch: 'fix/3001-csv' },
          ],
          missingProjects: [],
        },
        crons: [],
      })
      expect(boundNoStory?.story).toBeUndefined()
      expect(boundNoStory?.instance).toBeUndefined()

      const wsOnly = byId.get('ws:local-perf-hotfix')
      expect(wsOnly).toMatchObject({
        cardId: 'ws:local-perf-hotfix',
        kind: 'workspace_only',
        workspace: {
          name: 'local-perf-hotfix',
          localPath: localOnlyWsPath,
          repos: [{ name: 'vzan-live-web', branch: 'hotfix/memory-leak' }],
          missingProjects: ['vzan-shared-ui'],
        },
        crons: [],
      })
      expect(wsOnly?.tapd).toBeUndefined()
      expect(wsOnly?.story).toBeUndefined()
      expect(wsOnly?.instance).toBeUndefined()

      const localStory = byId.get('story:local-s1')
      expect(localStory).toMatchObject({
        cardId: 'story:local-s1',
        kind: 'workspace_only',
        workspace: {
          name: 'local-with-story',
          localPath: localStoryWsPath,
          repos: [{ name: 'vzan-tool-web', branch: 'feat/local-s1' }],
          missingProjects: [],
        },
        story: {
          storyId: 'local-s1',
          mode: 'run',
          phase: 2,
          harnessActive: false,
        },
        crons: [],
      })
      expect(localStory?.tapd).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it('assembles all 5 dimensions for full_story parent/child cards and reflects live updates without caching', async () => {
    const { dataDirectory, workspacesRoot } = await createSandbox()
    const tapdSource = new TapdSourceStore(dataDirectory)
    const bindings = new WorkspaceBindingStore(dataDirectory)
    const cronMappings = new CronMappingStore(dataDirectory)
    const fetchedAt = '2026-12-10T08:00:00.000Z'

    await tapdSource.upsertMany([
      {
        tapdStoryId: '5001',
        title: '直播间连麦弱网重连优化',
        status: '开发中',
        priority: 'High',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 3,
        bugReopened: 1,
        fetchedAt,
      },
      {
        tapdStoryId: '5002',
        parentTapdStoryId: '5001',
        title: 'RTC 信令断线退避重试',
        status: '开发中',
        priority: 'High',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 1,
        bugReopened: 0,
        fetchedAt,
      },
    ])

    // Parent workspace + story-info.json + e2e-state.json + scheduled_tasks.json
    const parentWsPath = join(workspacesRoot, 'ws-5001')
    const parentProjPath = join(parentWsPath, 'vzan-live-web')
    await mkdir(join(parentProjPath, '.codebuddy', 'plans', 'story-5001'), { recursive: true })
    await writeFile(
      join(parentProjPath, '.codebuddy', 'plans', 'story-5001', 'story-info.json'),
      JSON.stringify({
        storyId: 'story-5001',
        title: '直播间连麦弱网重连优化',
        mode: 'fixbugs',
        initialPhase: 1,
        sources: { storyIdInTapd: '5001' },
      }),
      'utf8',
    )
    await writeFile(
      join(parentProjPath, '.codebuddy', 'plans', 'story-5001', 'e2e-state.json'),
      JSON.stringify({ storyId: 'story-5001', phase: 3, status: 'running' }),
      'utf8',
    )
    await writeFile(
      join(parentProjPath, '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'cron-881',
            cron: '15 */2 * * *',
            prompt: 'TAPD 缺陷巡检修复\n详细步骤...',
            enabled: true,
          },
          {
            id: 'cron-882',
            cron: '45 * * * *',
            prompt: 'CI 构建状态巡查',
            enabled: false,
          },
        ],
      }),
      'utf8',
    )
    await cronMappings.save({
      taskId: 'cron-881',
      storyId: 'story-5001',
      ownerSessionId: 'sess-5001',
      mode: 'query_fix',
    })
    await cronMappings.save({
      taskId: 'cron-882',
      storyId: 'story-5001',
      ownerSessionId: 'sess-5001',
      mode: 'query_only',
    })

    await bindings.upsertScan({
      name: 'ws-5001',
      path: parentWsPath,
      projectsJson: JSON.stringify([
        {
          name: 'vzan-live-web',
          path: parentProjPath,
          branch: 'feat/5001-reconnect',
          worktree: true,
        },
        {
          name: 'vzan-rtc-sdk',
          path: join(parentWsPath, 'vzan-rtc-sdk'),
          branch: 'feat/5001-reconnect',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })
    await bindings.upsert({ tapdStoryId: '5001', workspaceName: 'ws-5001' })

    // Child workspace + story-info.json + .harness-active
    const childWsPath = join(workspacesRoot, 'ws-5002')
    const childProjPath = join(childWsPath, 'vzan-rtc-sdk')
    await mkdir(join(childProjPath, '.codebuddy', 'plans', 'story-5002'), { recursive: true })
    await writeFile(
      join(childProjPath, '.codebuddy', 'plans', 'story-5002', 'story-info.json'),
      JSON.stringify({
        storyId: 'story-5002',
        title: 'RTC 信令断线退避重试',
        mode: 'run',
        initialPhase: 5,
        sources: { storyIdInTapd: '5002' },
      }),
      'utf8',
    )
    await writeFile(
      join(childProjPath, '.codebuddy', 'plans', '.harness-active'),
      JSON.stringify({
        active: true,
        storyId: 'story-5002',
        title: 'RTC 信令断线退避重试',
        mode: 'run',
      }),
      'utf8',
    )
    await bindings.upsertScan({
      name: 'ws-5002',
      path: childWsPath,
      projectsJson: JSON.stringify([
        {
          name: 'vzan-rtc-sdk',
          path: childProjPath,
          branch: 'feat/5002-backoff',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })
    await bindings.upsert({ tapdStoryId: '5002', workspaceName: 'ws-5002' })

    // Register services: story-5001 running (port 60214), story-5002 failed (port 60218)
    let childHealthy = false
    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60214,
      portEnd: 60220,
      launch: async () => 12345,
      isPortAvailable: async () => true,
      isHealthy: async (port) => (port === 60214 ? true : childHealthy),
      wait: async () => {},
    })
    await supervisor.ensureRunning('story-5001', parentProjPath, workspacesRoot)
    childHealthy = true
    await supervisor.ensureRunning('story-5002', childProjPath, workspacesRoot)
    // Simulate child instance becoming unhealthy
    childHealthy = false

    const codeBuddyApi = {
      request: vi.fn(async (port: number) => {
        if (port === 60214) {
          return {
            data: {
              jobs: [
                {
                  id: 'job-1',
                  name: 'fix-1',
                  cwd: parentProjPath,
                  state: 'working',
                  status: 'busy',
                },
                { id: 'job-2', name: 'old-1', cwd: parentProjPath, state: 'done', status: 'idle' },
                {
                  id: 'job-3',
                  name: 'q-1',
                  cwd: parentProjPath,
                  state: 'queued',
                  status: 'waiting',
                },
              ],
            },
          }
        }
        return { data: { jobs: [] } }
      }),
    } as unknown as CodeBuddyApi

    const scheduledTaskClient = {
      resolveSessionId: vi.fn(async () => 'sess-5001'),
      listSessionIds: vi.fn(async () => ['sess-5001']),
      list: vi.fn(async (port: number) => {
        if (port === 60214) {
          return [
            // Realtime status overrides local enabled=false -> enabled=true for cron-882
            { id: 'cron-882', cron: '45 * * * *', enabled: true },
          ]
        }
        return []
      }),
    } as unknown as ScheduledTaskClient

    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      storyServiceSupervisor: supervisor,
      codeBuddyApi,
      scheduledTaskClient,
    })
    try {
      const first = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
        headers: { 'x-devtask-token': token },
      })
      expect(first.statusCode).toBe(200)
      const parsedFirst = storyContextCardListResponseSchema.parse(first.json())
      expect(parsedFirst.cards).toHaveLength(2)

      const byId = new Map(parsedFirst.cards.map((card) => [card.cardId, card]))

      expect(byId.get('tapd:5001')).toMatchObject({
        cardId: 'tapd:5001',
        kind: 'full_story',
        tapd: {
          tapdStoryId: '5001',
          title: '直播间连麦弱网重连优化',
          hierarchy: 'parent',
          bugNew: 3,
          bugReopened: 1,
          childrenSummary: [
            { tapdStoryId: '5002', title: 'RTC 信令断线退避重试', status: '开发中' },
          ],
        },
        workspace: {
          name: 'ws-5001',
          localPath: parentWsPath,
          repos: [
            { name: 'vzan-live-web', branch: 'feat/5001-reconnect' },
            { name: 'vzan-rtc-sdk', branch: 'feat/5001-reconnect' },
          ],
          missingProjects: [],
        },
        story: {
          storyId: 'story-5001',
          mode: 'fixbugs',
          phase: 3,
          harnessActive: false,
        },
        instance: {
          status: 'running',
          port: 60214,
          activeJobs: 2,
        },
        crons: [
          {
            taskId: 'cron-881',
            name: 'TAPD 缺陷巡检修复',
            schedule: '15 */2 * * *',
            enabled: true,
            mode: 'query_fix',
          },
          {
            taskId: 'cron-882',
            name: 'CI 构建状态巡查',
            schedule: '45 * * * *',
            enabled: true,
            mode: 'query_only',
          },
        ],
      })

      expect(byId.get('tapd:5002')).toMatchObject({
        cardId: 'tapd:5002',
        kind: 'full_story',
        tapd: {
          tapdStoryId: '5002',
          hierarchy: 'child',
          parentTapdStoryId: '5001',
        },
        story: {
          storyId: 'story-5002',
          mode: 'run',
          phase: 5,
          harnessActive: true,
        },
        instance: {
          status: 'error',
          port: 60215,
          activeJobs: 0,
        },
        crons: [],
      })

      // Mutate live state (ADR-0006: no derived cache) and verify second request reflects it immediately
      await tapdSource.upsert({
        tapdStoryId: '5001',
        title: '直播间连麦弱网重连优化',
        status: '待发布',
        priority: 'High',
        owner: '蔡杰鹏',
        iterationName: '2026-W50',
        bugNew: 0,
        bugReopened: 0,
        fetchedAt: '2026-12-10T09:00:00.000Z',
      })
      await writeFile(
        join(parentProjPath, '.codebuddy', 'plans', 'story-5001', 'e2e-state.json'),
        JSON.stringify({ storyId: 'story-5001', phase: 6, status: 'done' }),
        'utf8',
      )

      const second = await server.inject({
        method: 'GET',
        url: '/api/v1/agent/cards',
        headers: { 'x-devtask-token': token },
      })
      expect(second.statusCode).toBe(200)
      const parsedSecond = storyContextCardListResponseSchema.parse(second.json())
      const updatedParent = parsedSecond.cards.find((card) => card.cardId === 'tapd:5001')
      expect(updatedParent?.tapd?.status).toBe('待发布')
      expect(updatedParent?.tapd?.bugNew).toBe(0)
      expect(updatedParent?.story?.phase).toBe(6)
    } finally {
      await server.close()
    }
  })

  it('batch-loads fresh snapshots by cardIds preserving order, deduplicating, and omitting unknown IDs', async () => {
    const { dataDirectory, workspacesRoot } = await createSandbox()
    const tapdSource = new TapdSourceStore(dataDirectory)
    const bindings = new WorkspaceBindingStore(dataDirectory)
    const storyStore = new StoryStore(dataDirectory)
    const cronMappings = new CronMappingStore(dataDirectory)
    const fetchedAt = '2026-12-10T08:00:00.000Z'

    await tapdSource.upsert({
      tapdStoryId: '7001',
      title: '批量拉取需求 A',
      status: '开发中',
      bugNew: 1,
      bugReopened: 0,
      fetchedAt,
    })

    const wsLocalPath = join(workspacesRoot, 'local-batch-ws')
    await bindings.upsertScan({
      name: 'local-batch-ws',
      path: wsLocalPath,
      projectsJson: JSON.stringify([
        { name: 'repo-a', path: join(wsLocalPath, 'repo-a'), branch: 'main', worktree: true },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })

    await storyStore.upsert({
      storyId: 'solo-story-1',
      title: '纯本地 Story 索引',
      mode: 'run',
      phase: 2,
    })

    const supervisor = new StoryServiceSupervisor({
      dataDirectory,
      portStart: 60300,
      portEnd: 60310,
      launch: async () => 9999,
      isPortAvailable: async () => true,
      isHealthy: async () => true,
      wait: async () => {},
      killProcessTree: async () => {},
    })
    await mkdir(workspacesRoot, { recursive: true })
    await supervisor.ensureRunning('solo-story-1', workspacesRoot, workspacesRoot)
    await supervisor.stop('solo-story-1')

    const codeBuddyApi = { request: vi.fn(async () => []) } as unknown as CodeBuddyApi
    const scheduledTaskClient = {
      resolveSessionId: vi.fn(async () => undefined),
      listSessionIds: vi.fn(async () => []),
      list: vi.fn(async () => []),
    } as unknown as ScheduledTaskClient

    const deps = {
      workspacesRoot,
      tapdSourceStore: tapdSource,
      workspaceBindingStore: bindings,
      storyStore,
      cronMappingStore: cronMappings,
      storyServiceSupervisor: supervisor,
      codeBuddyApi,
      scheduledTaskClient,
    }

    // Empty input short-circuits
    expect(await loadStoryContextCardsByIds([], deps)).toEqual([])

    const batch = await loadStoryContextCardsByIds(
      ['ws:local-batch-ws', 'tapd:7001', 'missing:999', 'story:solo-story-1', 'tapd:7001'],
      deps,
    )
    expect(batch.map((card) => card.cardId)).toEqual([
      'ws:local-batch-ws',
      'tapd:7001',
      'story:solo-story-1',
    ])
    expect(batch[2]?.instance).toEqual({
      status: 'stopped',
      port: 60300,
      activeJobs: 0,
    })

    // Live refresh verification
    await tapdSource.upsert({
      tapdStoryId: '7001',
      title: '批量拉取需求 A（已更新）',
      status: '已提测',
      bugNew: 0,
      bugReopened: 0,
      fetchedAt: '2026-12-10T09:30:00.000Z',
    })
    const refreshed = await loadStoryContextCardsByIds(['tapd:7001'], deps)
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]?.tapd?.title).toBe('批量拉取需求 A（已更新）')
    expect(refreshed[0]?.tapd?.status).toBe('已提测')
  })
})
describe('story context cards cron dependency injection', () => {
  it('reads cron list through the injected client and mapping store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devtask-agent-cards-inject-'))
    const dataDirectory = join(root, 'data')
    const workspacesRoot = join(root, 'workspaces')
    const workspaceDir = join(workspacesRoot, 'feature-inject')
    const projectDir = join(workspaceDir, 'repo-a')
    await mkdir(join(projectDir, '.codebuddy', 'plans', 'STORY-INJECT'), { recursive: true })
    await writeFile(
      join(projectDir, '.codebuddy', 'plans', 'STORY-INJECT', 'e2e-state.json'),
      JSON.stringify({
        storyId: 'STORY-INJECT',
        title: '注入测试需求',
        phase: 1,
        status: 'running',
      }),
    )
    const tapdSource = new TapdSourceStore(dataDirectory)
    await tapdSource.upsert({
      tapdStoryId: '9001',
      title: '注入测试需求',
      status: '开发中',
      bugNew: 0,
      bugReopened: 0,
      fetchedAt: '2026-12-16T00:00:00.000Z',
    })
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-inject',
      path: workspaceDir,
      projectsJson: JSON.stringify([{ name: 'repo-a', path: projectDir, branch: 'feat/inject' }]),
      missingProjectsJson: JSON.stringify([]),
    })
    await bindings.upsert({ tapdStoryId: '9001', workspaceName: 'feature-inject' })
    const storyStore = new StoryStore(dataDirectory)
    const service = {
      storyId: 'STORY-INJECT',
      port: 60288,
      cwd: projectDir,
      status: 'running',
      updatedAt: '2026-12-16T00:00:00.000Z',
    }
    const supervisor = {
      list: vi.fn(async () => [service]),
      inspect: vi.fn(async () => service),
    } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
    const list = vi.fn(async () => [
      { id: 'cron-injected', cron: '13 * * * *', prompt: '注入的巡检', enabled: true },
    ])
    const resolveSessionId = vi.fn(async () => 'injected-session')
    // 工作区会话列表只读校验：注入的归属会话仍在列表中，走只读路径不重建
    const listSessionIds = vi.fn(async () => ['injected-session'])
    const cronMappingStore = {
      list: vi.fn(async () => [
        {
          taskId: 'cron-injected',
          storyId: 'STORY-INJECT',
          ownerSessionId: 'injected-session',
          mode: 'query_fix' as const,
        },
      ]),
    }
    const codeBuddyApi = { request: vi.fn(async () => ({ data: { jobs: [] } })) }
    try {
      const cards = await buildStoryContextCards({
        workspacesRoot,
        tapdSourceStore: tapdSource,
        workspaceBindingStore: bindings,
        storyStore,
        cronMappingStore,
        storyServiceSupervisor: supervisor,
        codeBuddyApi: codeBuddyApi as unknown as Pick<CodeBuddyApi, 'request'>,

        scheduledTaskClient: { list, resolveSessionId, listSessionIds } as unknown as Pick<
          ScheduledTaskClient,
          'list' | 'resolveSessionId' | 'listSessionIds'
        >,
      })

      expect(list).toHaveBeenCalledWith(60288, expect.anything())
      // 只读路径按映射 owner 查询，不再调用兜底式 resolveSessionId（不落主会话）
      expect(resolveSessionId).not.toHaveBeenCalled()
      expect(listSessionIds).toHaveBeenCalledWith(60288, projectDir)

      expect(cronMappingStore.list).toHaveBeenCalled()
      const card = cards.cards.find((item) => item.tapd?.tapdStoryId === '9001')
      expect(list).toHaveBeenCalledWith(60288, { sessionId: 'injected-session' })
      expect(card?.crons).toEqual([
        expect.objectContaining({ taskId: 'cron-injected', enabled: true, mode: 'query_fix' }),
      ])
    } finally {
      // 先关闭 SQLite 单例再删除临时目录，避免 Windows 上 WAL 文件仍被占用导致 EBUSY
      resetDatabaseForTests()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('读路径上下文卡发现专属会话缺失时只标 ownerState=owner_missing 不重建', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-cards-missing-owner-'))
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-agent-cards-missing-owner-ws-'))
    try {
      const workspaceDir = join(workspacesRoot, 'feature-missing')
      const projectDir = join(workspaceDir, 'repo-a')
      await mkdir(join(projectDir, '.codebuddy', 'plans', 'STORY-MISSING'), { recursive: true })
      await writeFile(
        join(projectDir, '.codebuddy', 'plans', 'STORY-MISSING', 'e2e-state.json'),
        JSON.stringify({
          storyId: 'STORY-MISSING',
          title: '缺失 owner 需求',
          phase: 1,
          status: 'running',
        }),
      )
      const tapdSource = new TapdSourceStore(dataDirectory)
      await tapdSource.upsert({
        tapdStoryId: '9100',
        title: '缺失 owner 需求',
        status: '开发中',
        bugNew: 0,
        bugReopened: 0,
        fetchedAt: '2026-12-16T00:00:00.000Z',
      })
      const bindings = new WorkspaceBindingStore(dataDirectory)
      await bindings.upsertScan({
        name: 'feature-missing',
        path: workspaceDir,
        projectsJson: JSON.stringify([
          { name: 'repo-a', path: projectDir, branch: 'feat/missing' },
        ]),
        missingProjectsJson: JSON.stringify([]),
      })
      await bindings.upsert({ tapdStoryId: '9100', workspaceName: 'feature-missing' })
      const storyStore = new StoryStore(dataDirectory)
      const service = {
        storyId: 'STORY-MISSING',
        port: 60289,
        cwd: projectDir,
        status: 'running',
        updatedAt: '2026-12-16T00:00:00.000Z',
      }
      const supervisor = {
        list: vi.fn(async () => [service]),
        inspect: vi.fn(async () => service),
      } as unknown as Pick<StoryServiceSupervisor, 'list' | 'inspect'>
      // 工作区只有主会话 main-session；映射绑定的专属会话已删除
      const list = vi.fn(async () => [
        { id: 'cron-missing', cron: '13 * * * *', prompt: '缺失 owner 的巡检', enabled: true },
      ])
      const resolveSessionId = vi.fn(async () => 'main-session')
      const listSessionIds = vi.fn(async () => ['main-session'])
      const request = vi.fn(async () => ({ data: { jobs: [] } }))
      const cards = await buildStoryContextCards({
        workspacesRoot,
        tapdSourceStore: tapdSource,
        workspaceBindingStore: bindings,
        storyStore,
        cronMappingStore: {
          list: vi.fn(async () => [
            {
              taskId: 'cron-missing',
              storyId: 'STORY-MISSING',
              ownerSessionId: 'deleted-owner',
              mode: 'query_only' as const,
            },
          ]),
        },
        storyServiceSupervisor: supervisor,
        codeBuddyApi: { request } as unknown as Pick<CodeBuddyApi, 'request'>,
        scheduledTaskClient: { list, resolveSessionId, listSessionIds } as unknown as Pick<
          ScheduledTaskClient,
          'list' | 'resolveSessionId' | 'listSessionIds'
        >,
      })
      // 不兜底主会话：不按主会话查、不调用 resolveSessionId；也不触发 ACP 重建
      expect(resolveSessionId).not.toHaveBeenCalled()
      expect(list).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalledWith(
        60289,
        '/api/v1/acp/connect',
        'POST',
        expect.anything(),
      )
      const card = cards.cards.find((item) => item.tapd?.tapdStoryId === '9100')
      expect(card?.crons).toEqual([
        expect.objectContaining({ taskId: 'cron-missing', ownerState: 'owner_missing' }),
      ])
    } finally {
      resetDatabaseForTests()
      await rm(workspacesRoot, { recursive: true, force: true })
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })
})
