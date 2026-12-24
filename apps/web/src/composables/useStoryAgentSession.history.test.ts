import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), readConsoleToken: vi.fn() }))

import { apiRequest } from '../api/client'
import { useStoryAgentSession } from './useStoryAgentSession'

const mockedRequest = vi.mocked(apiRequest)

/** 构造会话列表响应 */
function sessionListPayload() {
  return {
    sessions: [
      { id: 'session-a', name: 'A', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 },
      { id: 'session-b', name: 'B', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 },
    ],
    pinned: [],
  }
}

/** 构造历史事件 */
function historyEvent(sessionId: string, text: string) {
  return {
    type: 'sessionUpdate',
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId: `hist-${sessionId}`,
      content: { type: 'text', text },
    },
  }
}

/** 等待微任务与宏任务刷新 */
async function flushAsync(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('useStoryAgentSession ticket 12 历史恢复与回放一致性', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('先展示 /replay 历史，用量异步回填；Node 已跟踪活动轮次时不重复 resume/load', async () => {
    let resolveCost: ((value: unknown) => void) | undefined
    const calls: string[] = []
    mockedRequest.mockImplementation(async (path: string) => {
      calls.push(path)
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (/\/sessions\/session-a\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-1',
          sessionId: 'session-a',
          tracked: true,
          turn: {
            turnId: 'turn-active',
            state: 'running',
            phase: 'model_streaming',
            phaseStartedAt: 100,
          },
        }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return { sessionId: 'session-a', events: [historyEvent('session-a', 'A 历史')] }
      }
      if (path.endsWith('/sessions/session-a/cost')) {
        return new Promise((resolve) => {
          resolveCost = resolve
        })
      }
      return {}
    })

    const fetchMock = vi.fn(async (_url: string, init: { body?: string } = {}) => {
      const request = (() => {
        try {
          return JSON.parse(init.body ?? '{}') as { method?: string; id?: number }
        } catch {
          return {}
        }
      })()
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')

    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('A 历史')
    expect(agent.historyLoading.value).toBe(false)
    expect(calls.some((path) => path.endsWith('/sessions/session-a/cost'))).toBe(true)
    expect(calls.some((path) => /\/sessions\/session-a\/status(?:\?|$)/.test(path))).toBe(true)
    expect(agent.turnExecution.value.state).toBe('running')
    expect(agent.turnExecution.value.phase).toBe('model_streaming')
    // 活动轮次复用 Node 状态：不调用任何 resume/load RPC
    expect(
      fetchMock.mock.calls.some(([, init]) => String(init?.body ?? '').includes('session/resume')),
    ).toBe(false)
    expect(
      fetchMock.mock.calls.some(([, init]) => String(init?.body ?? '').includes('session/load')),
    ).toBe(false)
    resolveCost?.({ totalCost: 1 })
  })

  it('仅数值错误码 -32601 回退一次 session/load；其他错误保留历史并提示', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (
        /\/sessions\/session-a\/status(?:\?|$)/.test(path) ||
        /\/sessions\/session-b\/status(?:\?|$)/.test(path)
      ) {
        return { storyId: 'story-1', sessionId: 'session-a', tracked: false }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return { sessionId: 'session-a', events: [historyEvent('session-a', 'A 历史')] }
      }
      if (path.endsWith('/sessions/session-b/replay')) {
        return { sessionId: 'session-b', events: [historyEvent('session-b', 'B 历史')] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })

    const methods: string[] = []
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url.endsWith('/sessions/session-b/activate')) {
        return new Response(JSON.stringify({ error: { message: 'resume failed' } }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        })
      }
      const request = (() => {
        try {
          return JSON.parse(init.body ?? '{}') as { id?: number; method?: string }
        } catch {
          return {}
        }
      })()
      if (request.method) methods.push(request.method)
      if (request.method === 'session/resume') {
        const sid = (JSON.parse(init.body ?? '{}') as { params?: { sessionId?: string } }).params
          ?.sessionId
        const isA = sid === 'session-a'
        const message = isA
          ? { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
          : { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'resume failed' } }
        return new Response(`data: ${JSON.stringify(message)}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (request.method === 'session/load') {
        return new Response(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    expect(methods.filter((m) => m === 'session/resume')).toHaveLength(1)
    expect(methods.filter((m) => m === 'session/load')).toHaveLength(1)
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('A 历史')

    // ADR-0016：session-a 已激活时切到 session-b 保持只读预览（不自动 session/resume）
    methods.length = 0
    await agent.openSession('story-1', 'session-b')
    expect(methods.filter((m) => m === 'session/resume')).toHaveLength(0)
    expect(methods.filter((m) => m === 'session/load')).toHaveLength(0)
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('B 历史')
    expect(agent.isPreviewingSession.value).toBe(true)

    // 显式激活 session-b 失败（非 -32601）：保留历史并展示错误
    expect(await agent.activateSession('story-1', 'session-b')).toBe(false)
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('B 历史')
    expect(agent.actionError.value).toContain('resume failed')

    // 全新实例（尚无激活会话）打开 session-b 遇到 -32000：不回退 session/load，保留历史并提示
    const freshAgent = useStoryAgentSession()
    methods.length = 0
    await freshAgent.openSession('story-1', 'session-b')
    expect(methods.filter((m) => m === 'session/resume')).toHaveLength(1)
    expect(methods.filter((m) => m === 'session/load')).toHaveLength(0)
    expect(freshAgent.conversation.value.messages.map((m) => m.content)).toContain('B 历史')
    expect(freshAgent.actionError.value).toContain('resume failed')
  })

  it('快速切换会话时迟到 replay 不覆盖新会话', async () => {
    let resolveA: ((value: unknown) => void) | undefined
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (/\/sessions\/session-a\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-1', sessionId: 'session-a', tracked: true }
      }
      if (/\/sessions\/session-b\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-1', sessionId: 'session-b', tracked: true }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return new Promise((resolve) => {
          resolveA = resolve
        })
      }
      if (path.endsWith('/sessions/session-b/replay')) {
        return { sessionId: 'session-b', events: [historyEvent('session-b', 'B 历史')] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 204 })),
    )

    const agent = useStoryAgentSession()
    const openA = agent.openSession('story-1', 'session-a')
    await flushAsync(2)
    await agent.openSession('story-1', 'session-b')
    resolveA?.({ sessionId: 'session-a', events: [historyEvent('session-a', 'A 迟到历史')] })
    await openA
    await flushAsync()

    expect(agent.activeSessionId.value).toBe('session-b')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('B 历史')
    expect(agent.conversation.value.messages.map((m) => m.content)).not.toContain('A 迟到历史')
  })

  it('历史回放区间内事件不当作实时部分展示，回放与实时增量不重复', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (/\/sessions\/session-a\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-1', sessionId: 'session-a', tracked: true }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return {
          sessionId: 'session-a',
          events: [historyEvent('session-a', '历史回答'), historyEvent('session-a', '历史回答')],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 204 })),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    const assistantContents = agent.conversation.value.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content)
    expect(assistantContents.filter((text) => text.includes('历史回答'))).toHaveLength(1)
  })

  it('切换会话时中止上一会话在途的 openSession 请求信号，且不产生错误提示', async () => {
    const capturedSignals: Array<{ path: string; signal?: AbortSignal }> = []
    mockedRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      capturedSignals.push({ path, ...(init?.signal ? { signal: init.signal } : {}) })
      if (/\/sessions\/session-a\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-1', sessionId: 'session-a', tracked: false }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          })
        })
      }
      if (/\/sessions\/session-b\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-1', sessionId: 'session-b', tracked: true }
      }
      if (path.endsWith('/sessions/session-b/replay')) {
        return { sessionId: 'session-b', events: [historyEvent('session-b', 'B 历史')] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 204 })),
    )

    const agent = useStoryAgentSession()
    const openA = agent.openSession('story-1', 'session-a')
    await flushAsync(2)
    await agent.openSession('story-1', 'session-b')
    await openA

    const replaySignalA = capturedSignals.find((item) =>
      item.path.endsWith('/sessions/session-a/replay'),
    )?.signal
    expect(replaySignalA?.aborted).toBe(true)
    expect(agent.activeSessionId.value).toBe('session-b')
    expect(agent.actionError.value).toBe('')
  })

  it('tracked=true 但轮次已落定（completed）且无待处理交互时仍调用 session/resume 恢复模型与配置', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (/\/sessions\/session-a\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-1',
          sessionId: 'session-a',
          tracked: true,
          pendingInteractions: [],
          turn: {
            turnId: 'turn-done',
            state: 'completed',
            phase: 'idle',
            phaseStartedAt: 100,
            finishedAt: 200,
          },
        }
      }
      if (path.endsWith('/sessions/session-a/replay')) {
        return { sessionId: 'session-a', events: [historyEvent('session-a', '已完成历史')] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.includes('/acp/connect')) return { connectionId: 'conn-1', managed: true }
      return {}
    })

    const fetchMock = vi.fn(async (_url: string, init: { body?: string } = {}) => {
      const request = JSON.parse(init.body ?? '{}') as { method?: string; id?: number }
      if (request.method === 'session/resume') {
        return new Response(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: {
              models: {
                availableModels: [{ modelId: 'm-1', name: 'Model 1' }],
                currentModelId: 'm-1',
              },
            },
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return new Response('', { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')

    expect(
      fetchMock.mock.calls.some(([, init]) => String(init?.body ?? '').includes('session/resume')),
    ).toBe(true)
    expect(agent.conversation.value.settings.currentModelId).toBe('m-1')
  })
})
