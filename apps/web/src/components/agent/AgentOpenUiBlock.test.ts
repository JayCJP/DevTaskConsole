import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import AgentOpenUiBlock from './AgentOpenUiBlock.vue'

/**
 * 切片：AgentOpenUiBlock 用真实 Renderer 把 OpenUI Lang 映射为白名单组件 DOM，
 * 并把组件动作通过 action 事件上抛给父级（由父级走既有审批链路）。
 * 断言 Renderer 对外渲染结果，不触碰其内部解析实现。
 */
describe('AgentOpenUiBlock 挂载', () => {
  it('把 StoryCard 输出映射为需求卡结构', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = StoryCard("tapd:1", "弱网重连优化", "开发中")',
        isStreaming: false,
      },
    })
    const card = wrapper.find('.openui-story-card')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('弱网重连优化')
    expect(card.text()).toContain('开发中')
  })

  it('把 Metric 输出映射为指标结构', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Metric("待处理缺陷", 3, "个")',
        isStreaming: false,
      },
    })
    const metric = wrapper.find('.openui-metric')
    expect(metric.exists()).toBe(true)
    expect(metric.text()).toContain('待处理缺陷')
  })

  it('把 Table 输出映射为表格结构（表头 + 数据行）', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Table(["名称", "状态"], [{ "名称": "rtc", "状态": "running" }])',
        isStreaming: false,
      },
    })
    const table = wrapper.find('.openui-table')
    expect(table.exists()).toBe(true)
    expect(table.findAll('th')).toHaveLength(2)
    expect(table.findAll('td')).toHaveLength(2)
    expect(table.text()).toContain('rtc')
  })

  it('Table 行键与列名不一致时按值顺序填入，不产生空单元格', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Table(["能力领域", "我能帮你做什么"], [{ "领域": "TAPD 需求", "说明": "查需求看板" }])',
        isStreaming: false,
      },
    })
    const cells = wrapper.findAll('.openui-table td')
    expect(cells).toHaveLength(2)
    expect(cells[0].text()).toBe('TAPD 需求')
    expect(cells[1].text()).toBe('查需求看板')
  })

  it('把 ApprovalCard 输出映射为审批卡结构', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = ApprovalCard("高风险操作", "删除工作区", "high", "appr-9")',
        isStreaming: false,
      },
    })
    const approval = wrapper.find('.openui-approval-card')
    expect(approval.exists()).toBe(true)
    expect(approval.text()).toContain('高风险操作')
    expect(approval.text()).toContain('删除工作区')
  })

  it('渲染叙述性 Text 文本，且不泄漏 OpenUI Lang 语法原文', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Text("你好! 我是 DevTask Console 内置的「小熊 Agent」。请问需要帮你做些什么？")',
        isStreaming: false,
      },
    })
    expect(wrapper.find('.openui-text').text()).toBe(
      '你好! 我是 DevTask Console 内置的「小熊 Agent」。请问需要帮你做些什么？',
    )
    // 用户报告的症状：气泡直接显示 root = Text(...) 原文，这里断言语法不进入 DOM
    expect(wrapper.text()).not.toContain('root = Text')
  })

  it('流式文本（缺少右括号）不抛错渲染', () => {
    expect(() =>
      mount(AgentOpenUiBlock, {
        props: {
          text: 'root = StoryCard("tapd:1", "未完成',
          isStreaming: true,
        },
      }),
    ).not.toThrow()
  })
})
