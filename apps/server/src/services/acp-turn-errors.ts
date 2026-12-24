/**
 * ACP 轮次管理器的显式拒绝错误类型：路由层按错误类/状态码映射为对应 HTTP 响应，
 * 不唤醒实例、不访问上游。与入口文件 `acp-turn-manager.ts` 保持同一类（re-export）。
 */
import type {
  BusyConflictDetails,
  InstanceBusyOwner,
  PromptConflictCode,
} from './acp-turn-types.js'

/** 取消不匹配 / 已结束时的显式拒绝错误，路由层映射为 409 且不得转发上游 */
export class TurnCancelMismatchError extends Error {
  readonly code = 'TURN_MISMATCH'
  constructor(message: string) {
    super(message)
    this.name = 'TurnCancelMismatchError'
  }
}

/** 托管发送/设置/激活冲突的显式拒绝错误：携带可区分的原因码与忙锁占用详情，不发出上游 POST */
export class AcpPromptConflictError extends Error {
  constructor(
    readonly code: PromptConflictCode,
    message: string,
    readonly details?: BusyConflictDetails,
  ) {
    super(message)
    this.name = 'AcpPromptConflictError'
  }
}

/**
 * 构造实例级忙锁冲突（`409 STORY_TURN_BUSY`），附带占用方会话 / 轮次 / 定时任务详情。
 * @param owner 当前持有实例忙锁的归属方
 * @returns 携带 `STORY_TURN_BUSY` 与 `details` 的冲突错误
 */
export function buildStoryTurnBusyError(owner: InstanceBusyOwner): AcpPromptConflictError {
  const details: BusyConflictDetails = {
    busyOwner: owner,
    busyKind: owner.kind,
    ...(owner.sessionId ? { busySessionId: owner.sessionId } : {}),
    ...(owner.kind === 'turn' ? { busyTurnId: owner.turnId } : {}),
    ...(owner.kind === 'cron' && owner.taskId ? { busyTaskId: owner.taskId } : {}),
  }
  const message =
    owner.kind === 'cron'
      ? `实例当前正被定时巡检${owner.taskId ? `（${owner.taskId}）` : ''}占用，请稍后再试。`
      : `实例当前正在执行会话 ${owner.sessionId} 的轮次，请等待其结束后再试。`
  return new AcpPromptConflictError('STORY_TURN_BUSY', message, details)
}

/**
 * 交互决策提交的显式拒绝错误：路由层按 status 映射为对应 HTTP 状态（不唤醒实例、不访问上游）。
 */
export class InteractionDecisionError extends Error {
  constructor(
    readonly code:
      | 'INTERACTION_NOT_PENDING'
      | 'INTERACTION_TURN_MISMATCH'
      | 'INTERACTION_DECISION_INVALID'
      | 'INTERACTION_UPSTREAM_ERROR',
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'InteractionDecisionError'
  }
}
