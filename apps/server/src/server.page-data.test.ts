import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelState, Snapshot } from '@devtask/shared'
import { buildServer } from './server.js'
import { buildPageData, type PageKind, type PageSegmentLoaders } from './aggregator/snapshot.js'
import { resetDatabaseForTests } from './storage/database.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { WorkspaceInitializer } from './workspaces/initializer.js'

const token = 'f'.repeat(64)
const headers = { 'x-devtask-token': token }

/** 包含全部字段的快照，供页面级接口挑选字段 */
const fullSnapshot: Snapshot = {
  snapshotAt: '2026-01-01T00:00:00.000Z',
  channels: {
    devops: { fetchedAt: null, ok: true, stale: false },
    tapd: { fetchedAt: null, ok: true, stale: false },
  },
  requirements: [
    { storyId: 'S1', title: '需求一' },
    { storyId: 'S2', title: '需求二' },
  ],
  bugs: [
    { id: 'B1', storyId: 'S1', title: '缺陷一', status: 'new', currentOwner: '蔡杰鹏' },
    { id: 'B2', storyId: 'S2', title: '缺陷二', status: 'new', currentOwner: '蔡杰鹏' },
  ],
  harnessBugs: [{ storyId: 'S1', bugId: 'H1', title: 'Harness 缺陷', status: 'open' }],
  openQuestions: [{ id: 'Q1', storyId: 'S1', question: '问题一', state: 'pending_confirmation' }],
  harnessActive: [{ storyId: 'S1', title: '需求一', workspacePath: '/ws' }],
  inbox: [
    { id: 'I1', kind: 'open_question', title: '事项一', reason: '待确认', priority: 'normal' },
  ],
  crons: [{ id: 'C1', cron: '0 9 * * *' }],
  workspacePipelines: [
    { name: 'ws', path: '/ws', missingProjects: [], storyCandidates: 1, crons: [] },
  ],
}

let dataDirectory: string
let server: ReturnType<typeof buildServer>

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-page-data-'))
})

afterEach(async () => {
  await server?.close()
  resetDatabaseForTests()
  await rm(dataDirectory, { recursive: true, force: true })
})

/**
 * 构造一个注入了页面 provider 与快照 provider 的服务端，用于验证页面接口只返回本页字段。
 * @param pageProvider 可选的页面 provider 替身；缺省返回 fullSnapshot
 * @returns 服务端实例与页面 provider mock
 */
function buildPageServer(
  pageProvider: (page: PageKind, force?: boolean) => Promise<Snapshot> = vi.fn(
    async (_page: PageKind, _force?: boolean) => fullSnapshot,
  ),
  snapshotProvider: (force?: boolean) => Promise<Snapshot> = vi.fn(async () => fullSnapshot),
) {
  server = buildServer({
    token,
    logger: false,
    snapshotProvider,
    pageDataProvider: pageProvider,
    workspaceInitializer: new WorkspaceInitializer({ dataDirectory }),
    storyServiceSupervisor: new StoryServiceSupervisor({ dataDirectory }),
  })
  return pageProvider
}

describe('page data endpoints', () => {
  it('inbox endpoint returns only inbox page fields', async () => {
    const provider = buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/inbox',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(
      ['inbox', 'requirements', 'snapshotAt', 'workspacePipelines', 'openQuestions'].sort(),
    )
    expect(response.json().inbox).toEqual(fullSnapshot.inbox)
    expect(response.json().openQuestions).toEqual(fullSnapshot.openQuestions)
    expect(provider).toHaveBeenCalledTimes(1)
  })

  it('instances endpoint returns workspacePipelines, requirements and snapshotAt', async () => {
    const provider = buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/instances',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(
      ['requirements', 'snapshotAt', 'workspacePipelines'].sort(),
    )
    expect(response.json().workspacePipelines).toEqual(fullSnapshot.workspacePipelines)
    expect(provider).toHaveBeenCalledTimes(1)
  })

  it('crons endpoint returns crons, workspacePipelines, requirements and snapshotAt', async () => {
    buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/crons',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(
      ['crons', 'requirements', 'snapshotAt', 'workspacePipelines'].sort(),
    )
  })

  it('release-gate endpoint returns only harnessActive, devops channel and snapshotAt', async () => {
    buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/release-gate',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      harnessActive: fullSnapshot.harnessActive,
      channels: { devops: fullSnapshot.channels.devops },
      snapshotAt: fullSnapshot.snapshotAt,
    })
  })

  it('story detail endpoint returns only fields of the requested story', async () => {
    buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/stories/S1/detail',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(
      ['bugs', 'harnessBugs', 'openQuestions', 'requirements', 'snapshotAt'].sort(),
    )
    expect(response.json().requirements).toEqual([fullSnapshot.requirements[0]])
    expect(response.json().bugs).toEqual([fullSnapshot.bugs[0]])
    expect(response.json().openQuestions).toEqual([fullSnapshot.openQuestions[0]])
  })

  it('passes refresh flag to the page builder', async () => {
    const provider = buildPageServer()
    await server.inject({
      method: 'GET',
      url: '/api/v1/pages/crons?refresh=1',
      headers,
    })

    expect(provider).toHaveBeenCalledWith('crons', true)
  })

  it('snapshot no longer carries a jobs segment', async () => {
    buildPageServer()
    const response = await server.inject({ method: 'GET', url: '/api/v1/snapshot', headers })

    expect(response.statusCode).toBe(200)
    expect(response.json()).not.toHaveProperty('jobs')
  })

  it('does not expose other page data through the snapshot endpoint regression', async () => {
    const snapshotProvider = vi.fn(async () => fullSnapshot)
    buildPageServer(undefined, snapshotProvider)
    const response = await server.inject({ method: 'GET', url: '/api/v1/snapshot', headers })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(Object.keys(fullSnapshot).sort())
    expect(snapshotProvider).toHaveBeenCalledTimes(1)
  })
})

/**
 * 构造注入了计数段构建函数的页面 provider，断言各页只触发必要段。
 * @param page 页面类型
 * @param requirements 可选的本地需求列表，用于验证页面返回的需求集合
 * @returns 页面数据与各段调用计数
 */
async function buildWithCountedLoaders(
  page: PageKind,
  requirements: Snapshot['requirements'] = [],
) {
  const calls = { local: 0, tapd: 0, runtime: 0, cron: 0, assemble: 0 }
  const channel = { fetchedAt: null, ok: true, stale: false } as ChannelState
  const local = {
    fetchedAt: '2026-01-01T00:00:00.000Z',
    channel,
    requirements,
    harnessBugs: [],
    openQuestions: [
      { id: 'Q1', storyId: 'S1', question: '本地待确认项', state: 'pending_confirmation' as const },
    ],
    harnessActive: [],
    workspaces: [],
    localRootAvailable: true,
  }
  const loaders: PageSegmentLoaders = {
    loadLocalSegment: vi.fn(async () => {
      calls.local++
      return local
    }),
    loadCronSnapshot: vi.fn(async () => {
      calls.cron++
      return { channel, crons: [] }
    }),
    loadTapdSegment: vi.fn(async () => {
      calls.tapd++
      return { fetchedAt: '2026-01-01T00:00:00.000Z', channel, enrichment: {} }
    }),
    loadRuntimeSegment: vi.fn(async () => {
      calls.runtime++
      return { codebuddyChannel: channel, cronsChannel: channel, crons: [] }
    }),
    loadConnectivitySegment: vi.fn(async () => {
      throw new Error('页面级构建不应触发连通性段')
    }),
    assembleSnapshot: vi.fn((params) => {
      calls.assemble++
      return {
        snapshotAt: params.snapshotAt,
        channels: params.channels ?? {},
        requirements: params.local.requirements,
        bugs: [],
        harnessBugs: params.local.harnessBugs,
        openQuestions: params.local.openQuestions,
        harnessActive: params.local.harnessActive,
        inbox: [],
        crons: params.runtime.crons,
        workspacePipelines: [],
      }
    }),
  }
  const snapshot = await buildPageData('/ws', page, { loaders })
  return { snapshot, calls, local }
}

describe('page data only builds required segments', () => {
  it('release-gate page only loads local segment', async () => {
    const { calls } = await buildWithCountedLoaders('release-gate')
    expect(calls).toEqual({ local: 1, tapd: 0, runtime: 0, cron: 0, assemble: 0 })
  })

  it('crons page loads local + cron segment', async () => {
    const { calls } = await buildWithCountedLoaders('crons')
    expect(calls).toEqual({ local: 1, tapd: 0, runtime: 0, cron: 1, assemble: 1 })
  })

  it('crons page returns local requirements even when no cron task exists', async () => {
    const { snapshot } = await buildWithCountedLoaders('crons', [
      { storyId: 'S1', title: '需求一' },
    ])
    expect(snapshot.requirements).toEqual([{ storyId: 'S1', title: '需求一' }])
    expect(snapshot.crons).toEqual([])
  })

  it('inbox page loads local segment only (no runtime segment)', async () => {
    const { snapshot, calls, local } = await buildWithCountedLoaders('inbox')
    expect(calls).toEqual({ local: 1, tapd: 0, runtime: 0, cron: 0, assemble: 1 })
    // 建议稿依赖待确认项；该字段来自 local 段，不需要额外触发 TAPD 段
    expect(snapshot.openQuestions).toEqual(local.openQuestions)
  })

  it('instances page loads local segment only', async () => {
    const { calls } = await buildWithCountedLoaders('instances')
    expect(calls).toEqual({ local: 1, tapd: 0, runtime: 0, cron: 0, assemble: 1 })
  })

  it('detail page loads local + tapd segment', async () => {
    const { calls } = await buildWithCountedLoaders('detail')
    expect(calls).toEqual({ local: 1, tapd: 1, runtime: 0, cron: 0, assemble: 0 })
  })
})
