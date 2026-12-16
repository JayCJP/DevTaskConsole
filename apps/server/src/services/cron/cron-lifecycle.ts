import type { CronTaskMapping, CronMappingStore } from '../../aggregator/cron-data.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'

/** 定时任务生命周期所需的依赖最小面（映射存储 + 上游客户端） */
export interface CronLifecycleDeps {
  /** 定时任务归属映射存储 */
  mappings: Pick<CronMappingStore, 'list' | 'update'>
  /** CodeBuddy 定时任务客户端 */
  client: Pick<ScheduledTaskClient, 'list' | 'update'>
}

/** 停服前暂停任务的结果 */
export interface PauseOwnedCronTasksResult {
  /** 本次确实被暂停（标记为因停服暂停）的任务 ID */
  paused: string[]
  /** 暂停过程中单个任务的失败告警 */
  warnings: string[]
}

/**
 * 提取错误消息文本。
 * @param error 捕获到的异常
 * @param fallback 默认消息
 * @returns 可读的错误消息
 */
function messageOf(error: unknown, fallback = 'unknown error'): string {
  return error instanceof Error ? error.message : fallback
}

/**
 * 停服前暂停该 Story 名下所有启用的定时任务（HTTP 与 MCP 共用的唯一实现）。
 * 服务不可用时无法调用上游，只能保留映射并给出告警，不谎报「已暂停」。
 * 已处于暂停态的任务不做标记：无法区分「用户手动暂停」与「上次停服暂停」，
 * 一旦打标就会在服务恢复时把手动暂停的任务重新启用。
 * @param deps 生命周期依赖
 * @param storyId Story 标识
 * @param port 服务端口
 * @param reachable 上游是否可达
 * @param unreachableWarning 服务不可达时的告警文案（由适配层按自身术语传入）
 * @returns 已暂停的任务 ID 与告警
 */
export async function pauseOwnedCronTasks(
  deps: CronLifecycleDeps,
  storyId: string,
  port: number,
  reachable: boolean,
  unreachableWarning = '服务不在运行态，无法暂停其定时任务；这些任务可能仍会按原计划触发。',
): Promise<PauseOwnedCronTasksResult> {
  const mappings = (await deps.mappings.list()).filter(
    (mapping: CronTaskMapping) => mapping.storyId === storyId,
  )
  if (mappings.length === 0) return { paused: [], warnings: [] }
  if (!reachable) {
    return { paused: [], warnings: [unreachableWarning] }
  }

  const paused: string[] = []
  const warnings: string[] = []
  for (const mapping of mappings) {
    try {
      const tasks = await deps.client.list(port, { sessionId: mapping.ownerSessionId })
      const task = tasks.find((item) => item.id === mapping.taskId)
      if (!task) continue
      if (task.enabled === false) continue
      await deps.client.update(port, mapping.taskId, {
        enabled: false,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.mappings.update(mapping.taskId, { pausedByServiceStop: true })
      paused.push(mapping.taskId)
    } catch (error) {
      warnings.push(`暂停任务 ${mapping.taskId} 失败：${messageOf(error)}`)
    }
  }
  return { paused, warnings }
}

/**
 * 恢复本次停服流程中已暂停的任务（停服失败时用于补偿）。
 * 单个任务恢复失败不影响其它任务，只计数返回，由调用方在错误文案中透出。
 * @param deps 生命周期依赖
 * @param port 服务端口
 * @param taskIds 需要恢复的任务 ID
 * @returns 成功恢复的任务数量
 */
export async function resumePausedCronTasks(
  deps: CronLifecycleDeps,
  port: number,
  taskIds: string[],
): Promise<number> {
  let restored = 0
  for (const taskId of taskIds) {
    try {
      const mapping = await findMapping(deps.mappings, taskId)
      if (!mapping) continue
      await deps.client.update(port, taskId, {
        enabled: true,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.mappings.update(taskId, { pausedByServiceStop: false })
      restored += 1
    } catch {
      // 补偿失败不覆盖原始错误，错误文案里会给出成功率供用户判断
    }
  }
  return restored
}

/**
 * 通过 list 查找单个任务的映射（生命周期接口只需 list/update 最小面）。
 * @param mappings 映射存储最小面
 * @param taskId 定时任务 ID
 * @returns 映射记录；不存在时为 undefined
 */
async function findMapping(
  mappings: Pick<CronMappingStore, 'list'>,
  taskId: string,
): Promise<CronTaskMapping | undefined> {
  return (await mappings.list()).find((item) => item.taskId === taskId)
}
