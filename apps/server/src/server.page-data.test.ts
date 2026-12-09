import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@devtask/shared'
import { buildServer } from './server.js'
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
  jobs: [{ id: 'J1', name: '实例一', cwd: '/ws', state: 'running' }],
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
 * 构造一个注入了快照 provider 的服务端，用于验证页面接口复用聚合链路。
 * @returns 服务端实例与 provider mock
 */
function buildPageServer() {
  const provider = vi.fn(async (_force?: boolean) => fullSnapshot)
  server = buildServer({
    token,
    logger: false,
    snapshotProvider: provider,
    workspaceInitializer: new WorkspaceInitializer({ dataDirectory }),
    storyServiceSupervisor: new StoryServiceSupervisor({ dataDirectory }),
  })
  return provider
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
      ['inbox', 'requirements', 'snapshotAt', 'workspacePipelines'].sort(),
    )
    expect(response.json().inbox).toEqual(fullSnapshot.inbox)
    expect(provider).toHaveBeenCalledTimes(1)
  })

  it('instances endpoint returns only jobs and snapshotAt', async () => {
    buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/instances',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      jobs: fullSnapshot.jobs,
      snapshotAt: fullSnapshot.snapshotAt,
    })
  })

  it('crons endpoint returns only crons, workspacePipelines and snapshotAt', async () => {
    buildPageServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/pages/crons',
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(
      ['crons', 'snapshotAt', 'workspacePipelines'].sort(),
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

  it('passes refresh flag to the shared snapshot builder', async () => {
    const provider = buildPageServer()
    await server.inject({
      method: 'GET',
      url: '/api/v1/pages/instances?refresh=1',
      headers,
    })

    expect(provider).toHaveBeenCalledWith(true)
  })

  it('does not expose other page data through the snapshot endpoint regression', async () => {
    const provider = buildPageServer()
    const response = await server.inject({ method: 'GET', url: '/api/v1/snapshot', headers })

    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(Object.keys(fullSnapshot).sort())
    expect(provider).toHaveBeenCalledTimes(1)
  })
})
