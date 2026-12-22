import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LIGHT_REPLY_MESSAGE_ID_PREFIX,
  LIGHT_REPLY_SOURCE,
  REPLY_CONFIRM_GRACE_MS,
  ReplyConfirmTracker,
  buildLightReplyUserEvent,
  isReplyConfirmUpdate,
} from './reply-confirm.js'
import {
  REPLAY_APPEND_LOG,
  appendSessionReplayEvents,
  getReplayCacheStats,
  invalidateSessionsCache,
  loadSessionReplay,
  resetReplayCacheStats,
  setReplayLogSink,
} from './sessions-cache.js'

/** 构造一条已有回放：用于断言超时回退会清空缓存 */
async function seedReplay(storyId = 'story-1', sessionId = 'sess-1'): Promise<void> {
  await loadSessionReplay(storyId, sessionId, async () => ({
    sessionId,
    events: [
      {
        type: 'sessionUpdate',
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'seed-1',
          content: { type: 'text', text: '历史' },
        },
      },
    ],
  }))
}

/**
 * 判断某会话回放是否仍在缓存中（命中缓存时不会调用 loader）。
 * @returns 缓存命中返回 true
 */
async function isReplayCached(storyId = 'story-1', sessionId = 'sess-1'): Promise<boolean> {
  const loader = vi.fn(async () => ({ sessionId, events: [] as Record<string, unknown>[] }))
  await loadSessionReplay(storyId, sessionId, loader)
  return loader.mock.calls.length === 0
}

afterEach(() => {
  vi.useRealTimers()
  setReplayLogSink(undefined)
  invalidateSessionsCache()
  resetReplayCacheStats()
})

describe('轻量回复合成用户事件', () => {
  it('构造规范用户消息事件：messageId 为 light:需求ID:会话ID:时间戳，来源标记 light-reply', () => {
    const event = buildLightReplyUserEvent({
      storyId: 'STORY-1',
      sessionId: 'sess-1',
      text: '请继续处理',
      timestamp: 1710000000000,
    })
    expect(LIGHT_REPLY_MESSAGE_ID_PREFIX).toBe('light:')
    expect(event).toEqual({
      type: 'sessionUpdate',
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '请继续处理' },
        _meta: {
          'codebuddy.ai/messageId': 'light:STORY-1:sess-1:1710000000000',
          source: 'light-reply',
        },
      },
      _meta: {
        'codebuddy.ai/messageId': 'light:STORY-1:sess-1:1710000000000',
        source: 'light-reply',
      },
    })
    expect(LIGHT_REPLY_SOURCE).toBe('light-reply')
  })

  it('缺省时间戳取当前时间：同一毫秒外的连续回复生成不同消息 ID', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'))
    const first = buildLightReplyUserEvent({ storyId: 's', sessionId: 'c', text: '同文本' })
    vi.advanceTimersByTime(5)
    const second = buildLightReplyUserEvent({ storyId: 's', sessionId: 'c', text: '同文本' })
    const firstMeta = (first.update as { _meta: Record<string, string> })._meta
    const secondMeta = (second.update as { _meta: Record<string, string> })._meta
    expect(firstMeta['codebuddy.ai/messageId']).toMatch(/^light:s:c:\d+$/)
    expect(secondMeta['codebuddy.ai/messageId']).not.toBe(firstMeta['codebuddy.ai/messageId'])
  })

  it('合成事件可直接追加到回放缓存，且相同内容不同消息 ID 不会互相去重', async () => {
    await seedReplay()
    const first = buildLightReplyUserEvent({
      storyId: 'story-1',
      sessionId: 'sess-1',
      text: '收到请回复',
      timestamp: 1,
    })
    const second = buildLightReplyUserEvent({
      storyId: 'story-1',
      sessionId: 'sess-1',
      text: '收到请回复',
      timestamp: 2,
    })
    expect(
      appendSessionReplayEvents('story-1', 'sess-1', [first], { source: LIGHT_REPLY_SOURCE }),
    ).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    expect(
      appendSessionReplayEvents('story-1', 'sess-1', [second], { source: LIGHT_REPLY_SOURCE }),
    ).toEqual({ status: 'appended', appended: 1, dropped: 0 })
    const replay = await loadSessionReplay<{
      events: Array<{ update: { content: { text: string } } }>
    }>('story-1', 'sess-1', async () => {
      throw new Error('should hit cache')
    })
    expect(replay.events).toHaveLength(3)
    expect(replay.events.slice(1).map((item) => item.update.content.text)).toEqual([
      '收到请回复',
      '收到请回复',
    ])
  })
})

describe('助手确认信号判定', () => {
  it('仅 agent_message_chunk 与 session_end 视为确认，其它事件（用户分片/工具调用/会话信息/非对象）不确认', () => {
    expect(isReplyConfirmUpdate({ sessionUpdate: 'agent_message_chunk' })).toBe(true)
    expect(isReplyConfirmUpdate({ sessionUpdate: 'session_end' })).toBe(true)
    expect(isReplyConfirmUpdate({ sessionUpdate: 'user_message_chunk' })).toBe(false)
    expect(isReplyConfirmUpdate({ sessionUpdate: 'tool_call_update' })).toBe(false)
    expect(isReplyConfirmUpdate({ sessionUpdate: 'session_info_update' })).toBe(false)
    expect(isReplyConfirmUpdate({ sessionUpdate: 'plan_update' })).toBe(false)
    expect(isReplyConfirmUpdate(null)).toBe(false)
    expect(isReplyConfirmUpdate(undefined)).toBe(false)
    expect(isReplyConfirmUpdate([])).toBe(false)
    expect(isReplyConfirmUpdate('agent_message_chunk')).toBe(false)
  })
})

describe('ReplyConfirmTracker 宽限状态机', () => {
  it('默认宽限 30 秒；定时器 unref 不阻止进程退出', () => {
    expect(REPLY_CONFIRM_GRACE_MS).toBe(30_000)
    const tracker = new ReplyConfirmTracker()
    try {
      tracker.arm('story-1', 'sess-1')
      expect(tracker.isPending('story-1', 'sess-1')).toBe(true)
      expect(tracker.size).toBe(1)
    } finally {
      tracker.clearAll()
    }
    expect(tracker.size).toBe(0)
  })

  it('arm 后在宽限内收到 agent_message_chunk 确认：清除标记与定时器，之后即使超过宽限也不回退', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const outcomes: string[] = []
    const tracker = new ReplyConfirmTracker({
      onTimeout,
      onOutcome: (info) => outcomes.push(info.outcome),
    })
    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(10_000)
    expect(
      tracker.confirmFromUpdate('story-1', 'sess-1', { sessionUpdate: 'agent_message_chunk' }),
    ).toBe(true)
    expect(tracker.isPending('story-1', 'sess-1')).toBe(false)
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(outcomes).toEqual(['confirmed'])
  })

  it('session_end 同样确认；其它事件不确认且不重置宽限', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const tracker = new ReplyConfirmTracker({ onTimeout })

    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(20_000)
    expect(
      tracker.confirmFromUpdate('story-1', 'sess-1', { sessionUpdate: 'user_message_chunk' }),
    ).toBe(false)
    expect(tracker.isPending('story-1', 'sess-1')).toBe(true)
    expect(
      tracker.confirmFromUpdate('story-1', 'sess-1', { sessionUpdate: 'tool_call_update' }),
    ).toBe(false)
    // 非助手事件不重置宽限：再过 10 秒（累计 30 秒）仍按原窗口超时
    vi.advanceTimersByTime(10_000)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(onTimeout).toHaveBeenCalledWith('story-1', 'sess-1')

    tracker.arm('story-2', 'sess-2')
    expect(tracker.confirmFromUpdate('story-2', 'sess-2', { sessionUpdate: 'session_end' })).toBe(
      true,
    )
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    expect(onTimeout).toHaveBeenCalledTimes(1)
  })

  it('未收到助手事件：宽限到期触发一次超时回退并发出 REPLAY_REPLY_CONFIRM_TIMEOUT 日志（不含正文）', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const logs: Array<{ code: string; payload: Record<string, unknown> }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))
    const tracker = new ReplyConfirmTracker({ onTimeout })

    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS - 1)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(logs).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(onTimeout).toHaveBeenCalledWith('story-1', 'sess-1')
    expect(logs).toHaveLength(1)
    expect(logs[0]?.code).toBe(REPLAY_APPEND_LOG.replyConfirmTimeout)
    expect(logs[0]?.code).toBe('REPLAY_REPLY_CONFIRM_TIMEOUT')
    expect(logs[0]?.payload).toEqual({
      storyId: 'story-1',
      sessionId: 'sess-1',
      source: 'light-reply',
      fallback: 'reply_confirm_timeout',
    })
    // 超时后标记已清除：再次到期不会重复回退
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 3)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(tracker.isPending('story-1', 'sess-1')).toBe(false)
  })

  it('超时后确认无效（标记已清除）；日志回调异常不影响回退', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    setReplayLogSink(() => {
      throw new Error('sink exploded')
    })
    const tracker = new ReplyConfirmTracker({ onTimeout })
    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(
      tracker.confirmFromUpdate('story-1', 'sess-1', { sessionUpdate: 'agent_message_chunk' }),
    ).toBe(false)
  })

  it('重复 arm 重置定时器：旧定时器被取消，从最后一次 arm 起算宽限', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const tracker = new ReplyConfirmTracker({ onTimeout })

    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(20_000)
    tracker.arm('story-1', 'sess-1')
    // 第一次 arm 的原定到期点（30 秒）已过，但定时器已被重置，不应回退
    vi.advanceTimersByTime(15_000)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(tracker.isPending('story-1', 'sess-1')).toBe(true)
    // 距最后一次 arm 满 30 秒才回退，且只回退一次
    vi.advanceTimersByTime(15_000)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    expect(onTimeout).toHaveBeenCalledTimes(1)
  })

  it('旧定时器回调即使晚到（不可取消的定时器实现）也不会误清重置后的标记', () => {
    const callbacks: Array<() => void> = []
    const tracker = new ReplyConfirmTracker({
      timers: {
        setTimeout: (callback) => {
          callbacks.push(callback)
          return callbacks.length
        },
        clearTimeout: () => {
          // 故意不取消：模拟定时器已触发/不可取消的边界
        },
      },
      onTimeout: vi.fn(),
    })
    tracker.arm('story-1', 'sess-1')
    tracker.arm('story-1', 'sess-1')
    callbacks[0]?.()
    expect(tracker.isPending('story-1', 'sess-1')).toBe(true)
    callbacks[1]?.()
    expect(tracker.isPending('story-1', 'sess-1')).toBe(false)
  })

  it('按 storyId|sessionId 隔离：一个会话确认/超时不影响另一会话，且确认必须匹配会话', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const tracker = new ReplyConfirmTracker({ onTimeout })
    tracker.arm('story-1', 'sess-a')
    tracker.arm('story-1', 'sess-b')
    // 不同会话的助手事件不确认 sess-a
    expect(
      tracker.confirmFromUpdate('story-1', 'sess-b', { sessionUpdate: 'agent_message_chunk' }),
    ).toBe(true)
    expect(tracker.isPending('story-1', 'sess-a')).toBe(true)
    expect(tracker.isPending('story-1', 'sess-b')).toBe(false)
    // 不同 Story 的同名会话也不确认
    expect(
      tracker.confirmFromUpdate('story-2', 'sess-a', { sessionUpdate: 'agent_message_chunk' }),
    ).toBe(false)
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(onTimeout).toHaveBeenCalledWith('story-1', 'sess-a')
  })

  it('clear 清理标记与定时器（会话删除/清空场景），之后到期不再回退', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const outcomes: string[] = []
    const tracker = new ReplyConfirmTracker({
      onTimeout,
      onOutcome: (info) => outcomes.push(info.outcome),
    })
    tracker.arm('story-1', 'sess-1')
    expect(tracker.clear('story-1', 'sess-1')).toBe(true)
    expect(tracker.clear('story-1', 'sess-1')).toBe(false)
    expect(tracker.isPending('story-1', 'sess-1')).toBe(false)
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(outcomes).toEqual(['invalidated'])
  })

  it('clearAll 释放全部定时器并清空标记', () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const tracker = new ReplyConfirmTracker({ onTimeout })
    tracker.arm('story-1', 'sess-1')
    tracker.arm('story-2', 'sess-2')
    expect(tracker.keys().sort()).toEqual(['story-1|sess-1', 'story-2|sess-2'])
    tracker.clearAll()
    expect(tracker.size).toBe(0)
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it('默认超时回退调用 invalidateSessionReplay：清空该会话回放、待合并队列与去重集合', async () => {
    vi.useFakeTimers()
    await seedReplay()
    expect(getReplayCacheStats().entries).toBe(1)
    const tracker = new ReplyConfirmTracker()

    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS)

    expect(getReplayCacheStats().entries).toBe(0)
    expect(await isReplayCached()).toBe(false)
  })

  it('默认超时回退同时清空该会话的待合并事件（缓存未命中时追加的事件不会残留到下次读取）', async () => {
    vi.useFakeTimers()
    const appendResult = appendSessionReplayEvents(
      'story-1',
      'sess-1',
      [
        buildLightReplyUserEvent({
          storyId: 'story-1',
          sessionId: 'sess-1',
          text: '尚未缓存的会话',
          timestamp: 1,
        }),
      ],
      { source: LIGHT_REPLY_SOURCE },
    )
    expect(appendResult.status).toBe('pending')
    expect(getReplayCacheStats().pendingSessions).toBe(1)

    const tracker = new ReplyConfirmTracker()
    tracker.arm('story-1', 'sess-1')
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS)

    expect(getReplayCacheStats().pendingSessions).toBe(0)
    const replay = await loadSessionReplay<{ events: Record<string, unknown>[] }>(
      'story-1',
      'sess-1',
      async () => ({ events: [] }),
    )
    expect(replay.events).toEqual([])
  })
})
