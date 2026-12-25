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
  clearCachedReplaySnapshot,
  invalidateLiveSession,
  invalidateSessionCost,
  invalidateSessionList,
  invalidateSessionReplay,
  invalidateSessionsCache,
  invalidateStorySessionDetails,
  getReplayLogSink,
  setReplayLogSink,
  type ReplayLogCode,
  type ReplayLogPayload,
  type ReplayLogSink,
} from './aggregator/sessions-cache.js'
import {
  clearReplyConfirmations,
  clearReplyConfirmation,
  clearStoryReplyConfirmations,
  confirmFromUpdate,
} from './aggregator/reply-confirm.js'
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
import { refreshWorkspaceIncremental, syncWorkspaceRegistry } from './workspaces/scan-sync.js'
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
import { AcpConnectionOwner } from './services/acp-connection-owner.js'
import { AcpTurnManager, type UpstreamReconnectLog } from './services/acp-turn-manager.js'
import { ScheduledTaskClient } from './services/scheduled-tasks.js'
import { CronExecutionReader } from './services/cron-executions.js'
import { CronService } from './services/cron/cron-service.js'
import { ServiceMonitor } from './services/service-monitor.js'
import { registerCronRoutes } from './routes/crons.js'
import { registerStoryServiceRoutes } from './routes/story-services.js'
import { registerUploadRoutes } from './routes/uploads.js'
import { registerCodeBuddySessionRoutes } from './routes/codebuddy-sessions.js'
import {
  registerAcpRoutes,
  type AcpReplayErrorLog,
  type AcpReplaySourceResolver,
} from './routes/acp.js'
import { registerFsSearchRoutes } from './routes/fs-search.js'
import { registerInstanceFilesRoutes } from './routes/instance-files.js'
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
import { acquireRuntimeOwnership } from './runtime/data-directory-ownership.js'

/**
 * 不产生新对话消息或用量变化的 ACP 控制/恢复方法：
 * 交互结束后不回退清空 replay 或 cost 缓存，避免切换会话时刚预热的缓存被自己销毁。
 */
const ACP_NON_CONTENT_METHODS = new Set([
  'initialize',
  'session/resume',
  'session/load',
  'session/cancel',
  'session/set_model',
  'session/set_mode',
  'session/set_config_option',
])

export interface ServerOptions {
  /**
   * 访问令牌（仅测试注入用）。注入后即为唯一校验基准，并视为已完成初始化：
   * 这样依赖 ServerOptions.token 的存量测试无需写 DB 即可访问受保护 API。
   * 生产路径不注入，改从 app_settings 表读取 password/initialized。
   */
  token?: string
  logger?: boolean
  /**
   * 可选的日志输出流：设置后所有日志以 JSON 行写入该 Writable（测试可注入内存流捕获日志）。
   * 未设置时沿用 Fastify/Pino 默认 stdout 行为（再叠加下方 `replayLogSink` 显式注入的选项）。
   */
  logStream?: NodeJS.WritableStream
  /**
   * 可选的回放日志回调（测试可注入以便确定性地断言日志码与载荷）；
   * 未提供时默认接入应用日志器 `app.log.warn({ code, ...payload })`。
   */
  replayLogSink?: ReplayLogSink
  /**
   * 可选的 ACP 回放采集错误日志回调（帧解析 / 回调异常）；未提供时默认接入 `app.log.warn({ code, ... })`。
   */
  logAcpReplayError?: (info: AcpReplayErrorLog) => void
  /** 空闲 ACP 连接回收宽限期（毫秒）；测试可注入短值 */
  acpIdleReleaseMs?: number
  /** 增量缓存上限覆盖（条数 / 字节 / 保留时间）；测试可注入短值 */
  acpTrace?: Partial<import('./services/acp-turn-manager.js').AcpTraceLimits>
  /** 控制台代次覆盖（仅测试用；缺省 Date.now()，用于区分「旧进程」与「新进程」） */
  acpGeneration?: number
  /** 页面级 SSE 保活心跳间隔（毫秒）；测试可注入短值（<= 0 禁用） */
  acpSseHeartbeatMs?: number
  /** 回放空闲快照校准的安全宽限期（毫秒）；测试可注入短值 */
  acpIdleCalibrationGraceMs?: number
  /** 注入 Node 侧 ACP 连接所有者（测试可替换） */
  acpConnectionOwner?: AcpConnectionOwner
  /** 内部/生命周期回调：ACP 连接所有者与轮次管理器就绪后通知（供启动恢复复用共享连接） */
  onAcpReady?: (acp: { connectionOwner: AcpConnectionOwner; turnManager: AcpTurnManager }) => void
  /** 可选的 ACP 断线恢复日志回调（测试可捕获；缺省写入应用日志器，不含正文/审批内容/凭据） */
  logAcpReconnect?: (entry: UpstreamReconnectLog) => void
  /**
   * 可选：请求范围内稳定的事件来源标签（透传给 ACP 回放采集日志的 `source`）；缺省 `acp` / `acp-get`。
   * 与 ACP 路由的 `replaySource` 共用同一解析器类型。
   */
  replaySource?: AcpReplaySourceResolver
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
  /**
   * 启动就绪判定（仅运行生命周期注入）：返回 false 时，除登录/初始化/健康检查外的
   * 业务 API 返回 503 SERVER_STARTING；单独 buildServer 不传该选项，不产生副作用。
   */
  startupReady?: () => boolean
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
 * 启动未就绪阶段允许访问的接口白名单：登录、初始化（setup-status/setup-config/setup）与健康检查。
 * 其余业务 API 在恢复完成前返回 `503 SERVER_STARTING`。
 * @param method HTTP 方法
 * @param urlWithQuery 原始请求 URL
 * @returns 命中白名单返回 true
 */
function isStartupWhitelisted(method: string, urlWithQuery: string): boolean {
  const path = urlWithQuery.split('?')[0]
  if (path === '/api/auth/login') return true
  if (path === '/api/v1/setup-status' && method === 'GET') return true
  if (path === '/api/v1/setup-config' && method === 'GET') return true
  if (path === '/api/v1/setup' && method === 'POST') return true
  return path === '/api/v1/health' && method === 'GET'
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

/**
 * 把错误整理为可安全写入日志的摘要：只保留 name 与 message，不附带事件正文/凭据等上下文。
 * @param error 任意异常值
 * @returns 摘要对象（非 Error 时 message 为字符串化结果）
 */
function describeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { name: 'Error', message: String(error) }
}

/**
 * 输出一条回放结构化日志：把缓存层日志码与元信息载荷写入应用日志器。
 * 载荷只含需求/会话 ID、来源、数量、字节与回退原因，不包含消息正文或凭据；
 * 日志回调异常被吞掉，不影响缓存主流程。
 * @param app Fastify 应用实例（提供 app.log）
 * @param code 回放日志码
 * @param payload 回放日志元信息载荷
 * @returns 无返回值
 */
function logReplayEvent(
  app: FastifyInstance,
  code: ReplayLogCode,
  payload: ReplayLogPayload,
): void {
  try {
    app.log.warn({ code, ...payload }, 'Replay cache event')
  } catch {
    // 日志输出异常不得影响缓存主流程
  }
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logStream
      ? { level: 'info', stream: options.logStream }
      : (options.logger ?? true),
  })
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
  // 注意：单独构建应用不执行会话恢复、不修改任何会话/消息状态，也不启动后台任务；
  // 恢复由运行生命周期在取得目录运行权、构建应用并确认可监听之后执行（R06）。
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
      // job 成功后同步派生数据：让所有读 DB 的绑定校验立即看到最新结果；
      // 仅在派生数据真实变化并提交后触发页面失效（202/终态不提前失效）。
      // Remove 只影响被移除项目所在的工作区：增量重读该工作区并只更新对应行，不清空全部工作区缓存。
      syncWorkspacesAfterInit: async ({ workspaceName, mode }) => {
        if (mode === 'Remove') {
          await refreshWorkspaceIncremental(
            workspacesRoot,
            workspaceBindings,
            workspaceName,
            (msg) => console.warn(msg),
            {
              entryLabel: '工作区移除增量同步',
              onChanged: () => pageChangeState.notifier?.workspaceChanged(),
            },
          )
          return
        }
        await syncWorkspaceRegistry(workspacesRoot, workspaceBindings, (msg) => console.warn(msg), {
          entryLabel: '工作区初始化同步',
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
  const hasCustomPageDataProvider = Boolean(options.pageDataProvider)
  const hasCustomSnapshotProvider = Boolean(options.snapshotProvider)
  const webDist = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist')
  const ensureStoryService = async (
    storyId: string,
    ensureArgs?: { allowStopped?: boolean },
  ): Promise<StoryService> => {
    // 先记录停服代次：若请求在途期间用户触发了停服，后续不得返回运行中或唤醒该服务
    const stopGeneration = storyServiceSupervisor.getStopGeneration?.(storyId)
    // 优先直接查询运行态登记表；已运行直接复用，已停止且禁止唤醒时立即拒绝，不触发快照聚合
    const inspected =
      (await storyServiceSupervisor.inspect?.(storyId)) ??
      (await storyServiceSupervisor.get?.(storyId))
    if (inspected?.status === 'stopped' && ensureArgs?.allowStopped === false) {
      throw new StoryServiceStoppedError(storyId)
    }
    if (inspected?.status === 'running') {
      if (
        stopGeneration !== undefined &&
        storyServiceSupervisor.getStopGeneration?.(storyId) !== stopGeneration
      ) {
        throw new StoryServiceStoppedError(storyId)
      }
      return inspected
    }
    let workspacePath = inspected?.cwd
    if (!workspacePath) {
      // 仅在需要补查工作区路径时读取轻量本地实例视图，严禁在会话/ACP 查询链路触发全量快照；
      // 若测试仅注入旧 snapshotProvider 而未注入 pageDataProvider，则保留兼容兜底
      const instancesView =
        hasCustomPageDataProvider || !hasCustomSnapshotProvider
          ? await pageDataProvider('instances', false)
          : await snapshotProvider(false)
      const requirement = instancesView.requirements.find((item) => item.storyId === storyId)
      if (!requirement?.workspacePath) {
        throw new StoryWorkspaceUnavailableError()
      }
      workspacePath = resolve(workspacesRoot, requirement.workspacePath)
    }
    const ensureOptions: EnsureRunningOptions | undefined =
      ensureArgs?.allowStopped === false || stopGeneration !== undefined
        ? {
            ...(ensureArgs?.allowStopped === false ? { allowStopped: false } : {}),
            ...(stopGeneration !== undefined ? { ifStopGeneration: stopGeneration } : {}),
          }
        : undefined
    return ensureOptions
      ? storyServiceSupervisor.ensureRunning(storyId, workspacePath, workspacesRoot, ensureOptions)
      : storyServiceSupervisor.ensureRunning(storyId, workspacePath, workspacesRoot)
  }
  const cronExecutions =
    options.cronExecutionReader ?? new CronExecutionReader(workspacesRoot, scheduledTasks)
  // 控制台侧脱敏日志（只含元信息，不含正文、审批内容或凭据）
  const logAcpReconnect = (entry: UpstreamReconnectLog): void => {
    try {
      if (options.logAcpReconnect) options.logAcpReconnect(entry)
      else app.log.warn(entry, 'ACP upstream reconnect')
    } catch {
      // 日志输出异常不影响恢复流程
    }
  }
  /** 轮次管理器引用：连接所有者的释放回调在装配完成后才会被触发（闭包延迟读取） */
  const acpTurnRef: { manager?: AcpTurnManager } = {}
  const acpConnectionOwner =
    options.acpConnectionOwner ??
    new AcpConnectionOwner({
      ensureStoryService,
      api: codeBuddyApi,
      ...(options.acpIdleReleaseMs !== undefined
        ? { idleReleaseMs: options.acpIdleReleaseMs }
        : {}),
      // 连接释放（空闲/停止/替换/关闭）按归属清理轮次管理器的订阅、计时器与缓冲
      onReleased: (storyId, info) => {
        try {
          if (info.reason === 'idle') {
            // 空闲释放：只保留通知流，不清理会话归属与缓冲
            return
          }
          if (info.reason === 'replaced') {
            // 连接替换（如跨会话切换旋转连接）：平滑重开通知流接入新 connectionId，避免误报缺口或退避
            acpTurnRef.manager?.onConnectionReplaced(storyId, info.connectionId)
            return
          }
          acpTurnRef.manager?.cleanupStory(storyId)
        } catch {
          // 清理异常不影响关闭/释放主流程
        }
      },
      log: (entry) => {
        try {
          app.log.info(entry, 'ACP connection lifecycle')
        } catch {
          // 日志异常不影响连接流程
        }
      },
    })
  const turnManagerOptions = {
    ...(options.acpTrace !== undefined
      ? {
          trace: {
            maxEvents: options.acpTrace.maxEvents,
            maxBytes: options.acpTrace.maxBytes,
            retentionMs: options.acpTrace.retentionMs,
          },
        }
      : {}),
    ...(options.acpGeneration !== undefined ? { generation: options.acpGeneration } : {}),
    ...(options.acpIdleCalibrationGraceMs !== undefined
      ? { idleCalibrationGraceMs: options.acpIdleCalibrationGraceMs }
      : {}),
  }
  const acpTurnManager = new AcpTurnManager({
    ensureStoryService,
    api: codeBuddyApi,
    connectionOwner: acpConnectionOwner,
    // 断线恢复结构化日志：只记录方向、原因码、重连结果、补齐数量与终态来源，不含正文/审批内容/凭据
    logReconnect: logAcpReconnect,
    // 被单独跳过的配置子项：只记录配置标识与原因，不含配置值或正文
    logConfigSkip: (entry) => app.log.warn(entry, 'ACP config sub-option skipped'),
    // 托管轮次（受理 / 落定）改变会话列表内容：只清该 Story 的列表缓存让下次读取重新拉取；
    // 不用 invalidateSessionsCache（会连同回放增量 / 待合并队列一起清，丢失页面正在观看的当前轮次回放）
    onSessionMutated: ({ storyId, sessionId }) => {
      invalidateSessionList(storyId)
      clearCachedReplaySnapshot(storyId, sessionId)
    },
    // 增量缓存/订阅者溢出日志（脱敏）
    logOverflow: (entry) => {
      try {
        app.log.warn(entry, 'ACP trace cache overflow')
      } catch {
        // 日志异常不影响主流程
      }
    },
    // 页面级 SSE 订阅者诊断日志（慢订阅者/写背压/断开，脱敏）
    logSubscriber: (entry) => {
      try {
        app.log.warn(entry, 'ACP event subscriber')
      } catch {
        // 日志异常不影响主流程
      }
    },
    ...turnManagerOptions,
  })
  acpTurnRef.manager = acpTurnManager
  options.onAcpReady?.({ connectionOwner: acpConnectionOwner, turnManager: acpTurnManager })
  app.addHook('onClose', async () => {
    // 关闭顺序（ADR-0014）：先停止接收并等待后台任务与轮次收敛，再释放连接句柄与运行权（不发上游请求）
    await acpTurnManager.close()
    acpConnectionOwner.releaseAll()
  })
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
    connectionOwner: acpConnectionOwner,
    isStoryAcpBusy: createStoryAcpBusyChecker(acpTurnManager, acpConnectionOwner),
    log: options.cronLog ?? ((message) => app.log.warn(message)),
    // 后台 ACP（派发 / 专属会话重建）改变会话回放/用量或新增会话时失效会话缓存
    onSessionMutated: ({ storyId, sessionId, created }) => {
      notifier.cronChanged()
      if (created) {
        invalidateSessionsCache(storyId)
        clearStoryReplyConfirmations(storyId)
        return
      }
      if (sessionId) {
        invalidateSessionReplay(storyId, sessionId)
        clearReplyConfirmation(storyId, sessionId)
        invalidateSessionCost(storyId, sessionId)
      } else {
        invalidateStorySessionDetails(storyId)
        clearStoryReplyConfirmations(storyId)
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
  // 回放可观测性：把缓存层的结构化回放日志接入应用日志器（只记录元信息，不含正文/凭据）。
  // 缓存模块通过可替换的全局 sink 输出日志，这里在装配时绑定到本 app 的日志器。
  const replayLogSink: ReplayLogSink = (code, payload) => logReplayEvent(app, code, payload)
  const installedReplayLogSink = options.replayLogSink ?? replayLogSink
  setReplayLogSink(installedReplayLogSink)
  app.addHook('onClose', async () => {
    // 恢复全局回放日志 sink：仅当当前 sink 仍是本 app 安装的那个时才清空，
    // 避免多实例（如并发测试）关闭时误清另一个仍在运行的实例安装的 sink
    if (getReplayLogSink() === installedReplayLogSink) setReplayLogSink(undefined)
  })
  const logAcpReplayError: (info: AcpReplayErrorLog) => void =
    options.logAcpReplayError ??
    ((info) => {
      app.log.warn(
        {
          code: info.code,
          storyId: info.storyId,
          method: info.method,
          source: info.source,
          // 仅记录错误名与消息，不记录请求/响应载荷（避免正文与凭据外泄）
          error: describeError(info.error),
        },
        'ACP replay collection error',
      )
    })
  app.addHook('onClose', async () => {
    invalidateSessionsCache()
    // 释放轻量回复确认宽限定时器：避免服务关闭后残留定时器（含测试进程）误触发超时回退
    clearReplyConfirmations()
    await agentOrchestrator.shutdown()
  })

  // 定时巡检路由与 MCP 工具共用同一用例服务
  registerCronRoutes(app, { cronService, onCronsChanged: notifier.cronChanged })
  registerStoryServiceRoutes(app, {
    supervisor: storyServiceSupervisor,
    onServiceReleased: (storyId) => {
      // 实例停止/释放：先把该实例的轮次收敛为已取消（不自动重发、不谎报完成），
      // 再按归属清理订阅/计时器/缓冲与连接（不向已停止实例发任何请求）
      acpTurnManager.onStoryStopped(storyId)
      acpConnectionOwner.markStopped(storyId)
    },
    // 实例重新启动：恢复连接资格并递增实例代次，后续发送/订阅可重新 initialize；旧代次游标一律失效
    onServiceStarted: (storyId) => {
      acpTurnManager.onStoryRestarted(storyId)
      acpConnectionOwner.markRunning(storyId)
    },
    ...(options.serviceMonitor ? { monitor: options.serviceMonitor } : {}),
    mappings: cronMappings,
    client: scheduledTasks,
    workspacesRoot,
    snapshotProvider,
    onServiceChanged: notifier.serviceChanged,
  })
  registerUploadRoutes(app, { ensureStoryService })
  registerFsSearchRoutes(app, { ensureStoryService, api: codeBuddyApi })
  registerInstanceFilesRoutes(app, { ensureStoryService, api: codeBuddyApi })
  registerCodeBuddySessionRoutes(app, {
    supervisor: storyServiceSupervisor,
    ensureStoryService,
    api: codeBuddyApi,
    mappings: cronMappings,
    deleteSession: (port, sessionId, cwd) => scheduledTasks.deleteSession(port, sessionId, cwd),
    invalidateSessionsCache,
    connectionOwner: acpConnectionOwner,
    turnManager: acpTurnManager,
    isCronSessionBusy: (storyId, sessionId) =>
      acpConnectionOwner.isCronSessionBusy(storyId, sessionId),
    // 会话删除：按归属清理该会话的订阅、计时器与缓冲（不影响同需求其他会话）
    onSessionDeleted: ({ storyId, sessionId }) => {
      acpTurnManager.cleanupSession(storyId, sessionId)
    },
    hasActiveTurn: (storyId, sessionId) =>
      acpTurnManager.hasActiveSessionTurn(storyId, sessionId, { includeUnconfirmed: true }),
  })
  registerAcpRoutes(app, {
    supervisor: storyServiceSupervisor,
    ensureStoryService,
    api: codeBuddyApi,
    connectionOwner: acpConnectionOwner,
    turnManager: acpTurnManager,
    ...(options.acpSseHeartbeatMs !== undefined
      ? { sseHeartbeatMs: options.acpSseHeartbeatMs }
      : {}),
    logAcpSubscriber: (entry) => {
      try {
        app.log.warn(entry, 'ACP event subscriber')
      } catch {
        // 日志异常不影响 SSE 流程
      }
    },
    onTurnSessionUpdate: (input) =>
      // GET 通知流与 POST 提示词流统一进入轮次管理器：按活动轮次归属、共享回放去重与页面 SSE。
      acpTurnManager.collect({
        source: input.source,
        storyId: input.storyId,
        sessionId: input.sessionId,
        event: input.event,
        update: input.update,
      }),
    // 帧解析 / 采集回调异常的结构化日志（不中断透传）
    logReplayError: logAcpReplayError,
    ...(options.replaySource ? { replaySource: options.replaySource } : {}),
    // 只读观察默认 append 路径采集到的会话更新：轻量回复宽限窗口内收到该会话的助手消息分片或会话结束事件即确认
    onReplayUpdateApplied: ({ storyId, sessionId, update }) => {
      confirmFromUpdate(storyId, sessionId, update)
    },
    onAcpExchange: ({ storyId, method, sessionId, collected, appendedCount, fallback, failed }) => {
      // 恢复/加载/初始化/取消/设置类请求不产生新对话消息或用量变化：
      // 避免切换会话调 session/resume（或回退 session/load）时反手清掉刚预热的 replay 与 cost 缓存，
      // 造成下次切回必然 cache miss 并重打上游。
      if (ACP_NON_CONTENT_METHODS.has(method)) {
        if (fallback && sessionId) {
          invalidateSessionReplay(storyId, sessionId)
          clearReplyConfirmation(storyId, sessionId)
        }
        if (method === 'session/resume' || method === 'session/load') {
          invalidateLiveSession(storyId)
        }
        return
      }
      // 对话类请求（prompt/new 等）会改回放与用量：用量与实时缓存无论是否保留回放增量都要失效；
      // 回放：session/new 与无 sessionId 请求全 Story 清；有 sessionId 的写操作在采集到事件且追加成功时
      // 保留回放增量（路由层已写入回放缓存），未采集到事件 / 流异常 / 追加 fallback 时回退清空该会话回放
      if (method === 'session/new' || !sessionId) {
        invalidateStorySessionDetails(storyId)
        clearStoryReplyConfirmations(storyId)
        invalidateLiveSession(storyId)
      } else {
        const keepReplayIncrement = collected && appendedCount > 0 && !fallback && !failed
        if (!keepReplayIncrement) {
          invalidateSessionReplay(storyId, sessionId)
          // 回放已被清空：清理该会话残留的轻量回复待确认标记，避免超时后重复回退
          clearReplyConfirmation(storyId, sessionId)
        }
        invalidateSessionCost(storyId, sessionId)
        invalidateLiveSession(storyId)
      }
      // session/new 会在列表里多出一条会话，清该 Story 列表缓存让下次读取重新拉取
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
    // 启动恢复期间：仅登录、初始化与健康检查白名单可用，其余业务 API 返回 503
    if (
      options.startupReady &&
      !options.startupReady() &&
      !isStartupWhitelisted(request.method, request.url)
    ) {
      return reply.code(503).send({
        error: { code: 'SERVER_STARTING', message: '控制台正在启动恢复，请稍后重试。' },
      })
    }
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

function createStoryAcpBusyChecker(
  turnManager: AcpTurnManager,
  connectionOwner: AcpConnectionOwner,
): (storyId: string) => boolean {
  return (storyId: string) =>
    turnManager.hasActiveStoryTurn(storyId) ||
    connectionOwner.getBusyOwner(storyId)?.kind === 'turn' ||
    connectionOwner.isControlBusy(storyId)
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

/** 启动运行生命周期选项 */
export interface StartConsoleServerOptions extends ServerOptions {
  /** 监听端口；缺省读 PORT 或 7788（测试可传 0） */
  port?: number
  /** 监听地址；缺省读 HOST 或 127.0.0.1 */
  host?: string
  /** 目录运行权竞争重试窗口（毫秒），默认 2000 */
  ownershipRetryWindowMs?: number
  /** 目录运行权重试间隔（毫秒），默认 200 */
  ownershipRetryIntervalMs?: number
  /** 就绪后是否启动后台监控/扫描/恢复任务（生产 startServer 传 true；测试默认 false） */
  backgroundTasks?: boolean
}

/** 运行中的控制台服务句柄 */
export interface RunningConsoleServer {
  /** Fastify 应用实例（已监听且已就绪） */
  app: FastifyInstance
  /** 实际监听端口 */
  port: number
  /** 监听地址 */
  host: string
  /** 数据目录 */
  dataDirectory: string
  /** 正常关闭：停止接收写入/后台调度、收敛在途工作与会话，再释放目录运行权 */
  close(): Promise<void>
}

/**
 * 以受控生命周期启动控制台服务：
 * 取得**目录运行权** → 初始化存储、构建应用 → 监听确认端口 → 恢复遗留会话 → 开放业务请求。
 *
 * 就绪前仅登录/初始化/健康检查白名单可用，其余业务 API 返回 503 SERVER_STARTING；
 * 竞争运行权、端口占用或会话恢复失败都会关闭应用并释放运行权，不改动活动会话。
 *
 * @param options 启动选项（继承 buildServer 的可注入依赖，可指定端口与后台任务开关）
 * @returns 运行中的服务句柄
 */
export async function startConsoleServer(
  options: StartConsoleServerOptions = {},
): Promise<RunningConsoleServer> {
  const dataDirectory = options.dataDirectory ?? getDataDirectory()
  const ownership = await acquireRuntimeOwnership(dataDirectory, {
    ...(options.ownershipRetryWindowMs !== undefined
      ? { retryWindowMs: options.ownershipRetryWindowMs }
      : {}),
    ...(options.ownershipRetryIntervalMs !== undefined
      ? { retryIntervalMs: options.ownershipRetryIntervalMs }
      : {}),
  })
  let app: FastifyInstance | undefined
  let serviceMonitor: ServiceMonitor | undefined
  let ready = false
  try {
    const { backup } = initializeStorage(dataDirectory)
    const appSettings = options.appSettingsStore ?? new AppSettingsStore(dataDirectory)
    const workspacesRoot = options.workspacesRoot ?? getWorkspacesRoot(appSettings)
    const cacheDirectory = resolveCacheDirectory(undefined, appSettings)
    const storyServiceSupervisor =
      options.storyServiceSupervisor ??
      createStoryServiceSupervisor(workspacesRoot, dataDirectory, appSettings)
    const workspaceBindings =
      options.workspaceBindingStore ?? new WorkspaceBindingStore(dataDirectory)
    const cronMappings = options.cronMappingStore ?? new CronMappingStore(dataDirectory)
    const codeBuddyApi = options.codeBuddyApi ?? new CodeBuddyApi()
    const scheduledTasks = options.scheduledTaskClient ?? new ScheduledTaskClient(codeBuddyApi)
    serviceMonitor =
      options.serviceMonitor ??
      new ServiceMonitor({ supervisor: storyServiceSupervisor, workspacesRoot })
    const agentSessions = options.agentSessionStore ?? new AgentSessionStore(dataDirectory)
    let pageNotifier: PageChangeNotifier | undefined
    let acpRuntime: { connectionOwner: AcpConnectionOwner; turnManager: AcpTurnManager } | undefined

    app = buildServer({
      ...options,
      dataDirectory,
      workspacesRoot,
      appSettingsStore: appSettings,
      storyServiceSupervisor,
      workspaceBindingStore: workspaceBindings,
      cronMappingStore: cronMappings,
      codeBuddyApi,
      scheduledTaskClient: scheduledTasks,
      serviceMonitor,
      agentSessionStore: agentSessions,
      startupReady: () => ready,
      onPageChangeReady: (notifier) => {
        pageNotifier = notifier
        options.onPageChangeReady?.(notifier)
      },
      onAcpReady: (acp) => {
        acpRuntime = acp
        options.onAcpReady?.(acp)
      },
    })
    const runningApp = app
    runningApp.addHook('onClose', async () => {
      if (typeof serviceMonitor?.stop === 'function') serviceMonitor.stop()
      await ownership.release()
    })

    const port = options.port ?? Number(process.env.PORT ?? 7788)
    const host = options.host ?? process.env.HOST ?? '127.0.0.1'
    await runningApp.listen({ port, host })
    const address = runningApp.server.address()
    const listeningPort = address && typeof address === 'object' ? address.port : Number(port)

    // 取得运行权并确认可监听后才恢复遗留会话；恢复期间业务请求仍被就绪门槛挡住
    const recovery = await Promise.resolve(agentSessions.recoverInterruptedSessions())
    if (recovery.recoveredSessionIds.length || recovery.recoveredMessageIds.length) {
      runningApp.log.info(
        {
          recoveredSessions: recovery.recoveredSessionIds.length,
          recoveredMessages: recovery.recoveredMessageIds.length,
        },
        'Recovered interrupted Bear Agent sessions on startup',
      )
    }
    ready = true
    runningApp.log.info(
      {
        host,
        port: listeningPort,
        dataDirectory,
        cacheDirectory,
        backedUpLegacyFiles: backup.files,
        storyServiceLauncher: resolveStoryServiceLauncherFromConfig(process.env, appSettings),
      },
      'DevTask Console server started',
    )

    if (options.backgroundTasks) {
      if (typeof serviceMonitor.start === 'function') serviceMonitor.start()
      void (async () => {
        await syncWorkspaceScanOnStartup(workspacesRoot, workspaceBindings, runningApp.log, () =>
          pageNotifier?.workspaceChanged(),
        )
        try {
          const recoverCandidates = (await storyServiceSupervisor.list()).some(
            (service) => service.status !== 'stopped',
          )
          await storyServiceSupervisor.recoverPersistedServices(workspacesRoot)
          if (recoverCandidates) pageNotifier?.serviceChanged()
          const result = await restoreCronOwners({
            mappings: cronMappings,
            supervisor: storyServiceSupervisor,
            client: scheduledTasks,
            api: codeBuddyApi,
            ...(acpRuntime
              ? {
                  connectionOwner: acpRuntime.connectionOwner,
                  isStoryAcpBusy: createStoryAcpBusyChecker(
                    acpRuntime.turnManager,
                    acpRuntime.connectionOwner,
                  ),
                }
              : {}),
            log: (message) => runningApp.log.info({ code: 'CRON_OWNER_RECOVERY' }, message),
            onSessionMutated: ({ storyId, sessionId, created }) => {
              pageNotifier?.cronChanged()
              if (created) {
                invalidateSessionsCache(storyId)
                clearStoryReplyConfirmations(storyId)
                return
              }
              if (sessionId) {
                invalidateSessionReplay(storyId, sessionId)
                clearReplyConfirmation(storyId, sessionId)
                invalidateSessionCost(storyId, sessionId)
              } else {
                // 拿不到具体 sessionId：与 cron 回调一致，按需求清空全部会话回放与用量，并清理该需求确认标记
                invalidateStorySessionDetails(storyId)
                clearStoryReplyConfirmations(storyId)
              }
              invalidateLiveSession(storyId)
            },
          })
          if (result.restored.length || result.failed.length) {
            pageNotifier?.cronChanged()
            runningApp.log.info(
              {
                restored: result.restored.length,
                skipped: result.skipped.length,
                failed: result.failed.length,
              },
              'Cron owner recovery finished',
            )
          }
        } catch (error) {
          runningApp.log.error({ error }, 'Unable to recover persisted Story services')
        }
      })()
    }

    return {
      app: runningApp,
      port: listeningPort,
      host,
      dataDirectory,
      close: async () => {
        ready = false
        if (typeof serviceMonitor?.stop === 'function') serviceMonitor.stop()
        await runningApp.close()
        await ownership.release()
      },
    }
  } catch (error) {
    ready = false
    if (app) {
      try {
        await app.close()
      } catch {
        // 启动失败路径忽略关闭噪声
      }
    }
    if (typeof serviceMonitor?.stop === 'function') serviceMonitor.stop()
    await ownership.release()
    throw error
  }
}

/**
 * 生产入口：启动控制台并运行后台监控/扫描/恢复任务（进程保持存活由监听句柄维持）。
 * @returns 无返回值（监听期间保持）
 */
export async function startServer(): Promise<void> {
  await startConsoleServer({ backgroundTasks: true })
}

const serverEntrypoint = fileURLToPath(import.meta.url)
if (process.argv.slice(1).some((argument) => resolve(argument) === serverEntrypoint)) {
  await startServer()
}
