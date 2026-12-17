import { describe, expect, it } from 'vitest'
import { resolveOpenUiApprovalDecision } from './openui-actions'

describe('resolveOpenUiApprovalDecision', () => {
  it('优先采用 params.decision 的显式英文决策，忽略事件类型的正则暗示', () => {
    // 显式参数优先：即便事件 type 含 approve，也必须以 params.decision 为准
    expect(resolveOpenUiApprovalDecision('approve', { decision: 'reject' })).toBe('reject')
    expect(resolveOpenUiApprovalDecision('reject', { decision: 'approve' })).toBe('approve')
  })

  it('兼容 params.decision 的中文显式值', () => {
    expect(resolveOpenUiApprovalDecision('something.else', { decision: '批准' })).toBe('approve')
    expect(resolveOpenUiApprovalDecision('something.else', { decision: '拒绝' })).toBe('reject')
  })

  it('无显式决策时才回退到事件类型的正则匹配', () => {
    expect(resolveOpenUiApprovalDecision('approval.reject', {})).toBe('reject')
    expect(resolveOpenUiApprovalDecision('approval.deny', {})).toBe('reject')
    expect(resolveOpenUiApprovalDecision('拒绝', {})).toBe('reject')
    expect(resolveOpenUiApprovalDecision('approval.confirm', {})).toBe('approve')
    expect(resolveOpenUiApprovalDecision('approval.approve', {})).toBe('approve')
    expect(resolveOpenUiApprovalDecision('批准', {})).toBe('approve')
  })

  it('既无显式决策也无类型暗示时返回 undefined', () => {
    expect(resolveOpenUiApprovalDecision('component.click', {})).toBeUndefined()
    expect(resolveOpenUiApprovalDecision('approval.open', { decision: 'maybe' })).toBeUndefined()
  })
})
