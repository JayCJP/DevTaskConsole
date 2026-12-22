import { exec } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  bugSchema,
  channelStateSchema,
  harnessActiveSchema,
  harnessBugSchema,
  openQuestionSchema,
  requirementSchema,
  workspaceSummarySchema,
  type ChannelState,
  type InboxItem,
  type OpenQuestion,
  type Requirement,
  type Snapshot,
  type ViewerIdentity,
  type WorkspacePipeline,
  type WorkspaceSummary,
} from '@devtask/shared'
import { DevOpsAdapter } from '../integrations/devops.js'
import { GitLabAdapter } from '../integrations/gitlab.js'
import { TapdAdapter, mergeTapdEnrichment } from '../integrations/tapd.js'
import { TapdSourceStore } from '../storage/tapd-source-store.js'
import { AppSettingsStore, resolveConfigSync } from '../settings/app-settings-store.js'
import { resolveAgentConfig } from '../settings/agent-config.js'
import { createConsoleSettingsView } from '../settings/console-settings-adapter.js'
import { mcpClientRegistry } from '../integrations/mcp-client.js'
import { WorkspaceBindingStore } from '../workspaces/bindings.js'
import { readLocalHarness, type StoryIndexWriter } from './local-harness.js'
import { CodeBuddyApi } from '../services/codebuddy-api.js'
import { ScheduledTaskClient, type RemoteScheduledTask } from '../services/scheduled-tasks.js'
import { ownerSessionIdOf } from '../services/cron/cron-owner.js'
import { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { CronMappingStore, readLocalCrons, type CronTaskMapping } from './cron-data.js'
import { mergeCronFacts, type CronRealtimeSource } from './cron-merge.js'
import { buildWorkspacePipelines } from './workspace-pipelines.js'
import type { ChannelStatusDeps } from './channel-status.js'
/** 本地扫描段的结构（不再持久化，仅用于实时组装的内部类型） */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- schema 仅用于下方 z.infer 推导导出类型
const localSegmentSchema = z.object({
  fetchedAt: z.string(),
  channel: channelStateSchema,
  requirements: z.array(requirementSchema),
  harnessBugs: z.array(harnessBugSchema),
  openQuestions: z.array(openQuestionSchema),
  harnessActive: z.array(harnessActiveSchema),
  workspaces: z.array(workspaceSummarySchema),
  localRootAvailable: z.boolean(),
})
/** TAPD 段的结构（不再持久化，仅用于实时组装的内部类型） */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- schema 仅用于下方 z.infer 推导导出类型
const tapdSegmentSchema = z.object({
  fetchedAt: z.string(),
  channel: channelStateSchema,
  /** tapdStoryId → 原始增强字段与缺陷；合并时以本地需求为骨架 */
  enrichment: z.record(
    z.string(),
    z.object({
      enrichment: z.object({
        title: z.string().optional(),
        status: z.string().optional(),
        priority: z.string().optional(),
        owner: z.string().optional(),
        iterationName: z.string().optional(),
        bugNew: z.number().int().nonnegative().optional(),
        bugReopened: z.number().int().nonnegative().optional(),
      }),
      bugs: z.array(bugSchema.omit({ storyId: true })),
    }),
  ),
})
/** 本地扫描段 */
export type LocalSegment = z.infer<typeof localSegmentSchema>
/** TAPD 段 */
export type TapdSegment = z.infer<typeof tapdSegmentSchema>

// 快照链路的 TAPD 适配器：缺陷计数归属读系统默认处理人，源数据落 tapd_source。
// 处理人改从 app_settings 读（与看板同源），不再读已废弃的 console-settings.json；
// 两个实例都按数据目录绑定，测试通过 DEVTASK_DATA_DIR 注入隔离目录。
const snapshotAppSettings = new AppSettingsStore()
const snapshotSettings = createConsoleSettingsView(snapshotAppSettings)
const snapshotTapdSource = new TapdSourceStore()
const tapd = new TapdAdapter(mcpClientRegistry, {
  tapdOwner: async () => (await snapshotSettings.get()).tapdOwner,
  // 复用同一个 store 实例：非 force 从它读取增强字段，force 时回写
  tapdSourceStore: snapshotTapdSource,
})
const gitLab = new GitLabAdapter()
const devOps = new DevOpsAdapter()
const storyServiceSupervisor = new StoryServiceSupervisor()
// 走 shell 执行以正确解析 PATH 中的 CLI（Windows 下 npm 全局命令多为无扩展名入口或 .cmd，
// execFile 直接 spawn 会 ENOENT）；命令与参数均为硬编码，无命令注入风险。
const execAsync = promisify(exec)
/** CodeBuddy CLI 安装引导地址，未安装时随通道状态返回给前端展示 */
const CODEBUDDY_INSTALL_URL = 'https://www.codebuddy.cn/docs/cli/quickstart'
/** runtime 段单次请求超时：实例不可达时把首屏等待封顶在 3s，不影响其它调用方的 30s 默认值 */
export const RUNTIME_TIMEOUT_MS = 3_000
/** ScheduledTaskClient 内部调用不透传单次超时，用短超时实例保证 cron 链路同样封顶 */
const runtimeCronClient = new ScheduledTaskClient(new CodeBuddyApi(RUNTIME_TIMEOUT_MS))

/**
 * 聚合层调用定时任务客户端的最小只读接口。
 * - list：按会话（可选）拉取实时任务
 * - listSessionIds：只读列会话，用于判定映射的 owner 是否仍存在，替代兜底式 resolveSessionId
 */
type CronTaskReadClient = Pick<ScheduledTaskClient, 'list'> & {
  listSessionIds?: ScheduledTaskClient['listSessionIds']
}

/**
 * 定时任务聚合依赖：客户端、归属映射存储与 Story 服务监督器均由服务构造处注入。
 * 测试可注入替身，聚合层不再直接构造或持有模块级客户端。
 */
export interface SnapshotCronDeps {
  /** 定时任务客户端（构造处注入的同一实例） */
  scheduledTaskClient?: CronTaskReadClient
  /** 定时任务归属映射存储（构造处注入的同一实例） */
  cronMappingStore?: Pick<CronMappingStore, 'list'>
  /** Story 服务监督器（构造处注入的同一实例） */
  storyServiceSupervisor?: Pick<StoryServiceSupervisor, 'list' | 'inspect'>
}

/**
 * 解析定时任务聚合依赖：调用方显式注入优先，缺省回退到模块默认实例。
 * @param overrides 调用方注入的依赖
 * @returns 可用的完整依赖集合
 */
function resolveSnapshotCronDeps(overrides: SnapshotCronDeps = {}): {
  scheduledTaskClient: CronTaskReadClient
  cronMappingStore: Pick<CronMappingStore, 'list'>
  storyServiceSupervisor: Pick<StoryServiceSupervisor, 'list' | 'inspect'>
} {
  return {
    scheduledTaskClient: overrides.scheduledTaskClient ?? runtimeCronClient,
    cronMappingStore: overrides.cronMappingStore ?? new CronMappingStore(),
    storyServiceSupervisor: overrides.storyServiceSupervisor ?? storyServiceSupervisor,
  }
}

/** 连通性 / viewer 内存缓存有效期：冷启动必拉一次，8 小时内复用，手动刷新强制失效 */
const CONNECTIVITY_TTL_MS = 8 * 60 * 60 * 1000
let connectivityMemory: { at: number; value: ConnectivitySegment } | undefined

/**
 * 解析工作区扫描根目录（启动期读取，改动后需重启服务生效）。
 *
 * 优先级：app_settings.workspacesRoot → 环境变量 DEVTASK_WORKSPACES_ROOT →
 * Windows 下的 D:\test-branch（新工作区目录）→ 历史目录 D:\test-blanch。
 * 环境变量退化为首次预填默认值；测试可注入隔离的 store 控制配置来源。
 * @param store 全局配置表 store；缺省时按默认数据目录构造
 * @returns 工作区扫描根目录绝对路径
 */
export function getWorkspacesRoot(store: AppSettingsStore = new AppSettingsStore()): string {
  const configured = resolveConfigSync('workspacesRoot', process.env.DEVTASK_WORKSPACES_ROOT, store)
  if (configured) return configured
  if (process.platform === 'win32') {
    return existsSync('D:\\test-branch') ? 'D:\\test-branch' : 'D:\\test-blanch'
  }
  return join(homedir(), 'devtask-workspaces')
}

/** 不缓存的连通性与身份段 */
interface ConnectivitySegment {
  gitlab: ChannelState
  devops: ChannelState
  viewer?: ViewerIdentity
}

/** 不缓存的 runtime 段：CodeBuddy CLI 通道状态与定时任务 */
interface RuntimeSegment {
  codebuddyChannel: ChannelState
  cronsChannel: ChannelState
  crons: Snapshot['crons']
}

/** 快照构建参数 */
export interface SnapshotBuildOptions {
  /** 手动刷新：刷新连通性内存缓存；TAPD 段始终实时拉取 */
  force?: boolean
  /**
   * 工作区名 → TAPD 需求 ID 的绑定表快照。
   * Story 自身未声明 TAPD ID 时用它对 run 模式 Story 兜底。
   */
  workspaceTapdIds?: Map<string, string> | (() => Promise<Map<string, string> | undefined>)
  /** 本地扫描完成后用于重建 stories 索引的写入器；缺省时不写索引 */
  storyIndex?: StoryIndexWriter
  /**
   * 通道状态覆盖：由 channel-status 的 8 小时缓存提供。
   * 传入时最终快照的 6 个 channel 一律取此处的缓存值，避免普通请求重复探测 6 个通道。
   */
  channels?: Record<string, ChannelState>
  /**
   * 工作区列表读取器（常规走 DB）。
   * 缺省时从默认数据目录的 workspaces 表读；生产由 server 注入同一 store 实例。
   */
  workspaceSummaries?: () => Promise<WorkspaceSummary[]>
  /** 定时任务客户端（构造处注入）；缺省回退模块默认实例 */
  scheduledTaskClient?: SnapshotCronDeps['scheduledTaskClient']
  /** 定时任务归属映射存储（构造处注入）；缺省回退默认数据目录实例 */
  cronMappingStore?: SnapshotCronDeps['cronMappingStore']
  /** Story 服务监督器（构造处注入）；缺省回退模块默认实例 */
  storyServiceSupervisor?: SnapshotCronDeps['storyServiceSupervisor']
}

/** 快照构建结果：快照本体 + 本次实时组装使用的段 */
export interface SnapshotBuildResult {
  snapshot: Snapshot
  segments: { local: LocalSegment; tapd: TapdSegment }
}

/**
 * 加载本地扫描段：工作区 story 文件与 workspace 列表。
 * 磁盘递归较慢但变更不频繁，是可缓存的慢段之一。
 * @param fetchedAt 快照时间
 * @param workspacesRoot 工作区根目录
 * @param workspaceTapdIds 工作区名 → TAPD 需求 ID 的绑定表快照，用于兜底未声明 TAPD ID 的 Story
 * @param readWorkspaces 工作区列表读取器
 * @returns 本地段
 */
export async function loadLocalSegment(
  fetchedAt: string,
  workspacesRoot: string,
  readWorkspaces: () => Promise<WorkspaceSummary[]>,
  workspaceTapdIds?: Map<string, string>,
  storyIndex?: StoryIndexWriter,
): Promise<LocalSegment> {
  const [localResult, localRootAvailable, workspaceScan] = await Promise.all([
    readLocalHarness(workspacesRoot, workspaceTapdIds, storyIndex),
    directoryExists(workspacesRoot),
    loadWorkspaceScan(readWorkspaces),
  ])
  const localErrors = [...localResult.errors, ...(workspaceScan.error ? [workspaceScan.error] : [])]
  const channel: ChannelState = {
    fetchedAt,
    ok: localRootAvailable && localErrors.length === 0,
    stale: false,
    ...(!localRootAvailable
      ? { error: `Workspaces root is not available: ${workspacesRoot}` }
      : localErrors.length
        ? { error: localErrors.join(' ') }
        : {}),
  }
  return {
    fetchedAt,
    channel,
    requirements: localResult.requirements,
    harnessBugs: localResult.harnessBugs,
    openQuestions: localResult.openQuestions,
    harnessActive: localResult.harnessActive,
    workspaces: workspaceScan.workspaces,
    localRootAvailable,
  }
}

/**
 * 加载 TAPD 段：校验连通性后实时拉取，使用本次返回的原始增强字段而非整份需求数组。
 * 只存 TAPD 侧字段，重组时以本地需求为骨架叠加，避免本地新增/删除被旧数组覆盖。
 * @param fetchedAt 快照时间
 * @param requirements 本地需求骨架
 * @param force 手动刷新：true 时打 MCP 重算并落库，false 时从 tapd_source 读取
 * @param skipConnectionCheck 已有通道缓存覆盖时跳过 checkConnection 探测（避免每次打 MCP listTools）
 * @returns TAPD 段
 */
export async function loadTapdSegment(
  fetchedAt: string,
  requirements: Snapshot['requirements'],
  force: boolean,
  skipConnectionCheck = false,
): Promise<TapdSegment> {
  // 通道健康只取决于 TAPD MCP 是否连接成功：
  // 只要 checkConnection() 通过，就视为「链接正常」，与后续能否取到数据无关。
  // 取数失败仅记日志，不再把通道标红——连接通但某次聚合偶发失败不等于链接异常。
  // 已由 channel-status 缓存提供通道状态时跳过该探测，其返回值会被 assembleSnapshot 的覆盖值替换。
  if (!skipConnectionCheck) {
    let configured: boolean
    try {
      configured = await tapd.checkConnection()
    } catch (error) {
      return {
        fetchedAt,
        channel: {
          fetchedAt,
          ok: false,
          stale: false,
          error: error instanceof Error ? error.message : 'TAPD MCP connection failed.',
        },
        enrichment: {},
      }
    }
    if (!configured) {
      return {
        fetchedAt,
        channel: { fetchedAt: null, ok: false, stale: false, error: 'TAPD is not configured.' },
        enrichment: {},
      }
    }
  }

  // MCP 已连接：无论聚合是否成功，通道都标记为 ok。
  try {
    const data = await tapd.aggregate(requirements, { force })
    const raw = data.raw ?? new Map<string, TapdSegment['enrichment'][string]>()
    // bug 数从 tapd_source 读回，保证与持久化源数据一致；子行不汇总、各存各的。
    // 源数据读取失败时保留本次聚合结果，不因展示计数拖垮整个 TAPD 段。
    const enrichment = new Map(raw)
    try {
      for (const storyId of raw.keys()) {
        const source = await snapshotTapdSource.find(storyId)
        if (!source) continue
        const entry = raw.get(storyId)
        if (!entry) continue
        enrichment.set(storyId, {
          ...entry,
          enrichment: {
            ...entry.enrichment,
            bugNew: source.bugNew,
            bugReopened: source.bugReopened,
          },
        })
      }
    } catch {
      // 读回失败时仍用本次聚合的计数
    }
    return {
      fetchedAt,
      // 每次请求实时拉取，不存在缓存复用，stale 恒为 false
      channel: { fetchedAt, ok: true, stale: false },
      enrichment: Object.fromEntries(enrichment),
    }
  } catch (error) {
    // 取数失败不影响链接状态，仅记录服务端日志便于排查上游偶发问题
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`[snapshot] TAPD MCP connected but aggregate failed: ${reason}`)
    return {
      fetchedAt,
      channel: { fetchedAt, ok: true, stale: false },
      enrichment: {},
    }
  }
}

/**
 * 加载 runtime 段：并发检测 CodeBuddy CLI 通道与查询定时任务，不缓存、每次请求实时拉。
 * @param fetchedAt 快照时间
 * @param workspacesRoot 工作区根目录
 * @param requirements 本地需求
 * @param workspaces 工作区摘要
 * @param deps 定时任务聚合依赖
 * @returns runtime 段
 */
export async function loadRuntimeSegment(
  fetchedAt: string,
  workspacesRoot: string,
  requirements: Snapshot['requirements'],
  workspaces: WorkspaceSummary[],
  deps: SnapshotCronDeps = {},
): Promise<RuntimeSegment> {
  const [codebuddyChannel, cronResult] = await Promise.all([
    detectCodeBuddyChannel(fetchedAt),
    loadCronSnapshot(fetchedAt, workspacesRoot, requirements, workspaces, deps),
  ])
  return {
    codebuddyChannel,
    cronsChannel: cronResult.channel,
    crons: cronResult.crons,
  }
}

/**
 * 加载连通性与 viewer 段，8 小时内存缓存；手动刷新强制刷新。
 * GitLab/DevOps 的 checkConnection 是远端 HTTP（10s/30s），不能每次首屏都打。
 * @param fetchedAt 快照时间
 * @param force 是否强制刷新内存缓存
 * @returns 连通性段
 */
export async function loadConnectivitySegment(
  fetchedAt: string,
  force: boolean,
): Promise<ConnectivitySegment> {
  const now = Date.now()
  if (!force && connectivityMemory && now - connectivityMemory.at < CONNECTIVITY_TTL_MS) {
    return connectivityMemory.value
  }
  const [gitlab, devops, viewer] = await Promise.all([
    checkGitLabConnection(fetchedAt),
    checkDevOpsConnection(fetchedAt),
    loadViewerIdentity(),
  ])
  const value: ConnectivitySegment = { gitlab, devops, ...(viewer ? { viewer } : {}) }
  connectivityMemory = { at: now, value }
  return value
}

/**
 * 纯组装：把 local / tapd / runtime / 连通性四段合成最终快照，不触达任何数据源。
 * TAPD 增强字段按 tapdStoryId 叠加到本地需求骨架上，与 `mergeTapdEnrichment` 共用语义。
 * @param params 四段与快照时间
 * @returns 最终快照
 */
export function assembleSnapshot(params: {
  workspacesRoot: string
  snapshotAt: string
  local: LocalSegment
  tapd: TapdSegment
  runtime: RuntimeSegment
  connectivity: ConnectivitySegment
  /** 可选通道覆盖：来自 channel-status 缓存；未传时沿用各段实时探测结果 */
  channels?: Record<string, ChannelState>
}): Snapshot {
  const {
    workspacesRoot,
    snapshotAt,
    local,
    tapd,
    runtime,
    connectivity,
    channels: override,
  } = params
  const merged = mergeTapdEnrichment(local.requirements, new Map(Object.entries(tapd.enrichment)))
  // 缓存覆盖优先：普通请求复用 8 小时内的 6 通道状态，避免每段重复探测；
  // 未传覆盖时仍按原逻辑取各段的实时 channel，保持直接调用 buildSnapshot 的行为不变。
  const channels: Record<string, ChannelState> = override ?? {
    localHarness: local.channel,
    tapd: tapd.channel,
    gitlab: connectivity.gitlab,
    devops: connectivity.devops,
    codebuddy: runtime.codebuddyChannel,
    crons: runtime.cronsChannel,
  }

  // 流水线先算出来：收件箱与看板/流水线必须共用同一份 Story 识别结果，不能各算一套
  const pipelines = buildWorkspacePipelines({
    workspacesRoot,
    workspaces: local.workspaces,
    requirements: merged.requirements,
    harnessActive: local.harnessActive,
    crons: runtime.crons,
  })
  const inbox = buildInbox(pipelines.workspacePipelines, {
    requirements: local.requirements,
    openQuestions: local.openQuestions,
  })

  return {
    snapshotAt,
    ...(connectivity.viewer ? { viewer: connectivity.viewer } : {}),
    channels,
    requirements: merged.requirements,
    bugs: merged.bugs,
    harnessBugs: local.harnessBugs,
    openQuestions: local.openQuestions,
    harnessActive: local.harnessActive,
    inbox,
    crons: runtime.crons,
    ...pipelines,
  }
}

/**
 * 构建快照并返回本次实时组装使用的段。
 *
 * local / tapd / runtime 每次请求都实时组装；连通性按 force 决定是否刷新内存缓存。
 * TAPD 拉取失败时仅记录日志，不回退任何旧数据。
 *
 * @param workspacesRoot 工作区根目录
 * @param options 构建参数
 * @returns 快照构建结果
 */
export async function buildSnapshotResult(
  workspacesRoot = getWorkspacesRoot(),
  options: SnapshotBuildOptions = {},
): Promise<SnapshotBuildResult> {
  const snapshotAt = new Date().toISOString()
  const force = options.force === true

  // 本地段：每次实时扫描工作区与 story 文件，不再复用缓存段
  const local = await loadLocalSegment(
    snapshotAt,
    workspacesRoot,
    options.workspaceSummaries ?? (() => new WorkspaceBindingStore().listWorkspaceSummaries()),
    await resolveWorkspaceTapdIds(options.workspaceTapdIds),
    options.storyIndex,
  )

  // TAPD 段：force 时实时拉取并落库；非 force 从 tapd_source 读取，不打 MCP 取数工具
  const tapd = await loadTapdSegment(
    snapshotAt,
    local.requirements,
    force,
    // 通道状态已由 channel-status 缓存提供时，不再打 MCP listTools 探测
    options.channels !== undefined,
  )

  const cronDeps: SnapshotCronDeps = {
    ...(options.scheduledTaskClient ? { scheduledTaskClient: options.scheduledTaskClient } : {}),
    ...(options.cronMappingStore ? { cronMappingStore: options.cronMappingStore } : {}),
    ...(options.storyServiceSupervisor
      ? { storyServiceSupervisor: options.storyServiceSupervisor }
      : {}),
  }
  const [runtime, connectivity] = await Promise.all([
    // runtime 段每次请求实时拉（不缓存），保证 pipeline/inbox 的 crons 事实新鲜
    loadRuntimeSegment(snapshotAt, workspacesRoot, local.requirements, local.workspaces, cronDeps),
    // connectivity 仅在 force 时刷新内存缓存；按段刷新不触达远端连通性检查
    loadConnectivitySegment(snapshotAt, force),
  ])

  const snapshot = assembleSnapshot({
    workspacesRoot,
    snapshotAt,
    local,
    tapd,
    runtime,
    connectivity,
    ...(options.channels ? { channels: options.channels } : {}),
  })
  return { snapshot, segments: { local, tapd } }
}

/**
 * 构建控制台统一快照（对外兼容入口）。
 * @deprecated 页面数据请改用 buildPageData；本函数仅供后端写操作读取 requirements.workspacePath / harnessActive / crons 等共享事实。
 * @param workspacesRoot 工作区根目录
 * @param options 构建参数
 * @returns 快照
 */
export async function buildSnapshot(
  workspacesRoot = getWorkspacesRoot(),
  options: SnapshotBuildOptions = {},
): Promise<Snapshot> {
  return (await buildSnapshotResult(workspacesRoot, options)).snapshot
}

/** 页面级构建器支持的页面类型 */
export type PageKind = 'inbox' | 'crons' | 'release-gate' | 'detail' | 'instances'

/**
 * 页面级段构建函数集合。buildPageData 只调用当前页需要的那几个，
 * 测试可注入计数替身以断言轻量页没有触发无关段。
 */
export interface PageSegmentLoaders {
  loadLocalSegment: typeof loadLocalSegment
  loadTapdSegment: typeof loadTapdSegment
  loadRuntimeSegment: (
    fetchedAt: string,
    workspacesRoot: string,
    requirements: Snapshot['requirements'],
    workspaces: WorkspaceSummary[],
    deps?: SnapshotCronDeps,
  ) => Promise<RuntimeSegment>
  loadCronSnapshot: (
    fetchedAt: string,
    workspacesRoot: string,
    requirements: Snapshot['requirements'],
    workspaces: WorkspaceSummary[],
    deps?: SnapshotCronDeps,
  ) => Promise<{ channel: ChannelState; crons: Snapshot['crons'] }>
  loadConnectivitySegment: typeof loadConnectivitySegment
  assembleSnapshot: typeof assembleSnapshot
}

/** 真实段构建函数集合；函数声明已提升，此处直接引用 */
const defaultPageLoaders: PageSegmentLoaders = {
  loadLocalSegment,
  loadTapdSegment,
  loadRuntimeSegment,
  loadCronSnapshot,
  loadConnectivitySegment,
  assembleSnapshot,
}

/** 页面级构建参数 */
export interface PageDataBuildOptions extends Omit<SnapshotBuildOptions, 'channels'> {
  /** 通道缓存（来自 channel-status）；release-gate 只取 devops，detail 用于跳过探测 */
  channels?: Record<string, ChannelState>
  /** 详情页路径中的需求 ID：只针对该需求做 TAPD 增强并返回该需求的数据 */
  storyId?: string
  /** 可注入的段构建函数；缺省使用真实实现 */
  loaders?: PageSegmentLoaders
}

/**
 * 构造没有任何数据的快照骨架，供页面级构建器只填充所需字段。
 * 页面级接口只返回本页字段，其余字段为空数组不影响消费方。
 * @param snapshotAt 快照时间
 * @param channels 通道状态
 * @returns 空快照
 */
function emptySnapshot(snapshotAt: string, channels: Record<string, ChannelState> = {}): Snapshot {
  return {
    snapshotAt,
    channels,
    requirements: [],
    bugs: [],
    harnessBugs: [],
    openQuestions: [],
    harnessActive: [],
    inbox: [],
    crons: [],
    workspacePipelines: [],
  }
}

/**
 * 页面级快照构建：按页面只执行必要的段，避免首屏为无关页面等待全部聚合。
 *
 * - release-gate：只构建 local 段取 harnessActive，devops 通道直接读缓存
 * - crons：local 段 + runtime 的 cron 部分，流水线由纯组装函数派生
 * - inbox：只构建 local 段，流水线与收件箱由纯组装函数派生（不触发 runtime 段）
 * - instances：只构建 local 段，返回工作区流水线与需求（实例页与看板共用的轻量上下文，crons 传空）
 * - detail：local 段 + TAPD 增强，bugs/requirements 走合并结果
 *
 * `/api/v1/snapshot` 仍走 buildSnapshot/buildSnapshotResult，写操作语义完全不变。
 *
 * @param workspacesRoot 工作区根目录
 * @param page 页面类型
 * @param options 构建参数（force、通道缓存、段构建函数替身等）
 * @returns 只包含必要字段的快照
 */
export async function buildPageData(
  workspacesRoot = getWorkspacesRoot(),
  page: PageKind,
  options: PageDataBuildOptions = {},
): Promise<Snapshot> {
  const snapshotAt = new Date().toISOString()
  const force = options.force === true
  const loaders = options.loaders ?? defaultPageLoaders
  const readWorkspaces =
    options.workspaceSummaries ?? (() => new WorkspaceBindingStore().listWorkspaceSummaries())
  const workspaceTapdIds = await resolveWorkspaceTapdIds(options.workspaceTapdIds)

  const local = await loaders.loadLocalSegment(
    snapshotAt,
    workspacesRoot,
    readWorkspaces,
    workspaceTapdIds,
    options.storyIndex,
  )

  if (page === 'release-gate') {
    // harnessActive 来自 local 段；devops 通道读 channel-status 缓存，不触达连通性段
    const channels = options.channels ?? {}
    return {
      ...emptySnapshot(snapshotAt, channels.devops ? { devops: channels.devops } : {}),
      harnessActive: local.harnessActive,
    }
  }

  // 纯组装辅助：空 tapd 段 + 空连通性段，只用来派生流水线/收件箱，不触达任何数据源
  const emptyTapd = { fetchedAt: snapshotAt, channel: local.channel, enrichment: {} }
  const emptyConnectivity = {
    gitlab: local.channel,
    devops: local.channel,
  }

  const cronDeps: SnapshotCronDeps = {
    ...(options.scheduledTaskClient ? { scheduledTaskClient: options.scheduledTaskClient } : {}),
    ...(options.cronMappingStore ? { cronMappingStore: options.cronMappingStore } : {}),
    ...(options.storyServiceSupervisor
      ? { storyServiceSupervisor: options.storyServiceSupervisor }
      : {}),
  }

  if (page === 'crons') {
    // runtime 只取 cron 部分，流水线仍由 assembleSnapshot 派生
    const cron = await loaders.loadCronSnapshot(
      snapshotAt,
      workspacesRoot,
      local.requirements,
      local.workspaces,
      cronDeps,
    )
    const assembled = loaders.assembleSnapshot({
      workspacesRoot,
      snapshotAt,
      local,
      tapd: emptyTapd,
      runtime: {
        codebuddyChannel: local.channel,
        cronsChannel: cron.channel,
        crons: cron.crons,
      },
      connectivity: emptyConnectivity,
      channels: options.channels,
    })
    return {
      ...emptySnapshot(snapshotAt, assembled.channels),
      crons: assembled.crons,
      workspacePipelines: assembled.workspacePipelines,
      requirements: assembled.requirements,
    }
  }

  if (page === 'inbox') {
    // 收件箱页只消费 local 段派生数据：待决策事项、需求、工作区流水线、待确认问题。
    // 不触发 runtime 段（CodeBuddy CLI 探测与运行中 Story 的定时任务实时查询），
    // 运行时 cron 由定时页接口单独提供。
    const assembled = loaders.assembleSnapshot({
      workspacesRoot,
      snapshotAt,
      local,
      tapd: emptyTapd,
      runtime: {
        codebuddyChannel: local.channel,
        cronsChannel: local.channel,
        crons: [],
      },
      connectivity: emptyConnectivity,
      channels: options.channels,
    })
    return {
      ...emptySnapshot(snapshotAt, assembled.channels),
      requirements: assembled.requirements,
      inbox: assembled.inbox,
      workspacePipelines: assembled.workspacePipelines,
      // 收件箱「建议稿」用待确认项的 resolution，取自 local 段，不触发 TAPD 段
      openQuestions: assembled.openQuestions,
    }
  }

  if (page === 'instances') {
    // 实例页与看板共用的轻量流水线上下文：只跑 local 段，不派生 cron（crons 传空数组）
    const assembled = loaders.assembleSnapshot({
      workspacesRoot,
      snapshotAt,
      local,
      tapd: emptyTapd,
      runtime: {
        codebuddyChannel: local.channel,
        cronsChannel: local.channel,
        crons: [],
      },
      connectivity: emptyConnectivity,
      channels: options.channels,
    })
    return {
      ...emptySnapshot(snapshotAt, assembled.channels),
      requirements: assembled.requirements,
      workspacePipelines: assembled.workspacePipelines,
    }
  }

  // detail: local + TAPD 增强；不构建 runtime/connectivity。
  // 传入 storyId 时只针对该需求聚合 TAPD 并只返回该需求的数据；
  // 未传时保留旧的整段聚合行为（HTTP 路由始终传入路径需求 ID）。
  const detailRequirements = options.storyId
    ? local.requirements.filter((requirement) => requirement.storyId === options.storyId)
    : local.requirements
  // 仅把具有有效 TAPD 映射的需求送入 TAPD 聚合（过滤条件与 TapdAdapter.aggregate 一致）；
  // 未传 storyId 时保留旧的整段聚合行为；需求不在本地或没有 TAPD 映射时不调用 TAPD 段，
  // 避免产生外部探测/请求，并返回 200 空集合。
  const tapdMappedRequirements = options.storyId
    ? detailRequirements.filter(
        (requirement): requirement is Requirement & { tapdStoryId: string } =>
          typeof requirement.tapdStoryId === 'string' && requirement.tapdStoryId.trim().length > 0,
      )
    : detailRequirements
  const hasTapdMapping = tapdMappedRequirements.length > 0
  const tapdEnrichment = hasTapdMapping
    ? new Map(
        Object.entries(
          (
            await loaders.loadTapdSegment(
              snapshotAt,
              tapdMappedRequirements,
              force,
              options.channels !== undefined,
            )
          ).enrichment,
        ),
      )
    : new Map<string, never>()
  // 传了 storyId 但无有效 TAPD 映射（未知 ID 或本地需求缺少 tapdStoryId）时四个集合一律为空，保留 snapshotAt
  const merged = options.storyId
    ? hasTapdMapping
      ? mergeTapdEnrichment(tapdMappedRequirements, tapdEnrichment)
      : { requirements: [] as Requirement[], bugs: [] as Snapshot['bugs'] }
    : mergeTapdEnrichment(detailRequirements, tapdEnrichment)
  // 未传 storyId 时保留旧的整段返回行为；传了 storyId 时仅在有 TAPD 映射时返回该需求关联项
  const detailHarnessBugs = !options.storyId
    ? local.harnessBugs
    : hasTapdMapping
      ? local.harnessBugs.filter((bug) => bug.storyId === options.storyId)
      : []
  const detailOpenQuestions = !options.storyId
    ? local.openQuestions
    : hasTapdMapping
      ? local.openQuestions.filter((question) => question.storyId === options.storyId)
      : []
  return {
    ...emptySnapshot(snapshotAt, options.channels),
    requirements: merged.requirements,
    bugs: merged.bugs,
    harnessBugs: detailHarnessBugs,
    openQuestions: detailOpenQuestions,
  }
}

/**
 * 解析绑定表参数：直接传入的 Map 原样返回，函数形式则调用并吞掉异常。
 * @param source 绑定表或读取器
 * @returns 工作区名 → TAPD 需求 ID 的映射；读取失败时为 undefined
 */
async function resolveWorkspaceTapdIds(
  source?: SnapshotBuildOptions['workspaceTapdIds'],
): Promise<Map<string, string> | undefined> {
  if (!source) return undefined
  if (source instanceof Map) return source
  try {
    return await source()
  } catch {
    // 绑定表读取失败视为「无兜底」，不影响本地段其余内容
    return undefined
  }
}

/** 定时任务事实：只含本地文件、工作区扫描与本地服务实时数据，不触达 TAPD/GitLab/DevOps */
export interface CronFacts {
  fetchedAt: string
  channel: ChannelState
  crons: Snapshot['crons']
  /** 本地 Harness 需求（用于 Story 与工作区归属，不含 TAPD 增强字段） */
  requirements: Snapshot['requirements']
  workspaces: WorkspaceSummary[]
}

/**
 * 只构建定时任务所需的事实，跳过 TAPD/GitLab/DevOps/CodeBuddy 聚合。
 *
 * 定时任务的归属、工作区定位与 session 绑定都来自本地文件与本地服务，
 * 与 TAPD 数据无关；cron 路由若为此构建整份快照，每次操作都会顺带打一次
 * TAPD（2~4 个请求），既慢又容易触发上游限流。
 *
 * @param workspacesRoot 工作区根目录
 * @param workspaceTapdIds 工作区名 → TAPD 需求 ID 的绑定表快照，用于兜底未声明 TAPD ID 的 Story
 * @returns 定时任务事实（含通道状态）
 */
export async function buildCronFacts(
  workspacesRoot = getWorkspacesRoot(),
  workspaceTapdIds?: Map<string, string>,
  storyIndex?: StoryIndexWriter,
  workspaceSummaries?: () => Promise<WorkspaceSummary[]>,
  deps: SnapshotCronDeps = {},
): Promise<CronFacts> {
  const fetchedAt = new Date().toISOString()
  const [localResult, workspaceScan] = await Promise.all([
    readLocalHarness(workspacesRoot, workspaceTapdIds, storyIndex),
    loadWorkspaceScan(
      workspaceSummaries ?? (() => new WorkspaceBindingStore().listWorkspaceSummaries()),
    ),
  ])
  const cronResult = await loadCronSnapshot(
    fetchedAt,
    workspacesRoot,
    localResult.requirements,
    workspaceScan.workspaces,
    deps,
  )
  return {
    fetchedAt,
    channel: cronResult.channel,
    crons: cronResult.crons,
    requirements: localResult.requirements,
    workspaces: workspaceScan.workspaces,
  }
}

/**
 * 由工作区流水线派生收件箱事项。
 *
 * 提取顺序照搬工作区视图：先按工作区列表走，每个工作区只认一个 Story
 * （`folders[0]` 项目的 `.codebuddy/plans`），再看这个 Story 有没有待决策事项。
 * 没有被任何工作区认领的 Story 不进收件箱——它在工作区视图里也不存在，
 * 收进来只会造成「收了却在别处看不到」的错位。
 *
 * 注意：`blocked` 只来自本地 `e2e-state.json`，不能读流水线里被 TAPD 覆盖过的 `status`。
 *
 * @param pipelines 工作区流水线（已按文件夹声明顺序选好每个工作区的唯一 Story）
 * @param facts 本地 Harness 只读事实（需求状态与待确认项）
 * @returns 收件箱事项，每条都带上所属工作区
 */
/**
 * 用问题标题前 8 个字符生成 id 指纹，隔离同 Story 跨轮复用的相同 questionId。
 * 冒号是 id 的分段符，替换成下划线避免破坏 `question:<storyId>:<questionId>:<fingerprint>` 的四段结构。
 * @param title 问题标题原文
 * @returns 指纹字符串；空标题返回占位符 `empty`
 */
function questionTitleFingerprint(title: string): string {
  const prefix = title.slice(0, 8).replaceAll(':', '_').replaceAll('：', '_').trim()
  return prefix || 'empty'
}

function buildInbox(
  pipelines: WorkspacePipeline[],
  facts: { requirements: Requirement[]; openQuestions: OpenQuestion[] },
): Snapshot['inbox'] {
  /** Story → 本地运行期需求（status 未被 TAPD 覆盖，blocked 只认这里） */
  const localByStory = new Map(
    facts.requirements.map((requirement) => [requirement.storyId, requirement]),
  )
  /** Story → 待人工确认的 open question */
  const questionsByStory = new Map<string, OpenQuestion[]>()
  for (const question of facts.openQuestions) {
    if (question.state !== 'pending_confirmation' && question.state !== 'no_proposal') continue
    const bucket = questionsByStory.get(question.storyId)
    if (bucket) bucket.push(question)
    else questionsByStory.set(question.storyId, [question])
  }

  const inbox: Snapshot['inbox'] = []
  for (const pipeline of pipelines) {
    const requirement = pipeline.story?.requirement
    if (!requirement) continue
    const local = localByStory.get(requirement.storyId)
    const workspacePath = requirement.workspacePath ?? local?.workspacePath
    const ownership: Pick<InboxItem, 'workspaceName' | 'workspacePath'> = {
      workspaceName: pipeline.name,
      ...(workspacePath ? { workspacePath } : {}),
    }

    if (local?.status === 'blocked') {
      inbox.push({
        id: `blocked:${requirement.storyId}`,
        kind: 'blocked_job',
        title: local.title || requirement.title,
        reason: `Harness Story ${requirement.storyId} is marked blocked.`,
        requirementId: requirement.storyId,
        ...ownership,
        priority: 'high',
      })
    }

    for (const question of questionsByStory.get(requirement.storyId) ?? []) {
      inbox.push({
        id: `question:${requirement.storyId}:${question.id}:${questionTitleFingerprint(question.question)}`,
        kind: 'open_question',
        title: question.question,
        reason:
          question.state === 'pending_confirmation'
            ? '待用户确认。'
            : '缺少建议稿，需要先补充分析。',
        requirementId: requirement.storyId,
        ...ownership,
        priority: 'high',
        target: `/board?storyId=${encodeURIComponent(requirement.storyId)}`,
      })
    }
  }
  return inbox
}

/**
 * 读取定时任务快照：本地文件提供归属与工作区定位，运行中实例提供实时运行期事实。
 * 两边都拿不到时回退本地结果，并在通道状态里如实标注错误。
 * @param fetchedAt 快照时间
 * @param workspacesRoot 工作区根目录
 * @param requirements 本地 Harness 需求
 * @param workspaces 工作区摘要
 * @returns 通道状态与合并后的任务列表
 */
export async function loadCronSnapshot(
  fetchedAt: string,
  workspacesRoot: string,
  requirements: Snapshot['requirements'],
  workspaces: WorkspaceSummary[],
  deps: SnapshotCronDeps = {},
): Promise<{ channel: ChannelState; crons: Snapshot['crons'] }> {
  const resolved = resolveSnapshotCronDeps(deps)
  try {
    const mappings = await resolved.cronMappingStore.list()
    // 定时任务以工作区为根：先扫工作区项目目录，再补上 Story 目录，避免数据源与页面结构不一致
    const result = await readLocalCrons(workspacesRoot, requirements, mappings, workspaces)
    // 本地文件可能落后于实例（例如刚创建/刚启停），用实时数据覆盖运行期字段
    const realtime = await loadRealtimeCrons(
      requirements,
      workspacesRoot,
      result.crons,
      resolved,
      mappings,
    )
    const errors = [...result.errors, ...realtime.errors]
    // 读路径只标缺失不重建：归属会话已不在会话列表的任务标 ownerState=owner_missing
    const crons = mergeCronFacts(result.crons, realtime.sources, mappings).map((cron) =>
      realtime.ownerMissingTaskIds.has(cron.id)
        ? { ...cron, ownerState: 'owner_missing' as const }
        : cron,
    )
    return {
      channel: {
        fetchedAt,
        // 超时降级回退缓存时标 stale，不把降级错误计入 ok=false 造成通道告警误报
        ok: errors.length === 0 || realtime.stale,
        stale: realtime.stale,
        ...(errors.length && !realtime.stale ? { error: errors.join(' ') } : {}),
      },
      crons,
    }
  } catch (error) {
    return {
      channel: {
        fetchedAt,
        ok: false,
        stale: false,
        error: error instanceof Error ? error.message : 'Unable to load scheduled tasks.',
      },
      crons: [],
    }
  }
}

/**
 * 从运行中的 Story 服务读取实时定时任务。
 * 并发查询所有服务并用短超时封顶；单个 Story 失败只记录原因并跳过，不影响其它 Story。
 * @param requirements 本地 Harness 需求
 * @param workspacesRoot 工作区根目录，用于核对服务 cwd 与 Story 归属是否仍然一致
 * @param localCrons 本地任务事实，提供已保存的 session 绑定
 * @returns 实时来源列表与错误信息
 */
async function loadRealtimeCrons(
  requirements: Snapshot['requirements'],
  workspacesRoot: string,
  localCrons: Snapshot['crons'],
  deps: {
    scheduledTaskClient: CronTaskReadClient
    storyServiceSupervisor: Pick<StoryServiceSupervisor, 'list' | 'inspect'>
  },
  mappings: readonly CronTaskMapping[] = [],
): Promise<{
  sources: CronRealtimeSource[]
  errors: string[]
  ownerMissingTaskIds: Set<string>
  stale: boolean
}> {
  const sources: CronRealtimeSource[] = []
  const errors: string[] = []
  const ownerMissingTaskIds = new Set<string>()
  /** 是否复用到了缓存结果（降级 / 命中） */
  let stale = false
  let services
  try {
    services = await deps.storyServiceSupervisor.list()
  } catch (error) {
    return {
      sources,
      errors: [
        error instanceof Error ? error.message : 'Story service registry could not be read.',
      ],
      ownerMissingTaskIds,
      stale: false,
    }
  }
  // 每 Story 整体 deadline 封顶：单 Story 内 listSessionIds + 多个 list 串行，单次超时不等于整页超时
  /** 为单个 Story 查询创建 3 秒截止 promise 与清理函数，避免未使用的定时器产生未处理拒绝 */
  const deadlineForStory = (): { promise: Promise<never>; clear: () => void } => {
    let timer: NodeJS.Timeout | undefined
    const promise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('runtime cron query timed out')),
        RUNTIME_TIMEOUT_MS,
      )
      timer.unref?.()
    })
    return { promise, clear: () => timer && clearTimeout(timer) }
  }
  const loadStory = async (service: {
    storyId: string
    status?: string
    port: number
    cwd: string
  }) => {
    if (service.status !== 'running') return
    // 单 Story 整体截止时间覆盖 inspect + listSessionIds + 全部 list 调用
    const deadline = deadlineForStory()
    let storyResult:
      | Awaited<ReturnType<typeof loadRealtimeCronsForStory>>
      | {
          error: string
          port: number
          cwd: string
          sources: CronRealtimeSource[]
          ownerMissingTaskIds: Set<string>
        }
    try {
      storyResult = await Promise.race([
        loadRealtimeCronsForStory(
          requirements,
          workspacesRoot,
          localCrons,
          deps,
          mappings,
          service,
        ),
        deadline.promise,
      ])
    } catch (error) {
      storyResult = {
        sources: [],
        ownerMissingTaskIds: new Set<string>(),
        port: service.port,
        cwd: service.cwd,
        error: error instanceof Error ? error.message : 'runtime cron query failed.',
      }
    } finally {
      deadline.clear()
    }
    if (storyResult.error) {
      // 超时/失败：回退到该 Story 最近一次成功结果（3 秒内有效；缓存键含 port 与 cwd，端口变化自然失效）
      const cacheKey = `${service.storyId}|${storyResult.port}|${storyResult.cwd}`
      const cached = lastRealtimeCronByStory.get(cacheKey)
      if (cached && Date.now() - cached.at < REALTIME_CRON_CACHE_TTL_MS) {
        stale = true
        sources.push(...cached.sources)
        for (const taskId of cached.ownerMissingTaskIds) ownerMissingTaskIds.add(taskId)
        return
      }
      lastRealtimeCronByStory.delete(cacheKey)
      errors.push(`${service.storyId}: ${storyResult.error}`)
      return
    }
    lastRealtimeCronByStory.set(`${service.storyId}|${storyResult.port}|${storyResult.cwd}`, {
      at: Date.now(),
      sources: storyResult.sources,
      ownerMissingTaskIds: storyResult.ownerMissingTaskIds,
    })
    sources.push(...storyResult.sources)
    for (const taskId of storyResult.ownerMissingTaskIds) ownerMissingTaskIds.add(taskId)
  }
  await Promise.all(
    services.map(async (service) => {
      if (service.status !== 'running') return
      try {
        await loadStory(service)
      } catch (error) {
        errors.push(
          `${service.storyId}: ${error instanceof Error ? error.message : 'runtime cron query failed.'}`,
        )
      }
    }),
  )
  return { sources, errors, ownerMissingTaskIds, stale }
}

/** 最近一次成功的实时任务结果；超时/失败时在 3 秒内回退使用（按 storyId|port|cwd 分区），纯内存、重启即空 */
const REALTIME_CRON_CACHE_TTL_MS = 3_000
const lastRealtimeCronByStory = new Map<
  string,
  { at: number; sources: CronRealtimeSource[]; ownerMissingTaskIds: Set<string> }
>()

/**
 * 查询单个运行中 Story 的实时定时任务。
 * @param requirements 本地 Harness 需求
 * @param workspacesRoot 工作区根目录
 * @param localCrons 本地任务事实
 * @param deps 定时任务客户端与 Story 服务监督器
 * @param mappings 归属映射
 * @param service 运行中的 Story 服务
 * @returns 该 Story 的实时来源、owner 缺失集合与可能的错误信息
 */
async function loadRealtimeCronsForStory(
  requirements: Snapshot['requirements'],
  workspacesRoot: string,
  localCrons: Snapshot['crons'],
  deps: {
    scheduledTaskClient: CronTaskReadClient
    storyServiceSupervisor: Pick<StoryServiceSupervisor, 'list' | 'inspect'>
  },
  mappings: readonly CronTaskMapping[],
  service: { storyId: string; port: number; cwd: string },
): Promise<{
  sources: CronRealtimeSource[]
  ownerMissingTaskIds: Set<string>
  port: number
  cwd: string
  error?: string
}> {
  const ownerMissingTaskIds = new Set<string>()
  try {
    const inspected = await deps.storyServiceSupervisor.inspect(service.storyId)
    if (!inspected || inspected.status !== 'running') {
      return {
        sources: [],
        ownerMissingTaskIds,
        port: service.port,
        cwd: service.cwd,
        error: inspected?.error ?? `Story service ${service.storyId} is unavailable.`,
      }
    }
    const workspacePath = requirements.find(
      (item) => item.storyId === service.storyId,
    )?.workspacePath
    if (workspacePath && !sameWorkspace(inspected.cwd, resolve(workspacesRoot, workspacePath))) {
      return {
        sources: [],
        ownerMissingTaskIds,
        port: inspected.port,
        cwd: inspected.cwd,
        error: `Story service ${service.storyId} workspace mapping no longer matches the snapshot.`,
      }
    }
    // 只读路径：按该 Story 每个任务各自的归属会话查实时运行态，不取「第一个任务的 owner」串号，
    // 也不调用 resolveSessionId 兜底主会话；归属会话缺失的任务标 owner_missing 并返回空列表。
    const storyCrons = localCrons.filter((cron) => cron.storyId === service.storyId)
    const mappingByTask = new Map(
      mappings
        .filter((mapping) => mapping.storyId === service.storyId)
        .map((mapping) => [mapping.taskId, mapping]),
    )
    let sessionIds: string[] = []
    try {
      if (deps.scheduledTaskClient.listSessionIds) {
        sessionIds = await deps.scheduledTaskClient.listSessionIds(inspected.port, inspected.cwd)
      } else {
        // 注入替身未提供列会话能力时视作无法判定缺失：所有映射 owner 均按存在处理（只读回退）
        sessionIds = [...mappingByTask.values()].map((mapping) => mapping.ownerSessionId)
      }
    } catch (error) {
      return {
        sources: [],
        ownerMissingTaskIds,
        port: inspected.port,
        cwd: inspected.cwd,
        error:
          error instanceof Error
            ? `${service.storyId}: ${error.message}`
            : `Story service ${service.storyId}: session listing failed.`,
      }
    }
    const realtimeTasks: RemoteScheduledTask[] = []
    const seenRealtimeTaskIds = new Set<string>()
    /** 去重追加实时任务，避免多 owner 查询返回同一任务时重复并入 */
    const pushRealtimeTasks = (tasks: RemoteScheduledTask[]): void => {
      for (const task of tasks) {
        if (seenRealtimeTaskIds.has(task.id)) continue
        seenRealtimeTaskIds.add(task.id)
        realtimeTasks.push(task)
      }
    }
    const storyMappings = mappings.filter((mapping) => mapping.storyId === service.storyId)
    const localTaskIds = new Set(storyCrons.map((cron) => cron.id))
    if (storyCrons.length === 0) {
      // 本地事实里没有该 Story 的任务：读路径按映射取 owner（只读不重建），
      // 工作区里存在的映射 owner 逐一查询，缺失的映射不查询（不调用兜底式 resolveSessionId）、
      // 没有任何映射时按工作区查一次（上游返回的任务再由映射补归属）
      if (storyMappings.length === 0) {
        try {
          const tasks = await deps.scheduledTaskClient.list(inspected.port, {})
          pushRealtimeTasks(tasks)
        } catch {
          // 单个查询失败不阻塞其它 Story；错误通过整体结果标记
        }
      } else {
        for (const mapping of storyMappings) {
          if (!sessionIds.includes(mapping.ownerSessionId)) {
            ownerMissingTaskIds.add(mapping.taskId)
            continue
          }
          try {
            const tasks = await deps.scheduledTaskClient.list(inspected.port, {
              sessionId: mapping.ownerSessionId,
            })
            pushRealtimeTasks(tasks)
          } catch {
            // 单个查询失败不阻塞其它任务
          }
        }
      }
    } else {
      for (const cron of storyCrons) {
        const ownerSessionId = ownerSessionIdOf(cron, mappingByTask.get(cron.id))
        if (!ownerSessionId || !sessionIds.includes(ownerSessionId)) {
          ownerMissingTaskIds.add(cron.id)
          continue
        }
        try {
          const tasks = await deps.scheduledTaskClient.list(inspected.port, {
            sessionId: ownerSessionId,
          })
          pushRealtimeTasks(tasks)
        } catch {
          // 单个查询失败不阻塞其它任务
        }
      }
      // 本地文件没有但数据库已有映射的任务（如非持久化临时任务）：同样按映射 owner 查询，
      // 只保留映射自身任务，避免把上游返回的其它任务误归到本 Story。
      for (const mapping of storyMappings) {
        if (localTaskIds.has(mapping.taskId)) continue
        if (!sessionIds.includes(mapping.ownerSessionId)) {
          ownerMissingTaskIds.add(mapping.taskId)
          continue
        }
        try {
          const tasks = await deps.scheduledTaskClient.list(inspected.port, {
            sessionId: mapping.ownerSessionId,
          })
          pushRealtimeTasks(tasks.filter((task) => task.id === mapping.taskId))
        } catch {
          // 单个查询失败不阻塞其它任务
        }
      }
    }
    const sources: CronRealtimeSource[] =
      realtimeTasks.length > 0
        ? [
            {
              storyId: service.storyId,
              ...(workspacePath ? { workspacePath } : {}),
              tasks: realtimeTasks,
            },
          ]
        : []
    return { sources, ownerMissingTaskIds, port: inspected.port, cwd: inspected.cwd }
  } catch (error) {
    return {
      sources: [],
      ownerMissingTaskIds,
      port: service.port,
      cwd: service.cwd,
      error: error instanceof Error ? error.message : 'runtime cron query failed.',
    }
  }
}

/**
 * 比较两个目录是否指向同一工作区；Windows 下大小写不敏感。
 * @param left 实际目录
 * @param right 期望目录
 * @returns 相同返回 true
 */
function sameWorkspace(left: string, right: string): boolean {
  const normalize = (path: string): string => {
    const resolved = resolve(path)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

/**
 * 检测本机 CodeBuddy CLI 是否已安装，并用 `codebuddy --version` 取版本号。
 *
 * 通道健康只取决于 CLI 是否安装：能取到版本即视为已安装（ok=true），
 * 取不到则视为未安装（ok=false），与 Story 服务是否可用无关。
 * 版本或安装提示统一放在 `error` 字段中承载，避免扩展 ChannelState 结构。
 *
 * @param fetchedAt 快照时间
 * @returns codebuddy 通道状态
 */
export async function detectCodeBuddyChannel(fetchedAt: string): Promise<ChannelState> {
  try {
    const { stdout } = await execAsync('codebuddy --version', { timeout: RUNTIME_TIMEOUT_MS })
    const version = stdout.trim().split('\n')[0]?.trim()
    if (version) {
      return { fetchedAt, ok: true, stale: false, error: `codebuddy ${version}` }
    }
  } catch {
    // 命令不存在或执行失败，按未安装处理
  }
  return {
    fetchedAt,
    ok: false,
    stale: false,
    error: `未安装 CodeBuddy CLI，请访问 ${CODEBUDDY_INSTALL_URL} 安装`,
  }
}

/**
 * 识别当前查看者在外部系统中的身份，供发布页“只看我的”筛选。
 * GitLab 取访问令牌对应用户名，DevOps 取当前登录账号；任一失败只缺省该字段，不阻塞快照。
 * @returns 身份信息；两项都识别失败时返回 undefined
 */
export async function loadViewerIdentity(): Promise<ViewerIdentity | undefined> {
  const [gitlabUser, devopsOperator] = await Promise.all([
    gitLab.getCurrentUser().catch(() => null),
    devOps.getLoginUser().catch(() => null),
  ])
  const viewer: ViewerIdentity = {
    ...(gitlabUser?.username ? { gitlabUsername: gitlabUser.username } : {}),
    ...(devopsOperator ? { devopsOperator } : {}),
  }
  return viewer.gitlabUsername || viewer.devopsOperator ? viewer : undefined
}

/**
 * 探测 GitLab 连通性：只做配置/令牌可用性检查，不拉取合并请求数据。
 * 合并请求已从首屏快照移除，设置页仍需据此展示通道是否连通。
 * @param fetchedAt 快照时间
 * @returns 通道状态
 */
export async function checkGitLabConnection(fetchedAt: string): Promise<ChannelState> {
  try {
    const configured = await gitLab.checkConnection()
    return configured
      ? { fetchedAt, ok: true, stale: false }
      : { fetchedAt: null, ok: false, stale: false, error: 'GitLab is not configured.' }
  } catch (error) {
    return {
      fetchedAt,
      ok: false,
      stale: false,
      error: error instanceof Error ? error.message : 'GitLab connection check failed.',
    }
  }
}

/**
 * 探测 DevOps 连通性：只做登录会话可用性检查，不拉取构建/分支数据。
 * 构建与分支已从首屏快照移除，设置页仍需据此展示通道是否连通。
 * @param fetchedAt 快照时间
 * @returns 通道状态
 */
export async function checkDevOpsConnection(fetchedAt: string): Promise<ChannelState> {
  try {
    const configured = await devOps.checkConnection()
    return configured
      ? { fetchedAt, ok: true, stale: false }
      : { fetchedAt: null, ok: false, stale: false, error: 'DevOps is not configured.' }
  } catch (error) {
    return {
      fetchedAt,
      ok: false,
      stale: false,
      error: error instanceof Error ? error.message : 'DevOps connection check failed.',
    }
  }
}

/**
 * 读取工作区列表，失败时返回空列表与错误信息。
 *
 * 常规读已改为从 DB 读取（启动与手动刷新时才扫盘写库）；这里只调用注入的读取器。
 * @param readWorkspaces 工作区列表读取器
 * @returns 工作区摘要与错误信息
 */
async function loadWorkspaceScan(
  readWorkspaces: () => Promise<WorkspaceSummary[]>,
): Promise<{ workspaces: WorkspaceSummary[]; error?: string }> {
  try {
    return { workspaces: await readWorkspaces() }
  } catch (error) {
    return {
      workspaces: [],
      error: error instanceof Error ? error.message : 'Workspace scan failed.',
    }
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * 探测 TAPD 通道状态：通道健康只取决于 MCP 是否连接成功，判定语义与 loadTapdSegment 一致。
 * @param fetchedAt 探测时间
 * @returns TAPD 通道状态
 */
async function checkTapdChannel(fetchedAt: string): Promise<ChannelState> {
  let configured: boolean
  try {
    configured = await tapd.checkConnection()
  } catch (error) {
    return {
      fetchedAt,
      ok: false,
      stale: false,
      error: error instanceof Error ? error.message : 'TAPD MCP connection failed.',
    }
  }
  return configured
    ? { fetchedAt, ok: true, stale: false }
    : { fetchedAt: null, ok: false, stale: false, error: 'TAPD is not configured.' }
}

/**
 * 探测本地 Harness 通道状态：复用 loadLocalSegment 的工作区扫描判定，不复制判定逻辑。
 * @param fetchedAt 探测时间
 * @param workspacesRoot 工作区根目录
 * @returns 本地 Harness 通道状态
 */
async function checkLocalHarnessChannel(
  fetchedAt: string,
  workspacesRoot: string,
): Promise<ChannelState> {
  const local = await loadLocalSegment(fetchedAt, workspacesRoot, () =>
    new WorkspaceBindingStore().listWorkspaceSummaries(),
  )
  return local.channel
}

/**
 * 探测定时任务通道状态：复用 buildCronFacts 的合并判定，不复制判定逻辑。
 * @param fetchedAt 探测时间
 * @param workspacesRoot 工作区根目录
 * @returns 定时任务通道状态
 */
async function checkCronChannel(fetchedAt: string, workspacesRoot: string): Promise<ChannelState> {
  const facts = await buildCronFacts(workspacesRoot)
  return facts.channel
}

/**
 * 探测小熊 Agent 通道状态：仅检查配置表中的 CodeBuddykey（agentApiKey）是否已配置，
 * 并附带凭证来源、当前生效模型与网络环境元数据；绝不输出任何 API Key 明文或掩码片段。
 * @param fetchedAt 探测时间
 * @param appSettings 全局配置表 store；缺省时按默认数据目录构造
 * @returns 小熊 Agent 通道状态
 */
export async function checkAgentChannel(
  fetchedAt: string,
  appSettings?: AppSettingsStore,
): Promise<ChannelState> {
  const resolved = await resolveAgentConfig(appSettings)
  const meta = {
    configured: resolved.hasApiKey,
    source: resolved.apiKeySource,
    ...(resolved.model ? { model: resolved.model } : {}),
    internetEnv: resolved.internetEnv,
  }
  if (resolved.hasApiKey) {
    return { fetchedAt, ok: true, stale: false, meta }
  }
  return {
    fetchedAt,
    ok: false,
    stale: false,
    error: '小熊 Agent 未配置 CODEBUDDY_API_KEY。',
    meta,
  }
}

/**
 * 构造 7 通道探针，全部复用 snapshot.ts 已有的探测函数，channel-status 模块不再实现第二套。
 * @param workspacesRoot 工作区根目录，缺省时取默认扫描根目录
 * @param appSettings 全局配置表 store，供 agent 通道读取配置
 * @returns 通道探针集合
 */
export function createChannelStatusDeps(
  workspacesRoot = getWorkspacesRoot(),
  appSettings?: AppSettingsStore,
): ChannelStatusDeps {
  return {
    tapd: (fetchedAt) => checkTapdChannel(fetchedAt),
    gitlab: (fetchedAt) => checkGitLabConnection(fetchedAt),
    devops: (fetchedAt) => checkDevOpsConnection(fetchedAt),
    codebuddy: (fetchedAt) => detectCodeBuddyChannel(fetchedAt),
    crons: (fetchedAt) => checkCronChannel(fetchedAt, workspacesRoot),
    localHarness: (fetchedAt) => checkLocalHarnessChannel(fetchedAt, workspacesRoot),
    agent: (fetchedAt) => checkAgentChannel(fetchedAt, appSettings),
    viewer: () => loadViewerIdentity(),
  }
}
