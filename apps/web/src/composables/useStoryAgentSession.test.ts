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

/**
 * 构造一条 text/event-stream 响应，事件体为 JSON-RPC 消息数组（按帧完整推送后关闭）。
 * @param messages 依次输出的 JSON-RPC 消息
 * @returns SSE Response
 */
function controlledSseResponse(messages: Record<string, unknown>[]): Response {
  const body = messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join('')
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/**
 * 构造可由测试手动分帧推送的 text/event-stream 响应（用于模拟通知流在指定时机到达的事件）。
 * @returns Response 与 push/close 控制器
 */
function controllableSseResponse(): {
  response: Response
  push: (messages: Record<string, unknown>[]) => void
  close: () => void
} {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl
    },
  })
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  const push = (messages: Record<string, unknown>[]): void => {
    if (!controller) return
    const text = messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join('')
    controller.enqueue(encoder.encode(text))
  }
  const close = (): void => {
    controller?.close()
    controller = null
  }
  return { response, push, close }
}

/**
 * 提取 fetch mock 的请求体 JSON（兼容 GET 空 body）。
 * @param init fetch 初始化参数
 * @returns 解析后的请求体或空对象
 */
function parseRequestBody(init: { body?: string } = {}): { method?: string; id?: number } {
  try {
    return JSON.parse(init.body ?? '{}') as { method?: string; id?: number }
  } catch {
    return {}
  }
}

/**
 * 构造一条 session/update 通知。
 * @param sessionId 会话 ID
 * @param update SessionUpdate 更新体
 * @returns JSON-RPC 通知
 */
function sessionUpdateMessage(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  }
}

/**
 * 构造一条助手文本分片 update。
 * @param text 分片文本
 * @param messageId 消息 ID（写入 codebuddy.ai/messageId）
 * @returns SessionUpdate
 */
function agentChunkUpdate(text: string, messageId?: string): Record<string, unknown> {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId ? { _meta: { 'codebuddy.ai/messageId': messageId } } : {}),
  }
}

/** 等待微任务/宏任务刷新，确保通知流回调已执行 */
async function flushAsync(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('useStoryAgentSession 消息去重、轻量回复与回放触发边界', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('sendPrompt 发消息后不触发 /replay 重拉，只刷新会话列表与成本', async () => {
    const sessionId = 'session-prompt'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === 'session/prompt') {
          return sseResponse([
            sessionUpdateMessage(sessionId, {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: '你好' },
              _meta: { 'codebuddy.ai/messageId': 'u-prompt' },
            }),
            sessionUpdateMessage(sessionId, agentChunkUpdate('你好！', 'a-prompt')),
            { jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } },
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-prompt', sessionId)
    mockedRequest.mockClear()

    const ok = await agent.sendPrompt('你好')
    await flushAsync()

    expect(ok).toBe(true)
    expect(
      mockedRequest.mock.calls.filter(([path]) => String(path).endsWith('/replay')),
    ).toHaveLength(0)
    // 本地气泡与回显不重复；助手回复只出现一次
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '你好'],
      ['assistant', '你好！'],
    ])
    expect(
      mockedRequest.mock.calls.filter(([path]) =>
        String(path).endsWith(`/sessions/${sessionId}/cost`),
      ).length,
    ).toBeGreaterThan(0)
    vi.unstubAllGlobals()
  })

  it('POST 与 GET 双流推送同一用户分片和助手分片时，成功回显不重复、助手内容只出现一次', async () => {
    const sessionId = 'session-dual'
    const userEcho = {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '双流问题' },
      _meta: { 'codebuddy.ai/messageId': 'u-dual' },
    }
    const a1 = agentChunkUpdate('第一段，', 'a-dual')
    const a2 = agentChunkUpdate('第二段。', 'a-dual')
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === undefined) {
          // GET /acp 通知流：重复推送用户回显与助手最后一片
          return controlledSseResponse([
            sessionUpdateMessage(sessionId, userEcho),
            sessionUpdateMessage(sessionId, a2),
          ])
        }
        if (req.method === 'session/prompt') {
          return sseResponse([
            sessionUpdateMessage(sessionId, userEcho),
            sessionUpdateMessage(sessionId, a1),
            sessionUpdateMessage(sessionId, a2),
            { jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } },
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-dual', sessionId)
    // 等通知流把重复分片送达
    await flushAsync()

    const ok = await agent.sendPrompt('双流问题')
    await flushAsync()

    expect(ok).toBe(true)
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '双流问题'],
      ['assistant', '第一段，第二段。'],
    ])
    vi.unstubAllGlobals()
  })

  it('sendLightReply 后本地 light-user- 气泡与通知流回显不重复，助手流式内容只出现一次', async () => {
    const sessionId = 'session-light'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    const lightMessageId = 'light:story-light:session-light:171'
    // 通知流在 sendLightReply 之后才回推用户事件与助手回复（POST /reply 不同步回推）
    const notifyStream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === undefined) return notifyStream.response
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light', sessionId)
    await flushAsync()

    const ok = await agent.sendLightReply('story-light', sessionId, '轻量消息')
    await flushAsync()
    notifyStream.push([
      sessionUpdateMessage(sessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '轻量消息' },
        _meta: { 'codebuddy.ai/messageId': lightMessageId },
      }),
      sessionUpdateMessage(sessionId, agentChunkUpdate('收到', 'a-light')),
    ])
    await flushAsync()

    expect(ok).toBe(true)
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '轻量消息'],
      ['assistant', '收到'],
    ])
    // 本地用户气泡保持 light-user- 前缀，且已补齐 messageId 便于后续增量对齐
    const userMsg = agent.conversation.value.messages[0]!
    expect(userMsg.id.startsWith('light-user-')).toBe(true)
    expect(userMsg.messageId).toBe(lightMessageId)
    // 无多余助手占位：仅一条助手消息且承载了首个分片
    expect(agent.conversation.value.messages.filter((m) => m.role === 'assistant')).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('sendLightReply 连续两次产生唯一的本地用户消息 id，且不拉取 /replay', async () => {
    const sessionId = 'session-light-ids'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light-ids', sessionId)
    mockedRequest.mockClear()

    expect(await agent.sendLightReply('story-light-ids', sessionId, '第一条')).toBe(true)
    expect(await agent.sendLightReply('story-light-ids', sessionId, '第二条')).toBe(true)

    const userIds = agent.conversation.value.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.id)
    expect(userIds).toHaveLength(2)
    expect(new Set(userIds).size).toBe(2)
    expect(
      mockedRequest.mock.calls.filter(([path]) => String(path).endsWith('/replay')),
    ).toHaveLength(0)
    vi.unstubAllGlobals()
  })

  it('轻量回复首次助手分片到达时复用已有流式占位，不产生多余消息', async () => {
    const sessionId = 'session-light-placeholder'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    const notifyStream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === undefined) return notifyStream.response
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light-placeholder', sessionId)
    await flushAsync()

    // 预置一条本地流式助手占位，模拟轻量回复本地助手占位
    const now = Date.now()
    agent.conversation.value.messages.push({
      id: `local-assistant-${now}`,
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: now,
    })

    expect(await agent.sendLightReply('story-light-placeholder', sessionId, '轻量占位')).toBe(true)
    await flushAsync()
    notifyStream.push([
      sessionUpdateMessage(sessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '轻量占位' },
        _meta: { messageId: 'light:placeholder' },
      }),
      sessionUpdateMessage(sessionId, agentChunkUpdate('流式回复', 'a-placeholder')),
    ])
    await flushAsync()

    const assistants = agent.conversation.value.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.content).toBe('流式回复')
    expect(agent.conversation.value.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('openSession 仍按需读取一次 /replay 并渲染合并后的用户/助手消息', async () => {
    const sessionId = 'session-open'
    const events = [
      {
        type: 'sessionUpdate',
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '历史提问' },
          _meta: { 'codebuddy.ai/messageId': 'u-open' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId,
        update: agentChunkUpdate('历史回答', 'a-open'),
      },
    ]
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/replay')) return { sessionId, events }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-open', sessionId)

    expect(
      mockedRequest.mock.calls.filter(([path]) => String(path).endsWith('/replay')),
    ).toHaveLength(1)
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '历史提问'],
      ['assistant', '历史回答'],
    ])
    vi.unstubAllGlobals()
  })

  it('openSession 回退 session/load 时历史回放边界期间的 streaming 消息被归位为 done', async () => {
    const sessionId = 'session-load'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === 'session/resume') {
          return sseResponse([{ jsonrpc: '2.0', id: req.id, error: { message: 'resume 不支持' } }])
        }
        if (req.method === 'session/load') {
          return sseResponse([
            sessionUpdateMessage(sessionId, {
              sessionUpdate: 'session_info_update',
              _meta: { 'codebuddy.ai/historyReplay': 'start' },
            }),
            sessionUpdateMessage(sessionId, agentChunkUpdate('加载的历史回复', 'a-load')),
            sessionUpdateMessage(sessionId, {
              sessionUpdate: 'session_info_update',
              _meta: { 'codebuddy.ai/historyReplay': 'end' },
            }),
            { jsonrpc: '2.0', id: req.id, result: {} },
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-load', sessionId)

    expect(agent.conversation.value.replayingHistory).toBe(false)
    expect(agent.conversation.value.messages).toHaveLength(1)
    expect(agent.conversation.value.messages[0]!.content).toBe('加载的历史回复')
    expect(agent.conversation.value.messages[0]!.status).toBe('done')
    vi.unstubAllGlobals()
  })

  it('轻量回复后通知流推送重复助手分片时只渲染一次（不依赖 POST 响应流）', async () => {
    const sessionId = 'session-light-once'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/acp/connect')) return { connectionId: 'conn-1' }
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === undefined) {
          // 通知流两次推送同一助手分片（GET 重连/补推）
          return controlledSseResponse([
            sessionUpdateMessage(sessionId, agentChunkUpdate('只应出现一次', 'a-once')),
            sessionUpdateMessage(sessionId, agentChunkUpdate('只应出现一次', 'a-once')),
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light-once', sessionId)
    await flushAsync()

    expect(await agent.sendLightReply('story-light-once', sessionId, '问一下')).toBe(true)
    await flushAsync()

    const assistants = agent.conversation.value.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.content).toBe('只应出现一次')
    expect(agent.conversation.value.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    vi.unstubAllGlobals()
  })
})

/** 控制台事件流 SSE 响应（带 storyId/sessionId/turnId/sequence 归属字段） */
function consoleEventsResponse(events: Array<Record<string, unknown>>): Response {
  const body = events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('useStoryAgentSession Node 托管发送与页面级 SSE', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('sendPrompt 通过 /prompt 受理并用页面级 SSE 分片渲染，对外签名不变', async () => {
    const sessionId = 'session-managed'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console-capabilities') return { managedPrompts: true }
      return {}
    })
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url === '/api/v1/events')
        return consoleEventsResponse([
          {
            type: 'turn.accepted',
            sequence: 1,
            storyId: 'story-managed',
            sessionId,
            turnId: 'turn-1',
            status: 'accepted',
          },
          {
            type: 'session.update',
            sequence: 2,
            storyId: 'story-managed',
            sessionId,
            turnId: 'turn-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-managed',
              content: { type: 'text', text: '实时输出' },
            },
          },
          {
            type: 'turn.finished',
            sequence: 3,
            storyId: 'story-managed',
            sessionId,
            turnId: 'turn-1',
            status: 'completed',
          },
        ])
      if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-1', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-managed', sessionId)
    await flushAsync()
    const ok = await agent.sendPrompt('实时问题')
    await flushAsync()

    expect(ok).toBe(true)
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith(`/sessions/${sessionId}/prompt`) &&
          String(init?.body ?? '').includes('sendId'),
      ),
    ).toBe(true)
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '实时问题'],
      ['assistant', '实时输出'],
    ])
    vi.unstubAllGlobals()
  })

  it('统一事件流按会话序号去重，重复推送不重复渲染', async () => {
    const sessionId = 'session-sequence'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console-capabilities') return { managedPrompts: true }
      return {}
    })
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url === '/api/v1/events')
        return consoleEventsResponse([
          {
            type: 'turn.accepted',
            sequence: 1,
            sessionSequence: 1,
            generation: 7,
            storyId: 'story-sequence',
            sessionId,
            turnId: 'turn-seq',
            status: 'accepted',
          },
          {
            type: 'session.update',
            sequence: 2,
            sessionSequence: 2,
            generation: 7,
            storyId: 'story-sequence',
            sessionId,
            turnId: 'turn-seq',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-seq',
              content: { type: 'text', text: '一次' },
            },
          },
          {
            type: 'session.update',
            sequence: 3,
            sessionSequence: 2,
            generation: 7,
            storyId: 'story-sequence',
            sessionId,
            turnId: 'turn-seq',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-seq',
              content: { type: 'text', text: '一次' },
            },
          },
        ])
      if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-seq', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-sequence', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('序号问题')).toBe(true)
    await flushAsync()

    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '序号问题'],
      ['assistant', '一次'],
    ])
    vi.unstubAllGlobals()
  })
})
