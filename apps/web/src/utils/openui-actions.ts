/**
 * OpenUI 组件动作相关的纯逻辑：从 Renderer 动作事件中解析审批决策。
 *
 * 决策来源优先级：
 * 1. `params.decision` 显式值（英文 approve/reject，兼容中文 批准/拒绝）；
 * 2. 仅在无显式决策时，回退到事件 `type` 的关键词正则匹配（兼容旧组件）。
 *
 * 本模块不依赖任何 UI 框架或业务消息类型，便于独立测试；消费方复用解析结果后
 * 继续走既有的审批提交链路，后端逻辑零改动。
 */

/** 审批决策取值 */
export type ApprovalDecision = 'approve' | 'reject'

/**
 * 将单个显式决策原值归一化标准决策。
 * @param raw 原始值（可能来自 params.decision）
 * @returns 标准决策或 undefined（无法识别）
 */
function normalizeExplicitDecision(raw: unknown): ApprovalDecision | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  if (/^(approve|confirm|批准|确认)$/.test(value)) return 'approve'
  if (/^(reject|deny|拒绝)$/.test(value)) return 'reject'
  return undefined
}

/**
 * 从 OpenUI Renderer 动作事件中解析审批决策：显式参数优先，事件类型正则仅作后备。
 * @param type 动作事件类型字符串
 * @param params 动作事件附带的参数对象
 * @returns 审批决策（approve/reject），无法判定返回 undefined
 */
export function resolveOpenUiApprovalDecision(
  type: string,
  params: Record<string, unknown> = {},
): ApprovalDecision | undefined {
  const explicit = normalizeExplicitDecision(params.decision)
  if (explicit) return explicit

  if (/reject|deny|拒绝/i.test(type)) return 'reject'
  if (/approve|confirm|批准|确认/i.test(type)) return 'approve'
  return undefined
}
