import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import multipart from '@fastify/multipart'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loginRequestSchema,
  type AgentToolRiskLevel,
  type BoardResponse,
  type Snapshot,
  type StoryContextCardListResponse,
} from '@devtask/shared'
import type { McpServerConfig } from '@tencent-ai/agent-sdk'
import {
  buildCronFacts,
  buildPageData,
  buildSnapshot,
  createChannelStatusDeps,
  getWorkspacesRoot,
  type CronFacts,
  type PageKind,
} from './aggregator/snapshot.js'
import {
  createPageDataCache,
  PAGE_CACHEABLE_PAGES,
  type PageDataCacheContext,
} from './aggregator/page-data-cache.js'
import {
  createPageChangeNotifier,
  type PageChangeNotifier,
} from './aggregator/page-change-notifier.js'
import {
  invalidateLiveSession,
  invalidateSessionCost,
  invalidateSessionReplay,
  invalidateSessionsCache,
  invalidateStorySessionDetails,
} from './aggregator/sessions-cache.js'
import { buildBoard } from './aggregator/board.js'
import {
  buildStoryContextCards,
  loadStoryContextCardsByIds,
} from './aggregator/story-context-cards.js'
import { DevOpsAdapter } from './integrations/devops.js'
import { GitLabAdapter } from './integrations/gitlab.js'
import { TapdAdapter } from './integrations/tapd.js'
import { ApplicationMappingStore } from './integrations/application-mappings.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { mcpClientRegistry } from './integrations/mcp-client.js'
import { getDataDirectory, tokenMatches } from './security/token-store.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { SettingsStore } from './settings/settings-store.js'
import { createConsoleSettingsView } from './settings/console-settings-adapter.js'
import { resolveCacheDirectory } from './settings/cache-directory.js'
import { listRepositoryCandidates } from './workspaces/repository-candidates.js'
import { WorkspaceInitializer } from './workspaces/initializer.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import { syncWorkspaceScanOnStartup } from './workspaces/bootstrap.js'
import { syncWorkspaceRegistry } from './workspaces/scan-sync.js'
import {
  StoryServiceStoppedError,
  StoryServiceSupervisor,
  type EnsureRunningOptions,
  type StoryService,
} from './services/story-service-supervisor.js'
import {
  createHerdrLifecycle,
  createHerdrRunner,
  resolveStoryServiceLauncherFromConfig,
} from './services/herdr-story-service.js'
import { createAppHcLifecycle, createCliRunner } from './services/app-hc-story-service.js'
import { CodeBuddyApi } from './services/codebuddy-api.js'
import { ScheduledTaskClient } from './services/scheduled-tasks.js'
import { CronExecutionReader } from './services/cron-executions.js'
import { CronService } from './services/cron/cron-service.js'
import { ServiceMonitor } from './services/service-monitor.js'
import { registerCronRoutes } from './routes/crons.js'
import { registerStoryServiceRoutes } from './routes/story-services.js'
import { registerUploadRoutes } from './routes/uploads.js'
import { registerCodeBuddySessionRoutes } from './routes/codebuddy-sessions.js'
import { registerAcpRoutes } from './routes/acp.js'
import { registerFsSearchRoutes } from './routes/fs-search.js'
import { registerDevOpsRoutes } from './routes/devops.js'
import { registerGitLabRoutes } from './routes/gitlab.js'
import { registerWorkspaceRoutes } from './routes/workspaces.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerSetupRoutes } from './routes/setup.js'
import { registerBoardRoutes } from './routes/board.js'
import { registerApplicationMappingRoutes } from './routes/application-mappings.js'
import { registerSnapshotRoutes } from './routes/snapshot.js'
import { registerPageDataRoutes } from './routes/page-data.js'
import { registerStoryRoutes } from './routes/stories.js'
import { StoryWorkspaceUnavailableError } from './routes/errors.js'
import { registerChannelsRoutes } from './routes/channels.js'
import { registerAgentCardRoutes } from './routes/agent-cards.js'
import { registerAgentCatalogRoutes } from './routes/agent-catalog.js'
import { registerAgentSessionRoutes } from './routes/agent-sessions.js'
import { invalidateCachedChannel, loadChannelStatus } from './aggregator/channel-status.js'
import { restoreCronOwners } from './services/cron-recovery.js'
import { initializeStorage } from './storage/database.js'
import { AgentSessionStore } from './storage/agent-sessions-store.js'
import { AgentOrchestrator } from './agent/orchestrator.js'
import { AgentModelCapabilitiesCache } from './agent/model-capabilities.js'
import {
  createDevtaskMcpServer,
  DEVTASK_MCP_SERVER_NAME,
  DEVTASK_MCP_TOOL_RISKS,
} from './agent/devtask-mcp.js'
import { createDefaultAgentSdkRuntime, type AgentSdkRuntime } from './agent/runtime.js'
import { StoryStore } from './storage/stories-store.js'
import { TapdSourceStore } from './storage/tapd-source-store.js'

export interface ServerOptions {
  /**
   * 访问令牌（仅测试注入用）。注入后即为唯一校验基准，并视为已完成初始化：
   * 这样依赖 ServerOptions.token 的存量测试无需写 DB 即可访问受保护 API。
   * 生产路径不注入，改从 app_settings 表读取 password/initialized。
   */
  token?: string
  logger?: boolean
  /** 快照构建器；每次实时组装，注入后完全接管 */
  snapshotProvider?: (force?: boolean) => Promise<Snapshot>
  /** 页面级数据构建器；按页只构建必要段，注入后完全接管 */
  pageDataProvider?: (
    page: PageKind,
    force?: boolean,
    context?: PageDataCacheContext,
  ) => Promise<Snapshot>
  /** 页面变更通知器就绪回调（供启动后的后台扫描/恢复接入统一通知） */
  onPageChangeReady?: (notifier: PageChangeNotifier) => void
  /** 看板 provider；每次实时组装，注入后完全接管 */
  boardProvider?: (
    owner: string,
    includeReleased: boolean,
    force?: boolean,
  ) => Promise<BoardResponse>
  /** 需求上下文卡实时聚合 provider；测试可注入替身，默认每次请求实时组装 */
  storyContextCardsProvider?: () => Promise<StoryContextCardListResponse>
  /** 只读定时任务事实的构建器，测试时可注入替身 */
  cronFactsProvider?: () => Promise<CronFacts>
  /** 6 通道状态 provider；测试可注入替身，默认走 8 小时内存缓存 */
  channelStatusProvider?: (force?: boolean) => Promise<{
    channels: Record<string, import('@devtask/shared').ChannelState>
    fetchedAt: string
    stale: boolean
  }>
  /** 定时任务 locate 快照兜底失败时的日志回调，测试可注入替身 */
  cronLogSnapshotError?: (message: string) => void
  devOpsAdapter?: DevOpsAdapter
  gitLabAdapter?: GitLabAdapter
  tapdAdapter?: Pick<TapdAdapter, 'listOwnedStories'> &
    Partial<Pick<TapdAdapter, 'listStoryBugs' | 'getStoryDetail' | 'getBugDetail'>>
  applicationMappingStore?: ApplicationMappingStore
  cronMappingStore?: CronMappingStore
  workspaceBindingStore?: WorkspaceBindingStore
  /** stories 本地索引 store；测试可注入临时目录 */
  storyStore?: StoryStore
  workspaceInitializer?: WorkspaceInitializer
  storyServiceSupervisor?: StoryServiceSupervisor
  workspacesRoot?: string
  /**
   * 共享数据库所在的数据目录；测试注入临时目录以避免并行 worker 争用默认目录。
   * 未注入时沿用 getDataDirectory()，生产行为不变。
   */
  dataDirectory?: string
  /** CodeBuddy 定时任务客户端；测试可注入桩 */
  scheduledTaskClient?: ScheduledTaskClient
  /** 运行期监督器；未注入时不暴露监督事件 */
  serviceMonitor?: ServiceMonitor
  /** 执行记录读取器；测试可注入桩 */
  cronExecutionReader?: CronExecutionReader
  /** CodeBuddy 原始 API；测试可注入桩，用于定时任务派发等直连调用 */
  codeBuddyApi?: CodeBuddyApi
  /** 定时巡检错误/补偿日志回调；测试可注入桩 */
  cronLog?: (message: string) => void
  /** 控制台可编辑配置存储；测试可注入临时目录 */
  settingsStore?: SettingsStore
  /** 全局配置表存储；测试可注入隔离实例以控制 initialized/password */
  appSettingsStore?: AppSettingsStore
  /** 小熊 Agent 会话与消息存储；测试可注入临时目录实例 */
  agentSessionStore?: AgentSessionStore
  /** 小熊 Agent 外部 SDK 运行时接缝；测试可注入内存假实现 */
  agentRuntime?: AgentSdkRuntime
  /** 注入小熊 Agent 的进程内 MCP 服务器集合（供 Ticket 05 挂载 `devtask` MCP Server） */
  agentMcpServers?: Record<string, McpServerConfig>
  /** 小熊 Agent 自定义工具风险覆盖映射（供 Ticket 05 声明业务工具风险分级） */
  agentToolRisks?: Readonly<Record<string, AgentToolRiskLevel>>
  /** 小熊 Agent 人工审批超时时间（毫秒）；未设置默认 5 分钟 */
  agentApprovalTimeoutMs?: number
}

/**
 * 初始化权限判定所需的状态：是否放行业务 API，以及当前有效密码。
 */
interface AuthState {
  initialized: boolean
  password: string | undefined
}

/**
 * 判断请求路径是否命中初始化权限白名单。
 *
 * 白名单路由在「未初始化」状态下仍可访问，用于打破「没有密码就进不了初始化页」的死锁。
 * 匹配基于不含查询串的路径；setup-status 仅放行 GET，setup 仅放行 POST。
 * @param method HTTP 方法
 * @param urlWithQuery 原始请求 URL（可能带查询串）
 * @returns 命中白名单时返回 true
 */
function isSetupWhitelisted(method: string, urlWithQuery: string): boolean {
  const path = urlWithQuery.split('?')[0]
  if (path === '/api/auth/login') return true
  if (path === '/api/v1/setup-status') return method === 'GET'
  // setup-config 读取在未初始化时返回空配置（初始化页预填用），需由路由内部做初始化后的 token 校验
  if (path === '/api/v1/setup-config') return method === 'GET'
  if (path === '/api/v1/setup') return method === 'POST'
  return (path === '/api/v1/health' || path === '/api/v1/channels') && method === 'GET'
}

/**
 * 读取当前认证状态：测试注入 token 优先，否则以配置表为准。
 *
 * 每次请求都从配置表实时读取，初始化页写入 password/initialized 后无需重启即可生效；
 * 空密码无论 initialized 为何都按未初始化处理，避免出现「已初始化却无密码可用」的死角。
 * @param store 全局配置表 store
 * @param injectedToken 测试注入的令牌，存在时优先并视为已初始化
 * @returns 当前认证状态
 */
async function resolveAuthState(
  store: AppSettingsStore,
  injectedToken: string | undefined,
): Promise<AuthState> {
  if (injectedToken !== undefined) {
    return { initialized: true, password: injectedToken }
  }
  try {
    const [initialized, password] = await Promise.all([
      store.get('initialized'),
      store.get('password'),
    ])
    return { initialized: initialized === '1' && Boolean(password), password }
  } catch {
    // 配置表不可读时按未初始化处理，让请求进入白名单/503 边界而非崩溃
    return { initialized: false, password: undefined }
  }
}

/**
 * 把工作区绑定表读成「工作区名 → TAPD 需求 ID」映射，供 Story 缺 TAPD ID 时兜底。
 * 读取失败返回空 Map：兜底是增强能力，不能让绑定文件异常拖垮快照与定时任务。
 * @param store 工作区绑定 store
 * @param logError 错误日志回调
 * @returns 工作区名 → TAPD 需求 ID
 */
async function readWorkspaceTapdIds(
  store: WorkspaceBindingStore,
  logError: (message: string) => void,
): Promise<Map<string, string>> {
  try {
    const bindings = await store.list()
    return new Map(bindings.map((binding) => [binding.workspaceName, binding.tapdStoryId]))
  } catch (error) {
    logError(
      `读取工作区绑定表失败，跳过 TAPD 兜底：${error instanceof Error ? error.message : String(error)}`,
    )
    return new Map()
  }
}

/**
 * 构造 Story 服务监督器。
 * 默认由 herdr-app 起终端、hc 查停：服务显示在桌面 tab 上，窗口关闭也不会带走服务。
 * 托管方式从 app_settings.storyLauncher 读取，配置为空时回退环境变量
 * `DEVTASK_STORY_LAUNCHER`（herdr / spawn），再回退默认 app-hc。
 * 三种实现共用同一套端口分配、健康检查、退避重启与注册表逻辑。
 * @param appSpaceFolder herdr-app+hc 实现里固定 space 的工作目录
 * @param dataDirectory 注入监督器的 DB 数据目录，服务注册表落在该目录的共享数据库中
 * @param appSettings 全局配置表 store；未注入时按默认目录构造，测试可注入隔离实例
 * @returns 已装配启动/停止实现的监督器
 */
function createStoryServiceSupervisor(
  appSpaceFolder: string,
  dataDirectory: string = getDataDirectory(),
  appSettings: AppSettingsStore = new AppSettingsStore(dataDirectory),
): StoryServiceSupervisor {
  const launcher = resolveStoryServiceLauncherFromConfig(process.env, appSettings)
  if (launcher === 'spawn') return new StoryServiceSupervisor({ dataDirectory })
  if (launcher === 'app-hc') {
    const lifecycle = createAppHcLifecycle(
      createCliRunner('herdr-app'),
      createCliRunner('hc'),
      appSpaceFolder,
    )
    return new StoryServiceSupervisor({
      dataDirectory,
      launch: lifecycle.launch,
      killProcessTree: lifecycle.stop,
    })
  }
  const lifecycle = createHerdrLifecycle(createHerdrRunner())
  return new StoryServiceSupervisor({
    dataDirectory,
    launch: lifecycle.launch,
    killProcessTree: lifecycle.stop,
  })
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? true })
  // 文件上传走 multipart：单文件 10MB、单次最多 5 个，超限由插件直接返回 413。
  void app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  })
  // 容许「声明 application/json 但 body 为空」的写请求。
  // 部分客户端（含本站早期版本与 curl）会对无参数的 POST/DELETE 也带上 JSON 头，
  // Fastify 默认会返回 400 FST_ERR_CTP_EMPTY_JSON_BODY，导致启动/停止/续期这类无参数操作直接失败。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body.trim() : ''
    if (!text) {
      done(null, undefined)
      return
    }
    try {
      done(null, JSON.parse(text) as unknown)
    } catch (error) {
      // 显式标记为 400：默认 parser 不带 statusCode 时会退化成 500，
      // 前端只能看到「Internal Server Error」，无法判断是请求体写错了。
      const parseError = (
        error instanceof Error ? error : new Error('Invalid JSON body.')
      ) as Error & {
        statusCode?: number
        code?: string
      }
      parseError.statusCode = 400
      parseError.code = 'FST_ERR_CTP_INVALID_JSON_BODY'
      done(parseError, undefined)
    }
  })
  const devOps = options.devOpsAdapter ?? new DevOpsAdapter()
  const gitLab = options.gitLabAdapter ?? new GitLabAdapter()
  // 两个映射 store 改由共享 SQLite 承载，实例在启动时固定数据目录；
  // 测试仍可通过 options 注入自己的 store 覆盖。
  const dataDirectory = options.dataDirectory ?? getDataDirectory()
  const applicationMappings =
    options.applicationMappingStore ?? new ApplicationMappingStore(dataDirectory)
  const cronMappings = options.cronMappingStore ?? new CronMappingStore(dataDirectory)
  // stories 本地索引：每次快照/事实构建扫描到的 Story 都幂等回写该表
  const storyIndex = options.storyStore ?? new StoryStore(dataDirectory)
  const workspaceBindings =
    options.workspaceBindingStore ?? new WorkspaceBindingStore(dataDirectory)
  // 全局配置表：认证、setup/status 路由与所有配置读取端共用的唯一真源
  const appSettings = options.appSettingsStore ?? new AppSettingsStore(dataDirectory)
  const agentSessions = options.agentSessionStore ?? new AgentSessionStore(dataDirectory)
  // 启动恢复扫描：将上次重启残留为 streaming / awaiting_approval 的会话与未完成消息标记为 aborted，防止幽灵锁
  const agentRecovery = agentSessions.recoverInterruptedSessions()
  if (agentRecovery.recoveredSessionIds.length || agentRecovery.recoveredMessageIds.length) {
    app.log.info(
      {
        recoveredSessions: agentRecovery.recoveredSessionIds.length,
        recoveredMessages: agentRecovery.recoveredMessageIds.length,
      },
      'Recovered interrupted Bear Agent sessions on startup',
    )
  }
  // 业务读取端统一的配置视图：底层读写 app_settings，忽略旧 JSON（Q17=B）；
  // options.settingsStore 仅为兼容既有测试签名保留，不再参与配置读取。
  const settings = createConsoleSettingsView(appSettings)
  const tapdSourceStore = new TapdSourceStore(dataDirectory)
  const tapd =
    options.tapdAdapter ??
    new TapdAdapter(mcpClientRegistry, {
      // 缺陷计数统一按系统默认处理人，源数据落 tapd_source；
      // 看板 URL 的 ?owner= 只决定需求查询范围，不改变计数归属。
      tapdOwner: async () => (await settings.get()).tapdOwner,
      tapdSourceStore,
    })
  // 启动期字段只在此处读一次 DB（Q3：改动后需重启才会生效）；
  // 测试注入的 workspacesRoot 仍优先，保证原有注入能力不变。
  const workspacesRoot = options.workspacesRoot ?? getWorkspacesRoot(appSettings)
  // 页面缓存按页失效通知器在页面 provider 创建后赋值；初始化同步等后台回调通过 holder 引用它
  const pageChangeState: { notifier?: PageChangeNotifier } = {}
  const workspaceInitializer =
    options.workspaceInitializer ??
    new WorkspaceInitializer({
      settingsStore: settings,
      dataDirectory,
      listWorkspaces: () => workspaceBindings.listWorkspaceSummaries(),
      // job 成功后扫盘写库：让所有读 DB 的绑定校验立即看到新工作区；
      // 仅在派生数据真实变化并提交后触发页面失效（202/终态不提前失效）
      syncWorkspacesAfterInit: async () => {
        await syncWorkspaceRegistry(workspacesRoot, workspaceBindings, (msg) => console.warn(msg), {
          entry: '工作区初始化同步',
          onChanged: () => pageChangeState.notifier?.workspaceChanged(),
        })
      },
    })
  const storyServiceSupervisor =
    options.storyServiceSupervisor ??
    createStoryServiceSupervisor(workspacesRoot, dataDirectory, appSettings)
  const codeBuddyApi = options.codeBuddyApi ?? new CodeBuddyApi()
  // 定时任务客户端与归属映射存储：路由、MCP 与聚合器共用同一份注入实例
  const scheduledTasks = options.scheduledTaskClient ?? new ScheduledTaskClient(codeBuddyApi)
  const defaultCronAggregatorDeps = {
    scheduledTaskClient: scheduledTasks,
    cronMappingStore: cronMappings,
    storyServiceSupervisor,
  }
  app.addHook('onClose', async () => {
    await workspaceInitializer.flush()
    await mcpClientRegistry.close()
  })
  // 7 通道状态：8 小时内存缓存，普通请求复用，force 时并行重测所有通道；
  // 探针全部复用 snapshot.ts 已有的探测函数，不在本模块重复实现。
  const channelStatusProvider =
    options.channelStatusProvider ??
    ((force = false) =>
      loadChannelStatus(
        new Date().toISOString(),
        force,
        createChannelStatusDeps(workspacesRoot, appSettings),
      ))
  // 多个页面/标签页可能同时请求快照：并发时共享同一次构建，避免重复打 TAPD/GitLab/DevOps。
  // 每次请求实时组装；单飞只做并发去重，不缓存数据，force/non-force 按参数分 key。
  const snapshotProvider = createSingleFlight(
    options.snapshotProvider ??
      // 每次请求都实时组装全部段，segments 对默认 provider 无意义，不再转发。
      (async (force?: boolean): Promise<Snapshot> => {
        // 通道状态走独立缓存：普通请求不重复探测 6 个通道；force 时随快照一起重测。
        const channelStatus = await channelStatusProvider(force)
        return buildSnapshot(workspacesRoot, {
          force,
          // 复用同一份绑定 store：Story 未声明 TAPD ID 时用它兜底（仅 run 模式）
          workspaceTapdIds: () =>
            readWorkspaceTapdIds(workspaceBindings, (message) => app.log.warn(message)),
          storyIndex,
          channels: channelStatus.channels,
          // 工作区列表走 DB 派生数据，不再每次请求扫盘
          workspaceSummaries: () => workspaceBindings.listWorkspaceSummaries(),
          // 定时任务聚合与路由共用同一份注入实例，避免模块级隐藏客户端
          ...defaultCronAggregatorDeps,
        })
      }),
  )
  // 页面级构建器：按页只执行必要段；缓存模块统一负责 TTL、同代单飞与按页代次。
  // 通道状态策略按页决定：inbox/crons/instances 的强制刷新不再重测外部通道（沿用 8h 缓存），
  // release-gate（响应依赖 devops）与 detail（TAPD 探测）的强制刷新仍重测通道。
  const pageChannelForce = (page: PageKind, force?: boolean): boolean => {
    if (page === 'release-gate' || page === 'detail') return force === true
    return false
  }
  const pageDataBuild =
    options.pageDataProvider ??
    (async (page: PageKind, force?: boolean, context?: PageDataCacheContext): Promise<Snapshot> => {
      // 本地页面（inbox/instances/crons）不等待全局通道探测；门控与详情保留各自通道依赖
      const withChannels = page === 'release-gate' || page === 'detail'
      const channels = withChannels
        ? (await channelStatusProvider(pageChannelForce(page, force))).channels
        : undefined
      return buildPageData(workspacesRoot, page, {
        force,
        ...(channels ? { channels } : {}),
        ...(context?.storyId ? { storyId: context.storyId } : {}),
        workspaceTapdIds: () =>
          readWorkspaceTapdIds(workspaceBindings, (message) => app.log.warn(message)),
        storyIndex,
        workspaceSummaries: () => workspaceBindings.listWorkspaceSummaries(),
        ...defaultCronAggregatorDeps,
      })
    })
  // 页面级短缓存（3 小时，仅进程内存）：只对 inbox/crons/instances 生效，detail/release-gate 不缓存；
  // 写路由成功分支调用 pageDataProvider.invalidate(...)，让对应页面缓存立即失效。
  const pageDataProvider = createPageDataCache(pageDataBuild, {
    cacheablePages: PAGE_CACHEABLE_PAGES,
    ttlMs: 3 * 60 * 60 * 1000,
    onError: (page, error) => app.log.warn({ page, error }, '页面数据后台重建失败，保留旧值'),
  })
  // 页面数据变更通知：集中维护“变更类别 → 页面集合”映射，HTTP/MCP/后台共用
  const notifier = createPageChangeNotifier((...pages) => pageDataProvider.invalidate(...pages))
  pageChangeState.notifier = notifier
  options.onPageChangeReady?.(notifier)
  // 定时任务只读事实：并发去重，且完全不触达上游系统
  const cronFactsProvider = createSingleFlight(
    options.cronFactsProvider ??
      (async () =>
        buildCronFacts(
          workspacesRoot,
          await readWorkspaceTapdIds(workspaceBindings, (message) => app.log.warn(message)),
          storyIndex,
          () => workspaceBindings.listWorkspaceSummaries(),
          defaultCronAggregatorDeps,
        )),
  )
  // 看板 provider：每次请求实时组装；单飞只做并发去重，不缓存数据。
  const boardProvider = createSingleFlight(
    options.boardProvider ??
      ((owner: string, includeReleased: boolean, force?: boolean): Promise<BoardResponse> =>
        buildBoard(
          owner,
          {
            tapd,
            bindings: workspaceBindings,
            workspaces: () => workspaceBindings.listWorkspaceSummaries(),
            // 看板 bug 数直接读 tapd_source 父行，保证与源数据一致
            tapdSource: tapdSourceStore,
          },
          { includeReleased, force },
        )),
  )
  // 工作区候选项目 provider：每次请求实时扫描；单飞只做并发去重，不缓存数据。
  // 扫描始终实时，provider 签名不接收 force 参数。
  const candidateProvider = createSingleFlight(async (sourceRoot: string) =>
    listRepositoryCandidates(sourceRoot),
  )
  const webDist = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist')
  const ensureStoryService = async (
    storyId: string,
    options?: { allowStopped?: boolean },
  ): Promise<StoryService> => {
    // 在读取慢速快照之前先记录停服代次：若请求在途期间用户触发了停服，后续不得唤醒该服务
    const stopGeneration = storyServiceSupervisor.getStopGeneration?.(storyId)
    if (options?.allowStopped === false) {
      const existing = await storyServiceSupervisor.get?.(storyId)
      if (existing?.status === 'stopped') {
        throw new StoryServiceStoppedError(storyId)
      }
    }
    // 显式传 false：与快照接口的非强制请求共用同一次构建（单飞按参数区分）
    const snapshot = await snapshotProvider(false)
    const requirement = snapshot.requirements.find((item) => item.storyId === storyId)
    if (!requirement?.workspacePath) {
      throw new StoryWorkspaceUnavailableError()
    }
    const ensureOptions: EnsureRunningOptions | undefined =
      options?.allowStopped === false || stopGeneration !== undefined
        ? {
            ...(options?.allowStopped === false ? { allowStopped: false } : {}),
            ...(stopGeneration !== undefined ? { ifStopGeneration: stopGeneration } : {}),
          }
        : undefined
    return ensureOptions
      ? storyServiceSupervisor.ensureRunning(
          storyId,
          resolve(workspacesRoot, requirement.workspacePath),
          workspacesRoot,
          ensureOptions,
        )
      : storyServiceSupervisor.ensureRunning(
          storyId,
          resolve(workspacesRoot, requirement.workspacePath),
          workspacesRoot,
        )
  }
  const cronExecutions =
    options.cronExecutionReader ?? new CronExecutionReader(workspacesRoot, scheduledTasks)
  // 定时巡检用例服务：HTTP 路由与 MCP 工具共用同一实例
  const cronService = new CronService({
    cronFacts: cronFactsProvider,
    // locate 在事实层找不到任务时回退到用户可见快照（例如上游实时任务）
    snapshotProvider,
    logSnapshotError:
      options.cronLogSnapshotError ??
      ((message) => app.log.warn({ code: 'CRON_LOCATE_SNAPSHOT_FAILED' }, message)),
    workspacesRoot,
    supervisor: storyServiceSupervisor,
    client: scheduledTasks,
    api: codeBuddyApi,
    executions: cronExecutions,
    mappings: cronMappings,
    log: options.cronLog ?? ((message) => app.log.warn(message)),
    // 后台 ACP（派发 / 专属会话重建）改变会话回放/用量或新增会话时失效会话缓存
    onSessionMutated: ({ storyId, sessionId, created }) => {
      notifier.cronChanged()
      if (created) {
        invalidateSessionsCache(storyId)
        return
      }
      if (sessionId) {
        invalidateSessionReplay(storyId, sessionId)
        invalidateSessionCost(storyId, sessionId)
      } else {
        invalidateStorySessionDetails(storyId)
      }
      invalidateLiveSession(storyId)
    },
  })
  // 需求上下文卡 provider：每次请求实时组装，不设派生缓存（ADR-0006）；单飞仅做并发去重
  const storyContextCardsProvider = createSingleFlight(
    options.storyContextCardsProvider ??
      (() =>
        buildStoryContextCards({
          workspacesRoot,
          tapdSourceStore,
          workspaceBindingStore: workspaceBindings,
          storyStore: storyIndex,
          cronMappingStore: cronMappings,
          storyServiceSupervisor,
          scheduledTaskClient: scheduledTasks,
        })),
  )
  const devtaskMcpDeps = {
    workspacesRoot,
    settings,
    storyContextCardsProvider,
    snapshotProvider,
    channelStatusProvider,
    boardProvider,
    tapd,
    tapdSourceStore,
    candidateProvider,
    workspaceBindings,
    workspaceInitializer,
    storyServiceSupervisor,
    ...(options.serviceMonitor ? { serviceMonitor: options.serviceMonitor } : {}),
    cronFactsProvider,
    scheduledTasks,
    codeBuddyApi,
    cronExecutions,
    cronMappings,
    cronService,
    gitLab,
    applicationMappings,
    devOps,
    onWorkspaceChanged: () => notifier.workspaceChanged(),
    onServiceChanged: () => notifier.serviceChanged(),
    onCronsChanged: () => notifier.cronChanged(),
    logWarn: (message: string) => app.log.warn(message),
  }
  const agentMcpServers =
    options.agentMcpServers ??
    (() => ({
      [DEVTASK_MCP_SERVER_NAME]: createDevtaskMcpServer(devtaskMcpDeps),
    }))
  const agentToolRisks: Readonly<Record<string, AgentToolRiskLevel>> = options.agentToolRisks
    ? { ...DEVTASK_MCP_TOOL_RISKS, ...options.agentToolRisks }
    : DEVTASK_MCP_TOOL_RISKS

  const agentRuntime = options.agentRuntime ?? createDefaultAgentSdkRuntime()
  const agentModelCapabilities = new AgentModelCapabilitiesCache({
    runtime: agentRuntime,
    appSettings,
    workspacesRoot,
  })

  const agentOrchestrator = new AgentOrchestrator({
    sessions: agentSessions,
    appSettings,
    workspacesRoot,
    loadStoryContextCardsByIds: (cardIds) =>
      loadStoryContextCardsByIds(cardIds, storyContextCardsProvider),
    runtime: agentRuntime,
    mcpServers: agentMcpServers,
    toolRisks: agentToolRisks,
    lookupContextWindow: (modelId) => agentModelCapabilities.getCachedMaxInputTokens(modelId),
    ...(options.agentApprovalTimeoutMs !== undefined
      ? { approvalTimeoutMs: options.agentApprovalTimeoutMs }
      : {}),
  })
  app.addHook('onClose', async () => {
    invalidateSessionsCache()
    await agentOrchestrator.shutdown()
  })

  // 定时巡检路由与 MCP 工具共用同一用例服务
  registerCronRoutes(app, { cronService, onCronsChanged: notifier.cronChanged })
  registerStoryServiceRoutes(app, {
    supervisor: storyServiceSupervisor,
    ...(options.serviceMonitor ? { monitor: options.serviceMonitor } : {}),
    mappings: cronMappings,
    client: scheduledTasks,
    workspacesRoot,
    snapshotProvider,
    onServiceChanged: notifier.serviceChanged,
  })
  registerUploadRoutes(app, { ensureStoryService })
  registerFsSearchRoutes(app, { ensureStoryService, api: codeBuddyApi })
  registerCodeBuddySessionRoutes(app, {
    supervisor: storyServiceSupervisor,
    ensureStoryService,
    api: codeBuddyApi,
    mappings: cronMappings,
    deleteSession: (port, sessionId, cwd) => scheduledTasks.deleteSession(port, sessionId, cwd),
    invalidateSessionsCache,
  })
  registerAcpRoutes(app, {
    ensureStoryService,
    api: codeBuddyApi,
    onAcpExchange: ({ storyId, method, sessionId }) => {
      // 对话类请求（prompt/new 等）会改回放与用量：清该会话的 replay/cost（拿不到 sessionId 时清该 Story）；
      // session/new 还会在列表里多出一条会话，清该 Story 列表缓存让下次读取重新拉取
      if (method === 'session/new' || !sessionId) {
        invalidateStorySessionDetails(storyId)
        invalidateLiveSession(storyId)
      } else {
        invalidateSessionReplay(storyId, sessionId)
        invalidateSessionCost(storyId, sessionId)
        invalidateLiveSession(storyId)
      }
      if (method === 'session/new') invalidateSessionsCache(storyId)
    },
  })
  registerDevOpsRoutes(app, { devOps, snapshotProvider })
  registerGitLabRoutes(app, { gitLab })
  registerWorkspaceRoutes(app, {
    workspacesRoot,
    settings,
    candidateProvider,
    bindings: workspaceBindings,
    tapd,
    initializer: workspaceInitializer,
    gitLab,
    applicationMappings,
    supervisor: storyServiceSupervisor,
    onWorkspaceChanged: notifier.workspaceChanged,
  })
  registerSettingsRoutes(app, { settings })
  // 初始化状态与配置读写：与认证钩子共用同一 appSettings 实例，
  // 写入后认证钩子下次请求即可实时读到新密码/initialized。
  registerSetupRoutes(app, {
    appSettings,
    injectedToken: options.token,
    onAgentConfigChanged: () => {
      invalidateCachedChannel('agent')
      agentModelCapabilities.invalidate()
    },
  })
  registerBoardRoutes(app, { boardProvider, settings })
  registerApplicationMappingRoutes(app, { mappings: applicationMappings })
  registerSnapshotRoutes(app, { snapshotProvider })
  // 页面级接口走按页构建的 provider，只挑本页字段；/api/v1/snapshot 仍走全量聚合器
  registerPageDataRoutes(app, { pageDataProvider })
  registerChannelsRoutes(app, { channelStatusProvider })
  registerAgentCardRoutes(app, { listCards: storyContextCardsProvider })
  registerAgentCatalogRoutes(app, {
    modelsProvider: () => agentModelCapabilities.listModels(),
  })
  registerAgentSessionRoutes(app, {
    sessions: agentSessions,
    appSettings,
    orchestrator: agentOrchestrator,
  })
  // 空工作区从 0 到 1：创建最小 Story 骨架，供实例页启动 CodeBuddy 后用 /start 补全
  registerStoryRoutes(app, {
    workspacesRoot,
    workspaces: () => workspaceBindings.listWorkspaceSummaries(),
    onWorkspaceChanged: notifier.workspaceChanged,
    // 请求未带 TAPD 来源时按工作区绑定表反查，保证骨架一创建就带上需求 ID
    resolveWorkspaceBinding: async (workspaceName) => {
      const bindings = await workspaceBindings.list()
      const binding = bindings.find((item) => item.workspaceName === workspaceName)
      if (!binding) return undefined
      return {
        tapdStoryId: binding.tapdStoryId,
        ...(binding.tapdUrl ? { tapdUrl: binding.tapdUrl } : {}),
        ...(binding.storyTitle ? { storyTitle: binding.storyTitle } : {}),
      }
    },
  })

  // 允许本站被工作台等本地页面以 iframe 嵌入：
  // 移除可能存在的 X-Frame-Options，并用 CSP frame-ancestors 显式放开回环来源。
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.removeHeader('X-Frame-Options')
    reply.header(
      'Content-Security-Policy',
      "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*;",
    )
    return payload
  })

  app.addHook('onRequest', async (request, reply) => {
    // 非 API 请求（静态资源、SPA 路由）不参与权限边界
    if (!request.url.startsWith('/api/')) return
    // 白名单放行：初始化状态接口、初始化提交、登录、健康检查、通道探测
    if (isSetupWhitelisted(request.method, request.url)) return

    const auth = await resolveAuthState(appSettings, options.token)
    // 未初始化（含「标记已初始化但密码为空」）时，白名单外 API 统一返回 503
    if (!auth.initialized || !auth.password) {
      return reply.code(503).send({
        error: { code: 'SETUP_REQUIRED', message: '需先完成初始化。' },
      })
    }

    const candidate = request.headers['x-devtask-token']
    if (typeof candidate !== 'string' || !tokenMatches(candidate, auth.password)) {
      return reply.code(401).send({
        error: { code: 'UNAUTHORIZED', message: 'A valid local access token is required.' },
      })
    }
  })

  app.post('/api/auth/login', async (request, reply) => {
    const auth = await resolveAuthState(appSettings, options.token)
    if (!auth.initialized || !auth.password) {
      // 登录本身在白名单内：无密码时按凭据无效处理（401），而非 503
      return reply
        .code(401)
        .send({ error: { code: 'UNAUTHORIZED', message: 'The access token is invalid.' } })
    }
    const parsed = loginRequestSchema.safeParse(request.body)
    if (!parsed.success || !tokenMatches(parsed.data.token, auth.password)) {
      return reply
        .code(401)
        .send({ error: { code: 'UNAUTHORIZED', message: 'The access token is invalid.' } })
    }
    return { authenticated: true }
  })

  if (existsSync(webDist)) {
    app.register(fastifyStatic, { root: webDist, wildcard: false })
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply
          .code(404)
          .send({ error: { code: 'NOT_FOUND', message: 'API route not found.' } })
      }
      return reply.type('text/html').sendFile('index.html')
    })
  }

  return app
}

/**
 * 把快照构建包装成单飞（single-flight）：
 * 同一时刻的并发请求共享同一次构建结果，构建结束后立即复位，
 * 因此不会缓存数据、也不会让页面看到过期快照。
 * @param provider 原始快照构建函数
 * @returns 带并发去重的快照获取函数
 */
function createSingleFlight<TArgs extends unknown[], TResult>(
  provider: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  const inflight = new Map<string, Promise<TResult>>()
  return (...args: TArgs) => {
    // 参数（如是否强制刷新）不同的请求不能互相复用结果
    const key = JSON.stringify(args)
    let pending = inflight.get(key)
    if (!pending) {
      pending = provider(...args).finally(() => inflight.delete(key))
      inflight.set(key, pending)
    }
    return pending
  }
}

export async function startServer(): Promise<void> {
  // 不再读取/生成 control-panel-token 文件：密码来自配置表，由认证钩子实时读取。
  // 启动顺序：settings 文件 → 数据目录 → 数据库文件。所有 store 已迁到 SQLite，
  // 这里先把旧 JSON 备份改名、再建库；重复启动不会重复备份（见 initializeStorage）。
  const { backup } = initializeStorage()
  // 启动期字段统一从 app_settings 读取；DB 为空时回退环境变量/平台默认值。
  const appSettings = new AppSettingsStore(getDataDirectory())
  const workspacesRoot = getWorkspacesRoot(appSettings)
  const cacheDirectory = resolveCacheDirectory(undefined, appSettings)
  const storyServiceSupervisor = createStoryServiceSupervisor(
    workspacesRoot,
    getDataDirectory(),
    appSettings,
  )
  // 启动扫描与业务路由共用同一 store 实例，确保启动时写入的派生数据立即可见
  const workspaceBindings = new WorkspaceBindingStore(getDataDirectory())
  const cronMappings = new CronMappingStore(getDataDirectory())
  const codeBuddyApi = new CodeBuddyApi()
  const scheduledTasks = new ScheduledTaskClient(codeBuddyApi)
  const serviceMonitor = new ServiceMonitor({ supervisor: storyServiceSupervisor, workspacesRoot })
  let pageNotifier: PageChangeNotifier | undefined
  const app = buildServer({
    storyServiceSupervisor,
    workspacesRoot,
    cronMappingStore: cronMappings,
    workspaceBindingStore: workspaceBindings,
    scheduledTaskClient: scheduledTasks,
    codeBuddyApi,
    serviceMonitor,
    onPageChangeReady: (notifier) => {
      pageNotifier = notifier
    },
  })
  const port = Number(process.env.PORT ?? 7788)
  const host = process.env.HOST ?? '127.0.0.1'

  app.addHook('onClose', async () => {
    serviceMonitor.stop()
  })

  await app.listen({ port, host })
  app.log.info(
    {
      host,
      port,
      dataDirectory: getDataDirectory(),
      cacheDirectory,
      backedUpLegacyFiles: backup.files,
      storyServiceLauncher: resolveStoryServiceLauncherFromConfig(process.env, appSettings),
    },
    'DevTask Console server started',
  )
  serviceMonitor.start()

  void (async () => {
    // 启动后扫一次工作区目录并写 DB，作为常规读路径的派生数据来源；失败不阻塞监听；
    // 内容变化并提交成功后触发统一页面失效
    await syncWorkspaceScanOnStartup(workspacesRoot, workspaceBindings, app.log, () =>
      pageNotifier?.workspaceChanged(),
    )
    try {
      const recoverCandidates = (await storyServiceSupervisor.list()).some(
        (service) => service.status !== 'stopped',
      )
      await storyServiceSupervisor.recoverPersistedServices(workspacesRoot)
      if (recoverCandidates) pageNotifier?.serviceChanged()
      // 恢复顺序固定：先恢复服务与 owner，再重新启用被停服暂停的任务
      const result = await restoreCronOwners({
        mappings: cronMappings,
        supervisor: storyServiceSupervisor,
        client: scheduledTasks,
        // 恢复流程发现 owner 缺失时经 ACP 重建专属会话，不兜底主会话
        api: codeBuddyApi,
        log: (message) => app.log.info({ code: 'CRON_OWNER_RECOVERY' }, message),
        onSessionMutated: ({ storyId, sessionId, created }) => {
          pageNotifier?.cronChanged()
          if (created) {
            invalidateSessionsCache(storyId)
            return
          }
          if (sessionId) {
            invalidateSessionReplay(storyId, sessionId)
            invalidateSessionCost(storyId, sessionId)
          }
          invalidateLiveSession(storyId)
        },
      })
      if (result.restored.length || result.failed.length) {
        pageNotifier?.cronChanged()
        app.log.info(
          {
            restored: result.restored.length,
            skipped: result.skipped.length,
            failed: result.failed.length,
          },
          'Cron owner recovery finished',
        )
      }
    } catch (error) {
      app.log.error({ error }, 'Unable to recover persisted Story services')
    }
  })()
}

const serverEntrypoint = fileURLToPath(import.meta.url)
if (process.argv.slice(1).some((argument) => resolve(argument) === serverEntrypoint)) {
  await startServer()
}
