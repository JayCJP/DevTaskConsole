import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type {
  BoardResponse,
  ChannelState,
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
import type { CronService } from '../services/cron/cron-service.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import type { ConsoleSettingsView } from '../settings/console-settings-adapter.js'
import type { TapdSourceStore } from '../storage/tapd-source-store.js'
import type { WorkspaceBindingStore } from '../workspaces/bindings.js'
import type { WorkspaceInitializer } from '../workspaces/initializer.js'

/** 进程内 devtask MCP 服务器构造所需的后端服务与适配器依赖 */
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
  /** 定时巡检用例服务（HTTP 与 MCP 共用） */
  cronService: CronService
  /** GitLab 适配器 */
  gitLab: GitLabAdapter
  /** 应用映射存储 */
  applicationMappings: ApplicationMappingStore
  /** DevOps 适配器 */
  devOps: DevOpsAdapter
  /** 告警日志回调 */
  logWarn?: (message: string) => void
}

/** 结构化业务错误（供 MCP 工具统一转为 isError: true 返回） */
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
 * @returns MCP CallToolResult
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
 * @param extra 附加结构化字段（如 phase）
 * @returns MCP CallToolResult（isError: true）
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
