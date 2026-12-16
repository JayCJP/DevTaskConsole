import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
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

const mountOptions = { global: { plugins: [ElementPlus] } }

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
      ...mountOptions,
    })
    expect(wrapper.classes()).toContain('custom-variant')
    expect(wrapper.find('.elx-thinking').exists()).toBe(true)
    expect(wrapper.text()).toContain('调用 list_story_context_cards')
    expect(wrapper.find('.elx-thinking__content-wrapper').exists()).toBe(true)
  })

  it('按业务 status 渲染触发器状态类（适配器将业务摘要归一化为通用摘要）', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary({ status: 'error' }),
        items: [],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      ...mountOptions,
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--error')
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考遇到问题')
  })

  it('loading 占位时触发器禁用交互', () => {
    const wrapper = mount(AgentThoughtChain, {
      props: {
        summary: buildSummary(),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
        loading: true,
      },
      ...mountOptions,
    })
    expect(wrapper.find('.elx-thinking__trigger').attributes('disabled')).toBeDefined()
  })
})
