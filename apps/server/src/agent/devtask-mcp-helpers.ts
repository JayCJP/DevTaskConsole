import { isAbsolute, relative, resolve } from 'node:path'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type {
  BoardResponse,
  ChannelState,
  Cron,
  RepositoryCandidate,
  ServiceEvent,
  Snapshot,
  StoryContextCardListResponse,
} from '@devtask/shared'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import type { CronFacts } from '../aggregator/snapshot.js'
import type { ApplicationMappingStore } from '../integrations/application-mappings.js'
import type { DevOpsAdapter } from '../integrations/devops.js'
import type { GitLabAdapter } from '../integrations/gitlab.js'
import type { TapdAdapter } from '../integrations/tapd.js'
import type { CodeBuddyApi } from '../services/codebuddy-api.js'
import type { CronExecutionReader } from '../services/cron-executions.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import type { ConsoleSettingsView } from '../settings/console-settings-adapter.js'
import type { TapdSourceStore } from '../storage/tapd-source-store.js'
import type { WorkspaceBindingStore } from '../workspaces/bindings.js'
import type { WorkspaceInitializer } from '../workspaces/initializer.js'

/** 进程内 `devtask` MCP 服务器构造所需的后端服务与适配器依赖 */
export interface DevtaskMcpDeps {
  /** 工作区根目录 */
  workspacesRoot: string
  /** 控制台配置视图（底层为 app_settings） */
  settings: ConsoleSettingsView
  /** 实时组装全部需求上下文卡的提供器 */
  storyContextCardsProvider: () => Promise<StoryContextCardListResponse>
  /** 快照提供器（用于启动实例定位工作区与 Harness Phase 4-6 门控校验） */
  snapshotProvider: (force?: boolean) => Promise<Snapshot>
  /** 通道状态提供器 */
  channelStatusProvider: (force?: boolean) => Promise<{
    channels: Record<string, ChannelState>
    fetchedAt: string
    stale: boolean
  }>
  /** TAPD 看板提供器 */
  boardProvider: (
    owner: string,
    includeReleased: boolean,
    force?: boolean,
  ) => Promise<BoardResponse>
  /** TAPD 适配器 */
  tapd: Pick<TapdAdapter, 'listOwnedStories'> &
    Partial<Pick<TapdAdapter, 'listStoryBugs' | 'getStoryDetail' | 'getBugDetail'>>
  /** TAPD 本地源数据存储 */
  tapdSourceStore: TapdSourceStore
  /** 工作区候选项目扫描提供器 */
  candidateProvider: (sourceRoot: string) => Promise<RepositoryCandidate[]>
  /** 工作区派生数据与绑定存储 */
  workspaceBindings: WorkspaceBindingStore
  /** 工作区初始化器 */
  workspaceInitializer: WorkspaceInitializer
  /** Story 实例监督器 */
  storyServiceSupervisor: StoryServiceSupervisor
  /** 可选实例健康事件监控器 */
  serviceMonitor?: { list(limit?: number): ServiceEvent[] }
  /** 只读定时巡检事实提供器 */
  cronFactsProvider: () => Promise<CronFacts>
  /** 定时巡检客户端 */
  scheduledTasks: ScheduledTaskClient
  /** CodeBuddy 原始 API（仅用于定时巡检单次派发） */
  codeBuddyApi: CodeBuddyApi
  /** 定时巡检执行记录读取器 */
  cronExecutions: CronExecutionReader
  /** 定时巡检归属映射存储 */
  cronMappings: CronMappingStore
  /** GitLab 适配器 */
  gitLab: GitLabAdapter
  /** 应用映射存储 */
  applicationMappings: ApplicationMappingStore
  /** DevOps 适配器 */
  devOps: DevOpsAdapter
  /** 告警日志回调 */
  logWarn?: (message: string) => void
}

/** 定时巡检定位结果 */
export interface LocatedCronTask {
  cron: Cron
  directory?: string
  storyId?: string
}

/** 结构化业务错误（供 MCP 工具统一转为 `isError: true` 返回） */
export class McpToolDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'McpToolDomainError'
  }
}

/**
 * 构造成功状态的 MCP 工具返回体（JSON 序列化输出）。
 * @param payload 任意可 JSON 序列化的业务结果
 * @returns MCP `CallToolResult`
 */
export function mcpOk(payload: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  }
}

/**
 * 构造失败状态的 MCP 工具返回体（带结构化错误码与文案）。
 * @param code 机器可读错误码
 * @param message 可读错误说明
 * @param extra 附加结构化字段（如 `phase`）
 * @returns MCP `CallToolResult`（`isError: true`）
 */
export function mcpError(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: {
            code,
            message,
            ...(extra ?? {}),
          },
        }),
      },
    ],
  }
}

/**
 * 提取错误消息文本。
 * @param error 原始异常
 * @param fallback 兜底消息
 * @returns 错误消息
 */
export function messageOf(error: unknown, fallback = 'unknown error'): string {
  return error instanceof Error ? error.message : fallback
}

/**
 * 把内部 Story 服务记录裁剪为对外公开字段（不暴露 pid 等内部实现细节）。
 * @param service 内部服务记录
 * @returns 公开实例信息
 */
export function publicStoryService(service: StoryService): {
  storyId: string
  port: number
  cwd: string
  status: StoryService['status']
  updatedAt: string
  error?: string
} {
  return {
    storyId: service.storyId,
    port: service.port,
    cwd: service.cwd,
    status: service.status,
    updatedAt: service.updatedAt,
    ...(service.error ? { error: service.error } : {}),
  }
}

/**
 * 联动清理绑定 Story 的实例注册：先停服再删除注册行，失败仅收集告警不阻断主流程。
 * @param supervisor Story 服务监督器
 * @param storyId 关联 Story 标识
 * @param warnings 告警收集数组
 * @param logs 日志收集数组
 */
export async function cleanupBoundService(
  supervisor: Pick<StoryServiceSupervisor, 'get' | 'stop' | 'remove'>,
  storyId: string,
  warnings: string[],
  logs: string[],
): Promise<void> {
  try {
    const service = await supervisor.get(storyId)
    if (!service) {
      logs.push(`Story ${storyId} 无实例注册，无需清理。`)
      return
    }
    if (service.status !== 'stopped') {
      await supervisor.stop(storyId)
      logs.push(`已停止 Story ${storyId} 的实例。`)
    }
    await supervisor.remove(storyId)
    logs.push(`已删除 Story ${storyId} 的实例注册。`)
  } catch (error) {
    warnings.push(`关联实例清理失败（${messageOf(error)}），实例注册已保留，请手动停止/删除。`)
  }
}

/**
 * 停服前暂停该 Story 名下所有启用的定时巡检任务，避免停服与定时触发竞态。
 * @param deps MCP 依赖
 * @param storyId Story 标识
 * @param port 实例端口
 * @param reachable 实例是否可达
 * @returns 已暂停任务列表与告警
 */
export async function pauseOwnedCronTasks(
  deps: Pick<DevtaskMcpDeps, 'cronMappings' | 'scheduledTasks'>,
  storyId: string,
  port: number,
  reachable: boolean,
): Promise<{ paused: string[]; warnings: string[] }> {
  const mappings = (await deps.cronMappings.list()).filter((mapping) => mapping.storyId === storyId)
  if (mappings.length === 0) return { paused: [], warnings: [] }
  if (!reachable) {
    return {
      paused: [],
      warnings: ['实例不在运行态，无法暂停其定时巡检；这些定时巡检可能仍会按原计划触发。'],
    }
  }

  const paused: string[] = []
  const warnings: string[] = []
  for (const mapping of mappings) {
    try {
      const tasks = await deps.scheduledTasks.list(port, { sessionId: mapping.ownerSessionId })
      const task = tasks.find((item) => item.id === mapping.taskId)
      if (!task || task.enabled === false) continue
      await deps.scheduledTasks.update(port, mapping.taskId, {
        enabled: false,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.cronMappings.update(mapping.taskId, { pausedByServiceStop: true })
      paused.push(mapping.taskId)
    } catch (error) {
      warnings.push(`暂停任务 ${mapping.taskId} 失败：${messageOf(error)}`)
    }
  }
  return { paused, warnings }
}

/**
 * 停服失败时恢复本次暂停的定时巡检任务（补偿回滚）。
 * @param deps MCP 依赖
 * @param port 实例端口
 * @param taskIds 已暂停的任务 ID 列表
 * @returns 成功恢复的任务数
 */
export async function resumePausedCronTasks(
  deps: Pick<DevtaskMcpDeps, 'cronMappings' | 'scheduledTasks'>,
  port: number,
  taskIds: string[],
): Promise<number> {
  let restored = 0
  for (const taskId of taskIds) {
    try {
      const mapping = await deps.cronMappings.find(taskId)
      if (!mapping) continue
      await deps.scheduledTasks.update(port, taskId, {
        enabled: true,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.cronMappings.update(taskId, { pausedByServiceStop: false })
      restored += 1
    } catch {
      // 补偿失败不覆盖原始停服错误
    }
  }
  return restored
}

/**
 * 把相对工作区路径安全拼接为绝对路径，越界时返回 undefined。
 * @param root 工作区根目录
 * @param relativePath 相对路径
 * @returns 绝对路径或 undefined
 */
function safeJoin(root: string, relativePath: string): string | undefined {
  const absolute = resolve(root, relativePath)
  if (!isAbsolute(absolute)) return undefined
  const fromRoot = relative(resolve(root), absolute)
  if (
    fromRoot === '..' ||
    fromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(fromRoot)
  ) {
    return undefined
  }
  return absolute
}

/**
 * 在只读定时巡检事实与用户可见快照中定位任务及其工作区目录。
 * @param deps MCP 依赖
 * @param taskId 任务 ID
 * @returns 定位结果
 * @throws McpToolDomainError 任务不存在时抛出 `CRON_TASK_NOT_FOUND`
 */
export async function locateCronTask(
  deps: Pick<
    DevtaskMcpDeps,
    'cronFactsProvider' | 'snapshotProvider' | 'workspacesRoot' | 'cronMappings' | 'logWarn'
  >,
  taskId: string,
): Promise<LocatedCronTask> {
  const facts = await deps.cronFactsProvider()
  let cron = facts.crons.find((item) => item.id === taskId)
  let fromSnapshot = false
  if (!cron) {
    try {
      const snapshot = await deps.snapshotProvider(false)
      cron = snapshot.crons.find((item) => item.id === taskId)
      fromSnapshot = Boolean(cron)
    } catch (error) {
      deps.logWarn?.(`读取快照定位定时巡检 ${taskId} 失败：${messageOf(error)}`)
    }
  }
  if (!cron) {
    throw new McpToolDomainError(
      'CRON_TASK_NOT_FOUND',
      `定时巡检 ${taskId} 不存在或不在任何已登记工作区中。`,
    )
  }
  const directory = cron.workspacePath
    ? safeJoin(deps.workspacesRoot, cron.workspacePath)
    : undefined
  const storyId =
    cron.storyId ?? (fromSnapshot ? (await deps.cronMappings.find(taskId))?.storyId : undefined)
  return {
    cron,
    ...(directory ? { directory } : {}),
    ...(storyId ? { storyId } : {}),
  }
}

/**
 * 要求定时巡检已显式归属 Story。
 * @param located 任务定位结果
 * @returns 归属的 Story ID
 */
export function requireCronStory(located: LocatedCronTask): string {
  if (!located.storyId) {
    throw new McpToolDomainError(
      'CRON_STORY_UNMAPPED',
      '该任务尚未显式归属 Story，请先保存 owner 映射。',
    )
  }
  return located.storyId
}

/**
 * 解析 Story 运行中的实例端口，未登记或非 running 时抛出结构化错误。
 * @param supervisor 服务监督器
 * @param storyId Story 标识
 * @returns 运行中的实例信息
 */
export async function requireRunningService(
  supervisor: StoryServiceSupervisor,
  storyId: string,
): Promise<StoryService> {
  const service = await supervisor.inspect(storyId)
  if (!service) {
    throw new McpToolDomainError(
      'STORY_SERVICE_NOT_STARTED',
      `Story ${storyId} 尚未登记实例，请先启动实例再操作定时巡检。`,
    )
  }
  if (service.status !== 'running') {
    throw new McpToolDomainError(
      'STORY_SERVICE_UNAVAILABLE',
      service.error ?? `Story ${storyId} 的实例当前不可用（状态 ${service.status}）。`,
    )
  }
  return service
}

/**
 * 从上游创建定时巡检的原始响应中提取任务 ID。
 * @param payload 上游响应
 * @returns 任务 ID 或 undefined
 */
export function extractTaskId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  if (typeof record.id === 'string') return record.id
  if (typeof record.taskId === 'string') return record.taskId
  const task = record.task
  if (
    typeof task === 'object' &&
    task !== null &&
    typeof (task as Record<string, unknown>).id === 'string'
  ) {
    return (task as Record<string, unknown>).id as string
  }
  const data = record.data
  if (typeof data === 'object' && data !== null) return extractTaskId(data)
  return undefined
}

/**
 * 从 DevOps 触发构建响应中尽力解析构建号。
 * @param raw DevOps 原始响应
 * @returns 构建号字符串或 undefined
 */
export function extractBuildNumber(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const candidates = [record.number, record.build_no, record.buildNo, record.id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate)
  }
  const data = record.data
  if (typeof data === 'object' && data !== null) return extractBuildNumber(data)
  return undefined
}
