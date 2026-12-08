import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import multipart from '@fastify/multipart'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loginRequestSchema, type BoardResponse, type Snapshot } from '@devtask/shared'
import {
  buildCronFacts,
  createCachedSnapshotProvider,
  getWorkspacesRoot,
  type CronFacts,
  type SnapshotCacheStore,
  type SnapshotSegment,
} from './aggregator/snapshot.js'
import { SnapshotCache } from './aggregator/snapshot-cache.js'
import { buildBoard } from './aggregator/board.js'
import {
  BoardCache,
  createCachedBoardProvider,
  type BoardCacheLike,
} from './aggregator/board-cache.js'
import { DevOpsAdapter } from './integrations/devops.js'
import { GitLabAdapter } from './integrations/gitlab.js'
import { TapdAdapter } from './integrations/tapd.js'
import { ApplicationMappingStore } from './integrations/application-mappings.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { mcpClientRegistry } from './integrations/mcp-client.js'
import { getDataDirectory, loadOrCreateToken, tokenMatches } from './security/token-store.js'
import { SettingsStore } from './settings/settings-store.js'
import {
  createCachedCandidateProvider,
  RepositoryCandidatesCache,
} from './workspaces/repository-candidates-cache.js'
import { listRepositoryCandidates } from './workspaces/repository-candidates.js'
import { listWorkspaces } from './workspaces/registry.js'
import { WorkspaceInitializer } from './workspaces/initializer.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import { StoryServiceSupervisor, type StoryService } from './services/story-service-supervisor.js'
import {
  createHerdrLifecycle,
  createHerdrRunner,
  resolveStoryServiceLauncher,
} from './services/herdr-story-service.js'
import { createAppHcLifecycle, createCliRunner } from './services/app-hc-story-service.js'
import { CodeBuddyApi } from './services/codebuddy-api.js'
import { ScheduledTaskClient } from './services/scheduled-tasks.js'
import { CronExecutionReader } from './services/cron-executions.js'
import { AuditLog } from './services/audit-log.js'
import { CronDispatchStore } from './services/cron-dispatch.js'
import { ServiceMonitor } from './services/service-monitor.js'
import { registerCronRoutes } from './routes/crons.js'
import { registerStoryServiceRoutes } from './routes/story-services.js'
import { registerJobRoutes } from './routes/jobs.js'
import { registerUploadRoutes } from './routes/uploads.js'
import { registerDevOpsRoutes } from './routes/devops.js'
import { registerGitLabRoutes } from './routes/gitlab.js'
import { registerWorkspaceRoutes } from './routes/workspaces.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerBoardRoutes } from './routes/board.js'
import { registerApplicationMappingRoutes } from './routes/application-mappings.js'
import { registerSnapshotRoutes } from './routes/snapshot.js'
import { registerAuditRoutes } from './routes/audit.js'
import { registerStoryRoutes } from './routes/stories.js'
import { StoryWorkspaceUnavailableError } from './routes/errors.js'
import { restoreCronOwners } from './services/cron-recovery.js'
import { initializeStorage } from './storage/database.js'

export interface ServerOptions {
  token: string
  logger?: boolean
  /** 快照构建器；`force` 重建全部缓存段，`segments` 可按段定向失效。注入后完全接管，不套磁盘缓存 */
  snapshotProvider?: (force?: boolean, segments?: SnapshotSegment[]) => Promise<Snapshot>
  /** 快照磁盘缓存；测试可注入内存替身 */
  snapshotCache?: SnapshotCacheStore
  /** 看板 provider；注入后完全接管（不套文件缓存），测试可注入替身 */
  boardProvider?: (
    owner: string,
    includeReleased: boolean,
    force?: boolean,
  ) => Promise<BoardResponse>
  /** 看板文件缓存；测试可注入内存替身（需支持读写与失效） */
  boardCache?: BoardCacheLike
  /** 只读定时任务事实的构建器，测试时可注入替身 */
  cronFactsProvider?: () => Promise<CronFacts>
  /** 定时任务 locate 快照兜底失败时的日志回调，测试可注入替身 */
  cronLogSnapshotError?: (message: string) => void
  devOpsAdapter?: DevOpsAdapter
  gitLabAdapter?: GitLabAdapter
  tapdAdapter?: Pick<TapdAdapter, 'listOwnedStories' | 'resolveParentStoryId'>
  applicationMappingStore?: ApplicationMappingStore
  cronMappingStore?: CronMappingStore
  workspaceBindingStore?: WorkspaceBindingStore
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
  /** 站点派发轮次登记；测试可注入临时目录 */
  cronDispatchStore?: CronDispatchStore
  /** 审计流水；测试可注入临时目录 */
  auditLog?: AuditLog
  /** 运行期监督器；未注入时不暴露监督事件 */
  serviceMonitor?: ServiceMonitor
  /** 执行记录读取器；测试可注入桩 */
  cronExecutionReader?: CronExecutionReader
  /** CodeBuddy 原始 API；测试可注入桩，用于派发轮次等直连调用 */
  codeBuddyApi?: CodeBuddyApi
  /** 控制台可编辑配置存储；测试可注入临时目录 */
  settingsStore?: SettingsStore
  /** 工作区候选项目缓存；测试可注入内存替身 */
  candidateCache?: import('./workspaces/repository-candidates-cache.js').CandidateCacheStore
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
 * - `DEVTASK_STORY_LAUNCHER=herdr`：回退到老的 herdr 常驻 pane 实现。
 * - `DEVTASK_STORY_LAUNCHER=spawn`：回退到内置的 detached 实现。
 * 三种实现共用同一套端口分配、健康检查、退避重启与注册表逻辑。
 * @param appSpaceFolder herdr-app+hc 实现里固定 space 的工作目录
 * @param dataDirectory 注入监督器的 DB 数据目录，服务注册表落在该目录的共享数据库中
 * @returns 已装配启动/停止实现的监督器
 */
function createStoryServiceSupervisor(
  appSpaceFolder: string,
  dataDirectory: string = getDataDirectory(),
): StoryServiceSupervisor {
  const launcher = resolveStoryServiceLauncher()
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
  const workspaceBindings =
    options.workspaceBindingStore ?? new WorkspaceBindingStore(dataDirectory)
  const settings = options.settingsStore ?? new SettingsStore()
  // 缓存数据改由共享 SQLite 承载，实例在启动时固定数据目录；
  // cacheDirectory 设置保留兼容，不再决定缓存存储位置。
  const tapd = options.tapdAdapter ?? new TapdAdapter()
  const workspaceInitializer =
    options.workspaceInitializer ??
    new WorkspaceInitializer({ settingsStore: settings, dataDirectory })
  const workspacesRoot = options.workspacesRoot ?? getWorkspacesRoot()
  const storyServiceSupervisor =
    options.storyServiceSupervisor ?? createStoryServiceSupervisor(workspacesRoot, dataDirectory)
  const codeBuddyApi = options.codeBuddyApi ?? new CodeBuddyApi()
  app.addHook('onClose', async () => {
    await workspaceInitializer.flush()
    await mcpClientRegistry.close()
  })
  // 多个页面/标签页可能同时请求快照：并发时共享同一次构建，避免重复打 TAPD/GitLab/DevOps。
  // 注入的 provider 直接单飞；默认 provider 先读写磁盘缓存再单飞，force/non-force 按参数分 key。
  const snapshotProvider = createSingleFlight(
    options.snapshotProvider ??
      createCachedSnapshotProvider({
        workspacesRoot,
        cache: options.snapshotCache ?? new SnapshotCache(dataDirectory),
        // 复用同一份绑定 store：Story 未声明 TAPD ID 时用它兜底（仅 run 模式）
        workspaceTapdIds: () =>
          readWorkspaceTapdIds(workspaceBindings, (message) => app.log.warn(message)),
        logError: (message) => app.log.error({ code: 'SNAPSHOT_CACHE_WRITE_FAILED' }, message),
      }),
  )
  // 定时任务只读事实：并发去重，且完全不触达上游系统
  const cronFactsProvider = createSingleFlight(
    options.cronFactsProvider ??
      (async () =>
        buildCronFacts(
          workspacesRoot,
          await readWorkspaceTapdIds(workspaceBindings, (message) => app.log.warn(message)),
        )),
  )
  // 看板缓存实例在此固定，供 provider 读写与绑定路由失效共用同一份文件
  const boardCache = options.boardCache ?? new BoardCache(dataDirectory)
  // 看板 provider：普通请求命中文件缓存直返（零 MCP），force 穿透；并发同 key 单飞去重。
  // 注入的 provider 直接单飞；默认 provider 先读写文件缓存再单飞，force/non-force 按参数分 key。
  const boardProvider = createSingleFlight(
    options.boardProvider ??
      createCachedBoardProvider({
        cache: boardCache,
        build: (owner, includeReleased) =>
          buildBoard(
            owner,
            {
              tapd,
              bindings: workspaceBindings,
              workspaces: () => listWorkspaces(workspacesRoot),
            },
            { includeReleased },
          ),
        logError: (message) => app.log.error({ code: 'BOARD_CACHE_WRITE_FAILED' }, message),
      }),
  )
  // 工作区候选项目 provider：普通请求命中文件缓存直返（零 readdir），force 穿透；并发同 root 单飞去重。
  const candidateProvider = createSingleFlight(
    createCachedCandidateProvider({
      cache: options.candidateCache ?? new RepositoryCandidatesCache(dataDirectory),
      scan: (sourceRoot) => listRepositoryCandidates(sourceRoot),
      logError: (message) =>
        app.log.error({ code: 'REPOSITORY_CANDIDATES_CACHE_WRITE_FAILED' }, message),
    }),
  )
  const webDist = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist')
  const ensureStoryService = async (storyId: string): Promise<StoryService> => {
    // 显式传 false：与快照接口的非强制请求共用同一次构建（单飞按参数区分）
    const snapshot = await snapshotProvider(false)
    const requirement = snapshot.requirements.find((item) => item.storyId === storyId)
    if (!requirement?.workspacePath) {
      throw new StoryWorkspaceUnavailableError()
    }
    return storyServiceSupervisor.ensureRunning(
      storyId,
      resolve(workspacesRoot, requirement.workspacePath),
      workspacesRoot,
    )
  }
  const scheduledTasks = options.scheduledTaskClient ?? new ScheduledTaskClient(codeBuddyApi)
  const cronExecutions =
    options.cronExecutionReader ?? new CronExecutionReader(workspacesRoot, scheduledTasks)
  const auditLog = options.auditLog ?? new AuditLog(dataDirectory)
  const cronDispatches = options.cronDispatchStore ?? new CronDispatchStore(dataDirectory)

  // 定时任务、服务生命周期与审计三组路由共享同一套端口解析与审计流水
  registerCronRoutes(app, {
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
    dispatches: cronDispatches,
    audit: auditLog,
  })
  registerStoryServiceRoutes(app, {
    supervisor: storyServiceSupervisor,
    ...(options.serviceMonitor ? { monitor: options.serviceMonitor } : {}),
    mappings: cronMappings,
    client: scheduledTasks,
    dispatches: cronDispatches,
    audit: auditLog,
    workspacesRoot,
    snapshotProvider,
  })
  registerJobRoutes(app, {
    supervisor: storyServiceSupervisor,
    ensureStoryService,
    api: codeBuddyApi,
  })
  registerUploadRoutes(app, { ensureStoryService })
  registerAuditRoutes(app, {
    audit: auditLog,
    cronFacts: cronFactsProvider,
    supervisor: storyServiceSupervisor,
    client: scheduledTasks,
    mappings: cronMappings,
  })
  registerDevOpsRoutes(app, { devOps, audit: auditLog, snapshotProvider })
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
    boardCache,
  })
  registerSettingsRoutes(app, { settings })
  registerBoardRoutes(app, { boardProvider, settings })
  registerApplicationMappingRoutes(app, { mappings: applicationMappings })
  registerSnapshotRoutes(app, { snapshotProvider })
  // 空工作区从 0 到 1：创建最小 Story 骨架，供实例页启动 CodeBuddy 后用 /start 补全
  registerStoryRoutes(app, {
    workspacesRoot,
    audit: auditLog,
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
    if (request.url === '/api/auth/login') {
      return
    }
    if (!request.url.startsWith('/api/')) {
      return
    }

    const candidate = request.headers['x-devtask-token']
    if (typeof candidate !== 'string' || !tokenMatches(candidate, options.token)) {
      return reply.code(401).send({
        error: { code: 'UNAUTHORIZED', message: 'A valid local access token is required.' },
      })
    }
  })

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = loginRequestSchema.safeParse(request.body)
    if (!parsed.success || !tokenMatches(parsed.data.token, options.token)) {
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
  const token = await loadOrCreateToken()
  // 启动顺序：settings 文件 → 数据目录 → 数据库文件。所有 store 已迁到 SQLite，
  // 这里先把旧 JSON 备份改名、再建库；重复启动不会重复备份（见 initializeStorage）。
  const { backup } = initializeStorage()
  const workspacesRoot = getWorkspacesRoot()
  const storyServiceSupervisor = createStoryServiceSupervisor(workspacesRoot, getDataDirectory())
  const cronMappings = new CronMappingStore(getDataDirectory())
  const scheduledTasks = new ScheduledTaskClient()
  const auditLog = new AuditLog(getDataDirectory())
  const serviceMonitor = new ServiceMonitor({ supervisor: storyServiceSupervisor, workspacesRoot })
  const app = buildServer({
    token,
    storyServiceSupervisor,
    workspacesRoot,
    cronMappingStore: cronMappings,
    scheduledTaskClient: scheduledTasks,
    auditLog,
    serviceMonitor,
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
      backedUpLegacyFiles: backup.files,
      storyServiceLauncher: resolveStoryServiceLauncher(),
    },
    'DevTask Console server started',
  )
  serviceMonitor.start()

  void (async () => {
    try {
      await storyServiceSupervisor.recoverPersistedServices(workspacesRoot)
      // 恢复顺序固定：先恢复服务与 owner，再重新启用被停服暂停的任务
      const result = await restoreCronOwners({
        mappings: cronMappings,
        supervisor: storyServiceSupervisor,
        client: scheduledTasks,
        log: (message) => app.log.info({ code: 'CRON_OWNER_RECOVERY' }, message),
      })
      if (result.restored.length || result.failed.length) {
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
