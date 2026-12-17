import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import AgentResultBlock from './AgentResultBlock.vue'

/**
 * 切片 1：AgentResultBlock 按 content 渲染 Markdown 正文，空内容不渲染节点。
 * 断言外部行为（渲染出的 HTML 结构），不触碰 renderMarkdown 内部实现。
 */
describe('AgentResultBlock 挂载', () => {
  it('把 Markdown 正文渲染为段落 HTML', () => {
    const wrapper = mount(AgentResultBlock, {
      props: { content: '**你好** 世界' },
    })
    expect(wrapper.find('.va-msg-markdown').exists()).toBe(true)
    expect(wrapper.find('.va-msg-markdown').html()).toContain('<strong>你好</strong>')
  })

  it('content 为空时不渲染任何节点', () => {
    const wrapper = mount(AgentResultBlock, { props: { content: '' } })
    expect(wrapper.find('.va-msg-markdown').exists()).toBe(false)
    expect(wrapper.text()).toBe('')
  })

  it('工具结果原文回显渲染为折叠凹陷区，不产生裸露长 JSON 段落', () => {
    const content = 'list_story_context_cards：[{"type":"text","text":"{\\"cards\\":[]}"}]'
    const wrapper = mount(AgentResultBlock, { props: { content } })
    expect(wrapper.find('.va-tool-dump').exists()).toBe(true)
    expect(wrapper.findAll('.va-tool-dump__item')).toHaveLength(1)
    expect(wrapper.find('.va-tool-dump__name').text()).toBe('list_story_context_cards')
    expect(wrapper.find('.va-msg-markdown').exists()).toBe(false)
  })

  it('普通叙述文本仍走 Markdown 渲染', () => {
    const wrapper = mount(AgentResultBlock, { props: { content: '这是普通叙述' } })
    expect(wrapper.find('.va-msg-markdown').exists()).toBe(true)
    expect(wrapper.find('.va-tool-dump').exists()).toBe(false)
  })
})
