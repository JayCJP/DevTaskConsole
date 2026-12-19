import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ThoughtChain from './ThoughtChain.vue'
import type { ThoughtItem, ThoughtSummary } from '../../utils/chat-view-model'

/** 构造一条通用时间线节点 */
function buildItem(overrides: Partial<ThoughtItem> = {}): ThoughtItem {
  return {
    id: 'step-1',
    title: '读取需求',
    thinkTitle: '调用 list_story_context_cards',
    thinkContent: '返回 2 张需求卡',
    status: 'success',
    isCanExpand: false,
    isDefaultExpand: false,
    ...overrides,
  }
}

/** 构造通用过程总览 */
function buildSummary(overrides: Partial<ThoughtSummary> = {}): ThoughtSummary {
  return {
    status: 'thinking',
    label: '思考中',
    content: '正在检索',
    defaultExpanded: false,
    autoCollapse: false,
    ...overrides,
  }
}

/**
 * 切片：通用 ThoughtChain 按 props 渲染触发器状态、时间线节点、展开折叠与圆点颜色。
 */
describe('ThoughtChain 挂载', () => {
  it('按 summary.status 渲染触发器状态类与缺省标签', () => {
    // summary.label 为空时回退到状态默认文案（resolveThinkingStatusVisual 的 defaultLabel）
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ label: '' }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--thinking')
    // defaultExpanded=false 且无 label slot、label 为空：回退缺省标签
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考中...')
  })

  it('默认 label 展示业务 summary.label（运行中 / 完成 / 中断 / 错误），#label 插槽仍可覆盖', () => {
    const cases: Array<{ summary: ThoughtSummary; expected: string }> = [
      {
        summary: buildSummary({ status: 'thinking', label: '正在执行：查询需求详情' }),
        expected: '正在执行：查询需求详情',
      },
      {
        summary: buildSummary({ status: 'end', label: '已执行 2 项工具 · 4 秒' }),
        expected: '已执行 2 项工具 · 4 秒',
      },
      {
        summary: buildSummary({ status: 'cancel', label: '已中断执行（2 步工具调用）' }),
        expected: '已中断执行（2 步工具调用）',
      },
      {
        summary: buildSummary({ status: 'error', label: '执行过程（2 步 · 含 1 项异常）' }),
        expected: '执行过程（2 步 · 含 1 项异常）',
      },
    ]
    for (const { summary, expected } of cases) {
      const wrapper = mount(ThoughtChain, {
        props: {
          summary,
          items: [buildItem()],
          dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        },
      })
      expect(wrapper.find('.elx-thinking__label').text()).toBe(expected)
      expect(wrapper.find('.elx-thinking__trigger').text()).toContain(expected)
    }

    // 外部 #label 插槽覆盖业务 label
    const slotted = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ status: 'end', label: '已执行 1 项工具' }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      slots: { label: '<span>自定义标签</span>' },
    })
    expect(slotted.find('.elx-thinking__label').text()).toBe('自定义标签')

    // 空白 label 回退状态默认文案（完成态 → 思考完成）
    const blankDone = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ status: 'end', label: '   ' }),
        items: [],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    expect(blankDone.find('.elx-thinking__label').text()).toBe('思考完成')
  })

  it('defaultExpanded=true 时展示正文与思考链节点', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ defaultExpanded: true }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    expect(wrapper.find('.elx-thinking__content-wrapper').exists()).toBe(true)
    expect(wrapper.text()).toContain('调用 list_story_context_cards')
    expect(wrapper.find('.elx-thought-chain__item-dot').exists()).toBe(true)
  })

  it('点击触发器切换展开态，loading 占位禁用交互', async () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary(),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    await trigger.trigger('click')
    expect(wrapper.find('.elx-thinking__content-wrapper').exists()).toBe(true)
    await trigger.trigger('click')
    expect(wrapper.find('.elx-thinking__content-wrapper').exists()).toBe(false)

    await wrapper.setProps({ loading: true })
    expect(wrapper.find('.elx-thinking__trigger').attributes('disabled')).toBeDefined()
  })

  it('bare 模式仅渲染时间线，无 Thinking 触发器', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: null,
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        bare: true,
      },
    })
    expect(wrapper.find('.elx-thinking__trigger').exists()).toBe(false)
    expect(wrapper.classes()).toContain('elx-thought-chain-root')
    expect(wrapper.text()).toContain('调用 list_story_context_cards')
  })

  it('error 态触发器显示错误状态类与缺省文案', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ status: 'error', label: '', content: '原始报错' }),
        items: [],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--error')
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考遇到问题')
  })

  it('节点新增子元素：语义图标、动作摘要、耗时与风险标签（运行中不显示耗时）', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: null,
        items: [
          buildItem({
            id: 'step-icon',
            status: 'success',
            icon: 'read',
            action: 'index.ts',
            durationMs: 1200,
          }),
          buildItem({
            id: 'step-run',
            status: 'loading',
            icon: 'execute',
            action: 'npm run test',
            durationMs: 5000,
          }),
          buildItem({
            id: 'step-unknown',
            status: 'success',
            icon: 'not-a-key',
          }),
          buildItem({
            id: 'step-risk',
            status: 'success',
            icon: 'edit',
            riskTag: '需确认',
          }),
        ],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        bare: true,
      },
    })
    const icons = wrapper.findAll('.elx-thought-chain__kind-icon')
    expect(icons).toHaveLength(4)
    // read → FileText；execute → Terminal；未知键兜底 Wrench（均有 lucide 类名）
    expect(icons[0]!.classes().join(' ')).toContain('lucide-file-text')
    expect(icons[1]!.classes().join(' ')).toContain('lucide-terminal')
    expect(icons[2]!.classes().join(' ')).toContain('lucide-wrench')
    expect(icons[3]!.classes().join(' ')).toContain('lucide-square-pen')

    const actions = wrapper.findAll('.elx-thought-chain__action').map((n) => n.text())
    expect(actions).toEqual(['index.ts', 'npm run test'])

    // 仅非运行中且带 durationMs 的节点展示耗时
    const durations = wrapper.findAll('.elx-thought-chain__duration').map((n) => n.text())
    expect(durations).toEqual(['1 秒'])

    expect(wrapper.find('.elx-thought-chain__risk-tag').text()).toBe('需确认')
  })

  it('可展开节点的标题行同样展示图标、动作摘要与耗时', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ defaultExpanded: true }),
        items: [
          buildItem({
            id: 'step-exp',
            status: 'success',
            isCanExpand: true,
            icon: 'search',
            action: 'foo|bar',
            durationMs: 65_000,
          }),
        ],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    expect(wrapper.find('.elx-thought-chain__header').exists()).toBe(true)
    expect(
      wrapper.find('.elx-thought-chain__header .elx-thought-chain__kind-icon').classes().join(' '),
    ).toContain('lucide-search')
    expect(wrapper.find('.elx-thought-chain__action').text()).toBe('foo|bar')
    expect(wrapper.find('.elx-thought-chain__duration').text()).toBe('1 分 5 秒')
  })

  it('action 为空串时不渲染空的动作摘要节点', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: null,
        items: [
          buildItem({ id: 'step-no-action', action: '' }),
          buildItem({ id: 'step-undefined' }),
        ],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        bare: true,
      },
    })
    expect(wrapper.find('.elx-thought-chain__action').exists()).toBe(false)
  })
})
