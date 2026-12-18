import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), readConsoleToken: vi.fn() }))

import { apiRequest } from '../api/client'
import { useStoryAgentSession } from './useStoryAgentSession'

const mockedRequest = vi.mocked(apiRequest)

/** 构造符合 codeBuddySessionListResponseSchema 的最小响应 */
function sessionListPayload() {
  return {
    sessions: [
      {
        id: 'session-1',
        name: '示例会话',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    pinned: [],
  }
}

describe('useStoryAgentSession 会话按需加载', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('loadStorySessionsOnly 仅请求 sessions，不请求 live', async () => {
    mockedRequest.mockResolvedValueOnce(sessionListPayload())
    const agent = useStoryAgentSession()

    await agent.loadStorySessionsOnly('story-1')

    expect(mockedRequest).toHaveBeenCalledTimes(1)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/stories/story-1/sessions')
    expect(agent.sessionsByStory.value['story-1']).toHaveLength(1)
  })

  it('重复点击同一实例时被去重，不再重复请求', async () => {
    mockedRequest.mockResolvedValue(sessionListPayload())
    const agent = useStoryAgentSession()

    await agent.loadStorySessionsOnly('story-2')
    await agent.loadStorySessionsOnly('story-2')

    expect(mockedRequest).toHaveBeenCalledTimes(1)
  })

  it('loadStorySessions 默认仍会请求 live（兼容历史语义）', async () => {
    mockedRequest
      .mockResolvedValueOnce(sessionListPayload())
      .mockResolvedValueOnce({ sessionId: 'session-1', writerOccupied: false })
    const agent = useStoryAgentSession()

    await agent.loadStorySessions('story-3')

    expect(mockedRequest).toHaveBeenCalledTimes(2)
    expect(mockedRequest).toHaveBeenNthCalledWith(2, '/api/v1/stories/story-3/sessions/live')
  })

  it('openSession 中 cost 未返回时 replay 完成即结束 historyLoading（cost 不阻塞消息渲染）', async () => {
    let resolveCost: ((value: unknown) => void) | undefined
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) return { sessionId: 'session-1', events: [] }
      if (path.endsWith('/cost')) {
        return new Promise((resolve) => {
          resolveCost = resolve
        })
      }
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ result: {} }), { status: 200 })),
    )
    const agent = useStoryAgentSession()

    // 不 resolve cost：若 openSession 仍等待 cost，await 会挂起（测试超时）
    await agent.openSession('story-1', 'session-1')
    expect(agent.historyLoading.value).toBe(false)
    expect(agent.actionError.value).toBe('')
    resolveCost?.({ totalCost: 1 })
    vi.unstubAllGlobals()
  })

  it('loadStorySessions 中 live 失败不阻塞会话列表渲染', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/sessions/live')) throw new Error('live 超时')
      return {}
    })
    const agent = useStoryAgentSession()

    await agent.loadStorySessionsOnly('story-4')
    expect(agent.sessionsByStory.value['story-4']).toHaveLength(1)
    // 即便 live 失败，会话列表与已加载标记仍在
    await agent.loadStorySessions('story-4')
    expect(agent.sessionsByStory.value['story-4']).toHaveLength(1)
    expect(agent.sessionsErrorByStory.value['story-4'] ?? '').toBe('')
  })
})

/** 构造一条 text/event-stream 响应，事件体为 JSON-RPC 消息数组 */
function sseResponse(messages: Record<string, unknown>[]): Response {
  const body = messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join('')
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('useStoryAgentSession /compact 收尾', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('/compact 产生内部 compact 消息插入到末尾后，乐观助手占位消息仍被收尾为 done', async () => {
    const sessionId = 'session-compact'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })

    const compactUpdate = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'compact-maxtoken-1',
          content: {
            type: 'text',
            text: '<conversation_history_summary></conversation_history_summary>',
          },
          _meta: {
            'codebuddy.ai/isCompactInternal': true,
            'codebuddy.ai/compactType': 'user-command',
            'codebuddy.ai/messageId': 'compact-maxtoken-1',
          },
        },
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = (() => {
          try {
            return JSON.parse(init.body ?? '{}') as { method?: string; id?: number }
          } catch {
            return {}
          }
        })()
        if (req.method === 'session/prompt') {
          // 先推送 compact 内部消息（会 push 到 messages 末尾），再返回结果
          return sseResponse([
            compactUpdate,
            { jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } },
          ])
        }
        // initialize 等其它 RPC 直接返回结果
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-compact', sessionId)
    const ok = await agent.sendPrompt('/compact')

    expect(ok).toBe(true)
    // compact 消息已渲染
    expect(agent.conversation.value.messages.some((m) => m.kind === 'compact')).toBe(true)
    // 关键：不存在遗留的 streaming 助手消息，否则「准备中/生成中」会卡住
    expect(
      agent.conversation.value.messages.some(
        (m) => m.role === 'assistant' && m.status === 'streaming',
      ),
    ).toBe(false)
    expect(agent.isStreaming.value).toBe(false)
    vi.unstubAllGlobals()
  })
})

describe('useStoryAgentSession /clear 会话重置', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('/clear 收到 sessionReset 通知后清空全部聊天内容、切换新 sessionId 并正常结束', async () => {
    const sessionId = 'session-clear'
    const newSessionId = 'session-clear-new'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })

    const resetUpdate = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            'codebuddy.ai/sessionReset': true,
            'codebuddy.ai/newSessionId': newSessionId,
          },
        },
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = (() => {
          try {
            return JSON.parse(init.body ?? '{}') as { method?: string; id?: number }
          } catch {
            return {}
          }
        })()
        if (req.method === 'session/prompt') {
          // 响应流里混入 sessionReset 通知，再正常返回 end_turn
          return sseResponse([
            resetUpdate,
            { jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } },
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-clear', sessionId)
    const ok = await agent.sendPrompt('/clear')

    expect(ok).toBe(true)
    // 聊天内容全部清空，无残留 streaming
    expect(agent.conversation.value.messages).toEqual([])
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.conversation.value.agentPhase).toBe('idle')
    // 切换到新 sessionId，后续 prompt 不会发往已废弃的旧会话
    expect(agent.activeSessionId.value).toBe(newSessionId)
    vi.unstubAllGlobals()
  })
})
