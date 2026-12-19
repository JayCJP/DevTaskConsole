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

  it('Text 按 Markdown 渲染（标题 / 列表 / 加粗 / 代码块），不再裸露 Markdown 原文', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Text("# 只读查询总结\\n\\n- **总数：107 张**\\n- 第二项\\n\\n```json\\n{\\"a\\":1}\\n```")',
        isStreaming: false,
      },
    })
    const text = wrapper.find('.openui-text')
    expect(text.exists()).toBe(true)
    expect(text.find('h1').text()).toBe('只读查询总结')
    expect(text.find('strong').text()).toBe('总数：107 张')
    expect(text.findAll('li')).toHaveLength(2)
    expect(text.find('pre code').text()).toContain('"a":1')
    // 不再展示 Markdown 语法原文
    expect(text.text()).not.toContain('# 只读查询总结')
    expect(text.text()).not.toContain('**总数')
  })

  it('StoryCard 完整展示 cardId / 标题 / 状态 / TAPD / 工作区 / 阶段（Stack 多卡）', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = Stack("vertical", 8, [card0, card1])\ncard0 = StoryCard("tapd:1", "弱网重连优化", "已发布", "1138260062001029062", "supply-cs", "run · Phase 0")\ncard1 = StoryCard("ws:agent-group", "agent-group")',
        isStreaming: false,
      },
    })
    const cards = wrapper.findAll('.openui-story-card')
    expect(cards).toHaveLength(2)
    const first = cards[0]!
    expect(first.find('.openui-story-card__id').text()).toBe('tapd:1')
    expect(first.find('.openui-story-card__title').text()).toBe('弱网重连优化')
    expect(first.find('.openui-story-card__status').text()).toBe('已发布')
    const meta = first.find('.openui-story-card__meta').text()
    expect(meta).toContain('TAPD 1138260062001029062')
    expect(meta).toContain('工作区 supply-cs')
    expect(meta).toContain('run · Phase 0')
    // 第二张卡未传可选字段时不渲染空元信息行
    expect(cards[1]!.find('.openui-story-card__meta').exists()).toBe(false)
  })

  it('ApprovalCard 渲染确认 / 拒绝按钮，点击拒绝触发 approval_reject action 并携带 approvalId', async () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = ApprovalCard("高风险操作", "删除工作区", "high", "appr-9")',
        isStreaming: false,
      },
    })
    const rejectBtn = wrapper.find('.openui-approval-card__btn.is-reject')
    const approveBtn = wrapper.find('.openui-approval-card__btn.is-approve')
    expect(rejectBtn.exists()).toBe(true)
    expect(approveBtn.exists()).toBe(true)
    expect(rejectBtn.text()).toBe('拒绝')
    expect(approveBtn.text()).toBe('确认')
    expect(wrapper.find('.openui-approval-card__risk.is-high').text()).toBe('high')

    await rejectBtn.trigger('click')
    await Promise.resolve()
    const emitted = wrapper.emitted('action')
    expect(emitted).toBeTruthy()
    const event = emitted![0]![0] as {
      type: string
      params: Record<string, unknown>
    }
    expect(event.type).toBe('approval_reject')
    expect(event.params).toMatchObject({ decision: 'reject', approvalId: 'appr-9' })
  })

  it('ApprovalCard 流式期间禁用确认 / 拒绝按钮', () => {
    const wrapper = mount(AgentOpenUiBlock, {
      props: {
        text: 'root = ApprovalCard("高风险操作", "删除工作区", "high", "appr-9")',
        isStreaming: true,
      },
    })
    expect(
      wrapper.find('.openui-approval-card__btn.is-approve').attributes('disabled'),
    ).toBeDefined()
    expect(
      wrapper.find('.openui-approval-card__btn.is-reject').attributes('disabled'),
    ).toBeDefined()
  })
})
