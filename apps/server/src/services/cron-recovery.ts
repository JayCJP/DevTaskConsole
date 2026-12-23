import type { CronMappingStore } from '../aggregator/cron-data.js'
import type { AcpConnectionOwner } from './acp-connection-owner.js'
import type { CodeBuddyApi } from './codebuddy-api.js'
import type { ScheduledTaskClient } from './scheduled-tasks.js'
import type { StoryServiceSupervisor } from './story-service-supervisor.js'
import {
  cronOwnerSessionName,
  ensureCronOwnerSession,
  renameCronOwnerSession,
  type CronAcpChannel,
} from './cron/cron-owner.js'

/** 恢复流程依赖 */
export interface CronRecoveryDeps {
  /** owner/模式映射 */
  mappings: CronMappingStore
  /** 服务注册表 */
  supervisor: StoryServiceSupervisor
  /** 定时任务客户端 */
  client: ScheduledTaskClient
  /** CodeBuddy 原始 API，用于 owner 缺失时经 ACP 重建专属会话 */
  api?: Pick<CodeBuddyApi, 'request'>
  /** 可选：Story 级共享 ACP 连接所有者（注入后重建专属会话复用共享连接） */
  connectionOwner?: Pick<AcpConnectionOwner, 'withConnection' | 'runWithConnection'>
  /** 可选：判断某 Story 当前是否有交互式 ACP 在途轮次（true 时跳过抢占并记入 failed） */
  isStoryAcpBusy?: (storyId: string) => boolean
  /** 可注入的日志回调，默认静默 */
  log?: (message: string) => void
  /** 重建专属会话（新建 + 改名）成功后的回调：用于失效该 Story 的会话缓存 */
  onSessionMutated?: (input: { storyId: string; sessionId?: string; created?: boolean }) => void
}

/** 恢复结果 */
export interface CronRecoveryResult {
  /** 已重新启用的任务 */
  restored: string[]
  /** 因服务不可用而跳过的任务 */
  skipped: string[]
  /** 因 owner 校验失败、重建失败或上游失败而未恢复的任务（保持暂停） */
  failed: string[]
}

/**
 * 服务恢复后恢复 cron owner 并重新启用被停服暂停的任务。
 * 顺序严格为「先确认专属会话仍属于该工作区（缺失则先经 ACP 重建并改绑），再启用任务」：
 * owner 缺失且重建失败（或缺少 ACP API 无法重建）时保持暂停并记入 failed，绝不兜底主会话。
 * 只有由站点因停服暂停（pausedByServiceStop）的任务会被自动启用，用户手动暂停的任务不受影响。
 * @param deps 恢复依赖
 * @returns 恢复结果分类
 */
export async function restoreCronOwners(deps: CronRecoveryDeps): Promise<CronRecoveryResult> {
  const result: CronRecoveryResult = { restored: [], skipped: [], failed: [] }
  const mappings = (await deps.mappings.list()).filter(
    (mapping) => mapping.pausedByServiceStop === true,
  )
  for (const mapping of mappings) {
    const service = await deps.supervisor.inspect(mapping.storyId)
    if (!service || service.status !== 'running') {
      result.skipped.push(mapping.taskId)
      deps.log?.(`跳过 ${mapping.taskId}：Story ${mapping.storyId} 的服务未运行。`)
      continue
    }
    try {
      const sessionIds = await deps.client.listSessionIds(service.port, service.cwd)
      let ownerSessionId = mapping.ownerSessionId
      let rebuilt = false
      if (!sessionIds.includes(ownerSessionId)) {
        // owner 缺失：先尝试重建全新专属会话（不兜底主会话）
        if (!deps.api) {
          result.failed.push(mapping.taskId)
          deps.log?.(
            `未恢复 ${mapping.taskId}：owner 会话已不属于该工作区且缺少 ACP API 无法重建，任务保持暂停。`,
          )
          continue
        }
        const acpChannel: CronAcpChannel | undefined =
          deps.connectionOwner || deps.isStoryAcpBusy
            ? {
                storyId: mapping.storyId,
                ...(deps.connectionOwner ? { connectionOwner: deps.connectionOwner } : {}),
                ...(deps.isStoryAcpBusy ? { isStoryBusy: deps.isStoryAcpBusy } : {}),
              }
            : undefined
        ownerSessionId = (await ensureCronOwnerSession(deps.api, service, deps.client, acpChannel))
          .ownerSessionId
        rebuilt = true
        // 先改绑上游任务与映射，再启用（确保启用后调度落在新专属会话上）
        await deps.client.update(service.port, mapping.taskId, {
          enabled: false,
          ownerSessionId,
        })
        await deps.mappings.update(mapping.taskId, {
          ownerSessionId,
          ownerOrigin: 'console',
          ownerSessionName: cronOwnerSessionName(mapping.taskId),
        })
      }
      await deps.client.update(service.port, mapping.taskId, {
        enabled: true,
        ownerSessionId,
      })
      await deps.mappings.update(mapping.taskId, { pausedByServiceStop: false })
      if (rebuilt) {
        // 重命名失败不视为恢复失败
        await renameCronOwnerSession(deps.client, service, ownerSessionId, mapping.taskId)
        deps.onSessionMutated?.({
          storyId: mapping.storyId,
          sessionId: ownerSessionId,
          created: true,
        })
      }
      result.restored.push(mapping.taskId)
    } catch (error) {
      result.failed.push(mapping.taskId)
      deps.log?.(
        `恢复 ${mapping.taskId} 失败：${error instanceof Error ? error.message : 'unknown error'}`,
      )
    }
  }
  return result
}
