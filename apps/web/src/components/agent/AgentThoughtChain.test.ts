import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import AgentThoughtChain from './AgentThoughtChain.vue'
import type { AgentThoughtChainItem, AgentThinkingSummary } from '../../utils/agent-elx'

/** 构造业务侧时间线节点（含需被适配层丢弃的 toolCall 字段） */
function buildItem(overrides: Partial<AgentThoughtChainItem> = {}): AgentThoughtChainItem {
  return {
    id: 'step-1',
    title: '读取需求',
    thinkTitle: '调用 list_story_context_cards',
    thinkContent: '返回 2 张需求卡',
    status: 'success',
    isCanExpand: false,
    isDefaultExpand: false,
    toolCall: {
      id: 'tc-1',
      toolName: 'list_story_context_cards',
      source: 'devtask_mcp',
      risk: 'read_auto',
      status: 'done',
      paramsPreview: '{}',
    },
    ...overrides,
  }
}

/** 构造业务侧过程总览 */
function buildSummary(overrides: Partial<AgentThinkingSummary> = {}): AgentThinkingSummary {
  return {
    status: 'thinking',
    label: '自定义思考',
    content: '检索中',
    defaultExpanded: true,
    autoCollapse: false,
    ...overrides,
  }
}

/**
 * 切片：AgentThoughtChain 作为薄适配层，把业务类型归一化后交给通用 ThoughtChain 渲染。
 */
describe('AgentThoughtChain 挂载', () => {
  it('按业务 props 渲染通用思考链内容并应用 variantClass', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary(),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        variantClass: 'custom-variant',
      },
    })
    expect(wrapper.classes()).toContain('custom-variant')
    expect(wrapper.find('.elx-thinking').exists()).toBe(true)
    expect(wrapper.text()).toContain('调用 list_story_context_cards')
    expect(wrapper.find('.elx-thinking__content-wrapper').exists()).toBe(true)
  })

  it('按业务 status 渲染触发器状态类（适配器将业务摘要归一化为通用摘要）', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        // label 为空时回退通用状态默认文案；有业务 label 时默认展示业务文案
        summary: buildSummary({ status: 'error', label: '' }),
        items: [],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--error')
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考遇到问题')
  })

  it('默认 label 使用业务 summary.label，而非通用状态文案', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary({
          status: 'end',
          label: '已执行 3 项工具 · 8 秒',
          defaultExpanded: false,
        }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    expect(wrapper.find('.elx-thinking__label').text()).toBe('已执行 3 项工具 · 8 秒')
  })

  it('把外部 #label 具名插槽转发到通用思考链触发器，覆盖默认文案', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary({ status: 'thinking' }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      slots: {
        label: '<span>自定义标签</span>',
      },
    })
    const label = wrapper.find('.elx-thinking__label')
    expect(label.text()).toBe('自定义标签')
    expect(label.text()).not.toBe('思考中...')
  })

  it('loading 占位时触发器禁用交互', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary(),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        loading: true,
      },
    })
    expect(wrapper.find('.elx-thinking__trigger').attributes('disabled')).toBeDefined()
  })

  it('透传字段在展开内容中渲染为图标、动作摘要、耗时与风险标签（非法图标键兜底 Wrench）', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary({ status: 'end', defaultExpanded: true, autoCollapse: false }),
        items: [
          buildItem({
            id: 'step-pass',
            status: 'success',
            icon: 'read',
            action: 'cards.ts',
            durationMs: 2500,
            riskTag: '需确认',
          }),
          buildItem({
            id: 'step-unknown',
            status: 'success',
            icon: 'not-a-key' as unknown as AgentThoughtChainItem['icon'],
          }),
        ],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
    })
    const icons = wrapper.findAll('.elx-thought-chain__kind-icon')
    expect(icons).toHaveLength(2)
    expect(icons[0]!.classes().join(' ')).toContain('lucide-file-text')
    expect(icons[1]!.classes().join(' ')).toContain('lucide-wrench')
    expect(wrapper.find('.elx-thought-chain__action').text()).toBe('cards.ts')
    expect(wrapper.find('.elx-thought-chain__duration').text()).toBe('3 秒')
    expect(wrapper.find('.elx-thought-chain__risk-tag').text()).toBe('需确认')
  })
})
