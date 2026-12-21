import type { AgentApprovalRecord } from '@devtask/shared'
import type { PermissionResult } from '@tencent-ai/agent-sdk'
import type { ActiveTurnState } from './orchestrator.js'

/** 挂起中的人工审批条目 */
export interface PendingApprovalEntry {
  approvalId: string
  sessionId: string
  messageId: string
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
  toolUseID: string
  record: AgentApprovalRecord
  timer: ReturnType<typeof setTimeout>
  resolvePermission: (result: PermissionResult) => void
  cleanupSignalListener?: () => void
  settled: boolean
}

/** 结算审批时的片段更新回调依赖 */
export interface ApprovalSettlementHooks {
  /** 查询会话当前活动轮次 */
  getActiveTurn: (sessionId: string) => ActiveTurnState | undefined
  /** 通过 tool part 快照同步工具调用状态并广播 */
  upsertToolPart: (
    activeTurn: ActiveTurnState,
    toolCall: NonNullable<ReturnType<ActiveTurnState['toolCalls']['get']>>,
    emit: (event: import('@devtask/shared').AgentSseEvent) => void,
  ) => void
}

/** 审批结算结果参数 */
export interface ApprovalSettlementOutcome {
  toolCallStatus: 'done' | 'rejected' | 'aborted'
  finishedAt?: string
  permissionResult: PermissionResult
}

/** 已处理审批 ID 的历史上限 */
export const MAX_RESOLVED_APPROVAL_HISTORY = 2_000

/**
 * 审批登记表：统一管理挂起审批与已处理审批历史，按上限淘汰最旧记录。
 */
export class ApprovalRegistry {
  private readonly pending = new Map<string, PendingApprovalEntry>()
  private readonly resolved = new Set<string>()

  /**
   * 登记一条挂起审批。
   * @param entry 审批条目
   */
  add(entry: PendingApprovalEntry): void {
    this.pending.set(entry.approvalId, entry)
  }

  /**
   * 读取挂起审批条目。
   * @param approvalId 审批 ID
   * @returns 条目或 undefined
   */
  get(approvalId: string): PendingApprovalEntry | undefined {
    return this.pending.get(approvalId)
  }

  /**
   * 判断审批 ID 是否已处理过。
   * @param approvalId 审批 ID
   * @returns 是否已处理
   */
  isResolved(approvalId: string): boolean {
    return this.resolved.has(approvalId)
  }

  /**
   * 移除挂起审批。
   * @param approvalId 审批 ID
   */
  delete(approvalId: string): void {
    this.pending.delete(approvalId)
  }

  /**
   * 列出全部挂起审批快照。
   * @returns 挂起审批数组
   */
  pendingEntries(): PendingApprovalEntry[] {
    return [...this.pending.values()]
  }

  /**
   * 查询某会话是否仍有未结算的挂起审批。
   * @param sessionId 会话 ID
   * @returns 是否存在挂起审批
   */
  hasPendingForSession(sessionId: string): boolean {
    return [...this.pending.values()].some((item) => item.sessionId === sessionId && !item.settled)
  }

  /**
   * 记录已处理审批 ID（超过上限淘汰最旧）。
   * @param approvalId 审批 ID
   */
  rememberResolved(approvalId: string): void {
    this.resolved.add(approvalId)
    if (this.resolved.size > MAX_RESOLVED_APPROVAL_HISTORY) {
      const oldest = this.resolved.values().next().value
      if (oldest) this.resolved.delete(oldest)
    }
  }

  /**
   * 清理全部挂起审批定时器并清空登记（服务关闭时使用）。
   */
  clearAllPending(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
    }
    this.pending.clear()
  }
}

/**
 * 结算一条挂起中的审批：幂等清理定时器与监听、移出挂起表、登记历史，
 * 通过 tool part 快照更新工具状态并释放挂起的 `canUseTool` Promise。
 * @param registry 审批登记表
 * @param entry 待结算条目
 * @param resolvedRecord 结算后的审批记录
 * @param outcome 工具状态与权限结果
 * @param hooks 片段更新与活动轮次查询钩子
 */
export function settleApprovalEntry(
  registry: ApprovalRegistry,
  entry: PendingApprovalEntry,
  resolvedRecord: AgentApprovalRecord,
  outcome: ApprovalSettlementOutcome,
  hooks: ApprovalSettlementHooks,
): void {
  if (entry.settled) return
  entry.settled = true
  clearTimeout(entry.timer)
  entry.cleanupSignalListener?.()
  registry.delete(entry.approvalId)
  registry.rememberResolved(entry.approvalId)

  const activeTurn = hooks.getActiveTurn(entry.sessionId)
  if (activeTurn) {
    const toolCall = activeTurn.toolCalls.get(entry.toolCallId)
    if (toolCall) {
      toolCall.status = outcome.toolCallStatus
      toolCall.approval = resolvedRecord
      if (outcome.finishedAt) toolCall.finishedAt = outcome.finishedAt
      // 审批结果通过 tool part 快照表达，不再单独发 approval_resolved 事件
      hooks.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))
    }
  }

  entry.resolvePermission(outcome.permissionResult)
}

/**
 * 取消某会话下全部尚未结算的挂起审批（以 aborted 收敛并释放等待方）。
 * @param registry 审批登记表
 * @param sessionId 会话 ID
 * @param reason 取消原因
 * @param hooks 结算钩子
 */
export function cancelSessionPendingApprovals(
  registry: ApprovalRegistry,
  sessionId: string,
  reason: string,
  hooks: ApprovalSettlementHooks,
): void {
  const abortedAt = new Date().toISOString()
  for (const entry of registry.pendingEntries()) {
    if (entry.sessionId !== sessionId || entry.settled) continue
    const resolvedRecord: AgentApprovalRecord = {
      ...entry.record,
      status: 'aborted',
      decidedAt: abortedAt,
      reason,
    }
    settleApprovalEntry(
      registry,
      entry,
      resolvedRecord,
      {
        toolCallStatus: 'aborted',
        finishedAt: abortedAt,
        permissionResult: {
          behavior: 'deny',
          message: `${reason}，审批已取消。`,
          interrupt: true,
          toolUseID: entry.toolUseID,
        },
      },
      hooks,
    )
  }
}
