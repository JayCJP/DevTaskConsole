import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import AgentApprovalCard, { type ToolDisplay, type ToolResultView } from './AgentApprovalCard.vue'
import type { AgentToolCall } from '@devtask/shared'

/** 构造一条待审批的工具调用（非 AskUserQuestion，触发批准/拒绝面板） */
function buildAwaitingTool(overrides: Partial<AgentToolCall> = {}): AgentToolCall {
  return {
    id: 'tc-approve',
    toolName: 'create_workspace_merge_requests',
    source: 'devtask_mcp',
    risk: 'confirm_required',
    status: 'awaiting_approval',
    summary: '创建合并请求',
    paramsPreview: '{"source":"dev","target":"main"}',
    approvalId: 'appr-1',
    ...overrides,
  }
}

/** 默认展示与结果视图 */
const display: ToolDisplay = { labelZh: '创建合并请求', shortName: 'create_mr' }
const resultView: ToolResultView = { summary: '等待审批', formatted: '{}' }

/** 公共 props：构造一张待审批卡片 */
function approvalProps(overrides: Record<string, unknown> = {}) {
  return {
    toolCall: buildAwaitingTool(),
    expanded: true,
    urgent: false,
    display,
    resultView,
    statusLabel: '待审批',
    statusPillClass: 'pill-warn',
    approvalId: 'appr-1',
    expired: false,
    submitting: false,
    approveLabel: '确认',
    rejectLabel: '拒绝',
    riskNotice: '高风险操作，请确认',
    rejectReason: '',
    askQuestions: [],
    copiedKey: '',
    ...overrides,
  }
}

/** element-plus 全局注册，使 el-icon 内部图标真实渲染 */
const mountOptions = { global: { plugins: [ElementPlus] } }

/**
 * 切片：AgentApprovalCard 按 props 渲染工具卡与审批面板，确认/拒绝通过 submit-decision 事件上抛。
 * AgentView 把该事件接到既有 submitApprovalDecision → resolveApproval 链路（后端零改动）。
 */
describe('AgentApprovalCard 挂载', () => {
  it('按 status / urgent 渲染工具卡与状态胶囊类名', () => {
    const wrapper = mount(AgentApprovalCard, {
      props: approvalProps({ urgent: true }),
      ...mountOptions,
    })
    const card = wrapper.find('.va-tool-card')
    expect(card.classes()).toContain('is-awaiting_approval')
    expect(card.classes()).toContain('is-urgent')
    expect(card.attributes('data-approval-card')).toBe('appr-1')
    expect(wrapper.find('.va-tool-status-pill').classes()).toContain('pill-warn')
    expect(wrapper.find('.va-tool-zh').text()).toBe('创建合并请求')
  })

  it('点击「确认」上抛 submit-decision(approve)', async () => {
    const wrapper = mount(AgentApprovalCard, { props: approvalProps(), ...mountOptions })
    await wrapper.find('.va-btn-approve').trigger('click')
    expect(wrapper.emitted('submit-decision')?.[0]).toEqual(['approve'])
  })

  it('点击「拒绝」上抛 submit-decision(reject)', async () => {
    const wrapper = mount(AgentApprovalCard, { props: approvalProps(), ...mountOptions })
    await wrapper.find('.va-btn-reject').trigger('click')
    expect(wrapper.emitted('submit-decision')?.[0]).toEqual(['reject'])
  })

  it('填写拒绝理由经 update:reject-reason 上抛', async () => {
    const wrapper = mount(AgentApprovalCard, { props: approvalProps(), ...mountOptions })
    const input = wrapper.find('.va-reject-input')
    await input.setValue('请先切到 test 分支')
    expect(wrapper.emitted('update:reject-reason')?.[0]).toEqual(['请先切到 test 分支'])
  })

  it('超时或提交中时禁用决策按钮', () => {
    const wrapper = mount(AgentApprovalCard, {
      props: approvalProps({ expired: true, submitting: true, submittingDecision: 'approve' }),
      ...mountOptions,
    })
    expect(wrapper.find('.va-btn-approve').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.va-btn-reject').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.va-reject-input').attributes('disabled')).toBeDefined()
  })

  it('折叠态下非审批工具卡点击头部上抛 toggle', async () => {
    const wrapper = mount(AgentApprovalCard, {
      props: approvalProps({
        toolCall: buildAwaitingTool({ status: 'done' }),
        expanded: false,
      }),
      ...mountOptions,
    })
    await wrapper.find('.va-tool-head').trigger('click')
    expect(wrapper.emitted('toggle')).toHaveLength(1)
  })

  it('AskUserQuestion 交互工具不展示批准/拒绝面板', () => {
    const wrapper = mount(AgentApprovalCard, {
      props: approvalProps({ toolCall: buildAwaitingTool({ toolName: 'AskUserQuestion' }) }),
      ...mountOptions,
    })
    expect(wrapper.find('.va-approval-panel').exists()).toBe(false)
  })
})
