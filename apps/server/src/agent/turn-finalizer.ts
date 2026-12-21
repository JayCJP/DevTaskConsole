import type {
  AgentOpenUiPart,
  AgentReasoningPart,
  AgentTaskPartStatus,
  AgentToolPart,
} from '@devtask/shared'
import type { ActiveTurnState, AgentSseEmitter } from './orchestrator.js'
import { TASK_PART_TERMINAL_STATUSES } from './turn-part-operations.js'

/**
 * 闭合所有仍 streaming 的 reasoning 片段（不发事件，仅更新内存状态；就地替换以保持 partIndexById 同步）。
 * @param activeTurn 当前轮次状态
 * @param status 目标终态
 * @param emit 可选事件发送器；传入时逐条广播 part 快照
 */
export function closeAllOpenReasonings(
  activeTurn: ActiveTurnState,
  status: AgentReasoningPart['status'],
  emit?: AgentSseEmitter,
): void {
  const now = new Date().toISOString()
  for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
    const part = activeTurn.parts[idx]
    if (!part || part.type !== 'reasoning' || part.status !== 'streaming') continue
    const openInfo = activeTurn.openReasonings.get(part.id)
    const startedAtMs = openInfo?.startedAt ?? Date.parse(part.startedAt)
    const durationMs = Number.isFinite(startedAtMs)
      ? Math.max(0, Date.now() - startedAtMs)
      : undefined
    const closed: AgentReasoningPart = {
      ...part,
      status,
      finishedAt: now,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
    activeTurn.parts[idx] = closed
    if (emit && !activeTurn.terminalEvent) {
      const index = activeTurn.partIndexById.get(part.id)
      if (index !== undefined) {
        emit({
          type: 'part',
          sessionId: activeTurn.sessionId,
          messageId: activeTurn.assistantMessageId,
          index,
          part: closed,
        })
      }
    }
  }
  activeTurn.openReasonings.clear()
}

/**
 * 闭合运行中/待审批工具调用：done 维持 running→done；error/aborted 将 running/awaiting_approval 置 aborted。
 * @param activeTurn 当前轮次状态
 * @param targetStatus 目标终态
 * @param now ISO 时间
 * @param emit 可选事件发送器
 */
export function finalizeToolParts(
  activeTurn: ActiveTurnState,
  targetStatus: 'done' | 'aborted',
  now: string,
  emit?: AgentSseEmitter,
): void {
  for (const toolCall of activeTurn.toolCalls.values()) {
    if (toolCall.status === 'running' || toolCall.status === 'awaiting_approval') {
      toolCall.status = targetStatus
      if (!toolCall.finishedAt) toolCall.finishedAt = now
    }
    if (toolCall.approval && toolCall.approval.status === 'pending') {
      toolCall.approval = {
        ...toolCall.approval,
        status: targetStatus === 'done' ? 'approved' : 'aborted',
        decidedAt: toolCall.approval.decidedAt ?? now,
      }
    }
    const index = activeTurn.partIndexById.get(toolCall.id)
    if (index !== undefined) {
      const existing = activeTurn.parts[index]
      if (existing && existing.type === 'tool') {
        const updated: AgentToolPart = { ...existing, toolCall: { ...toolCall } }
        activeTurn.parts[index] = updated
        if (emit && !activeTurn.terminalEvent) {
          emit({
            type: 'part',
            sessionId: activeTurn.sessionId,
            messageId: activeTurn.assistantMessageId,
            index,
            part: updated,
          })
        }
      }
    }
  }
}

/**
 * 把本轮 reasoning 片段统一收敛为 `aborted`（streaming 与已提前闭合的 done 均改为 aborted）。
 * 已为 `aborted` / `error` 的保持不变；就地替换以保持 partIndexById 同步。
 * @param activeTurn 当前轮次状态
 * @param now 中断时刻 ISO 时间
 */
export function abortTurnReasonings(activeTurn: ActiveTurnState, now: string): void {
  const nowMs = Date.parse(now)
  for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
    const part = activeTurn.parts[idx]
    if (!part || part.type !== 'reasoning') continue
    if (part.status !== 'streaming' && part.status !== 'done') continue
    const openInfo = activeTurn.openReasonings.get(part.id)
    const startedAtMs = openInfo?.startedAt ?? Date.parse(part.startedAt)
    const durationMs = Number.isFinite(startedAtMs)
      ? Math.max(0, (Number.isFinite(nowMs) ? nowMs : Date.now()) - startedAtMs)
      : undefined
    activeTurn.parts[idx] = {
      ...part,
      status: 'aborted',
      finishedAt: part.finishedAt ?? now,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
  }
  activeTurn.openReasonings.clear()
  activeTurn.lastStreamedReasoningStep = undefined
}

/**
 * 闭合运行中/待定 task 片段到目标终态（就地替换以保持 partIndexById 同步）。
 * @param activeTurn 当前轮次状态
 * @param status 目标终态
 */
export function finalizeTaskParts(
  activeTurn: ActiveTurnState,
  status: Extract<AgentTaskPartStatus, 'completed' | 'failed' | 'stopped'>,
): void {
  for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
    const part = activeTurn.parts[idx]
    if (!part || part.type !== 'task') continue
    if (TASK_PART_TERMINAL_STATUSES.has(part.status)) continue
    activeTurn.parts[idx] = { ...part, status }
  }
}

/**
 * 闭合 streaming 的 openui 片段到目标终态（就地替换以保持 partIndexById 同步）。
 * @param activeTurn 当前轮次状态
 * @param status 目标终态
 */
export function finalizeOpenUiParts(
  activeTurn: ActiveTurnState,
  status: Extract<AgentOpenUiPart['status'], 'done' | 'error' | 'aborted'>,
): void {
  for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
    const part = activeTurn.parts[idx]
    if (!part || part.type !== 'openui' || part.status !== 'streaming') continue
    activeTurn.parts[idx] = { ...part, status }
  }
}

/**
 * 轮次终态 error / aborted 前的片段闭合：未完成工具/任务/思考统一收敛。
 * @param activeTurn 当前轮次状态
 */
export function finalizeTurnPartsError(activeTurn: ActiveTurnState): void {
  const now = new Date().toISOString()
  closeAllOpenReasonings(activeTurn, 'error')
  finalizeToolParts(activeTurn, 'aborted', now)
  finalizeTaskParts(activeTurn, 'failed')
  finalizeOpenUiParts(activeTurn, 'error')
}
