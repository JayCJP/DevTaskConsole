import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ChatBubbleList from './ChatBubbleList.vue'
import type { ChatBubbleItem } from '../../utils/chat-view-model'

/** 构造一条气泡 fixture */
function buildBubble(overrides: Partial<ChatBubbleItem> = {}): ChatBubbleItem {
  return {
    id: 'm1',
    key: 'm1',
    placement: 'start',
    shape: 'corner',
    variant: 'borderless',
    content: '助手回答',
    loading: false,
    maxWidth: '96%',
    ...overrides,
  }
}

/**
 * 切片：自有气泡列表按 props 渲染角色/变体类名，按 loading 切换占位插槽，暴露滚动方法。
 */
describe('ChatBubbleList 挂载', () => {
  it('按 placement / variant / shape 渲染每条气泡的角色类名', () => {
    const wrapper = mount(ChatBubbleList, {
      props: {
        items: [
          buildBubble(),
          buildBubble({
            id: 'm2',
            key: 'm2',
            placement: 'end',
            variant: 'filled',
            maxWidth: '82%',
          }),
        ],
      },
      slots: {
        content: '<p class="bubble-text">{{ item.content }}</p>',
        avatar: '<span class="bubble-avatar">A</span>',
      },
    })
    const bubbles = wrapper.findAll('.elx-bubble')
    expect(bubbles).toHaveLength(2)
    expect(bubbles[0]!.classes()).toContain('elx-bubble--start')
    expect(bubbles[0]!.classes()).toContain('elx-bubble--borderless')
    expect(bubbles[1]!.classes()).toContain('elx-bubble--end')
    expect(bubbles[1]!.classes()).toContain('elx-bubble--filled')
    expect(wrapper.find('.elx-bubble__content--corner').exists()).toBe(true)
    expect(wrapper.findAll('.bubble-text')[0]!.text()).toBe('助手回答')
  })

  it('loading 条目渲染 loading 插槽而非 content 插槽', () => {
    const wrapper = mount(ChatBubbleList, {
      props: {
        items: [buildBubble({ loading: true, content: '不应出现' })],
        showBackButton: false,
      },
      slots: {
        content: '<p class="bubble-text">{{ item.content }}</p>',
        loading: '<span class="bubble-loading">生成中</span>',
      },
    })
    expect(wrapper.find('.bubble-loading').text()).toBe('生成中')
    expect(wrapper.find('.bubble-text').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('不应出现')
  })

  it('showBackButton=false 时不渲染回到底部按钮', () => {
    const wrapper = mount(ChatBubbleList, {
      props: { items: [buildBubble()], showBackButton: false },
    })
    expect(wrapper.find('.job-output-scroll-bottom-btn').exists()).toBe(false)
  })

  it('通过 defineExpose 暴露 scrollToBottom 供外部主动滚动', () => {
    const scrollTo = vi.fn()
    Element.prototype.scrollTo = scrollTo
    const wrapper = mount(ChatBubbleList, { props: { items: [] } })
    ;(wrapper.vm as unknown as { scrollToBottom: (smooth?: boolean) => void }).scrollToBottom(true)
    expect(scrollTo).toHaveBeenCalled()
  })
})
