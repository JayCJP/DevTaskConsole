import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { StoryContextCard } from '@devtask/shared'
import AgentStoryCard from './AgentStoryCard.vue'

/** 构造一张完整需求卡 fixture，供三种形态共用 */
function buildCard(overrides: Partial<StoryContextCard> = {}): StoryContextCard {
  return {
    cardId: 'tapd:1098412',
    kind: 'full_story',
    tapd: {
      tapdStoryId: '1098412',
      title: '弱网重连优化',
      status: '开发中',
      iterationName: '2026-W50',
      owner: '蔡杰鹏',
      priority: 'High',
      bugNew: 0,
      bugReopened: 0,
      hierarchy: 'standalone',
    },
    workspace: { name: 'rtc', localPath: 'D:/ws/rtc', repos: [], missingProjects: [] },
    story: { storyId: 'story-rtc', mode: 'run', phase: 2, harnessActive: false },
    instance: { status: 'running', port: 60214 },
    crons: [],
    snapshotAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  }
}

/** 挂载组件时的全局桩：staged 形态仅用 el-icon 包一个 Close 图标 */
const globalStubs = { 'el-icon': true }

/** 公共挂载参数：屏蔽未使用到的图标组件警告 */
const mountOptions = { global: { stubs: globalStubs } }

/**
 * 切片：AgentStoryCard 三种形态按 props 渲染正确结构，并上抛对应交互事件。
 */
describe('AgentStoryCard 挂载', () => {
  it('inline 形态：按展开态显示详情，点击头部切换 toggle 并携带 cardKey', async () => {
    const wrapper = mount(AgentStoryCard, {
      props: { card: buildCard(), variant: 'inline', cardKey: 'k1', expanded: false },
      ...mountOptions,
    })
    const head = wrapper.find('.va-inline-card-head')
    expect(head.attributes('aria-expanded')).toBe('false')
    expect(wrapper.text()).toContain('弱网重连优化')
    expect(wrapper.find('.va-inline-card-body').exists()).toBe(false)
    expect(wrapper.text()).toContain('实例 :60214')
    expect(wrapper.find('.va-pill').classes()).toContain('va-pill-live')

    await head.trigger('click')
    expect(wrapper.emitted('toggle')?.[0]).toEqual(['k1'])

    await wrapper.setProps({ expanded: true })
    expect(wrapper.find('.va-inline-card-body').exists()).toBe(true)
    expect(wrapper.text()).toContain('D:/ws/rtc')
    await wrapper.find('.va-link-btn').trigger('click')
    expect(wrapper.emitted('open-detail')?.[0]).toEqual([buildCard()])
  })

  it('inline 形态：已停止实例显示 muted 状态胶囊', () => {
    const wrapper = mount(AgentStoryCard, {
      props: {
        card: buildCard({ instance: { status: 'stopped' } }),
        variant: 'inline',
        expanded: false,
      },
      ...mountOptions,
    })
    expect(wrapper.find('.va-pill').classes()).toContain('va-pill-muted')
    expect(wrapper.text()).toContain('实例 已停止')
  })

  it('picker 形态：按 staged/highlighted 应用状态类并上抛 pick/hover', async () => {
    const wrapper = mount(AgentStoryCard, {
      props: {
        card: buildCard(),
        variant: 'picker',
        staged: true,
        highlighted: true,
      },
      ...mountOptions,
    })
    const item = wrapper.find('.va-picker-item')
    expect(item.classes()).toContain('is-staged')
    expect(item.classes()).toContain('is-highlighted')
    expect(wrapper.text()).toContain('已附着')

    await item.trigger('mouseenter')
    expect(wrapper.emitted('hover')?.[0]).toEqual(['enter'])
    await item.trigger('click')
    expect(wrapper.emitted('pick')?.[0]).toEqual([buildCard()])
  })

  it('staged 形态：聚焦与移除均携带 uid（cardKey 优先）', async () => {
    const wrapper = mount(AgentStoryCard, {
      props: { card: buildCard(), variant: 'staged', cardKey: 'chip-9' },
      ...mountOptions,
    })
    await wrapper.find('.va-chip-main').trigger('click')
    expect(wrapper.emitted('focus')?.[0]).toEqual(['chip-9'])
    await wrapper.find('.va-chip-x').trigger('click')
    expect(wrapper.emitted('remove')?.[0]).toEqual(['chip-9'])
  })
})
