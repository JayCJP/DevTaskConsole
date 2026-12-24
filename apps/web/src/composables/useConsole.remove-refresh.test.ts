import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceInitializationJob, WorkspaceSummary } from '@devtask/shared'

const mocks = vi.hoisted(() => ({
  apiRequest: vi.fn(),
  boardLoad: vi.fn(async () => undefined),
  boardSetWorkspaces: vi.fn(),
  loadInbox: vi.fn(async () => undefined),
  loadApplicationMappings: vi.fn(),
  notify: vi.fn(),
  channelLoad: vi.fn(async () => undefined),
  settingsLoad: vi.fn(async () => undefined),
  storeRefresh: vi.fn(async () => undefined),
  routerPush: vi.fn(),
}))

const routeState = vi.hoisted(() => ({
  meta: { page: 'inbox' } as Record<string, unknown>,
  query: {} as Record<string, unknown>,
}))

vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({ push: mocks.routerPush }),
}))

vi.mock('../api/client', () => ({
  apiRequest: mocks.apiRequest,
}))

vi.mock('../stores/console', () => ({
  useConsoleStore: () => ({ refresh: mocks.storeRefresh }),
}))

vi.mock('./useBoardStories', () => ({
  defaultBoardOwner: 'owner',
  useBoardStories: () => ({
    owner: 'owner',
    stories: [],
    workspaces: [],
    fetchedAt: '',
    channelOk: true,
    loading: false,
    error: '',
    setWorkspaces: mocks.boardSetWorkspaces,
    load: mocks.boardLoad,
  }),
}))

vi.mock('./useCronsPage', () => ({
  useCronsPage: () => ({}),
}))

vi.mock('./useStoryUpload', () => ({
  useStoryUpload: () => ({ uploading: ref(false), error: ref(''), uploadImage: vi.fn() }),
}))

vi.mock('./useActionToasts', () => ({
  useActionToasts: () => ({
    toasts: ref([]),
    notify: mocks.notify,
    dismiss: vi.fn(),
    runToastAction: vi.fn(),
  }),
}))

vi.mock('./useChannelStatus', () => ({
  notifyChannelsUpdated: vi.fn(),
  useChannelStatus: () => ({
    channels: ref({}),
    load: mocks.channelLoad,
  }),
}))

vi.mock('./useConsoleSettings', () => ({
  useConsoleSettings: () => ({
    settings: ref({ tapdOwner: '' }),
    config: ref({}),
    savedConfig: ref({}),
    loading: ref(false),
    saving: ref(false),
    error: ref(''),
    load: mocks.settingsLoad,
    update: vi.fn(),
    changePassword: vi.fn(),
  }),
}))

vi.mock('./useInboxAnswers', () => ({
  buildInboxAnswerText: vi.fn(),
  splitSuggestion: vi.fn(() => []),
  useInboxAnswers: () => ({
    answers: ref({}),
    expandedId: ref(''),
    loadAnswers: vi.fn(),
    setAnswer: vi.fn(),
    toggleExpanded: vi.fn(),
    flushPending: vi.fn(),
  }),
}))

vi.mock('./usePageData', () => ({
  usePageData: () => ({
    detailBugs: ref([]),
    detailHarnessBugs: ref([]),
    detailOpenQuestions: ref([]),
    loaded: ref(false),
    error: ref(''),
    inboxOpenQuestions: ref([]),
    requirements: ref([]),
    inboxItems: ref([]),
    workspacePipelines: ref([]),
    cronsTasks: ref([]),
    harnessActive: ref([]),
    devopsChannel: ref(undefined),
    snapshotAt: ref(''),
    loadInbox: mocks.loadInbox,
    loadInstances: vi.fn(async () => undefined),
    loadCrons: vi.fn(async () => undefined),
    loadReleaseGate: vi.fn(async () => undefined),
    loadBoardContext: vi.fn(async () => undefined),
    loadDetail: vi.fn(async () => undefined),
  }),
}))

vi.mock('./useServiceLifecycle', () => ({
  useServiceLifecycle: () => ({
    services: ref({}),
    loadingStoryId: ref(''),
    error: ref(''),
    errors: ref({}),
    errorOf: vi.fn(),
    events: ref([]),
    activeEvents: ref([]),
    hasServiceFailure: ref(false),
    refresh: vi.fn(async () => undefined),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    refreshEvents: vi.fn(async () => undefined),
    dismissEvent: vi.fn(),
    startEventPolling: vi.fn(),
    stopEventPolling: vi.fn(),
  }),
}))

// 部分 utils 依赖浏览器环境，这里仅保留 useConsole 会实际调用的纯逻辑
vi.mock('../utils/clipboard', () => ({ copyToClipboard: vi.fn(async () => true) }))

import { useConsole } from './useConsole'

/**
 * 构造一个工作区摘要。
 * @param name 工作区名
 * @param projects 项目名列表
 * @returns 工作区摘要
 */
function makeWorkspace(name: string, projects: string[]): WorkspaceSummary {
  return {
    name,
    path: `/workspaces/${name}`,
    workspaceFile: `/workspaces/${name}/${name}.code-workspace`,
    missingProjects: [],
    projects: projects.map((project) => ({
      name: project,
      path: `/workspaces/${name}/${project}`,
      worktree: true,
      branch: 'main',
    })),
  }
}

/**
 * 构造一个成功的移除任务状态。
 * @returns 初始化任务
 */
function makeSucceededJob(): WorkspaceInitializationJob {
  return {
    id: 'a243f7b8-5cc0-444e-9ca0-708dc19324b2',
    workspaceName: 'feature-x',
    status: 'succeeded',
    stage: 'complete',
    logs: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    exitCode: 0,
  }
}

/**
 * 根据请求路径返回前端刷新流程所需的桩数据。
 * @param updated 增量刷新返回的最新工作区
 * @param other 另一条未受影响的工作区
 * @param job 轮询返回的任务状态
 * @returns apiRequest 的 mock 实现
 */
function createApiMock(
  updated: WorkspaceSummary,
  other: WorkspaceSummary,
  job?: WorkspaceInitializationJob,
) {
  return async (url: string, options?: { method?: string }) => {
    if (url === '/api/v1/workspaces/feature-x/refresh' && options?.method === 'POST') {
      return updated
    }
    if (job && url === `/api/v1/workspaces/initialize/${job.id}`) return job
    if (url === '/api/v1/workspaces') return [updated, other]
    if (url === '/api/v1/application-mappings') return []
    throw new Error(`unexpected request: ${url}`)
  }
}

/**
 * 等待所有已排队的 Promise 链完成（仅用于 fake timers 场景）。
 * @returns Promise<void>
 */
async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.clearAllMocks()
  routeState.meta = { page: 'inbox' }
  routeState.query = {}
})

describe('工作区移除项目后的定向刷新', () => {
  it('增量刷新单工作区并同步抽屉、列表与看板下拉，不触发全量重扫', async () => {
    const ctx = useConsole()
    const oldWorkspace = makeWorkspace('feature-x', ['repo-a'])
    const updatedWorkspace = makeWorkspace('feature-x', ['repo-b'])
    const otherWorkspace = makeWorkspace('other', ['repo-c'])
    ctx.workspaces.value = [oldWorkspace, otherWorkspace]
    ctx.selectedWorkspace.value = oldWorkspace
    mocks.apiRequest.mockImplementation(createApiMock(updatedWorkspace, otherWorkspace))

    await ctx.refreshAfterWorkspaceRemove('feature-x')

    expect(mocks.apiRequest).toHaveBeenCalledWith(
      '/api/v1/workspaces/feature-x/refresh',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(mocks.apiRequest).not.toHaveBeenCalledWith(
      '/api/v1/workspaces?refresh=1',
      expect.anything(),
    )
    expect(ctx.selectedWorkspace.value).toEqual(updatedWorkspace)
    expect(ctx.workspaces.value).toEqual([updatedWorkspace, otherWorkspace])
    expect(mocks.boardSetWorkspaces).toHaveBeenCalledWith([updatedWorkspace, otherWorkspace])
    expect(mocks.boardLoad).toHaveBeenCalledWith(true)
    expect(mocks.loadInbox).toHaveBeenCalledWith(true)
  })

  it('移除任务进入成功终态后走增量刷新，不调用 refresh=1 全量扫盘', async () => {
    vi.useFakeTimers()
    try {
      const ctx = useConsole()
      const oldWorkspace = makeWorkspace('feature-x', ['repo-a'])
      const updatedWorkspace = makeWorkspace('feature-x', ['repo-b'])
      const otherWorkspace = makeWorkspace('other', ['repo-c'])
      const job = makeSucceededJob()
      ctx.workspaces.value = [oldWorkspace, otherWorkspace]
      ctx.selectedWorkspace.value = oldWorkspace
      mocks.apiRequest.mockImplementation(createApiMock(updatedWorkspace, otherWorkspace, job))

      ctx.pollWorkspaceJob(job.id, ctx.workspacePollGeneration, {
        kind: 'remove',
        workspaceName: 'feature-x',
      })
      await vi.runAllTimersAsync()
      await flushAsyncWork()

      expect(mocks.apiRequest).toHaveBeenCalledWith(
        '/api/v1/workspaces/feature-x/refresh',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(mocks.apiRequest).not.toHaveBeenCalledWith(
        '/api/v1/workspaces?refresh=1',
        expect.anything(),
      )
      expect(ctx.selectedWorkspace.value).toEqual(updatedWorkspace)
      expect(ctx.workspaces.value).toEqual([updatedWorkspace, otherWorkspace])
      expect(mocks.notify).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('移除任务失败时仍增量刷新最新磁盘状态并提示错误', async () => {
    vi.useFakeTimers()
    try {
      const ctx = useConsole()
      const oldWorkspace = makeWorkspace('feature-x', ['repo-a'])
      const updatedWorkspace = makeWorkspace('feature-x', ['repo-b'])
      const otherWorkspace = makeWorkspace('other', ['repo-c'])
      const job = { ...makeSucceededJob(), status: 'failed' as const, exitCode: 1 }
      ctx.workspaces.value = [oldWorkspace, otherWorkspace]
      ctx.selectedWorkspace.value = oldWorkspace
      mocks.apiRequest.mockImplementation(createApiMock(updatedWorkspace, otherWorkspace, job))

      ctx.pollWorkspaceJob(job.id, ctx.workspacePollGeneration, {
        kind: 'remove',
        workspaceName: 'feature-x',
      })
      await vi.runAllTimersAsync()
      await flushAsyncWork()

      expect(ctx.selectedWorkspace.value).toEqual(updatedWorkspace)
      expect(mocks.notify).toHaveBeenCalledWith(expect.stringContaining('移除项目未成功'), 'error')
    } finally {
      vi.useRealTimers()
    }
  })

  it('打开工作区详情时主动增量检查该工作区最新项目信息', async () => {
    const ctx = useConsole()
    const oldWorkspace = makeWorkspace('feature-x', ['repo-a'])
    const updatedWorkspace = makeWorkspace('feature-x', ['repo-b'])
    const otherWorkspace = makeWorkspace('other', ['repo-c'])
    ctx.workspaces.value = [oldWorkspace, otherWorkspace]
    mocks.apiRequest.mockImplementation(createApiMock(updatedWorkspace, otherWorkspace))

    ctx.openWorkspaceDetail(oldWorkspace)
    expect(ctx.selectedWorkspace.value).toEqual(oldWorkspace)
    await flushAsyncWork()
    await vi.waitFor(() => {
      expect(ctx.selectedWorkspace.value).toEqual(updatedWorkspace)
    })
    expect(ctx.workspaces.value).toEqual([updatedWorkspace, otherWorkspace])
    expect(mocks.apiRequest).not.toHaveBeenCalledWith(
      '/api/v1/workspaces?refresh=1',
      expect.anything(),
    )
  })
})
