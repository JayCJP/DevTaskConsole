/**
 * ACP 轮次管理器的显式拒绝错误类型：路由层按错误类/状态码映射为对应 HTTP 响应，
 * 不唤醒实例、不访问上游。与入口文件 `acp-turn-manager.ts` 保持同一类（re-export）。
 */
import type { PromptConflictCode } from './acp-turn-types.js'

/** 取消不匹配 / 已结束时的显式拒绝错误，路由层映射为 409 且不得转发上游 */
export class TurnCancelMismatchError extends Error {
  readonly code = 'TURN_MISMATCH'
  constructor(message: string) {
    super(message)
    this.name = 'TurnCancelMismatchError'
  }
}

/** 托管发送冲突的显式拒绝错误：携带可区分的原因码，不发出上游 POST */
export class AcpPromptConflictError extends Error {
  constructor(
    readonly code: PromptConflictCode,
    message: string,
  ) {
    super(message)
    this.name = 'AcpPromptConflictError'
  }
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
