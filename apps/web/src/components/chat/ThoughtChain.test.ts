import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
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

/** element-plus 全局注册，使 el-timeline / el-collapse 等内部组件真实渲染 */
const mountOptions = {
  global: { plugins: [ElementPlus] },
}

/**
 * 切片：通用 ThoughtChain 按 props 渲染触发器状态、时间线节点、展开折叠与圆点颜色。
 */
describe('ThoughtChain 挂载', () => {
  it('按 summary.status 渲染触发器状态类与缺省标签', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary(),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      ...mountOptions,
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--thinking')
    // defaultExpanded=false 且无 label slot，使用缺省标签
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考中...')
  })

  it('defaultExpanded=true 时展示正文与思考链节点', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ defaultExpanded: true }),
        items: [buildItem()],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      ...mountOptions,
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
      ...mountOptions,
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
      ...mountOptions,
    })
    expect(wrapper.find('.elx-thinking__trigger').exists()).toBe(false)
    expect(wrapper.classes()).toContain('elx-thought-chain-root')
    expect(wrapper.text()).toContain('调用 list_story_context_cards')
  })

  it('error 态触发器显示错误状态类与缺省文案', () => {
    const wrapper = mount(ThoughtChain, {
      props: {
        summary: buildSummary({ status: 'error', content: '原始报错' }),
        items: [],
        dotColors: { loading: '#aaa', success: '#0f0', error: '#f00' },
      },
      ...mountOptions,
    })
    const trigger = wrapper.find('.elx-thinking__trigger')
    expect(trigger.classes()).toContain('elx-thinking__trigger--error')
    expect(trigger.find('.elx-thinking__label').text()).toBe('思考遇到问题')
  })
})
