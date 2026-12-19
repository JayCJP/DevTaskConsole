import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ReasoningBlock from './ReasoningBlock.vue'
import reasoningBlockSource from './ReasoningBlock.vue?raw'

/** 挂载 ReasoningBlock 的便捷封装 */
function mountBlock(props: InstanceType<typeof ReasoningBlock>['$props']) {
  return mount(ReasoningBlock, { props })
}

describe('ReasoningBlock 深度思考块', () => {
  it('streaming 默认展开并通过 aria-expanded / aria-controls 关联内容区', () => {
    const wrapper = mountBlock({ status: 'streaming', content: '先确认验收标准' })
    const trigger = wrapper.find('.va-reasoning__trigger')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    const controls = trigger.attributes('aria-controls')
    expect(controls).toMatch(/^reasoning-/)
    const region = wrapper.find('.va-reasoning__content')
    expect(region.attributes('id')).toBe(controls)
    expect(region.attributes('role')).toBe('region')
    expect(wrapper.find('.va-reasoning__label').text()).toBe('深度思考中…')
    expect(wrapper.find('.is-spinning').exists()).toBe(true)
    expect(wrapper.text()).toContain('先确认验收标准')
    // streaming 不显示耗时
    expect(wrapper.find('.va-reasoning__duration').exists()).toBe(false)
  })

  it('streaming → done 自动折叠为一行，显示耗时，点击可重新展开', async () => {
    const wrapper = mountBlock({ status: 'streaming', content: '推理正文' })
    await wrapper.setProps({ status: 'done', durationMs: 12_000 })
    const trigger = wrapper.find('.va-reasoning__trigger')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.va-reasoning__content').exists()).toBe(false)
    expect(wrapper.find('.va-reasoning__label').text()).toBe('已深度思考 12 秒')

    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.va-reasoning__content').exists()).toBe(true)
    expect(wrapper.find('.va-reasoning__text').text()).toBe('推理正文')
  })

  it('用户手动展开后，后续自动折叠不再生效（含 key 稳定场景）', async () => {
    const wrapper = mountBlock({ status: 'streaming', content: '流式中用户点开又收起' })
    await wrapper.find('.va-reasoning__trigger').trigger('click')
    expect(wrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('false')
    await wrapper.find('.va-reasoning__trigger').trigger('click')
    expect(wrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('true')

    await wrapper.setProps({ status: 'done', durationMs: 8_000 })
    expect(wrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.va-reasoning__content').isVisible()).toBe(true)
  })

  it('自动折叠只在 streaming → 非流式这一条边沿触发', async () => {
    // 挂载即 done 默认折叠
    const doneWrapper = mountBlock({ status: 'done', content: '已完成思考', durationMs: 300 })
    expect(doneWrapper.find('.va-reasoning__label').text()).toBe('已深度思考 不足 1 秒')
    expect(doneWrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('false')
    // 历史消息回看：点击展开
    await doneWrapper.find('.va-reasoning__trigger').trigger('click')
    expect(doneWrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('true')

    // 历史 done 块可显式 defaultExpanded=true 默认展开
    const preExpanded = mountBlock({ status: 'done', content: '历史内容', defaultExpanded: true })
    expect(preExpanded.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('true')

    // defaultExpanded=true 的 streaming 切到 error 时仍自动折叠（未手动切换）
    const expandedWrapper = mountBlock({ status: 'streaming', content: 'x', defaultExpanded: true })
    await expandedWrapper.setProps({ status: 'error' })
    expect(expandedWrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('false')
    expect(expandedWrapper.find('.va-reasoning__label').text()).toBe('思考中断')
  })

  it('autoCollapse=false 时完成后保持展开', async () => {
    const wrapper = mountBlock({
      status: 'streaming',
      content: '保持展开',
      autoCollapse: false,
    })
    await wrapper.setProps({ status: 'done', durationMs: 2_000 })
    expect(wrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('true')
  })

  it('error / aborted 折叠为「思考中断」且可展开查看已到达文本', async () => {
    for (const status of ['error', 'aborted'] as const) {
      const wrapper = mountBlock({ status, content: '部分推理', durationMs: 4_000 })
      const trigger = wrapper.find('.va-reasoning__trigger')
      expect(wrapper.find('.va-reasoning__label').text()).toBe('思考中断')
      expect(wrapper.find('.va-reasoning__icon--error').exists()).toBe(true)
      expect(trigger.attributes('aria-expanded')).toBe('false')
      await trigger.trigger('click')
      expect(wrapper.find('.va-reasoning__text').text()).toBe('部分推理')
    }
  })

  it('redacted 加密思考无箭头不可展开，有耗时则右侧显示', () => {
    const wrapper = mountBlock({ status: 'done', redacted: true, durationMs: 65_000 })
    const trigger = wrapper.find('.va-reasoning__trigger')
    expect(wrapper.find('.va-reasoning__label').text()).toBe('深度思考（内容已加密，不可查看）')
    expect(trigger.attributes('aria-expanded')).toBeUndefined()
    expect(trigger.attributes('aria-controls')).toBeUndefined()
    expect(trigger.attributes('disabled')).toBeDefined()
    expect(wrapper.find('.va-reasoning__toggle-icon').exists()).toBe(false)
    expect(wrapper.find('.va-reasoning__duration').text()).toBe('1 分 5 秒')
    expect(wrapper.find('.va-reasoning__content').exists()).toBe(false)
  })

  it('redacted streaming 不可展开且不显示耗时', () => {
    const wrapper = mountBlock({ status: 'streaming', redacted: true, durationMs: 1_000 })
    expect(wrapper.find('.va-reasoning__label').text()).toBe('深度思考中…')
    expect(wrapper.find('.va-reasoning__trigger').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.va-reasoning__duration').exists()).toBe(false)
  })

  it('scoped 样式内单独声明 prefers-reduced-motion 关闭旋转动画', () => {
    const wrapper = mountBlock({ status: 'streaming' })
    expect(wrapper.find('.va-reasoning.is-streaming').exists()).toBe(true)
    // 通过 Vite 原始文本导入读取 SFC 源码（happy-dom 不解析 scoped 样式），确保媒体查询真实存在
    const sfcSource = reasoningBlockSource
    expect(sfcSource).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/)
    expect(sfcSource).toMatch(/animation:\s*none/)
  })
})
