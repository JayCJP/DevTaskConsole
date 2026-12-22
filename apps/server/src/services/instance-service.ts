import { resolve } from 'node:path'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import type { Snapshot } from '@devtask/shared'
import { pauseOwnedCronTasks, resumePausedCronTasks } from './cron/cron-lifecycle.js'
import type { ScheduledTaskClient } from './scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from './story-service-supervisor.js'

/** 实例业务动作依赖（HTTP 与 MCP 共用同一组实例） */
export interface InstanceActionDeps {
  /** 实例监督器 */
  supervisor: StoryServiceSupervisor
  /** 定时任务映射 */
  mappings: CronMappingStore
  /** 定时任务客户端（停服前暂停任务） */
  client: ScheduledTaskClient
  /** 工作区根目录 */
  workspacesRoot: string
  /** 快照提供器（启动实例前确认需求关联工作区） */
  snapshotProvider: (force?: boolean) => Promise<Snapshot>
  /** 实例有效状态变化后的页面失效回调 */
  onServiceChanged?: () => void
  /** 实例停止/删除后释放常驻 ACP 连接的回调（不触发上游请求） */
  onServiceReleased?: (storyId: string) => void
  /** 实例启动后恢复连接资格的回调（此前停止时已清理） */
  onServiceStarted?: (storyId: string) => void
}

/** 实例业务动作领域错误码 */
export type InstanceActionErrorCode =
  'STORY_WORKSPACE_UNAVAILABLE' | 'STORY_SERVICE_NOT_FOUND' | 'STORY_SERVICE_STOP_FAILED'

/** 实例业务动作领域错误（协议层按 code/status 映射 HTTP 或 MCP） */
export class InstanceActionError extends Error {
  constructor(
    readonly code: InstanceActionErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'InstanceActionError'
  }
}

/**
 * 启动实例业务动作：确认需求已关联本地工作区后启动/复用实例，成功后通知页面缓存。
 * @param deps 实例动作依赖
 * @param storyId 本地需求 ID
 * @returns 实例登记
 */
export async function startInstanceAction(
  deps: InstanceActionDeps,
  storyId: string,
): Promise<StoryService> {
  const snapshot = await deps.snapshotProvider(false)
  const requirement = snapshot.requirements.find((item) => item.storyId === storyId)
  if (!requirement?.workspacePath) {
    throw new InstanceActionError(
      'STORY_WORKSPACE_UNAVAILABLE',
      409,
      'This Story has no associated workspace; initialize and associate its workspace first.',
    )
  }
  const service = await deps.supervisor.ensureRunning(
    requirement.storyId,
    resolve(deps.workspacesRoot, requirement.workspacePath),
    deps.workspacesRoot,
  )
  // 实例重新启动：恢复后允许重新建立 ACP 连接与通知流（此前停止时已清理）
  deps.onServiceStarted?.(storyId)
  deps.onServiceChanged?.()
  return service
}

/** 停止实例业务动作结果 */
export interface StopInstanceResult {
  storyId: string
  status: string
  pausedTasks: string[]
  warnings: string[]
}

/**
 * 停止实例业务动作：停服前暂停归属定时巡检；停服失败时恢复已暂停任务并抛出部分补偿错误；
 * 成功后通知页面缓存。
 * @param deps 实例动作依赖
 * @param storyId 本地需求 ID
 * @param unreachableWarning 实例不在运行态时的告警文案（HTTP/MCP 可保留各自提示）
 * @returns 停止结果（含已暂停任务与告警）
 */
export async function stopInstanceAction(
  deps: InstanceActionDeps,
  storyId: string,
  unreachableWarning?: string,
): Promise<StopInstanceResult> {
  const service = await deps.supervisor.inspect(storyId)
  if (!service) {
    throw new InstanceActionError(
      'STORY_SERVICE_NOT_FOUND',
      404,
      'No CodeBuddy service has been assigned to this Story.',
    )
  }
  const lifecycle = { mappings: deps.mappings, client: deps.client }
  const pause = await pauseOwnedCronTasks(
    lifecycle,
    storyId,
    service.port,
    service.status === 'running',
    unreachableWarning,
  )
  let stopped
  try {
    stopped = await deps.supervisor.stop(storyId)
  } catch (error) {
    const restored = await resumePausedCronTasks(lifecycle, service.port, pause.paused)
    // 部分变更已生效：只要有任务未被恢复（仍处于本次停服暂停态），就按已改变事实失效页面缓存，
    // 不以最终抛出的 409 代替；全部恢复成功则视为无实际变化，不额外失效。
    if (restored < pause.paused.length) {
      deps.onServiceChanged?.()
    }
    throw new InstanceActionError(
      'STORY_SERVICE_STOP_FAILED',
      409,
      `${error instanceof Error ? error.message : 'unknown error'}（已尝试恢复 ${restored}/${pause.paused.length} 个被暂停的定时任务，请确认后再重试。）`,
    )
  }
  deps.onServiceChanged?.()
  deps.onServiceReleased?.(storyId)
  return {
    storyId: stopped.storyId,
    status: stopped.status,
    pausedTasks: pause.paused,
    warnings: pause.warnings,
  }
}

/** 注销实例业务动作结果 */
export interface RemoveInstanceResult {
  storyId: string
  removed: true
  boundTasks: string[]
}

/**
 * 注销实例业务动作：注销登记并返回仍绑定到该需求的任务 ID；成功后通知页面缓存。
 * @param deps 实例动作依赖
 * @param storyId 本地需求 ID
 * @returns 注销结果
 */
export async function removeInstanceAction(
  deps: InstanceActionDeps,
  storyId: string,
): Promise<RemoveInstanceResult> {
  const removed = await deps.supervisor.remove(storyId)
  const mappings = (await deps.mappings.list()).filter((mapping) => mapping.storyId === storyId)
  deps.onServiceChanged?.()
  deps.onServiceReleased?.(storyId)
  return {
    storyId: removed.storyId,
    removed: true,
    boundTasks: mappings.map((mapping) => mapping.taskId),
  }
}
