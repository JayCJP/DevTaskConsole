import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { ApplicationMappingStore } from './integrations/application-mappings.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import { listWorkspaces } from './workspaces/registry.js'
import { WorkspaceInitializer } from './workspaces/initializer.js'
import { resetDatabaseForTests } from './storage/database.js'

const token = 'e'.repeat(64)
const headers = { 'x-devtask-token': token }
/** 与真实 TAPD 一致的 19 位需求 ID */
const firstStoryId = '1138260062001031810'
const secondStoryId = '1138260062001031780'
/** 已发布需求：默认被看板筛选排除 */
const releasedStoryId = '1138260062001031733'
/** 子需求：绑定时应原样记录其自身 ID，不解析为父需求 */
const childStoryId = '1138260062001031896'
const childStoryUrl = `https://www.tapd.cn/38260062/prong/stories/view/${childStoryId}`
const storyUrl = `https://www.tapd.cn/38260062/prong/stories/view/${firstStoryId}`

let workspacesRoot: string
let dataDirectory: string
let server: ReturnType<typeof buildServer>

beforeEach(async () => {
  workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-board-root-'))
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-board-data-'))
  // 构造一个由 *.code-workspace 描述的工作区，项目声明在 folders 中
  await mkdir(join(workspacesRoot, 'feature-x', 'repo-a', '.git'), { recursive: true })
  await writeFile(
    join(workspacesRoot, 'feature-x', 'repo-a', '.git', 'HEAD'),
    'ref: refs/heads/feat/x\n',
    'utf8',
  )
  await writeFile(
    join(workspacesRoot, 'feature-x', 'feature-x.code-workspace'),
    JSON.stringify({ folders: [{ path: 'repo-a' }], settings: {} }),
    'utf8',
  )

  const bindings = new WorkspaceBindingStore(dataDirectory)
  // 工作区常规读走 DB：预置扫描结果，等效于启动时的一次同步
  for (const summary of await listWorkspaces(workspacesRoot)) {
    await bindings.upsertScan({
      name: summary.name,
      path: summary.path,
      ...(summary.workspaceFile ? { workspaceFile: summary.workspaceFile } : {}),
      projectsJson: JSON.stringify(summary.projects),
      missingProjectsJson: JSON.stringify(summary.missingProjects),
      ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
    })
  }

  server = buildServer({
    token,
    logger: false,
    workspacesRoot,
    // 所有本地持久化都指向临时目录，避免与其它测试文件争用真实数据目录
    workspaceBindingStore: bindings,
    workspaceInitializer: new WorkspaceInitializer({ dataDirectory }),
    applicationMappingStore: new ApplicationMappingStore(dataDirectory),
    cronMappingStore: new CronMappingStore(dataDirectory),
    storyServiceSupervisor: new StoryServiceSupervisor({ dataDirectory }),
    tapdAdapter: {
      listOwnedStories: async (owner: string) => ({
        stories: [
          {
            storyId: firstStoryId,
            title: '客服需求 A',
            owner,
            tapdUrl: storyUrl,
            statusLabel: '方案中',
          },
          {
            storyId: secondStoryId,
            title: '客服需求 B',
            owner,
            tapdUrl: `https://www.tapd.cn/38260062/prong/stories/view/${secondStoryId}`,
            statusLabel: '开发中',
          },
          {
            storyId: releasedStoryId,
            title: '已发布的需求',
            owner,
            tapdUrl: `https://www.tapd.cn/38260062/prong/stories/view/${releasedStoryId}`,
            statusLabel: '已发布',
          },
        ],
        urlTemplate: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
      }),
    },
  })
})

afterEach(async () => {
  await server.close()
  resetDatabaseForTests()
  await rm(workspacesRoot, { recursive: true, force: true })
  await rm(dataDirectory, { recursive: true, force: true })
})

describe('board API', () => {
  it('returns TAPD stories with the scanned workspaces', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F',
      headers,
    })

    expect(response.statusCode).toBe(200)
    const board = response.json()
    expect(board.owner).toBe('蔡杰鹏')
    expect(board.includeReleased).toBe(false)
    expect(board.hiddenReleased).toBe(1)
    expect(board.stories.map((story: { storyId: string }) => story.storyId)).toEqual([
      firstStoryId,
      secondStoryId,
    ])
    expect(board.workspaces).toMatchObject([{ name: 'feature-x' }])
  })

  it('includes released stories only when asked', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories?includeReleased=1',
      headers,
    })

    expect(response.statusCode).toBe(200)
    const board = response.json()
    expect(board.includeReleased).toBe(true)
    expect(board.hiddenReleased).toBe(0)
    expect(board.stories.map((story: { storyId: string }) => story.storyId)).toEqual([
      firstStoryId,
      secondStoryId,
      releasedStoryId,
    ])
  })

  it('binds a story to a workspace using a pasted TAPD link', async () => {
    const saved = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: storyUrl, workspaceName: 'feature-x', storyTitle: '客服需求 A' },
    })

    expect(saved.statusCode).toBe(200)
    // 新 workspaces 表不持久化 storyTitle/tapdUrl，这两个 optional 字段允许缺失
    expect(saved.json()).toEqual([
      expect.objectContaining({
        tapdStoryId: firstStoryId,
        workspaceName: 'feature-x',
      }),
    ])

    const board = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories',
      headers,
    })
    expect(board.json().stories[0]).toMatchObject({
      storyId: firstStoryId,
      workspaceName: 'feature-x',
      workspacePath: join(workspacesRoot, 'feature-x'),
    })
  })

  it('stores the child story id as pasted without resolving it to its parent', async () => {
    const saved = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: childStoryUrl, workspaceName: 'feature-x' },
    })

    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toEqual([
      expect.objectContaining({ tapdStoryId: childStoryId, workspaceName: 'feature-x' }),
    ])
  })

  it('invalidates the board cache on binding so a plain refresh sees the new binding', async () => {
    // 先拉取一次建立看板缓存（此时无绑定）
    const before = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories',
      headers,
    })
    expect(before.json().stories[0]).toMatchObject({ storyId: firstStoryId })
    expect(before.json().stories[0].workspaceName).toBeUndefined()

    // 保存绑定；路由应在写盘后让看板缓存失效
    const saved = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: firstStoryId, workspaceName: 'feature-x' },
    })
    expect(saved.statusCode).toBe(200)

    // 普通刷新（不带 refresh=1）也应拿到新绑定，而非旧缓存
    const after = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories',
      headers,
    })
    expect(after.json().stories[0]).toMatchObject({
      storyId: firstStoryId,
      workspaceName: 'feature-x',
      workspacePath: join(workspacesRoot, 'feature-x'),
    })
  })

  it('invalidates the board cache on unbinding so a plain refresh drops the binding', async () => {
    await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: firstStoryId, workspaceName: 'feature-x' },
    })
    // 建立含绑定的缓存
    const before = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories',
      headers,
    })
    expect(before.json().stories[0]).toMatchObject({ workspaceName: 'feature-x' })

    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${firstStoryId}`,
      headers,
    })
    expect(removed.statusCode).toBe(200)

    // 普通刷新不应再从旧缓存里看到已解绑的工作区
    const after = await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories',
      headers,
    })
    expect(after.json().stories[0].workspaceName).toBeUndefined()
  })

  it('rejects unknown workspaces and duplicate workspace bindings', async () => {
    const unknown = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: firstStoryId, workspaceName: 'not-exist' },
    })
    expect(unknown.statusCode).toBe(404)

    await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: firstStoryId, workspaceName: 'feature-x' },
    })
    const conflict = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: secondStoryId, workspaceName: 'feature-x' },
    })
    expect(conflict.statusCode).toBe(409)
  })

  it('removes a binding', async () => {
    await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: firstStoryId, workspaceName: 'feature-x' },
    })

    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${firstStoryId}`,
      headers,
    })

    expect(removed.statusCode).toBe(200)
    expect(removed.json()).toMatchObject({
      bindings: [],
      warnings: [],
    })
  })
})

describe('board API live assembly', () => {
  /** 构建带调用计数的 TAPD 替身 server，覆盖全局 server 以便 afterEach 统一关闭 */
  async function buildCountingServer(tapdImpl: {
    listOwnedStories: (
      owner: string,
      options?: { force?: boolean },
    ) => Promise<{
      stories: Array<{
        storyId: string
        title: string
        owner: string
        tapdUrl: string
        statusLabel?: string
      }>
      urlTemplate: string
    }>
  }): Promise<{ calls: () => number; forces: () => Array<boolean | undefined> }> {
    let count = 0
    const forces: Array<boolean | undefined> = []
    await server.close()
    server = buildServer({
      token,
      logger: false,
      workspacesRoot,
      workspaceBindingStore: new WorkspaceBindingStore(dataDirectory),
      workspaceInitializer: new WorkspaceInitializer({ dataDirectory }),
      applicationMappingStore: new ApplicationMappingStore(dataDirectory),
      cronMappingStore: new CronMappingStore(dataDirectory),
      storyServiceSupervisor: new StoryServiceSupervisor({ dataDirectory }),
      tapdAdapter: {
        listOwnedStories: async (owner, options) => {
          count += 1
          forces.push(options?.force)
          return tapdImpl.listOwnedStories(owner, options)
        },
      },
    })
    return { calls: () => count, forces: () => forces }
  }

  const okTapd = {
    listOwnedStories: async (owner: string) => ({
      stories: [
        { storyId: firstStoryId, title: '需求 A', owner, tapdUrl: storyUrl, statusLabel: '方案中' },
      ],
      urlTemplate: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
    }),
  }

  it('assembles every request live and hits TAPD each time', async () => {
    const { calls } = await buildCountingServer(okTapd)
    const url = '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F'

    const first = await server.inject({ method: 'GET', url, headers })
    expect(first.statusCode).toBe(200)
    const second = await server.inject({ method: 'GET', url, headers })

    // 实时组装：业务数据一致，但抓取时间戳可不同（不再命中缓存）
    expect(second.json().stories).toEqual(first.json().stories)
    expect(second.json().owner).toBe(first.json().owner)
    // 无缓存：两次串行请求各自回源一次
    expect(calls()).toBe(2)
  })

  it('still assembles live when refresh=1', async () => {
    const { calls } = await buildCountingServer(okTapd)
    const url = '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F'

    await server.inject({ method: 'GET', url, headers })
    const forced = await server.inject({ method: 'GET', url: `${url}&refresh=1`, headers })

    expect(forced.statusCode).toBe(200)
    expect(calls()).toBe(2)
  })

  it('passes force to the TAPD adapter only on refresh=1', async () => {
    const { forces } = await buildCountingServer(okTapd)
    const url = '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F'

    await server.inject({ method: 'GET', url, headers })
    await server.inject({ method: 'GET', url: `${url}&refresh=1`, headers })

    expect(forces()).toEqual([false, true])
  })

  it('assembles independently for each owner and includeReleased combination', async () => {
    const { calls } = await buildCountingServer(okTapd)

    await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F',
      headers,
    })
    await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F&includeReleased=1',
      headers,
    })
    await server.inject({
      method: 'GET',
      url: '/api/v1/board/stories?owner=%E5%BC%A0%E4%B8%89',
      headers,
    })

    expect(calls()).toBe(3)
  })

  it('retries a failed TAPD channel on the next request', async () => {
    const { calls } = await buildCountingServer({
      listOwnedStories: async () => {
        throw new Error('TAPD down')
      },
    })
    const url = '/api/v1/board/stories?owner=%E8%94%A1%E6%9D%B0%E9%B9%8F'

    const first = await server.inject({ method: 'GET', url, headers })
    expect(first.json().ok).toBe(false)
    // 无缓存：第二次仍会回源重试
    await server.inject({ method: 'GET', url, headers })
    expect(calls()).toBe(2)
  })
})
