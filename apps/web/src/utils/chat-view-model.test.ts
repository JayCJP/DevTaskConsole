import { describe, expect, it } from 'vitest'
import {
  buildChatBubbleItems,
  resolveThinkingStatusVisual,
  resolveThoughtStatusVisual,
  type ChatBubbleSource,
} from './chat-view-model'

/**
 * 构造一条最小对话消息，供气泡映射测试使用。
 * @param overrides 覆盖默认字段
 * @returns 一条 ChatBubbleSource
 */
function buildMessage(overrides: Partial<ChatBubbleSource> = {}): ChatBubbleSource {
  return {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    status: 'done',
    hasThought: false,
    toolCallCount: 0,
    ...overrides,
  }
}

describe('chat-view-model 通用视图模型', () => {
  it('将用户消息靠右填充、助手消息靠左无边框，并推导 loading 占位', () => {
    const items = buildChatBubbleItems([
      buildMessage({ id: 'u1', role: 'user', content: '查进度' }),
      buildMessage({ id: 'a-idle', role: 'assistant', content: '', status: 'streaming' }),
      buildMessage({
        id: 'a-thinking',
        role: 'assistant',
        content: '',
        status: 'streaming',
        hasThought: true,
      }),
      buildMessage({
        id: 'a-tooling',
        role: 'assistant',
        content: '',
        status: 'streaming',
        toolCallCount: 1,
      }),
    ])

    expect(items[0]).toMatchObject({
      id: 'u1',
      placement: 'end',
      variant: 'filled',
      shape: 'corner',
      maxWidth: '82%',
      loading: false,
    })
    expect(items[1]).toMatchObject({
      id: 'a-idle',
      placement: 'start',
      variant: 'borderless',
      maxWidth: '96%',
      loading: true,
    })
    expect(items[2]).toMatchObject({ id: 'a-thinking', loading: false })
    expect(items[3]).toMatchObject({ id: 'a-tooling', loading: false })
  })

  it('teammate 消息无论 role 为何均靠左无边框展示，绝不映射为右对齐用户气泡', () => {
    const items = buildChatBubbleItems([
      buildMessage({
        id: 'tm-1',
        role: 'assistant',
        kind: 'teammate',
        content: '已完成调研',
      }),
      buildMessage({
        id: 'tm-2',
        role: 'user',
        kind: 'teammate',
        content: '兼容未转换 role 的 teammate 消息',
      }),
    ])

    expect(items[0]).toMatchObject({
      id: 'tm-1',
      placement: 'start',
      variant: 'borderless',
      maxWidth: '96%',
      loading: false,
    })
    expect(items[1]).toMatchObject({
      id: 'tm-2',
      placement: 'start',
      variant: 'borderless',
      maxWidth: '96%',
      loading: false,
    })
  })

  it('将通用思考过程状态映射为触发器图标与旋转标记', () => {
    expect(resolveThinkingStatusVisual('thinking')).toEqual({
      icon: 'loading',
      spinning: true,
      defaultLabel: '思考中...',
    })
    expect(resolveThinkingStatusVisual('end')).toEqual({
      icon: 'success',
      spinning: false,
      defaultLabel: '思考完成',
    })
    expect(resolveThinkingStatusVisual('error')).toEqual({
      icon: 'error',
      spinning: false,
      defaultLabel: '思考遇到问题',
    })
    expect(resolveThinkingStatusVisual('cancel')).toEqual({
      icon: 'error',
      spinning: false,
      defaultLabel: '中断思考',
    })
    expect(resolveThinkingStatusVisual('start')).toEqual({
      icon: 'start',
      spinning: false,
      defaultLabel: '开始思考',
    })
  })

  it('将任意思考链节点状态归一化为圆点颜色键，未知与缺省按 success 处理', () => {
    expect(resolveThoughtStatusVisual('loading')).toBe('loading')
    expect(resolveThoughtStatusVisual('error')).toBe('error')
    expect(resolveThoughtStatusVisual('success')).toBe('success')
    expect(resolveThoughtStatusVisual('in_progress')).toBe('success')
    expect(resolveThoughtStatusVisual(undefined)).toBe('success')
  })
})
