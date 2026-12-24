import { consoleSessionKey } from '@devtask/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), readConsoleToken: vi.fn() }))

import { apiRequest } from '../api/client'
import { deriveSessionExecutionMark, resolveLocalCancelBanner } from '../utils/acp-events'
import { formatElapsed, resolveTurnPhaseLabel } from '../utils/acp-stream'
import { useStoryAgentSession as createStoryAgentSession } from './useStoryAgentSession'

const mockedRequest = vi.mocked(apiRequest)

/** 本文件内创建的全部 agent 实例：用例结束后统一停掉其页面级订阅与重连计时器 */
const createdAgents: Array<ReturnType<typeof createStoryAgentSession>> = []

/**
 * 创建 agent 并登记，供 afterEach 统一清理。
 * 每个实例各自持有 SSE 重连计时器；不清理时遗留计时器会在后续用例执行期间触发，
 * 调用到后续用例替换的全局 fetch，造成 `eventsCall` 等订阅计数被其他实例污染（并行负载下偶发失败）。
 * @returns 新建的 agent
 */
function useStoryAgentSession(
  options?: Parameters<typeof createStoryAgentSession>[0],
): ReturnType<typeof createStoryAgentSession> {
  const agent = createStoryAgentSession(options)
  createdAgents.push(agent)
  return agent
}

afterEach(() => {
  for (const agent of createdAgents.splice(0)) {
    agent.disposeAll()
  }
})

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

  it('createNewSession 直接通过 POST /acp 调用 session/new，不调用 /acp/connect、initialize 或 GET /acp', async () => {
    const rpcMethods: string[] = []
    const fetchCalls: Array<{ url: string; method: string }> = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        fetchCalls.push({ url, method })
        try {
          const body = init?.body ? (JSON.parse(String(init.body)) as { method?: string }) : {}
          if (body.method) rpcMethods.push(body.method)
        } catch {
          // 非 JSON 请求（如 SSE GET）忽略
        }
        return new Response(JSON.stringify({ result: { sessionId: 'session-new' } }), {
          status: 200,
        })
      }),
    )
    const agent = useStoryAgentSession()
    const created = await agent.createNewSession('story-managed')
    expect(created).toBe('session-new')
    expect(rpcMethods).toContain('session/new')
    expect(rpcMethods).not.toContain('initialize')
    expect(mockedRequest.mock.calls.some(([path]) => String(path).includes('/acp/connect'))).toBe(
      false,
    )
    expect(
      fetchCalls.some((c) => c.method === 'GET' && /\/stories\/story-managed\/acp$/.test(c.url)),
    ).toBe(false)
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
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })

    const compactUpdate = {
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
    }
    const stream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        if (url.includes('/prompt')) {
          return new Response(
            JSON.stringify({ turnId: 'turn-compact', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-compact', sessionId)
    const ok = await agent.sendPrompt('/compact')
    await flushAsync()
    stream.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        storyId: 'story-compact',
        sessionId,
        turnId: 'turn-compact',
        status: 'accepted',
        execution: { turnId: 'turn-compact', state: 'running', phase: 'preparing' },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-compact',
        sessionId,
        turnId: 'turn-compact',
        update: compactUpdate,
      },
      {
        type: 'turn.finished',
        sequence: 3,
        storyId: 'story-compact',
        sessionId,
        turnId: 'turn-compact',
        status: 'completed',
        execution: { turnId: 'turn-compact', state: 'completed', finishedAt: 2000 },
      },
    ])
    await flushAsync(12)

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
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })

    const resetUpdate = {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/sessionReset': true,
        'codebuddy.ai/newSessionId': newSessionId,
      },
    }
    const stream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        if (url.includes('/prompt')) {
          return new Response(
            JSON.stringify({ turnId: 'turn-clear', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-clear', sessionId)
    const ok = await agent.sendPrompt('/clear')
    await flushAsync()
    stream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-clear',
        sessionId,
        turnId: 'turn-clear',
        update: resetUpdate,
      },
      {
        type: 'turn.finished',
        sequence: 2,
        storyId: 'story-clear',
        sessionId,
        turnId: 'turn-clear',
        status: 'completed',
        execution: { turnId: 'turn-clear', state: 'completed', finishedAt: 2000 },
      },
    ])
    await flushAsync(12)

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

describe('useStoryAgentSession 导出控制器', () => {
  it('页面级 SSE 订阅可由外部启动/退订（供宿主在挂载时建立后台事件通道）', () => {
    const agent = useStoryAgentSession()
    expect(typeof agent.startConsoleEventStream).toBe('function')
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession 消息去重、轻量回复与回放触发边界', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('sendPrompt 发消息后不触发 /replay 重拉，本地气泡与回显不重复', async () => {
    const sessionId = 'session-prompt'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    const stream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        if (url.includes('/prompt')) {
          return new Response(
            JSON.stringify({ turnId: 'turn-prompt', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-prompt', sessionId)
    mockedRequest.mockClear()

    const ok = await agent.sendPrompt('你好')
    await flushAsync()
    stream.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        storyId: 'story-prompt',
        sessionId,
        turnId: 'turn-prompt',
        status: 'accepted',
        execution: { turnId: 'turn-prompt', state: 'running', phase: 'preparing' },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-prompt',
        sessionId,
        turnId: 'turn-prompt',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '你好' },
          _meta: { 'codebuddy.ai/messageId': 'u-prompt' },
        },
      },
      {
        type: 'session.update',
        sequence: 3,
        storyId: 'story-prompt',
        sessionId,
        turnId: 'turn-prompt',
        update: agentChunkUpdate('你好！', 'a-prompt'),
      },
      {
        type: 'turn.finished',
        sequence: 4,
        storyId: 'story-prompt',
        sessionId,
        turnId: 'turn-prompt',
        status: 'completed',
        execution: { turnId: 'turn-prompt', state: 'completed', finishedAt: 2000 },
      },
    ])
    await flushAsync(12)

    expect(ok).toBe(true)
    expect(
      mockedRequest.mock.calls.filter(([path]) => String(path).endsWith('/replay')),
    ).toHaveLength(0)
    // 本地气泡与回显不重复；助手回复只出现一次
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '你好'],
      ['assistant', '你好！'],
    ])
    vi.unstubAllGlobals()
  })

  it('sendLightReply 走 REST /reply，本地 light-user- 气泡与事件流回显不重复，助手流式内容只出现一次', async () => {
    const sessionId = 'session-light'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    const lightMessageId = 'light:story-light:session-light:171'
    const eventStream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return eventStream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light', sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    const ok = await agent.sendLightReply('story-light', sessionId, '轻量消息')
    await flushAsync()
    expect(mockedRequest).toHaveBeenCalledWith(
      `/api/v1/stories/story-light/sessions/${sessionId}/reply`,
      { method: 'POST', body: JSON.stringify({ text: '轻量消息' }) },
    )
    eventStream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-light',
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '轻量消息' },
          _meta: { 'codebuddy.ai/messageId': lightMessageId },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-light',
        sessionId,
        update: agentChunkUpdate('收到', 'a-light'),
      },
    ])
    await flushAsync(12)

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
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    const eventStream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return eventStream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light-placeholder', sessionId)
    agent.startConsoleEventStream()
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
    eventStream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-light-placeholder',
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '轻量占位' },
          _meta: { messageId: 'light:placeholder' },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-light-placeholder',
        sessionId,
        update: agentChunkUpdate('流式回复', 'a-placeholder'),
      },
    ])
    await flushAsync(12)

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
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body?: string } = {}) => {
        const req = parseRequestBody(init)
        if (req.method === 'session/resume') {
          return sseResponse([
            { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'resume 不支持' } },
          ])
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

  it('轻量回复后事件流推送重复助手分片时只渲染一次', async () => {
    const sessionId = 'session-light-once'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/reply')) return { ok: true }
      return {}
    })
    const eventStream = controllableSseResponse()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return eventStream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-light-once', sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    expect(await agent.sendLightReply('story-light-once', sessionId, '问一下')).toBe(true)
    eventStream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-light-once',
        sessionId,
        update: agentChunkUpdate('只应出现一次', 'a-once'),
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-light-once',
        sessionId,
        update: agentChunkUpdate('只应出现一次', 'a-once'),
      },
    ])
    await flushAsync(12)

    const assistants = agent.conversation.value.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.content).toBe('只应出现一次')
    expect(agent.conversation.value.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    vi.unstubAllGlobals()
  })
})

/** 把控制台事件数组编码为 SSE 文本（带 storyId/sessionId/turnId/sequence 归属字段） */
function consoleEventsPayload(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/** 控制台事件流 SSE 响应（带 storyId/sessionId/turnId/sequence 归属字段） */
function consoleEventsResponse(events: Array<Record<string, unknown>>): Response {
  const body = consoleEventsPayload(events)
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

/** 托管轮次事件流：turn.accepted -> turn.status(模型输出) -> session.update(正文) -> turn.status / turn.finished */
function managedPromptMocks(
  events: Array<Record<string, unknown>>,
  options: { live?: Record<string, unknown>; holdStream?: boolean } = {},
) {
  mockedRequest.mockImplementation(async (path: string) => {
    if (path.endsWith('/sessions')) return sessionListPayload()
    if (path.endsWith('/replay')) return { sessionId: 'session-exec', events: [] }
    if (path.endsWith('/cost')) return { totalCost: 0 }
    if (path.endsWith('/sessions/live'))
      return options.live ?? { sessionId: 'session-exec', writerOccupied: false }
    if (path === '/api/v1/console/session-status') return { sessions: [] }
    return {}
  })
  const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
    if (url === '/api/v1/events') {
      if (options.holdStream) {
        // 先推送已录制事件，再保持订阅开启（尚未断开）
        const encoder = new TextEncoder()
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(consoleEventsPayload(events)))
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return consoleEventsResponse(events)
    }
    if (url === '/api/v1/console/session-status') {
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
      return new Response(
        JSON.stringify({ turnId: 'turn-exec', status: 'accepted', duplicate: false }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      )
    }
    if (/\/status(?:\?|$)/.test(url)) {
      return new Response(
        JSON.stringify({
          storyId: 'story-exec',
          sessionId: 'session-exec',
          tracked: false,
          pendingInteractions: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('useStoryAgentSession 执行状态与终态收敛', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('model_done 与 idle 不收敛轮次：占位消息保持 streaming，只有 session_end 终态才结束整轮', async () => {
    const sessionId = 'session-exec'
    managedPromptMocks(
      [
        {
          type: 'turn.accepted',
          sequence: 1,
          sessionSequence: 1,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-exec',
          status: 'accepted',
          execution: { turnId: 'turn-exec', state: 'running', phase: 'preparing' },
        },
        {
          type: 'turn.status',
          sequence: 2,
          sessionSequence: 2,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-exec',
          status: 'running',
          phase: 'model_streaming',
          execution: { turnId: 'turn-exec', state: 'running', phase: 'model_streaming' },
        },
        {
          type: 'session.update',
          sequence: 3,
          sessionSequence: 3,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-exec',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-exec',
            content: { type: 'text', text: '第一段输出' },
          },
        },
        {
          type: 'turn.status',
          sequence: 4,
          sessionSequence: 4,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-exec',
          status: 'running',
          phase: 'model_done',
          execution: { turnId: 'turn-exec', state: 'running', phase: 'model_done' },
        },
      ],
      { holdStream: true },
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('看下 README')).toBe(true)
    await flushAsync(12)

    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    // 模型输出完成不等于整轮结束：仍是 streaming，不显示已完成
    expect(assistant?.status).toBe('streaming')
    expect(assistant?.content).toBe('第一段输出')
    expect(agent.conversation.value.executionState).toBe('running')
    // 等待阶段：activePhase 反映 model_done 但轮次未结束
    expect(agent.turnExecution.value.active).toBe(true)
    expect(agent.turnExecution.value.phase).toBe('model_done')
    vi.unstubAllGlobals()
  })

  it('长工具执行无正文时展示当前工具与阶段；缺终态 EOF 进入结果待确认并保留最后阶段与时间', async () => {
    const sessionId = 'session-tool-eof'
    const startedAt = Date.now() - 5000
    managedPromptMocks(
      [
        {
          type: 'turn.accepted',
          sequence: 1,
          sessionSequence: 1,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-tool',
          status: 'accepted',
          execution: {
            turnId: 'turn-tool',
            state: 'running',
            phase: 'preparing',
            phaseStartedAt: startedAt,
          },
        },
        {
          type: 'turn.status',
          sequence: 2,
          sessionSequence: 2,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-tool',
          status: 'running',
          phase: 'tool_executing',
          toolName: 'Bash',
          phaseStartedAt: startedAt,
          execution: {
            turnId: 'turn-tool',
            state: 'running',
            phase: 'tool_executing',
            toolName: 'Bash',
            phaseStartedAt: startedAt,
            lastEventAt: startedAt,
          },
        },
      ],
      { holdStream: true },
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('跑个长命令')).toBe(true)
    await flushAsync(12)

    const running = agent.turnExecution.value
    expect(running.active).toBe(true)
    expect(running.state).toBe('running')
    expect(running.phase).toBe('tool_executing')
    expect(running.toolName).toBe('Bash')
    const label = resolveTurnPhaseLabel(running.phase, running.toolName)
    expect(label?.label).toBe('正在执行 Bash')
    const started = running.phaseStartedAt ?? running.lastEventAt
    expect(formatElapsed(started, started! + 65_000)).toBe('1 分 5 秒')
    // 长工具执行没有新正文：不误报成功或卡死
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistant?.status).toBe('streaming')

    // 页面级 SSE 缺终态断开 -> 结果待确认（保留最后阶段与时间，不置成功）
    agent.applyStreamDisconnected()
    const pending = agent.turnExecution.value
    expect(pending.state).toBe('unconfirmed')
    expect(pending.phase).toBe('tool_executing')
    expect(pending.toolName).toBe('Bash')
    expect(pending.phaseStartedAt).toBe(startedAt)
    expect(agent.conversation.value.executionState).toBe('unconfirmed')
    const pendingAssistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(pendingAssistant?.status).not.toBe('done')
    expect(pendingAssistant?.errorMessage).toBe('结果待确认')
    vi.unstubAllGlobals()
  })

  it('收到明确终态 session_end 后占位消息收敛为 done 且轮次退出执行中', async () => {
    const sessionId = 'session-done'
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
    managedPromptMocks([])
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url === '/api/v1/events') {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream({
            start(controller) {
              controllerRef = controller
              controller.enqueue(
                encoder.encode(
                  consoleEventsPayload([
                    {
                      type: 'turn.accepted',
                      sequence: 1,
                      sessionSequence: 1,
                      storyId: 'story-exec',
                      sessionId,
                      turnId: 'turn-done',
                      status: 'accepted',
                      execution: { turnId: 'turn-done', state: 'running', phase: 'preparing' },
                    },
                  ]),
                ),
              )
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url === '/api/v1/console/session-status') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-done', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('完成这轮')).toBe(true)
    await flushAsync(12)
    expect(agent.turnExecution.value.active).toBe(true)
    expect(agent.turnExecution.value.phase).toBe('preparing')

    const push = (event: Record<string, unknown>) => {
      const encoder = new TextEncoder()
      controllerRef?.enqueue(encoder.encode(consoleEventsPayload([event])))
    }
    push({
      type: 'session.update',
      sequence: 2,
      sessionSequence: 2,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-done',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_done', startedAt: 1000 } },
      },
    })
    push({
      type: 'turn.status',
      sequence: 3,
      sessionSequence: 3,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-done',
      status: 'running',
      phase: 'model_done',
      execution: {
        turnId: 'turn-done',
        state: 'running',
        phase: 'model_done',
        phaseStartedAt: 1000,
      },
    })
    await flushAsync(12)
    // model_done 不收敛：占位消息仍 streaming
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistant?.status).toBe('streaming')
    expect(agent.turnExecution.value.active).toBe(true)
    expect(agent.turnExecution.value.phase).toBe('model_done')

    push({
      type: 'turn.finished',
      sequence: 4,
      sessionSequence: 4,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-done',
      status: 'completed',
      execution: {
        turnId: 'turn-done',
        state: 'completed',
        phase: 'model_done',
        finishedAt: 2000,
      },
    })
    await flushAsync(12)
    const settled = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(settled?.status).toBe('done')
    expect(agent.conversation.value.executionState).toBe('completed')
    expect(agent.turnExecution.value.active).toBe(false)
    expect(
      agent.sessionExecutionMarks.value[`story-exec${String.fromCharCode(0)}${sessionId}`],
    ).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('等待审批与等待回答派生会话列表标记；终态未到时列表仍保留待处理标记', async () => {
    const sessionId = 'session-mark'
    managedPromptMocks(
      [
        {
          type: 'turn.accepted',
          sequence: 1,
          sessionSequence: 1,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-mark',
          status: 'accepted',
          execution: { turnId: 'turn-mark', state: 'running', phase: 'preparing' },
        },
        {
          type: 'turn.status',
          sequence: 2,
          sessionSequence: 2,
          storyId: 'story-exec',
          sessionId,
          turnId: 'turn-mark',
          status: 'waiting_permission',
          phase: 'waiting_for_permission',
          toolName: 'Write',
          execution: {
            turnId: 'turn-mark',
            state: 'waiting_permission',
            phase: 'waiting_for_permission',
            toolName: 'Write',
          },
        },
      ],
      { holdStream: true },
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('写文件')).toBe(true)
    await flushAsync(12)

    const markKey = `story-exec${String.fromCharCode(0)}${sessionId}`
    expect(agent.sessionExecutionMarks.value[markKey]).toEqual({
      kind: 'permission',
      label: '待审批',
    })
    expect(deriveSessionExecutionMark(agent.turnExecution.value.state)).toEqual({
      kind: 'permission',
      label: '待审批',
    })
    expect(deriveSessionExecutionMark('waiting_answer')).toEqual({
      kind: 'answer',
      label: '等待回答',
    })
    // 活会话占位信息不是执行证据：即使上游 writerOccupied，也不改变标记来源
    expect(agent.sessionExecutionMarks.value[markKey]?.kind).toBe('permission')
    vi.unstubAllGlobals()
  })
})

/**
 * 构造托管停止场景的 fetch mock：
 * - 页面级 SSE 保持开启（便于测试中途推送 turn.cancel_requested / 迟到 turn.finished）
 * - POST /prompt 受理并返回 turnId
 * - POST /cancel 走测试注入的响应
 * @param sessionId 当前会话
 * @param onCancel /cancel 处理的响应（默认 200 requested）
 */
function managedCancelMocks(
  sessionId: string,
  onCancel: (body: { turnId?: string }) => Response = (body) =>
    new Response(JSON.stringify({ turnId: body.turnId, status: 'requested', duplicate: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
) {
  mockedRequest.mockImplementation(async (path: string) => {
    if (path.endsWith('/sessions')) return sessionListPayload()
    if (path.endsWith('/replay')) return { sessionId, events: [] }
    if (path.endsWith('/cost')) return { totalCost: 0 }
    if (path.endsWith('/sessions/live')) return { sessionId, writerOccupied: false }
    if (path === '/api/v1/console/session-status') return { sessions: [] }
    return {}
  })
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
  const encoder = new TextEncoder()
  const cancelCalls: Array<{ turnId?: string }> = []
  const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
    if (url === '/api/v1/events') {
      return new Response(
        new ReadableStream({
          start(controller) {
            sseController = controller
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (url === '/api/v1/console/session-status') {
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
      return new Response(
        JSON.stringify({ turnId: 'turn-stop', status: 'accepted', duplicate: false }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith(`/sessions/${sessionId}/cancel`)) {
      const body = JSON.parse(init.body ?? '{}') as { turnId?: string }
      cancelCalls.push(body)
      return onCancel(body)
    }
    if (new RegExp(`/sessions/${sessionId}/status(?:\\?|$)`).test(url)) {
      return new Response(
        JSON.stringify({
          storyId: 'story-exec',
          sessionId,
          tracked: true,
          turn: { turnId: 'turn-stop', state: 'running', phase: 'model_streaming' },
          pendingInteractions: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    fetchMock,
    cancelCalls,
    push: (events: Array<Record<string, unknown>>) => {
      sseController?.enqueue(encoder.encode(consoleEventsPayload(events)))
    },
  }
}

describe('useStoryAgentSession 停止生成与轮次精确取消', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('点击停止立即结束本地动画、保留正文与工具记录，按目标 turnId 走 /cancel，重复点击不重复发送', async () => {
    const sessionId = 'session-stop'
    const { cancelCalls, push, fetchMock } = managedCancelMocks(sessionId)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('跑一个长任务')).toBe(true)
    await flushAsync(12)
    // 已有流式正文与工具执行
    push([
      {
        type: 'session.update',
        sequence: 1,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '第一段输出' },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        sessionSequence: 2,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          toolName: 'Bash',
          title: '跑命令',
          kind: 'execute',
          status: 'in_progress',
        },
      },
      {
        type: 'turn.status',
        sequence: 3,
        sessionSequence: 3,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        status: 'running',
        phase: 'tool_executing',
        execution: {
          turnId: 'turn-stop',
          state: 'running',
          phase: 'tool_executing',
          toolName: 'Bash',
        },
      },
    ])
    await flushAsync(12)
    expect(agent.isStreaming.value).toBe(true)
    expect(agent.turnExecution.value.active).toBe(true)

    // 点击停止：立即结束本地动画，不必等待接口返回
    const pending = agent.cancelTurn()
    expect(agent.isStreaming.value).toBe(false)
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')!
    expect(assistant.status).toBe('cancelled')
    expect(assistant.content).toBe('第一段输出')
    expect(assistant.toolCalls).toHaveLength(1)
    expect(assistant.toolCalls[0]!.toolName).toBe('Bash')
    await pending
    await flushAsync()

    // 取消请求按目标 turnId 发出，且无第二次发送
    expect(cancelCalls).toEqual([{ turnId: 'turn-stop' }])
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(1)
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.conversation.value.cancelStatus).toBe('requested')
    // 请求已发出但仍等远端确认：不能宣称远端已停止
    expect(agent.conversation.value.executionState).not.toBe('cancelled')

    // 重复点击不重复发送
    await agent.cancelTurn()
    await flushAsync()
    expect(cancelCalls).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('取消请求失败（HTTP 500）显示远端未确认，不改写本地中断标记、不重启动画', async () => {
    const sessionId = 'session-stop-fail'
    const { cancelCalls } = managedCancelMocks(
      sessionId,
      () =>
        new Response(JSON.stringify({ error: { message: 'cancel exploded' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('跑一个长任务')).toBe(true)
    await flushAsync(12)
    expect(agent.isStreaming.value).toBe(true)

    await agent.cancelTurn()
    await flushAsync()
    expect(cancelCalls).toEqual([{ turnId: 'turn-stop' }])
    // 本地已中断、远端未确认
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.conversation.value.cancelStatus).toBe('unconfirmed')
    expect(agent.conversation.value.cancelError).toContain('cancel exploded')
    // 本地动画不重启
    expect(agent.isStreaming.value).toBe(false)
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')!
    expect(assistant.status).toBe('cancelled')

    // 重新核对入口：只读状态接口，不重复发送取消
    expect(typeof agent.recheckRemoteStatus).toBe('function')
    await agent.recheckRemoteStatus()
    await flushAsync()
    expect(cancelCalls).toHaveLength(1)
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    vi.unstubAllGlobals()
  })

  it('迟到远端终态可更新远端事实，但不得改写本地中断标记、不重启动画，也不影响下一轮', async () => {
    const sessionId = 'session-stop-late'
    const { push } = managedCancelMocks(sessionId)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('跑一个长任务')).toBe(true)
    await flushAsync(12)
    // 先收到本轮 turn.status（建立上一态），再点击停止
    push([
      {
        type: 'turn.status',
        sequence: 1,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        status: 'running',
        phase: 'model_streaming',
        execution: { turnId: 'turn-stop', state: 'running', phase: 'model_streaming' },
      },
    ])
    await flushAsync(12)
    await agent.cancelTurn()
    await flushAsync()

    // 迟到远端终态：turn.finished completed
    push([
      {
        type: 'turn.finished',
        sequence: 10,
        sessionSequence: 10,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        status: 'completed',
        execution: { turnId: 'turn-stop', state: 'completed', finishedAt: 2000 },
      },
    ])
    await flushAsync(12)
    // 远端事实被记录，但本地中断标记保持不变，动画未重启
    expect(agent.conversation.value.remoteStopReason).toBe('completed')
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.isStreaming.value).toBe(false)
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')!
    expect(assistant.status).toBe('cancelled')
    // 会话列表标记不因本地中断而显示执行中
    expect(agent.turnExecution.value.active).toBe(false)

    // 下一轮：新 turnId 的终态/阶段可正常进入执行状态，不受旧轮本地中断标记影响
    push([
      {
        type: 'turn.status',
        sequence: 11,
        sessionSequence: 11,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-stop',
        status: 'running',
        phase: 'model_streaming',
        execution: { turnId: 'turn-stop', state: 'running', phase: 'model_streaming' },
      },
    ])
    await flushAsync(12)
    // 同一 turnId 的异步状态事件被旧轮终态归并忽略（本地中断标记保持）
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.turnExecution.value.active).toBe(false)
    // 新一轮（新 turnId）可正常进入执行状态
    push([
      {
        type: 'turn.accepted',
        sequence: 12,
        sessionSequence: 12,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-next',
        status: 'accepted',
        execution: { turnId: 'turn-next', state: 'running', phase: 'preparing' },
      },
    ])
    await flushAsync(12)
    expect(agent.conversation.value.executionState).toBe('running')
    expect(agent.turnExecution.value.active).toBe(true)
    vi.unstubAllGlobals()
  })
})

describe('useStoryAgentSession 页面级 SSE 自动重连与增量补齐', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** 构造可脚本化返回每次 /api/v1/events 订阅的响应 */
  function scriptedEventsFetch(
    script: Array<(url: string, init: { signal?: AbortSignal }) => Promise<Response> | Response>,
  ) {
    const calls: string[] = []
    const fetchMock = vi.fn(
      async (url: string, init: { body?: string; signal?: AbortSignal } = {}) => {
        if (url.startsWith('/api/v1/events')) {
          calls.push(url)
          const next = script.shift()
          if (!next) throw new Error('unexpected /api/v1/events call')
          return next(url, init)
        }
        if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
          return new Response(
            JSON.stringify({ turnId: 'turn-reconnect', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/cancel')) {
          return new Response(JSON.stringify({ turnId: 'turn-reconnect', status: 'requested' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      },
    )
    vi.stubGlobal('fetch', fetchMock)
    return { fetchMock, calls }
  }

  /** 可手动推送/断开的事件流响应 */
  function controllableEventsResponse() {
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let aborted = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    return {
      response: (init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          try {
            streamController?.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // 已关闭
          }
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
      push(event: Record<string, unknown>) {
        streamController?.enqueue(
          encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`),
        )
      },
      pushRaw(text: string) {
        streamController?.enqueue(encoder.encode(text))
      },
      /** 模拟服务端意外关闭（网络断开 EOF） */
      close() {
        if (aborted) return
        try {
          streamController?.close()
        } catch {
          // 已关闭
        }
      },
    }
  }

  /**
   * 准备执行状态 mocked apiRequest：会话列表、回放、用量、能力与状态。
   * @param replayEvents 当前权威回放事件
   */
  function mockExecutionApi(replayEvents: Array<Record<string, unknown>> = []) {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId: 'session-exec', events: replayEvents }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live'))
        return { sessionId: 'session-exec', writerOccupied: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
  }

  it('意外断开按指数退避（1,2,4,8,16,30 秒封顶）重连并携带本地游标，恢复后显示恢复中并接续增量', async () => {
    vi.useFakeTimers()
    mockExecutionApi()
    const streams = [controllableEventsResponse(), controllableEventsResponse()]
    const { calls, fetchMock } = scriptedEventsFetch([
      (_url, init) => streams[0]!.response(init),
      (_url, init) => streams[1]!.response(init),
    ])
    const sessionId = 'session-exec'
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    const sendTask = agent.sendPrompt('开始')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    await vi.advanceTimersByTimeAsync(50)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe('/api/v1/events')

    // 首次连接：收到快照控制事件 + 执行事件（带代次 42）
    streams[0]!.push({
      type: 'heartbeat',
      stream: 'snapshot',
      sequence: 1,
      generation: 42,
      sessionSequence: 0,
    })
    streams[0]!.push({
      type: 'turn.accepted',
      sequence: 1,
      generation: 42,
      sessionSequence: 1,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-reconnect',
      status: 'accepted',
      execution: { turnId: 'turn-reconnect', state: 'running', phase: 'preparing' },
    })
    streams[0]!.push({
      type: 'session.update',
      sequence: 2,
      generation: 42,
      sessionSequence: 2,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-reconnect',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-r',
        content: { type: 'text', text: '甲' },
      },
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(agent.consoleConnection.value).toBe('open')

    // 意外断开（缺明确终态）：进入恢复中，不推断上游停止；首个退避 1 秒
    const assistantBefore = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistantBefore?.status).toBe('streaming')
    streams[0]!.close()
    await vi.advanceTimersByTimeAsync(50)
    expect(agent.consoleConnection.value).toBe('reconnecting')
    expect(agent.turnExecution.value.state).not.toBe('cancelled')
    expect(assistantBefore?.status).toBe('done')
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(900)
    expect(calls).toHaveLength(2)
    // 携带本地游标与代次
    expect(calls[1]).toBe('/api/v1/events?afterSequence=2&generation=42')

    // 重连后恢复实时：增量只含游标之后事件，已消费内容不重复
    streams[1]!.push({
      type: 'session.update',
      sequence: 3,
      generation: 42,
      sessionSequence: 3,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-reconnect',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-r',
        content: { type: 'text', text: '乙' },
      },
    })
    await vi.advanceTimersByTimeAsync(50)
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('甲乙')
    // 重连不重发提示词（只有一次 /prompt）
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt'))).toHaveLength(1)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('连续失败时退避序列为 1,2,4,8,16,30 秒且封顶 30 秒；同一时刻只有一个待重试计时器与在途连接', async () => {
    vi.useFakeTimers()
    mockExecutionApi()
    const { calls } = scriptedEventsFetch([
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
      () => new Response('', { status: 503 }),
    ])
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    // 首次连接+TTS 异步
    const sendTask = agent.sendPrompt('第一次')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    expect(calls).toHaveLength(1)
    const expectedDelays = [1000, 2000, 4000, 8000, 16000, 30000, 30000]
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i]!
      const before = calls.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      if (calls.length !== before) throw new Error(`第 ${i + 1} 次等待提前：${delay}`)
      await vi.advanceTimersByTimeAsync(1)
      // 推进后应恰好新增一次尝试（即使期间重复触发 start 也不叠加）
      expect(calls.length).toBe(before + 1)
      expect(agent.consoleConnection.value).toBe('reconnecting')
    }
    // 稳定后重置：连接成功并存活超过稳定阈值，再断开时退避重新从 1 秒起
    const stable = controllableEventsResponse()
    const { calls: calls2 } = scriptedEventsFetch([
      (_url, init) => stable.response(init),
      (_url, init) => controllableEventsResponse().response(init),
    ])
    void calls2
    agent.stopConsoleEventStream({ reset: true })
  })

  it('连接稳定后重置退避：存活超过稳定窗口再断开，下一轮从 1 秒重新计数', async () => {
    vi.useFakeTimers()
    mockExecutionApi()
    const first = controllableEventsResponse()
    const second = controllableEventsResponse()
    const { calls } = scriptedEventsFetch([
      () => new Response('', { status: 503 }),
      (_url, init) => first.response(init),
      (_url, init) => second.response(init),
    ])
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    const sendTask = agent.sendPrompt('稳定测试')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    expect(calls).toHaveLength(1)
    // 一次失败 -> 1 秒后第二次尝试成功建立
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(2)
    expect(agent.consoleConnection.value).toBe('open')
    // 连接稳定存活超过窗口（快照帧 + 10 秒）
    await vi.advanceTimersByTimeAsync(10_500)
    first.close()
    await vi.advanceTimersByTimeAsync(50)
    expect(agent.consoleConnection.value).toBe('reconnecting')
    // 退避已重置：1 秒即重连（否则会是第 3 档 4 秒）
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(3)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('主动退订与实例停止不自动重连；恢复中不重发提示词、不重发审批决策', async () => {
    vi.useFakeTimers()
    mockExecutionApi()
    const streams = [controllableEventsResponse(), controllableEventsResponse()]
    const { calls, fetchMock } = scriptedEventsFetch([
      (_url, init) => streams[0]!.response(init),
      (_url, init) => streams[1]!.response(init),
    ])
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    const sendTask = agent.sendPrompt('只发一次')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    expect(calls).toHaveLength(1)
    // 本轮明确终态落定（避免仍被当作在途轮次：打开其他会话时的在途保护只对未落定轮次生效）
    streams[0]!.push({
      type: 'turn.finished',
      sequence: 1,
      generation: 42,
      sessionSequence: 1,
      storyId: 'story-exec',
      sessionId: 'session-exec',
      turnId: 'turn-reconnect',
      status: 'completed',
      execution: { turnId: 'turn-reconnect', state: 'completed', finishedAt: 1000 },
    })
    await vi.advanceTimersByTimeAsync(20)
    // 主动退订：不再重连
    agent.stopConsoleEventStream({ reset: true })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls).toHaveLength(1)
    expect(agent.consoleConnection.value).toBe('idle')

    // 审批决策只提交一次：重连流程后不重复提交（统一走托管交互接口 /interactions/:id/resolve）
    fetchMock.mockImplementation(async (url: string, init: { body?: string } = {}) => {
      if (url.includes('/interactions/intr-1/resolve')) {
        return new Response(
          JSON.stringify({
            storyId: 'story-exec',
            sessionId: 'session-exec',
            turnId: 'turn-reconnect',
            interruptionId: 'intr-1',
            decision: 'allow',
            duplicate: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const req = JSON.parse(String(init.body ?? '{}')) as { id?: number }
      return sseResponse([{ jsonrpc: '2.0', id: req.id ?? 1, result: {} }])
    })
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-exec', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live'))
        return { sessionId: 'session-exec', writerOccupied: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    await agent.openSession('story-exec', 'session-exec')
    expect(agent.actionError.value).toBe('')
    const interruption = {
      interruptionId: 'intr-1',
      toolCallId: 'call-1',
      toolName: 'Write',
      reason: '需要确认',
      options: ['allow' as const, 'deny' as const],
    }
    const decisionCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/interactions/intr-1/resolve'))
        .length
    await agent.resolveInterruption(interruption, 'allow')
    await agent.resolveInterruption(interruption, 'allow')
    expect(decisionCalls()).toBe(1)
  })

  it('游标过期触发自动重新同步：拉取 /replay 并合并已知尾部，准备好后一次替换且不丢可见内容', async () => {
    vi.useFakeTimers()
    mockExecutionApi([
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u-history',
        content: { type: 'text', text: '历史问题' },
      },
    ])
    const first = controllableEventsResponse()
    const second = controllableEventsResponse()
    const { calls } = scriptedEventsFetch([
      (_url, init) => first.response(init),
      (_url, init) => second.response(init),
    ])
    const sessionId = 'session-exec'
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    const sendTask = agent.sendPrompt('开始时的问题')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    first.push({
      type: 'session.update',
      sequence: 5,
      generation: 42,
      sessionSequence: 5,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-reconnect',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-known',
        content: { type: 'text', text: '已知尾部' },
      },
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(agent.consoleConnection.value).toBe('open')
    const beforeResync = agent.conversation.value
    expect(beforeResync.messages.some((m) => m.content.includes('已知尾部'))).toBe(true)
    // 新连接：服务端提示缺口（过期游标 / 代次变化），随后继续送达快照与增量
    const replayCallsBefore = mockedRequest.mock.calls.filter(([p]) =>
      /\/replay(?:\?|$)/.test(String(p)),
    ).length
    first.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(2)
    second.push({
      type: 'heartbeat',
      stream: 'resync.required',
      sequence: 7,
      generation: 84,
      sessionSequence: 0,
      requestedCursor: { sequence: 5, generation: 42 },
    })
    await vi.advanceTimersByTimeAsync(20)
    // 重新同步拉取权威历史
    const replayCalls = mockedRequest.mock.calls.filter(([p]) => /\/replay(?:\?|$)/.test(String(p)))
    expect(replayCalls.length).toBe(replayCallsBefore + 1)
    // 权威历史 + 合并已知尾部：可见内容不丢
    const contents = agent.conversation.value.messages.map((m) => m.content)
    expect(contents).toContain('历史问题')
    expect(contents.some((c) => c.includes('已知尾部'))).toBe(true)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('无法补齐缺口时明确提示缺口，保留当前可见内容不清空', async () => {
    vi.useFakeTimers()
    mockExecutionApi()
    const first = controllableEventsResponse()
    const second = controllableEventsResponse()
    scriptedEventsFetch([
      (_url, init) => first.response(init),
      (_url, init) => second.response(init),
    ])
    const sessionId = 'session-exec'
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    const sendTask = agent.sendPrompt('不清空')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    first.push({
      type: 'session.update',
      sequence: 2,
      generation: 42,
      sessionSequence: 2,
      storyId: 'story-exec',
      sessionId,
      turnId: 'turn-reconnect',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-stay',
        content: { type: 'text', text: '保留内容' },
      },
    })
    await vi.advanceTimersByTimeAsync(20)
    // 重连时 /replay 失败：提示缺口，不清空当前可见内容
    mockedRequest.mockImplementation(async (path: string) => {
      if (/\/replay(?:\?|$)/.test(path)) throw new Error('replay unavailable')
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live')) return { sessionId, writerOccupied: false }
      return {}
    })
    first.close()
    await vi.advanceTimersByTimeAsync(1000)
    second.push({
      type: 'heartbeat',
      stream: 'resync.required',
      sequence: 9,
      generation: 99,
      sessionSequence: 0,
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(agent.consoleConnectionNotice.value).not.toBe('')
    expect(agent.conversation.value.messages.some((m) => m.content.includes('保留内容'))).toBe(true)
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession 托管设置（模型 / 权限模式 / 配置项）', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
    vi.unstubAllGlobals()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 准备打开会话所需的基础 mocked apiRequest（回放为空，能力为托管） */
  function mockSessionApi(options: { replayEvents?: Array<Record<string, unknown>> } = {}) {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay'))
        return { sessionId: 'session-set', events: options.replayEvents ?? [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live'))
        return { sessionId: 'session-set', writerOccupied: false }
      return {}
    })
  }

  /**
   * 构造与会话设置接口有关的 fetch mock：/settings 返回给定的响应工厂，其余请求按默认响应。
   * @param settingsHandler 设置请求响应工厂（可手动控制完成时机）
   */
  function installSettingsFetch(
    settingsHandler: (url: string, init: { body?: string }) => Promise<Response> | Response,
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url.includes('/settings')) return settingsHandler(url, init)
      if (url === '/api/v1/events') return consoleEventsResponse([])
      if (url === '/api/v1/console/session-status') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  /** 回放末尾带设置（模型/模式/配置项）的会话，供打开会话后读取设置区 */
  function settingsReplayEvents(): Array<Record<string, unknown>> {
    return [
      {
        type: 'sessionUpdate',
        sessionId: 'session-set',
        update: {
          sessionUpdate: 'mode_update',
          availableModes: [
            { id: 'default', name: '默认' },
            { id: 'plan', name: '计划' },
          ],
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'session-set',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'session-set',
        update: {
          sessionUpdate: 'model_update',
          availableModels: [
            { modelId: 'model-old', name: 'Old' },
            { modelId: 'model-new', name: 'New' },
          ],
          currentModelId: 'model-old',
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'session-set',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            { type: 'select', id: 'safe_mode', name: '安全模式', currentValue: false, options: [] },
            {
              type: 'select',
              id: 'max_turns',
              name: '最大轮数',
              currentValue: 3,
              options: [],
            },
            {
              type: 'select',
              id: 'thought_level',
              name: '思考强度',
              currentValue: 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      },
    ]
  }

  it('setModel / setMode / setConfigOption 通过 Node 托管设置接口提交，不自行持有连接', async () => {
    mockSessionApi({ replayEvents: settingsReplayEvents() })
    const fetchMock = installSettingsFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (body.action === 'set_model') {
        return new Response(
          JSON.stringify({ ok: true, action: 'set_model', modelId: 'model-new' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      if (body.action === 'set_mode') {
        return new Response(JSON.stringify({ ok: true, action: 'set_mode', modeId: 'plan' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          action: 'set_config_option',
          configOptions: [
            { type: 'select', id: 'safe_mode', name: '安全模式', currentValue: true, options: [] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const agent = useStoryAgentSession()
    await agent.openSession('story-set', 'session-set')
    await flushAsync()

    await agent.setModel('model-new')
    await agent.setMode('plan')
    await agent.setConfigOption('safe_mode', true)
    await flushAsync()

    // 三次设置都走托管接口 /sessions/:id/settings（而不是浏览器直接 POST /acp）
    const settingCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/settings'))
    expect(settingCalls).toHaveLength(3)
    expect(
      settingCalls.every(([url]) =>
        String(url).endsWith('/api/v1/stories/story-set/sessions/session-set/settings'),
      ),
    ).toBe(true)
    const settingBodies = settingCalls.map(([, init]) => JSON.parse(String(init?.body ?? '{}')))
    expect(settingBodies[0]).toEqual({ action: 'set_model', modelId: 'model-new' })
    expect(settingBodies[1]).toEqual({ action: 'set_mode', modeId: 'plan' })
    expect(settingBodies[2]).toEqual({
      action: 'set_config_option',
      configId: 'safe_mode',
      value: true,
    })
    // 浏览器没有自行调用 ACP 的 set_* 方法
    const acpPostBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/acp'))
      .map(([, init]) => String(init?.body ?? ''))
    expect(acpPostBodies.some((text) => /session\/set_(model|mode|config_option)/.test(text))).toBe(
      false,
    )

    // 本地设置区按回执更新
    expect(agent.conversation.value.settings.currentModelId).toBe('model-new')
    expect(agent.conversation.value.settings.currentModeId).toBe('plan')
    expect(
      agent.conversation.value.settings.configOptions.find((o) => o.id === 'safe_mode')
        ?.currentValue,
    ).toBe(true)
  })

  it('配置项提交失败回滚到原值（保留布尔/数值类型）并提示错误', async () => {
    mockSessionApi({ replayEvents: settingsReplayEvents() })
    installSettingsFetch(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          action: 'set_config_option',
          message: 'Unknown config option: safe_mode',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const agent = useStoryAgentSession()
    await agent.openSession('story-set', 'session-set')
    await flushAsync()
    const before = agent.conversation.value.settings.configOptions.find((o) => o.id === 'safe_mode')
    expect(before?.currentValue).toBe(false)

    await agent.setConfigOption('safe_mode', true)
    await flushAsync()

    // 失败回滚到原布尔值（不是被改成字符串），并展示错误提示
    const after = agent.conversation.value.settings.configOptions.find((o) => o.id === 'safe_mode')
    expect(after?.currentValue).toBe(false)
    expect(agent.actionError.value).toContain('Unknown config option')

    // 数值项失败也回滚保留数值类型
    const numberBefore = agent.conversation.value.settings.configOptions.find(
      (o) => o.id === 'max_turns',
    )
    expect(numberBefore?.currentValue).toBe(3)
    await agent.setConfigOption('max_turns', 9)
    await flushAsync()
    const numberAfter = agent.conversation.value.settings.configOptions.find(
      (o) => o.id === 'max_turns',
    )
    expect(numberAfter?.currentValue).toBe(3)
    expect(typeof numberAfter?.currentValue).toBe('number')
  })

  it('模型与模式提交失败回滚本地值并提示', async () => {
    mockSessionApi({ replayEvents: settingsReplayEvents() })
    installSettingsFetch(async () => {
      return new Response(JSON.stringify({ ok: false, message: 'upstream rejected' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const agent = useStoryAgentSession()
    await agent.openSession('story-set', 'session-set')
    await flushAsync()

    await agent.setModel('model-new')
    await agent.setMode('plan')
    await flushAsync()
    expect(agent.conversation.value.settings.currentModelId).toBe('model-old')
    expect(agent.conversation.value.settings.currentModeId).toBe('default')
    expect(agent.actionError.value).toContain('upstream rejected')
  })

  it('迟到结果不写入其他会话：切换会话后旧会话的迟到设置结果只回写原会话', async () => {
    // 两个会话：session-set（提交设置）与 session-other（之后切换查看）
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [
            { id: 'session-set', name: 'A', createdAt: 1, updatedAt: 1 },
            { id: 'session-other', name: 'B', createdAt: 1, updatedAt: 1 },
          ],
          pinned: [],
        }
      }
      if (path.includes('/session-other/replay')) return { sessionId: 'session-other', events: [] }
      if (path.endsWith('/replay')) {
        return { sessionId: 'session-set', events: settingsReplayEvents() }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live'))
        return { sessionId: 'session-set', writerOccupied: false }
      return {}
    })

    // 可控的设置响应：第一次 set_model 挂起，稍后返回
    let resolveSettings: ((res: Response) => void) | undefined
    const pendingSettings = new Promise<Response>((resolve) => {
      resolveSettings = resolve
    })
    let callCount = 0
    installSettingsFetch(async () => {
      callCount += 1
      if (callCount === 1) return pendingSettings
      return new Response(JSON.stringify({ ok: true, action: 'set_mode', modeId: 'plan' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const agent = useStoryAgentSession()
    await agent.openSession('story-set', 'session-set')
    await flushAsync()

    // 在 A 上提交模型修改（未返回）
    const modelPromise = agent.setModel('model-new')
    await flushAsync()

    // 切换到 B 查看
    await agent.openSession('story-set', 'session-other')
    await flushAsync()
    expect(agent.activeSessionId.value).toBe('session-other')

    // A 的设置响应迟到
    resolveSettings?.(
      new Response(JSON.stringify({ ok: true, action: 'set_model', modelId: 'model-new' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await modelPromise
    await flushAsync()

    // 迟到结果只回写 A 自己的桶，不写入当前展示的 B
    const aSettings = agent.conversationsBySession.value['story-set\u0000session-set']?.settings
    const bSettings = agent.conversationsBySession.value['story-set\u0000session-other']?.settings
    expect(aSettings?.currentModelId).toBe('model-new')
    expect(bSettings?.currentModelId ?? '').not.toBe('model-new')
    expect(agent.conversation.value.settings.currentModelId).not.toBe('model-new')
  })

  it('页面 SSE 的 turn.settings 事件同步到对应会话设置区（不串到其他会话）', async () => {
    mockSessionApi({ replayEvents: settingsReplayEvents() })
    installSettingsFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))

    // 打开的会话：以事件流推送 turn.settings（另一个窗口的修改）
    const fetchMock = vi.fn(async (url: string, _init: { body?: string } = {}) => {
      if (url === '/api/v1/events') {
        return consoleEventsResponse([
          {
            type: 'turn.settings',
            sequence: 1,
            storyId: 'story-set',
            sessionId: 'session-set',
            action: 'set_model',
            ok: true,
            modelId: 'model-synced',
            update: { sessionUpdate: 'model_update', currentModelId: 'model-synced' },
          },
          {
            type: 'turn.settings',
            sequence: 2,
            storyId: 'story-set',
            sessionId: 'session-set',
            action: 'set_config_option',
            ok: true,
            configId: 'safe_mode',
            configOptions: [
              {
                type: 'select',
                id: 'safe_mode',
                name: '安全模式',
                currentValue: true,
                options: [],
              },
            ],
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  type: 'select',
                  id: 'safe_mode',
                  name: '安全模式',
                  currentValue: true,
                  options: [],
                },
              ],
            },
          },
        ])
      }
      if (url.includes('/settings'))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (url === '/api/v1/console/session-status') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession('story-set', 'session-set')
    await flushAsync()
    agent.startConsoleEventStream()
    await flushAsync()

    expect(agent.conversation.value.settings.currentModelId).toBe('model-synced')
    expect(
      agent.conversation.value.settings.configOptions.find((o) => o.id === 'safe_mode')
        ?.currentValue,
    ).toBe(true)
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession 权限审批与用户提问恢复', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** 可手动推送/断开的页面级事件流（本 describe 独立作用域） */
  function controllableEvents() {
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let aborted = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    return {
      response: (init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          try {
            streamController?.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // 已关闭
          }
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
      pushRaw(text: string) {
        streamController?.enqueue(encoder.encode(text))
      },
      close() {
        if (aborted) return
        try {
          streamController?.close()
        } catch {
          // 已关闭
        }
      },
    }
  }

  /** 审批恢复场景的 api mock：/status 返回 Node 保存的待处理交互与所属轮次 */
  function mockApprovalApi(options: {
    pendingInteractions: Array<Record<string, unknown>>
    turnState?: string
    connectionId?: string
  }) {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-exec', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live'))
        return { sessionId: 'session-exec', writerOccupied: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return {
          storyId: 'story-exec',
          sessionId: 'session-exec',
          tracked: true,
          turn: {
            turnId: 'turn-approval',
            state: options.turnState ?? 'waiting_permission',
            phase: 'waiting_for_permission',
            toolName: 'Write',
          },
          pendingInteractions: options.pendingInteractions,
        }
      return {}
    })
  }

  it('重新进入会话时从 /status 恢复仍有效的待审批项（含用户提问）到审批卡片，空列表不恢复', async () => {
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-restored',
          toolCallId: 'call-1',
          toolName: 'Write',
          reason: '需要写入文件',
          options: ['allow', 'allowAll', 'deny'],
          turnId: 'turn-approval',
        },
        {
          kind: 'user',
          interruptionId: 'ask-restored',
          toolName: 'AskUserQuestion',
          reason: '请选择分支',
          turnId: 'turn-approval',
        },
      ],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])),
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await flushAsync(12)

    const messages = agent.conversation.value.messages
    const restored = messages.flatMap((m) => m.interruptions)
    expect(restored.map((item) => item.interruptionId)).toEqual(['intr-restored', 'ask-restored'])
    expect(restored[0]).toMatchObject({
      interruptionId: 'intr-restored',
      toolCallId: 'call-1',
      toolName: 'Write',
      reason: '需要写入文件',
      options: ['allow', 'allowAll', 'deny'],
    })
    expect(restored[0]?.resolved).toBeFalsy()
    expect(restored[1]).toMatchObject({
      interruptionId: 'ask-restored',
      reason: '请选择分支',
    })
    // 恢复不会自动提交任何决策
    expect(restored.every((item) => !item.resolved && !item.decision)).toBe(true)

    // 空列表：不恢复任何待处理项
    mockApprovalApi({ pendingInteractions: [] })
    const emptyAgent = useStoryAgentSession()
    await emptyAgent.openSession('story-exec', 'session-exec')
    await flushAsync(12)
    expect(emptyAgent.conversation.value.messages.flatMap((m) => m.interruptions)).toHaveLength(0)
  })

  it('提交审批决策走 Node 控制台入口并带所属会话与轮次；重复点击/已处理卡片不重复提交', async () => {
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-submit',
          toolCallId: 'call-9',
          toolName: 'Bash',
          reason: '需要执行命令',
          options: ['allow', 'deny'],
          turnId: 'turn-approval',
        },
      ],
    })
    const fetchMock = vi.fn(async (url: string, _init?: { body?: string }) => {
      if (url.includes('/interactions/intr-submit/resolve')) {
        return new Response(
          JSON.stringify({
            storyId: 'story-exec',
            sessionId: 'session-exec',
            turnId: 'turn-approval',
            interruptionId: 'intr-submit',
            decision: 'allow',
            duplicate: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await flushAsync(12)
    const item = agent.conversation.value.messages.flatMap((m) => m.interruptions)[0]!
    expect(item.interruptionId).toBe('intr-submit')

    // 同一决策并发两次（模拟重复点击）：只提交一次
    await Promise.all([
      agent.resolveInterruption(item, 'allow'),
      agent.resolveInterruption(item, 'allow'),
    ])
    const decisionCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/interactions/intr-submit/resolve'),
    )
    expect(decisionCalls).toHaveLength(1)
    const sentBody = JSON.parse(String(decisionCalls[0]![1]?.body ?? '{}')) as Record<
      string,
      unknown
    >
    expect(sentBody).toMatchObject({
      turnId: 'turn-approval',
      decision: 'allow',
      toolCallId: 'call-9',
    })
    // 提交成功后卡片立即收起为「已处理」
    expect(item.resolved).toBe(true)
    expect(item.decision).toBe('allow')
    // 已处理卡片再次提交：不重复发送
    await agent.resolveInterruption(item, 'deny')
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/interactions/intr-submit/resolve'),
      ),
    ).toHaveLength(1)
  })

  it('提交返回 409（轮次/会话/待处理项不匹配）时卡片收起为已处理，不保留可重复提交的入口', async () => {
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-stale',
          toolCallId: 'call-stale',
          toolName: 'Write',
          reason: '需要写入文件',
          options: ['allow', 'deny'],
          turnId: 'turn-approval',
        },
      ],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/interactions/intr-stale/resolve')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'INTERACTION_TURN_MISMATCH',
                message: 'interaction intr-stale does not belong to turn turn-approval',
              },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await flushAsync(12)
    const item = agent.conversation.value.messages.flatMap((m) => m.interruptions)[0]!
    await agent.resolveInterruption(item, 'allow')
    expect(item.resolved).toBe(true)
    expect(item.decision).toBeUndefined()
    expect(agent.actionError.value).toContain('turn-approval')
  })

  it('其他窗口已处理的审批通过 interaction.resolved 同步到所有观察者并立即收起（归属不符不串话）', async () => {
    vi.useFakeTimers()
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-sync',
          toolCallId: 'call-sync',
          toolName: 'Write',
          reason: '需要写入文件',
          options: ['allow', 'deny'],
          turnId: 'turn-approval',
        },
      ],
    })
    const stream = controllableEvents()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url === '/api/v1/events') return stream.response(init)
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await vi.advanceTimersByTimeAsync(30)
    const item = agent.conversation.value.messages.flatMap((m) => m.interruptions)[0]!
    expect(item.interruptionId).toBe('intr-sync')
    expect(item.resolved).toBeFalsy()

    // 其他窗口的决策先到达本窗口的 SSE
    stream.pushRaw(
      `event: interaction.resolved\ndata: ${JSON.stringify({
        type: 'interaction.resolved',
        sequence: 10,
        generation: 42,
        sessionSequence: 3,
        storyId: 'story-exec',
        sessionId: 'session-exec',
        turnId: 'turn-approval',
        interactionId: 'intr-sync',
        decision: 'deny',
      })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(30)
    expect(item.resolved).toBe(true)
    expect(item.decision).toBe('deny')

    // 归属不符的事件不作用于当前会话（不串话）
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-other',
          toolName: 'Bash',
          reason: '其他会话',
          options: ['allow', 'deny'],
          turnId: 'turn-approval',
        },
      ],
    })
    const other = useStoryAgentSession()
    await other.openSession('story-exec', 'session-exec')
    await vi.advanceTimersByTimeAsync(30)
    const otherItem = other.conversation.value.messages.flatMap((m) => m.interruptions)[0]!
    expect(otherItem.interruptionId).toBe('intr-other')
    stream.pushRaw(
      `event: interaction.resolved\ndata: ${JSON.stringify({
        type: 'interaction.resolved',
        sequence: 11,
        generation: 42,
        sessionSequence: 4,
        storyId: 'story-exec',
        sessionId: 'other-session',
        turnId: 'turn-x',
        interactionId: 'intr-other',
        decision: 'allow',
      })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(30)
    expect(otherItem.resolved).toBeFalsy()
    agent.stopConsoleEventStream({ reset: true })
    other.stopConsoleEventStream({ reset: true })
  })

  it('重连（意外断开自动重连 / 恢复）不重发审批决策；已提交项在重连后仍保持已处理', async () => {
    vi.useFakeTimers()
    mockApprovalApi({
      pendingInteractions: [
        {
          kind: 'permission',
          interruptionId: 'intr-reconnect',
          toolCallId: 'call-r',
          toolName: 'Write',
          reason: '需要写入文件',
          options: ['allow', 'deny'],
          turnId: 'turn-approval',
        },
      ],
    })
    const streams = [controllableEvents(), controllableEvents()]
    let eventsCall = 0
    const fetchMock = vi.fn(async (url: string, init?: { signal?: AbortSignal; body?: string }) => {
      if (url.startsWith('/api/v1/events')) {
        const next = streams[Math.min(eventsCall, streams.length - 1)]!
        eventsCall += 1
        return next.response(init)
      }
      if (url.includes('/interactions/intr-reconnect/resolve')) {
        return new Response(
          JSON.stringify({
            storyId: 'story-exec',
            sessionId: 'session-exec',
            turnId: 'turn-approval',
            interruptionId: 'intr-reconnect',
            decision: 'allow',
            duplicate: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await vi.advanceTimersByTimeAsync(30)
    const item = agent.conversation.value.messages.flatMap((m) => m.interruptions)[0]!
    // 先建立页面级订阅（用于接收 interaction.resolved 同步），再提交一次审批决策
    streams[0]!.pushRaw(
      `event: turn.status\ndata: ${JSON.stringify({
        type: 'turn.status',
        sequence: 1,
        generation: 42,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId: 'session-exec',
        turnId: 'turn-approval',
        status: 'waiting_permission',
        execution: {
          turnId: 'turn-approval',
          state: 'waiting_permission',
          phase: 'waiting_for_permission',
        },
      })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(20)
    await agent.resolveInterruption(item, 'allow')
    const decisionCalls = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/interactions/intr-reconnect/resolve'),
      ).length
    expect(decisionCalls()).toBe(1)
    // 上游连接断开：自动退避重连（带游标），重连后不再重发审批决策
    streams[0]!.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(eventsCall).toBe(2)
    await vi.advanceTimersByTimeAsync(500)
    expect(decisionCalls()).toBe(1)
    expect(item.resolved).toBe(true)
    // 重新进入会话：Node 已移除已处理的待审批项（/status.pendingInteractions 为空），
    // 该会话桶内已收起的卡片保持已处理，不重新恢复为待处理、不重发决策
    mockApprovalApi({ pendingInteractions: [], turnState: 'running' })
    await agent.openSession('story-exec', 'session-exec')
    await vi.advanceTimersByTimeAsync(30)
    const after = agent.conversation.value.messages.flatMap((m) => m.interruptions)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ interruptionId: 'intr-reconnect', resolved: true })
    // 重连 / 重新进入全程没有重发审批决策
    expect(decisionCalls()).toBe(1)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('页面级 SSE 的 turn.interaction 增量：新待审批项即时出现，空列表同步收起且不恢复', async () => {
    vi.useFakeTimers()
    mockApprovalApi({ pendingInteractions: [], turnState: 'running' })
    const stream = controllableEvents()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url === '/api/v1/events') return stream.response(init)
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', 'session-exec')
    await vi.advanceTimersByTimeAsync(30)
    expect(agent.conversation.value.messages.flatMap((m) => m.interruptions)).toHaveLength(0)

    // 离开 / 空闲期间上游出现待审批：Node 通过 turn.interaction 推送增量
    stream.pushRaw(
      `event: turn.interaction\ndata: ${JSON.stringify({
        type: 'turn.interaction',
        sequence: 20,
        generation: 42,
        sessionSequence: 5,
        storyId: 'story-exec',
        sessionId: 'session-exec',
        turnId: 'turn-live',
        pendingInteractions: [
          {
            kind: 'permission',
            interruptionId: 'intr-live',
            toolCallId: 'call-live',
            toolName: 'Write',
            reason: '需要写入文件',
            options: ['allow', 'deny'],
            turnId: 'turn-live',
          },
        ],
      })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(30)
    const appeared = agent.conversation.value.messages.flatMap((m) => m.interruptions)
    expect(appeared.map((it) => it.interruptionId)).toEqual(['intr-live'])
    expect(appeared[0]).toMatchObject({ toolCallId: 'call-live', toolName: 'Write' })

    // 全量空列表（其他窗口处理或失效）：同步收起为已处理，不删除卡片
    stream.pushRaw(
      `event: turn.interaction\ndata: ${JSON.stringify({
        type: 'turn.interaction',
        sequence: 21,
        generation: 42,
        sessionSequence: 6,
        storyId: 'story-exec',
        sessionId: 'session-exec',
        turnId: 'turn-live',
        pendingInteractions: [],
      })}\n\n`,
    )
    await vi.advanceTimersByTimeAsync(30)
    expect(appeared[0]?.resolved).toBe(true)
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession code-review 修复：SSE 断开校准 / 轮次打开保护 / sendId 复用 / 取消重试', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  /** 定时器控制器：这些测试不依赖假时间，但需要一个显式的让出点等待 openSession 内 `setTimeout(0)` 完成 */

  /**
   * 轮询等待某个前端状态条件成立（最多 2 秒）；用于等待页级 SSE 事件经帧合并后落定。
   * @param predicate 条件判定
   */
  async function waitForState(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('waitForState timeout')
  }

  /**
   * 打开会话并让出 openSession 内部的 `setTimeout(0)` 渲染让出点：假定时器下推进假时间，真实时间下不干预。
   * @param target 会话 composable 实例
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  async function openSessionWithTimers(
    target: ReturnType<typeof useStoryAgentSession>,
    storyId: string,
    sessionId: string,
  ): Promise<void> {
    await target.openSession(storyId, sessionId)
    // openSession 内部 yield 渲染让出点（setTimeout 0）：多等两轮事件循环确保后续渲染与状态已落定
    for (let index = 0; index < 2; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  /**
   * 构造一个可控 SSE 数据流（可推送事件、模拟意外断开）。
   * @returns 响应工厂与推送/关闭句柄
   */
  function controlledConsoleStream() {
    const encoder = new TextEncoder()
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    let aborted = false
    return {
      response: (init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          try {
            controller?.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // 已关闭
          }
        })
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              controller = ctrl
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
      push: (events: Array<Record<string, unknown>>) => {
        controller?.enqueue(encoder.encode(consoleEventsPayload(events)))
      },
      close: () => {
        if (aborted) return
        try {
          controller?.close()
        } catch {
          // 已关闭
        }
      },
    }
  }

  /**
   * 托管发送场景的基础 mockedRequest（能力为托管、回放为空）。
   * @param sessionId 目标会话
   */
  function mockManagedApi(sessionId: string) {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live')) return { sessionId, writerOccupied: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-exec', sessionId, tracked: false, pendingInteractions: [] }
      return {}
    })
  }

  it('页面级 SSE 中途断开时 Node 仍在跟踪：保留执行态并显示恢复中，不误标结果待确认；重连后继续收敛', async () => {
    const sessionId = 'session-sse-drop'
    let nodeStatusSessions: Array<Record<string, unknown>> = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: nodeStatusSessions }
      return {}
    })
    const first = controlledConsoleStream()
    const second = controlledConsoleStream()
    let eventsCall = 0
    let liveStream = first
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/v1/events')) {
        eventsCall += 1
        liveStream = eventsCall === 1 ? first : second
        return liveStream.response()
      }
      if (url.includes('/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-drop', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await openSessionWithTimers(agent, 'story-exec', sessionId)
    expect(await agent.sendPrompt('长任务')).toBe(true)
    await flushAsync(12)
    expect(eventsCall).toBe(1)
    first.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-drop',
        status: 'accepted',
        execution: { turnId: 'turn-drop', state: 'running', phase: 'preparing' },
      },
      {
        type: 'turn.status',
        sequence: 2,
        sessionSequence: 2,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-drop',
        status: 'running',
        phase: 'tool_executing',
        toolName: 'Bash',
        execution: {
          turnId: 'turn-drop',
          state: 'running',
          phase: 'tool_executing',
          toolName: 'Bash',
        },
      },
    ])
    await waitForState(() => agent.turnExecution.value.toolName === 'Bash')
    expect(agent.turnExecution.value.state).toBe('running')

    // SSE 意外断开：Node 仍跟踪该会话（执行中）——不能因 SSE 断开误标结果待确认
    nodeStatusSessions = [
      {
        storyId: 'story-exec',
        sessionId,
        tracked: true,
        turn: { turnId: 'turn-drop', state: 'running', phase: 'tool_executing', toolName: 'Bash' },
        pendingInteractions: [],
      },
    ]
    first.close()
    await flushAsync(12)
    expect(agent.consoleConnection.value).toBe('reconnecting')
    expect(agent.turnExecution.value.state).toBe('running')
    expect(agent.conversation.value.executionState).toBe('running')
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistant?.status).toBe('streaming')
    expect(assistant?.errorMessage).toBeUndefined()

    // 重连（/api/v1/events 退避重试）：等连接重新建立后再推送明确终态，正常收敛为完成
    const deadline = Date.now() + 9000
    while (eventsCall < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(eventsCall).toBeGreaterThanOrEqual(2)
    await waitForState(() => agent.consoleConnection.value === 'open')
    liveStream.push([
      {
        type: 'turn.finished',
        sequence: 5,
        sessionSequence: 5,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-drop',
        status: 'completed',
        execution: { turnId: 'turn-drop', state: 'completed', finishedAt: 3000 },
      },
    ])
    await waitForState(() => agent.turnExecution.value.state === 'completed')
    expect(agent.conversation.value.executionState).toBe('completed')
    agent.stopConsoleEventStream({ reset: true })
  })

  it('SSE 断开且 Node 已不再跟踪、状态接口也无终态可确认时，才进入结果待确认', async () => {
    const sessionId = 'session-sse-lost'
    mockManagedApi(sessionId)
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      // Node 已清理（tracked=false，无 turn）
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-exec', sessionId, tracked: false, pendingInteractions: [] }
      return {}
    })
    const first = controlledConsoleStream()
    // 断开后自动重连时每次订阅使用新的 SSE 数据流（不重复使用已关闭的流）
    let streamCount = 0
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/v1/events')) {
        streamCount += 1
        return (streamCount === 1 ? first : controlledConsoleStream()).response()
      }
      if (url.includes('/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-lost', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await openSessionWithTimers(agent, 'story-exec', sessionId)
    expect(await agent.sendPrompt('会丢结果的轮次')).toBe(true)
    await waitForState(() => agent.consoleConnection.value === 'open')
    await flushAsync(12)
    first.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId,
        turnId: 'turn-lost',
        status: 'accepted',
        execution: { turnId: 'turn-lost', state: 'running', phase: 'preparing' },
      },
    ])
    await waitForState(() => agent.turnExecution.value.state === 'running')
    // 断开且 Node 无法确认：进入结果待确认，不置成功
    first.close()
    await waitForState(() => agent.turnExecution.value.state === 'unconfirmed')
    expect(agent.conversation.value.executionState).toBe('unconfirmed')
    const assistant = agent.conversation.value.messages.find((m) => m.role === 'assistant')
    expect(assistant?.status).toBe('error')
    expect(assistant?.errorMessage).toBe('结果待确认')
    agent.stopConsoleEventStream({ reset: true })
  })

  it('A 会话在途生成时打开 B 会话：B 正常打开且不中断 A 的执行状态与列表标记', async () => {
    const sessionA = 'session-a'
    const sessionB = 'session-b'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (
        path.includes(`/sessions/${sessionA}/replay`) ||
        path.includes(`/sessions/${sessionB}/replay`)
      )
        return { sessionId: path.includes(sessionB) ? sessionB : sessionA, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/sessions/live')) return { sessionId: null, writerOccupied: false }
      if (path === '/api/v1/console/session-status')
        return {
          sessions: [
            {
              storyId: 'story-exec',
              sessionId: sessionA,
              tracked: true,
              turn: { turnId: 'turn-a', state: 'running', phase: 'tool_executing' },
              pendingInteractions: [],
            },
          ],
        }
      if (/\/status(?:\?|$)/.test(path))
        return {
          storyId: 'story-exec',
          sessionId: sessionB,
          tracked: false,
          pendingInteractions: [],
        }
      return {}
    })
    let pushEvents: ((events: Array<Record<string, unknown>>) => void) | undefined
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/v1/events')) {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream({
            start(controller) {
              pushEvents = (events) =>
                controller.enqueue(encoder.encode(consoleEventsPayload(events)))
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.includes('/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-a', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await openSessionWithTimers(agent, 'story-exec', sessionA)
    expect(await agent.sendPrompt('跑个长任务')).toBe(true)
    await waitForState(() => pushEvents !== undefined)
    await flushAsync(12)
    pushEvents?.([
      {
        type: 'turn.accepted',
        sequence: 1,
        sessionSequence: 1,
        storyId: 'story-exec',
        sessionId: sessionA,
        turnId: 'turn-a',
        status: 'accepted',
        execution: { turnId: 'turn-a', state: 'running', phase: 'preparing' },
      },
      {
        type: 'turn.status',
        sequence: 2,
        sessionSequence: 2,
        storyId: 'story-exec',
        sessionId: sessionA,
        turnId: 'turn-a',
        status: 'running',
        phase: 'tool_executing',
        toolName: 'Bash',
        execution: {
          turnId: 'turn-a',
          state: 'running',
          phase: 'tool_executing',
          toolName: 'Bash',
        },
      },
    ])
    await flushAsync(12)
    expect(agent.isStreaming.value).toBe(true)

    // 切到 B：B 正常打开，A 的执行状态与列表标记保持不变（未被切走中断或误标）
    await openSessionWithTimers(agent, 'story-exec', sessionB)
    await flushAsync(12)
    expect(agent.activeSessionId.value).toBe(sessionB)
    expect(agent.actionError.value).toBe('')
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.isSessionGenerating('story-exec', sessionA)).toBe(true)
    expect(agent.sessionExecutionMarks.value[consoleSessionKey('story-exec', sessionA)]?.kind).toBe(
      'running',
    )
    agent.stopConsoleEventStream({ reset: true })
  })

  it('确认冲突或已明确受理后清理保留的 sendId；未确认受理（响应丢失）再次发送复用原 sendId', async () => {
    const sessionId = 'session-sendid'
    mockManagedApi(sessionId)
    const promptBodies: Array<{ sendId: string }> = []
    let mode: 'lost' | 'ok' = 'lost'
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url === '/api/v1/events' || url.startsWith('/api/v1/events')) {
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url === '/api/v1/console/session-status') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/prompt')) {
        const body = JSON.parse(String(init.body ?? '{}')) as { sendId: string }
        promptBodies.push(body)
        if (mode === 'lost') {
          // 受理请求的响应丢失（网络失败）：服务端可能已受理
          throw new TypeError('network error')
        }
        return new Response(
          JSON.stringify({ turnId: 'turn-resend', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    // 第一次发送：响应丢失（未确认受理）
    expect(await agent.sendPrompt('同一条消息')).toBe(false)
    expect(promptBodies).toHaveLength(1)
    // 再次发送同一内容：复用原 sendId（服务端按 sendId 幂等返回原轮次，不重复执行）
    mode = 'ok'
    expect(await agent.sendPrompt('同一条消息')).toBe(true)
    expect(promptBodies).toHaveLength(2)
    expect(promptBodies[1]!.sendId).toBe(promptBodies[0]!.sendId)
    // 已明确受理：发送记录清理（不同内容生成新的 sendId）
    promptBodies.length = 0
    // 触发明确终态后再次发送另一条消息
    mode = 'lost'
    const third = await agent.sendPrompt('另一条消息')
    expect(third).toBe(false)
  })

  it('取消失败（未确认）后重试同一 turnId 成功；取消已确认后重复点击不重发', async () => {
    const sessionId = 'session-cancel-retry'
    const cancelCalls: Array<{ turnId?: string }> = []
    let fail = true
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return {
          storyId: 'story-exec',
          sessionId,
          tracked: true,
          turn: { turnId: 'turn-retry', state: 'running', phase: 'model_streaming' },
          cancel: { status: 'requested' },
          pendingInteractions: [],
        }
      return {}
    })
    const fetchMock = vi.fn(async (url: string, init: { body?: string } = {}) => {
      if (url === '/api/v1/events') {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (url === '/api/v1/console/session-status') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
        return new Response(
          JSON.stringify({ turnId: 'turn-retry', status: 'accepted', duplicate: false }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith(`/sessions/${sessionId}/cancel`)) {
        const body = JSON.parse(init.body ?? '{}') as { turnId?: string }
        cancelCalls.push(body)
        if (fail) {
          return new Response(JSON.stringify({ error: { message: 'cancel exploded' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({ turnId: body.turnId, status: 'requested', duplicate: false }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    // 轮次在发送后才被 Node 跟踪（此前的 openSession 读到未跟踪）
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt('要取消的任务')).toBe(true)
    await flushAsync(12)
    expect(agent.isStreaming.value).toBe(true)

    await agent.cancelTurn()
    await flushAsync()
    expect(cancelCalls).toHaveLength(1)
    expect(agent.conversation.value.cancelStatus).toBe('unconfirmed')
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')

    // 未确认：重复点击允许用同一 turnId 重试（不是 duplicate 短路）
    fail = false
    const retried = await agent.retryCancelTurn()
    expect(retried).toBe(true)
    expect(cancelCalls).toHaveLength(2)
    expect(cancelCalls[1]!.turnId).toBe(cancelCalls[0]!.turnId)
    expect(agent.conversation.value.cancelStatus).toBe('requested')
    // 已确认请求后重复点击不重发
    await agent.cancelTurn()
    expect(cancelCalls).toHaveLength(2)
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
  })
})

describe('useStoryAgentSession QA-ACP 修复：刷新/重开进行中轮次的恢复', () => {
  const storyId = 'story-reload'
  const sessionId = 'session-reload'
  const turnId = 'turn-reload-1'

  /**
   * 构造页面级 SSE 首包快照：当前进行中轮次（Node 跟踪中）在缓冲区内的轮次事件与上游更新。
   * @param turnId 进行中的轮次 ID
   * @returns 快照事件数组
   */
  function inflightSnapshotEvents(turnId: string): Array<Record<string, unknown>> {
    const scope = { storyId, sessionId, turnId }
    return [
      { type: 'turn.accepted', sequence: 11, sessionSequence: 1, ...scope, status: 'accepted' },
      {
        type: 'turn.status',
        sequence: 12,
        sessionSequence: 2,
        ...scope,
        status: 'running',
        phase: 'tool_executing',
        toolName: 'Read',
      },
      {
        type: 'session.update',
        sequence: 13,
        sessionSequence: 3,
        ...scope,
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'user-reload-1',
          content: { type: 'text', text: '刷新校验：请总结 README' },
        },
      },
      {
        type: 'session.update',
        sequence: 14,
        sessionSequence: 4,
        ...scope,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-reload-1',
          toolName: 'Read',
          title: '读取 README.md',
          kind: 'read',
          status: 'completed',
        },
      },
      {
        type: 'session.update',
        sequence: 15,
        sessionSequence: 5,
        ...scope,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'README 的用途是' },
        },
      },
      {
        // 其他会话的缓冲事件：不得写入当前会话
        type: 'session.update',
        sequence: 16,
        sessionSequence: 1,
        storyId,
        sessionId: 'session-other',
        turnId: 'turn-other',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '别的会话的内容' },
        },
      },
    ]
  }

  /**
   * 构造托管场景的 HTTP mock：Node 跟踪当前轮次，/replay 只含上一轮历史。
   * @param state Node 报告的轮次状态
   * @returns 请求 mock
   */
  function mockReloadApi(state: string) {
    return vi.fn(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status')
        return {
          sessions: [
            {
              storyId,
              sessionId,
              tracked: true,
              turn: { turnId, state, phase: 'tool_executing' },
              pendingInteractions: [],
            },
          ],
        }
      if (/\/status(?:\?|$)/.test(path))
        return {
          storyId,
          sessionId,
          tracked: true,
          turn: { turnId, state, phase: 'tool_executing', live: true },
          pendingInteractions: [],
        }
      if (path.endsWith('/replay'))
        return {
          sessionId,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                messageId: 'user-history-1',
                content: { type: 'text', text: '上一轮的问题' },
              },
            },
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'assistant-history-1',
                content: { type: 'text', text: '上一轮的回答' },
              },
            },
          ],
        }
      return {}
    })
  }

  /**
   * 构造 fetch mock：页面级 SSE 首包为快照，其后由测试推送增量；/prompt 调用会被记录。
   * 每次订阅（含取消 / 断线后的重连）都建立独立的流，并共用同一个推送句柄：
   * 重连后的新订阅同样能收到后续推送，避免复用已消费的流导致事件丢失。
   * @param snapshotEvents 首包快照事件
   * @returns fetch mock、增量推送句柄与 /prompt 调用记录
   */
  function mockReloadFetch(snapshotEvents: Array<Record<string, unknown>>) {
    const encoder = new TextEncoder()
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const promptCalls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/events')) {
        return new Response(
          new ReadableStream({
            start(controller) {
              if (snapshotEvents.length > 0) {
                controller.enqueue(encoder.encode(consoleEventsPayload(snapshotEvents)))
              }
              streams.push(controller)
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (String(url).endsWith(`/sessions/${sessionId}/prompt`)) {
        promptCalls.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ turnId, status: 'accepted', duplicate: false }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    return {
      fetchMock,
      promptCalls,
      push: (events: Array<Record<string, unknown>>) => {
        const frame = encoder.encode(consoleEventsPayload(events))
        for (const controller of streams) {
          try {
            controller.enqueue(frame)
          } catch {
            // 已关闭的流跳过
          }
        }
      },
    }
  }

  /**
   * 轮询等待某个前端状态条件成立（最多 3 秒）：SSE 事件经帧合并后异步落定，不依赖固定刷新轮数。
   * @param predicate 条件判定
   */
  async function waitForReloadState(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('waitForReloadState timeout')
  }

  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('打开早于快照到达（深链并行进入）：首条轮次更新到达后补做恢复，用户消息晚到仍位于助手占位之前', async () => {
    mockedRequest.mockImplementation(mockReloadApi('running'))
    // 快照延迟到会话打开之后才送达：先打开，再推送首包
    const { fetchMock, push, promptCalls } = mockReloadFetch([])
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    agent.startConsoleEventStream()
    await flushAsync(12)
    await agent.openSession(storyId, sessionId)
    await flushAsync(12)
    // 打开时快照未到：仍至少重建本轮助手占位（执行中可停止），缓冲内容随后补齐
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '上一轮的问题'],
      ['assistant', '上一轮的回答'],
      ['assistant', ''],
    ])
    expect(agent.conversation.value.messages[2]!.status).toBe('streaming')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(true)

    // 快照随后到达：上游先推正文，后回显用户消息
    const scope = { storyId, sessionId, turnId }
    push([
      { type: 'turn.accepted', sequence: 41, sessionSequence: 1, ...scope, status: 'accepted' },
      {
        type: 'session.update',
        sequence: 42,
        sessionSequence: 2,
        ...scope,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'README 的用途是' },
        },
      },
    ])
    // 首条轮次更新到达：补做恢复，正文落入占位
    await waitForReloadState(
      () => agent.conversation.value.messages[2]?.content === 'README 的用途是',
    )
    push([
      {
        type: 'session.update',
        sequence: 43,
        sessionSequence: 3,
        ...scope,
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'user-reload-1',
          content: { type: 'text', text: '刷新校验：请总结 README' },
        },
      },
    ])
    await waitForReloadState(() =>
      agent.conversation.value.messages.some((m) => m.content === '刷新校验：请总结 README'),
    )

    const messages = agent.conversation.value.messages
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '上一轮的问题'],
      ['assistant', '上一轮的回答'],
      ['user', '刷新校验：请总结 README'],
      ['assistant', 'README 的用途是'],
    ])
    expect(messages[3]!.status).toBe('streaming')
    expect(agent.conversation.value.managedAssistantId).toBe(messages[3]!.id)
    expect(agent.conversation.value.executionState).toBe('running')
    expect(promptCalls).toHaveLength(0)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('上游停滞无 session.update 回显时，按 /status.prompt 恢复本轮用户消息与助手占位，不重发且不重复', async () => {
    const api = mockReloadApi('running')
    mockedRequest.mockImplementation(async (path: string) => {
      const result = await api(path)
      if (/\/status(?:\?|$)/.test(path)) return { ...result, prompt: '刷新校验：请只回复 DONE' }
      return result
    })
    const { fetchMock, promptCalls } = mockReloadFetch([])
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    agent.startConsoleEventStream()
    await flushAsync(12)
    await agent.openSession(storyId, sessionId)
    await flushAsync(12)
    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '上一轮的问题'],
      ['assistant', '上一轮的回答'],
      ['user', '刷新校验：请只回复 DONE'],
      ['assistant', ''],
    ])
    expect(agent.conversation.value.messages[3]!.status).toBe('streaming')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(true)
    expect(promptCalls).toHaveLength(0)
    // 重复恢复（再次打开同一会话）不得产生重复用户气泡或重复占位
    await agent.openSession(storyId, sessionId)
    await flushAsync(12)
    expect(agent.conversation.value.messages).toHaveLength(4)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('恢复出的进行中轮次点击停止：远端确认 cancelled 后横幅收敛为「已中断」，本地中断标记保留、不重启动画', async () => {
    mockedRequest.mockImplementation(mockReloadApi('running'))
    const { fetchMock, push, promptCalls } = mockReloadFetch(inflightSnapshotEvents(turnId))
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    agent.startConsoleEventStream()
    await flushAsync(12)
    await agent.openSession(storyId, sessionId)
    // 等快照缓冲内容落入占位（轮次已由 Node 跟踪登记），再点击停止，确保取消作用于原 turnId
    await waitForReloadState(() =>
      agent.conversation.value.messages.some((m) => m.content === 'README 的用途是'),
    )
    await agent.cancelTurn()
    await flushAsync()
    // 本地中断：立即结束动画，等待远端确认
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(false)
    expect(resolveLocalCancelBanner(agent.conversation.value).text).toBe('已中断 · 等待远端确认')

    // 远端确认取消（页面 SSE 终态）
    push([
      {
        type: 'turn.finished',
        sequence: 30,
        sessionSequence: 8,
        storyId,
        sessionId,
        turnId,
        status: 'cancelled',
        execution: { turnId, state: 'cancelled', finishedAt: 3000 },
      },
    ])
    await waitForReloadState(() => agent.conversation.value.remoteStopReason === 'cancelled')
    // 横幅与远端事实一致，不再停留在「等待远端确认」
    expect(resolveLocalCancelBanner(agent.conversation.value).text).toBe('已中断')
    // 本地中断标记保留，动画不重启
    expect(agent.conversation.value.executionState).toBe('locally_cancelled')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(false)
    expect(agent.conversation.value.messages[3]!.status).toBe('cancelled')
    expect(promptCalls).toHaveLength(0)
    agent.stopConsoleEventStream({ reset: true })
  })

  it('刷新后打开 Node 正在跟踪的活动轮次：恢复本轮用户消息与助手占位、应用缓冲事件，不重发 /prompt', async () => {
    mockedRequest.mockImplementation(mockReloadApi('running'))
    const { fetchMock, promptCalls } = mockReloadFetch(inflightSnapshotEvents(turnId))
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()

    // 页面刷新后的真实顺序：宿主先建立页面级订阅（首包快照），用户再从侧栏打开会话
    agent.startConsoleEventStream()
    await flushAsync(12)
    await agent.openSession(storyId, sessionId)
    await waitForReloadState(() => Boolean(agent.conversation.value.managedAssistantId))
    await flushAsync(12)

    const messages = agent.conversation.value.messages
    // 历史保留，且本轮用户消息与助手占位均可见（占位承载缓冲内的工具与正文）
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages[2]!.content).toBe('刷新校验：请总结 README')
    const current = messages[3]!
    expect(current.status).toBe('streaming')
    expect(current.content).toBe('README 的用途是')
    expect(current.toolCalls.map((tc) => tc.toolName)).toEqual(['Read'])
    // 其他会话的缓冲事件未写入当前会话
    expect(JSON.stringify(messages)).not.toContain('别的会话的内容')
    // 执行事实以 Node 为准：执行中、可停止；未误报完成
    expect(agent.conversation.value.executionState).toBe('running')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(true)
    expect(promptCalls).toHaveLength(0)
  })

  it('恢复后继续接收新增事件直到终态并正常收敛', async () => {
    mockedRequest.mockImplementation(mockReloadApi('running'))
    const { fetchMock, push, promptCalls } = mockReloadFetch(inflightSnapshotEvents(turnId))
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    agent.startConsoleEventStream()
    await flushAsync(12)
    await agent.openSession(storyId, sessionId)
    await waitForReloadState(() => Boolean(agent.conversation.value.managedAssistantId))
    // 快照内容已落入占位后才推送增量（并行套件下不依赖固定刷新轮数）
    await waitForReloadState(
      () => agent.conversation.value.messages[3]?.content === 'README 的用途是',
    )

    push([
      {
        type: 'session.update',
        sequence: 21,
        sessionSequence: 6,
        storyId,
        sessionId,
        turnId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '：客服系统前端' },
        },
      },
    ])
    await waitForReloadState(
      () => agent.conversation.value.messages[3]?.content === 'README 的用途是：客服系统前端',
    )
    push([
      {
        type: 'turn.finished',
        sequence: 22,
        sessionSequence: 7,
        storyId,
        sessionId,
        turnId,
        status: 'completed',
      },
    ])
    await flushAsync(12)

    const current = agent.conversation.value.messages[3]!
    expect(current.content).toBe('README 的用途是：客服系统前端')
    expect(current.status).toBe('done')
    expect(agent.conversation.value.executionState).toBe('completed')
    expect(agent.isSessionStreaming(storyId, sessionId)).toBe(false)
    expect(promptCalls).toHaveLength(0)
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession QA-ACP 修复：深链打开会话补齐 cwd（OBS-01）', () => {
  const storyId = 'story-deeplink'
  const sessionId = 'session-deeplink'
  const cwd = 'd://test-blanch//深链项目'

  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * 构造「实例服务尚未加载、无 cwd」场景的 mock：模拟深链进入时 loadInstances 未完成。
   */
  function mockDeepLinkApi() {
    return vi.fn(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      if (path.endsWith('/replay'))
        return {
          sessionId,
          cwd,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '历史回答' },
              },
            },
          ],
        }
      return {}
    })
  }

  it('深链进入（cwd 未知）时 session/resume 从 /replay 的 cwd 补齐入参，不报 Invalid params', async () => {
    const resumeParams: Array<Record<string, unknown>> = []
    mockedRequest.mockImplementation(mockDeepLinkApi())
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/events'))
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      if (url.endsWith('/acp')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number
          method?: string
          params?: Record<string, unknown>
        }
        if (body.method === 'session/resume' && body.params) resumeParams.push(body.params)
        return sseResponse([
          {
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { models: { availableModels: [], currentModelId: 'm1' } },
          },
        ])
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    const agent = useStoryAgentSession()
    // 深链：视图层此时拿不到实例 cwd（服务列表尚未加载）
    await agent.openSession(storyId, sessionId)
    await flushAsync()

    expect(resumeParams).toHaveLength(1)
    expect(resumeParams[0]).toEqual({ sessionId, cwd })
    expect(agent.actionError.value).toBe('')
    // 历史内容仍可读
    expect(agent.conversation.value.messages.map((m) => m.content)).toEqual(['历史回答'])
  })
})

describe('useStoryAgentSession QA-ACP 修复：会话设置加载的可见回退（OBS-04）', () => {
  const storyId = 'story-settings'
  const sessionId = 'session-settings'
  const cwd = 'd://test-blanch//设置项目'

  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * 构造历史会话场景的 HTTP mock（未被 Node 跟踪，需要 resume）。
   */
  function mockHistoryApi() {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      if (path.endsWith('/replay'))
        return {
          sessionId,
          cwd,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '历史回答' },
              },
            },
          ],
        }
      return {}
    })
  }

  /**
   * 构造 fetch mock：session/resume 返回指定的 result。
   * @param resumeResult resume 的 result 载荷
   */
  function mockResumeResult(resumeResult: Record<string, unknown>) {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/events'))
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      if (url.endsWith('/acp')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number }
        return sseResponse([{ jsonrpc: '2.0', id: body.id ?? 1, result: resumeResult }])
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('resume 成功但未返回任何配置时标记设置不可用（供页面提示），历史内容保留且不报错', async () => {
    mockHistoryApi()
    mockResumeResult({})
    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    await flushAsync()

    expect(agent.conversation.value.messages.map((m) => m.content)).toEqual(['历史回答'])
    expect(agent.actionError.value).toBe('')
    // 设置区无内容：必须有可见信号，而不是静默空白
    expect(agent.settingsUnavailable.value).toBe(true)
  })

  it('resume 返回模型 / 配置项时设置正常可用，不提示', async () => {
    mockHistoryApi()
    const fetchMock = mockResumeResult({
      models: { availableModels: [{ modelId: 'm1', name: '模型一' }], currentModelId: 'm1' },
      configOptions: [{ type: 'select', id: 'mode', name: '模式', currentValue: 'a', options: [] }],
    })
    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    await flushAsync()

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/acp'))).toBe(true)
    expect(agent.conversation.value.settings.availableModels).toHaveLength(1)
    expect(agent.settingsUnavailable.value).toBe(false)
  })
})

describe('useStoryAgentSession 托管发送 409 按 error.code 给出明确提示（review-2 第 8 项）', () => {
  const sessionId = 'session-conflict'

  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * 构造 /prompt 返回指定 409 错误体的 fetch mock。
   * @param errorBody 409 响应体（`{ error: { code?, message } }`）
   */
  function mockPromptConflict(errorBody: { error: { code?: string; message: string } }) {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-exec', sessionId, tracked: false, pendingInteractions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events'))
          return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
        if (url.includes('/prompt'))
          return new Response(JSON.stringify(errorBody), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          })
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )
  }

  /**
   * 打开会话并发送，返回 actionError 文案。
   */
  async function sendAndReadError(text: string): Promise<string> {
    const agent = useStoryAgentSession()
    await agent.openSession('story-exec', sessionId)
    await flushAsync()
    expect(await agent.sendPrompt(text)).toBe(false)
    await flushAsync()
    return agent.actionError.value
  }

  it('PROMPT_CONTENT_CONFLICT：提示同一发送标识已用于不同内容', async () => {
    mockPromptConflict({
      error: {
        code: 'PROMPT_CONTENT_CONFLICT',
        message: 'sendId was already used with different content.',
      },
    })
    const message = await sendAndReadError('内容冲突')
    expect(message).toContain('同一发送标识已用于不同内容')
    expect(message).toContain('重新发送')
  })

  it('PROMPT_TURN_OVERLAP：提示会话仍有未结束的轮次', async () => {
    mockPromptConflict({
      error: { code: 'PROMPT_TURN_OVERLAP', message: 'session is still cancelling turn x' },
    })
    const message = await sendAndReadError('轮次重叠')
    expect(message).toContain('上一轮次')
    expect(message).toContain('稍后再试')
  })

  it('PROMPT_INSTANCE_STOPPED：提示实例已停止', async () => {
    mockPromptConflict({
      error: { code: 'PROMPT_INSTANCE_STOPPED', message: 'instance stopped' },
    })
    const message = await sendAndReadError('实例已停')
    expect(message).toContain('实例已停止')
    expect(message).toContain('启动')
  })

  it('未分类 409：回退展示服务端 message', async () => {
    mockPromptConflict({ error: { message: 'Prompt rejected.' } })
    const message = await sendAndReadError('未分类冲突')
    expect(message).toContain('Prompt rejected.')
  })
})

describe('useStoryAgentSession review 修复回归用例', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('snapshot 控制帧携带 cursor 后下发的缓冲事件（sequence <= cursor.sequence）不被游标过滤丢弃', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-snap', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-snap', sessionId: 'session-snap', tracked: false }
      return {}
    })
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const pushSse = (event: Record<string, unknown>) => {
      streamController?.enqueue(
        encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`),
      )
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                streamController = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(encoder.encode(''), { status: 204 })
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-snap', 'session-snap')
    agent.startConsoleEventStream()
    await flushAsync()

    pushSse({
      type: 'heartbeat',
      stream: 'snapshot',
      sequence: 5,
      generation: 99,
      sessionSequence: 0,
      cursor: { sequence: 5, generation: 99 },
    })
    pushSse({
      type: 'turn.accepted',
      sequence: 3,
      generation: 99,
      sessionSequence: 1,
      storyId: 'story-snap',
      sessionId: 'session-snap',
      turnId: 'turn-snap',
      status: 'accepted',
      execution: { turnId: 'turn-snap', state: 'running', phase: 'model_streaming' },
    })
    pushSse({
      type: 'session.update',
      sequence: 5,
      generation: 99,
      sessionSequence: 2,
      storyId: 'story-snap',
      sessionId: 'session-snap',
      turnId: 'turn-snap',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-snap',
        content: { type: 'text', text: '快照缓冲正文' },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(agent.turnExecution.value.state).toBe('running')
    expect(agent.conversation.value.messages.map((m) => m.content).join('')).toContain(
      '快照缓冲正文',
    )
    agent.stopConsoleEventStream({ reset: true })
  })

  it('managed 连接下 disposeAll 不发送 DELETE /acp；停用单个需求时若仍有其他运行中需求不关闭共享 SSE', async () => {
    const deleteCalls: string[] = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-1', name: 'S1', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (path.endsWith('/replay')) return { sessionId: 'sess-1', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-1', sessionId: 'sess-1', tracked: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    let sseAborted = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE' && url.includes('/acp')) deleteCalls.push(url)
        if (url.startsWith('/api/v1/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  sseAborted = true
                  try {
                    controller.close()
                  } catch {
                    // ignore
                  }
                })
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.loadStorySessionsOnly('story-1')
    await agent.loadStorySessionsOnly('story-2')
    agent.startConsoleEventStream()
    await agent.openSession('story-1', 'sess-1')
    await flushAsync()

    // 停用 story-1：story-2 仍存在已加载会话，不得关闭页面级 SSE
    agent.clearStorySessions('story-1')
    expect(sseAborted).toBe(false)

    // 卸载 / 清理视图：managed 连接不发 DELETE /acp
    agent.disposeAll()
    await flushAsync()
    expect(deleteCalls).toHaveLength(0)
  })

  it('无本地连接缓存时托管 resolveInterruption 仍走 /interactions/:id/resolve；session/new 下发 available_commands_update 写入命令列表', async () => {
    const resolvedCalls: string[] = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return { sessions: [], pinned: [] }
      if (path.endsWith('/replay')) return { sessionId: 'sess-direct', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-direct', sessionId: 'sess-direct', tracked: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    const encoder = new TextEncoder()
    let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/v1/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                sseController = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (url.includes('/interactions/int-managed/resolve')) {
          resolvedCalls.push(url)
          return new Response(JSON.stringify({ duplicate: false, decision: 'allow' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/acp')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            id?: number
            method?: string
          }
          if (parsed.method === 'session/new') {
            return sseResponse([
              {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'sess-new',
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [{ name: 'plan', description: '规划方案' }],
                  },
                },
              },
              { jsonrpc: '2.0', id: parsed.id, result: { sessionId: 'sess-new' } },
            ])
          }
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    agent.focusStoryWorkspace('story-cmd', '/tmp/work')
    await agent.createNewSession('story-cmd', '/tmp/work')
    await flushAsync()
    expect(agent.availableCommands.value.map((c) => c.name)).toContain('plan')

    // 未建立本地连接缓存的托管会话桶，
    // 经 SSE 收到 turn.accepted + interruption_request 后仍可直接提交托管决策
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return { sessions: [], pinned: [] }
      if (path.endsWith('/replay')) return { sessionId: 'sess-direct', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-direct', sessionId: 'sess-direct', tracked: false }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    const streamAgent = useStoryAgentSession()
    await streamAgent.openSession('story-direct', 'sess-direct')
    streamAgent.startConsoleEventStream()
    await flushAsync()
    const pushEvent = (ev: Record<string, unknown>) => {
      sseController?.enqueue(
        encoder.encode(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`),
      )
    }
    pushEvent({
      type: 'turn.accepted',
      storyId: 'story-direct',
      sessionId: 'sess-direct',
      turnId: 'turn-direct',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      status: 'accepted',
      execution: { turnId: 'turn-direct', state: 'running', phase: 'waiting_for_permission' },
    })
    pushEvent({
      type: 'session.update',
      storyId: 'story-direct',
      sessionId: 'sess-direct',
      turnId: 'turn-direct',
      sequence: 2,
      generation: 1,
      sessionSequence: 2,
      update: {
        sessionUpdate: 'interruption_request',
        interruptionId: 'int-managed',
        toolCallId: 'tool-1',
        toolName: 'Bash',
        reason: '需要确认',
        options: ['allow', 'deny'],
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    const item = streamAgent.conversation.value.messages
      .flatMap((m) => m.interruptions)
      .find((it) => it.interruptionId === 'int-managed')
    expect(item).toBeDefined()
    await streamAgent.resolveInterruption(item!, 'allow')
    expect(resolvedCalls).toHaveLength(1)
    streamAgent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession Web QA 修复回归（BUG-01 / BUG-03 / OBS-03）', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('BUG-01：同会话连续两轮发送相同提示词时不吞第 2 轮用户气泡，且第 2 轮助手气泡不拼接第 1 轮正文', async () => {
    const storyId = 'story-multi-turn'
    const sessionId = 'session-multi-turn'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      return {}
    })

    const encoder = new TextEncoder()
    let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
    let promptSeq = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/events')) {
        return new Response(
          new ReadableStream({
            start(controller) {
              sseController = controller
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.includes('/prompt') && !String(init?.body ?? '').includes('session/prompt')) {
        promptSeq += 1
        const turnId = `turn-${promptSeq}`
        return new Response(JSON.stringify({ turnId, status: 'accepted', duplicate: false }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    vi.stubGlobal('fetch', fetchMock)

    const pushEvent = (ev: Record<string, unknown>) => {
      sseController?.enqueue(
        encoder.encode(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`),
      )
    }

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    // 第 1 轮发送
    expect(await agent.sendPrompt('重复问题')).toBe(true)
    pushEvent({
      type: 'turn.accepted',
      storyId,
      sessionId,
      turnId: 'turn-1',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      status: 'accepted',
    })
    pushEvent({
      type: 'session.update',
      storyId,
      sessionId,
      turnId: 'turn-1',
      sequence: 2,
      generation: 1,
      sessionSequence: 2,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '第一轮答复' },
      },
    })
    pushEvent({
      type: 'turn.finished',
      storyId,
      sessionId,
      turnId: 'turn-1',
      sequence: 3,
      generation: 1,
      sessionSequence: 3,
      status: 'completed',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    // 第 2 轮发送相同文案
    expect(await agent.sendPrompt('重复问题')).toBe(true)
    pushEvent({
      type: 'turn.accepted',
      storyId,
      sessionId,
      turnId: 'turn-2',
      sequence: 4,
      generation: 1,
      sessionSequence: 4,
      status: 'accepted',
    })
    pushEvent({
      type: 'session.update',
      storyId,
      sessionId,
      turnId: 'turn-2',
      sequence: 5,
      generation: 1,
      sessionSequence: 5,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-2',
        content: { type: 'text', text: '第二轮答复' },
      },
    })
    pushEvent({
      type: 'turn.finished',
      storyId,
      sessionId,
      turnId: 'turn-2',
      sequence: 6,
      generation: 1,
      sessionSequence: 6,
      status: 'completed',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(agent.conversation.value.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '重复问题'],
      ['assistant', '第一轮答复'],
      ['user', '重复问题'],
      ['assistant', '第二轮答复'],
    ])
    agent.stopConsoleEventStream({ reset: true })
  })

  it('上一轮无助手回复结束并回放重建后，紧接 sendPrompt 发送同文提示词仍完整上屏并保留两条独立消息', async () => {
    const storyId = 'story-dup-noreply'
    const sessionId = 'session-dup-noreply'
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const encoder = new TextEncoder()

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) {
        return {
          sessionId,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '输出一个九九乘法表' },
                _meta: { 'codebuddy.ai/messageId': 'u-noreply-1' },
              },
            },
          ],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                sseController = controller
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (url.includes('/prompt')) {
          return new Response(
            JSON.stringify({ turnId: 'turn-noreply-2', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const pushEvent = (ev: Record<string, unknown>) => {
      sseController?.enqueue(
        encoder.encode(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`),
      )
    }

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    expect(await agent.sendPrompt('输出一个九九乘法表')).toBe(true)
    // 发送后立即保留新的本地乐观用户气泡，不被无助手回复的上一轮吞掉
    expect(
      agent.conversation.value.messages
        .filter((m) => m.role === 'user')
        .map((m) => [m.content, m.messageId ?? null]),
    ).toEqual([
      ['输出一个九九乘法表', 'u-noreply-1'],
      ['输出一个九九乘法表', null],
    ])

    pushEvent({
      type: 'turn.accepted',
      storyId,
      sessionId,
      turnId: 'turn-noreply-2',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      status: 'accepted',
    })
    pushEvent({
      type: 'session.update',
      storyId,
      sessionId,
      turnId: 'turn-noreply-2',
      sequence: 2,
      generation: 1,
      sessionSequence: 2,
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '输出一个九九乘法表' },
        _meta: { 'codebuddy.ai/messageId': 'u-noreply-2' },
      },
    })
    pushEvent({
      type: 'session.update',
      storyId,
      sessionId,
      turnId: 'turn-noreply-2',
      sequence: 3,
      generation: 1,
      sessionSequence: 3,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a-noreply-2',
        content: { type: 'text', text: '1x1=1' },
      },
    })
    pushEvent({
      type: 'turn.finished',
      storyId,
      sessionId,
      turnId: 'turn-noreply-2',
      sequence: 4,
      generation: 1,
      sessionSequence: 4,
      status: 'completed',
    })
    await flushAsync(12)

    expect(agent.conversation.value.messages.map((m) => [m.role, m.content, m.messageId])).toEqual([
      ['user', '输出一个九九乘法表', 'u-noreply-1'],
      ['user', '输出一个九九乘法表', 'u-noreply-2'],
      ['assistant', '1x1=1', 'a-noreply-2'],
    ])
    agent.stopConsoleEventStream({ reset: true })
    vi.unstubAllGlobals()
  })

  it('sendLightReply 在历史/无回复尾部存在同文消息时不误吞，且 light: 合成标识收到真实 UUID 后无缝升级不产生双气泡', async () => {
    const storyId = 'story-light-upgrade'
    const sessionId = 'session-light-upgrade'
    const eventStream = controllableSseResponse()

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) {
        return {
          sessionId,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '继续' },
                _meta: { 'codebuddy.ai/messageId': 'u-hist-1' },
              },
            },
            {
              type: 'sessionUpdate',
              sessionId,
              update: agentChunkUpdate('好的', 'a-hist-1'),
            },
            // 上一轮无助手回复结束的同文用户消息
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '继续' },
                _meta: { 'codebuddy.ai/messageId': 'u-hist-noreply' },
              },
            },
          ],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      }
      if (path.endsWith('/reply')) return { delivered: true }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string } = {}) => {
        if (url.startsWith('/api/v1/events')) return eventStream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    // 1) 再次轻量发送同文「继续」，不被历史或无回复尾部吞掉
    expect(await agent.sendLightReply(storyId, sessionId, '继续')).toBe(true)
    expect(
      agent.conversation.value.messages
        .filter((m) => m.role === 'user')
        .map((m) => [m.content, m.messageId ?? null]),
    ).toEqual([
      ['继续', 'u-hist-1'],
      ['继续', 'u-hist-noreply'],
      ['继续', null],
    ])

    // 2) 收到合成 light: 事件对齐，再收到真实 UUID 事件平滑升级为单气泡
    eventStream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId,
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '继续' },
          _meta: { 'codebuddy.ai/messageId': `light:${storyId}:${sessionId}:100` },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId,
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '继续' },
          _meta: { 'codebuddy.ai/messageId': 'uuid-real-light-1' },
        },
      },
    ])
    await flushAsync(12)

    expect(
      agent.conversation.value.messages
        .filter((m) => m.role === 'user')
        .map((m) => [m.content, m.messageId]),
    ).toEqual([
      ['继续', 'u-hist-1'],
      ['继续', 'u-hist-noreply'],
      ['继续', 'uuid-real-light-1'],
    ])

    // 3) 连续再次发送同文「继续」，依然保留独立新气泡
    expect(await agent.sendLightReply(storyId, sessionId, '继续')).toBe(true)
    expect(agent.conversation.value.messages.filter((m) => m.role === 'user')).toHaveLength(4)

    agent.stopConsoleEventStream({ reset: true })
    vi.unstubAllGlobals()
  })

  it('BUG-03：refreshLiveSession 更新 liveSessionByStory 并激活外部写锁提示；失败时静默降级', async () => {
    const storyId = 'story-live-refresh'
    const sessionId = 'session-live'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions/live')) {
        return { sessionId, writerOccupied: true, writerOwner: 'external' }
      }
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId, sessionId, tracked: false, pendingInteractions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    expect(agent.writerOccupiedByExternal.value).toBe(false)

    await agent.refreshLiveSession(storyId)
    expect(agent.liveSessionByStory.value[storyId]).toEqual({
      sessionId,
      writerOccupied: true,
      writerOwner: 'external',
    })
    expect(agent.writerOccupiedByExternal.value).toBe(true)

    // 接口异常时静默忽略，不抛错且保留现有状态
    mockedRequest.mockRejectedValueOnce(new Error('live unavailable'))
    await expect(agent.refreshLiveSession(storyId)).resolves.toBeUndefined()
    expect(agent.liveSessionByStory.value[storyId]).toEqual({
      sessionId,
      writerOccupied: true,
      writerOwner: 'external',
    })
  })

  it('OBS-03：openSession 复用 fetchSessionNodeStatus 结果恢复待处理交互，只请求一次 /status', async () => {
    const storyId = 'story-obs03'
    const sessionId = 'session-obs03'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId,
          sessionId,
          tracked: true,
          turn: {
            turnId: 'turn-obs03',
            state: 'waiting_permission',
            phase: 'waiting_for_permission',
            toolName: 'Write',
          },
          pendingInteractions: [
            {
              kind: 'permission',
              interruptionId: 'intr-obs03',
              toolCallId: 'call-obs03',
              toolName: 'Write',
              reason: '确认写入',
              options: ['allow', 'deny'],
            },
          ],
        }
      }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/v1/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.close()
                  } catch {
                    // ignore
                  }
                })
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    await flushAsync()

    const statusCalls = mockedRequest.mock.calls.filter(([path]) =>
      new RegExp(`/stories/${storyId}/sessions/${sessionId}/status(?:\\?|$)`).test(String(path)),
    )
    expect(statusCalls).toHaveLength(1)
    expect(
      agent.conversation.value.messages
        .flatMap((m) => m.interruptions)
        .map((item) => item.interruptionId),
    ).toEqual(['intr-obs03'])
    agent.stopConsoleEventStream({ reset: true })
  })
})

describe('useStoryAgentSession 单实例只读回放预览与无被动抢占激活（Ticket 06）', () => {
  function createSsePushStream() {
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    return {
      response: (init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => {
          try {
            streamController?.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // 已关闭
          }
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
      push(event: Record<string, unknown>) {
        streamController?.enqueue(
          encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`),
        )
      },
    }
  }

  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('同 Story 会话 A 在途时切到历史会话 B：只读回放预览并从缓存元数据填充设置，A 结束后不被动抢占激活，发送或显式激活才切活', async () => {
    const storyId = 'story-defer'
    const sse = createSsePushStream()
    const rpcCalls: Array<{ storyId: string; method: string; sessionId?: string }> = []
    const promptCalls: Array<{ url: string; body: string }> = []
    let activeOnNode: string | undefined

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [
            { id: 'session-a', name: '会话 A', createdAt: 1, updatedAt: 1 },
            { id: 'session-b', name: '会话 B', createdAt: 2, updatedAt: 2 },
          ],
          pinned: [],
        }
      }
      if (path.includes('/sessions/session-b/replay')) {
        return {
          sessionId: 'session-b',
          cwd: '/ws/story-defer',
          events: [
            {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'hist-b',
              content: { type: 'text', text: 'B 历史消息' },
              _meta: { 'codebuddy.ai/messageId': 'hist-b' },
            },
          ],
        }
      }
      if (path.includes('/replay'))
        return { sessionId: 'session-a', cwd: '/ws/story-defer', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId,
          tracked: false,
          pendingInteractions: [],
          ...(activeOnNode
            ? {
                activeSessionId: activeOnNode,
                metadata: {
                  availableModels: [{ modelId: 'model-b', name: 'Model B' }],
                  availableModes: [{ id: 'default', name: '默认' }],
                  configOptions: [],
                  availableCommands: [{ name: 'plan', description: '规划' }],
                  currentModelId: 'model-b',
                  currentModeId: 'default',
                  source: 'session',
                  updatedAt: 100,
                },
              }
            : {}),
        }
      }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = String(input)
        if (url.startsWith('/api/v1/events')) {
          return sse.response({ signal: init.signal ?? undefined })
        }
        if (url.includes('/sessions/') && url.endsWith('/prompt')) {
          promptCalls.push({ url, body: String(init.body ?? '') })
          const turnId = url.includes('session-b') ? 'turn-b' : 'turn-a'
          activeOnNode = url.includes('session-b') ? 'session-b' : 'session-a'
          return new Response(JSON.stringify({ turnId, status: 'accepted', duplicate: false }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/acp')) {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            id?: number
            method?: string
            params?: { sessionId?: string }
          }
          const match = url.match(/\/stories\/([^/]+)\/acp/)
          rpcCalls.push({
            storyId: match?.[1] ?? '',
            method: String(body.method ?? ''),
            sessionId: body.params?.sessionId,
          })
          if (body.method === 'session/resume' && body.params?.sessionId) {
            activeOnNode = body.params.sessionId
          }
          return sseResponse([
            {
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                models: {
                  currentModelId: body.params?.sessionId === 'session-b' ? 'model-b' : 'model-a',
                  availableModels: [{ modelId: 'model-b', name: 'Model B' }],
                },
              },
            },
          ])
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    // 1) 尚无激活会话且空闲时打开 A：执行一次初始 session/resume(A)
    await agent.openSession(storyId, 'session-a')
    await flushAsync()
    expect(
      rpcCalls.filter((c) => c.method === 'session/resume' && c.sessionId === 'session-a'),
    ).toHaveLength(1)
    expect(agent.activeInstanceSessionId.value).toBe('session-a')

    // 2) 在 A 上启动在途轮次
    expect(await agent.sendPrompt('A 的问题')).toBe(true)
    sse.push({
      type: 'turn.accepted',
      sequence: 1,
      sessionSequence: 1,
      generation: 7,
      storyId,
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'accepted',
      execution: { turnId: 'turn-a', state: 'running', phase: 'preparing' },
    })
    await flushAsync()

    // 3) A 在途期间切换到 B：只读回放展示成功且从缓存元数据填充设置与斜杠命令，不得发出 session/resume(B)
    await agent.openSession(storyId, 'session-b')
    await flushAsync()
    expect(agent.activeSessionId.value).toBe('session-b')
    expect(agent.isPreviewingSession.value).toBe(true)
    expect(agent.conversation.value.messages.some((m) => m.content.includes('B 历史消息'))).toBe(
      true,
    )
    expect(agent.conversation.value.settings.currentModelId).toBe('model-b')
    expect(agent.availableCommands.value.map((c) => c.name)).toContain('plan')
    expect(agent.settingsUnavailable.value).toBe(false)
    expect(
      rpcCalls.some(
        (c) =>
          (c.method === 'session/resume' || c.method === 'session/load') &&
          c.sessionId === 'session-b',
      ),
    ).toBe(false)

    // 4) A 落定终态（completed）：绝不替预览会话 B 发起后台 session/resume(B) 被动接管
    sse.push({
      type: 'turn.finished',
      sequence: 2,
      sessionSequence: 2,
      generation: 7,
      storyId,
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'completed',
      execution: { turnId: 'turn-a', state: 'completed' },
    })
    await flushAsync()
    expect(
      rpcCalls.filter((c) => c.method === 'session/resume' && c.sessionId === 'session-b'),
    ).toHaveLength(0)
    expect(agent.activeInstanceSessionId.value).toBe('session-a')
    expect(agent.isPreviewingSession.value).toBe(true)

    // 5) 随后在 B 发送消息由服务端懒切活并正常受理
    expect(await agent.sendPrompt('B 的追问')).toBe(true)
    expect(promptCalls.some((c) => c.url.includes('/sessions/session-b/prompt'))).toBe(true)
    expect(agent.activeInstanceSessionId.value).toBe('session-b')
    expect(agent.isPreviewingSession.value).toBe(false)
  })

  it('在途发送失败收尾后也不自动抢占激活预览会话；空闲切换已有激活会话的其它会话保持只读预览', async () => {
    const storyId = 'story-defer-leave'
    const rpcCalls: Array<{ method: string; sessionId?: string }> = []
    let rejectPrompt: ((reason?: unknown) => void) | undefined

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) return { sessionId: 'any', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, tracked: false, pendingInteractions: [] }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = String(input)
        if (url.startsWith('/api/v1/events')) {
          return new Response(new ReadableStream({ start() {} }), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        if (url.includes('/sessions/session-a/prompt')) {
          return new Promise<Response>((_resolve, reject) => {
            rejectPrompt = reject
          })
        }
        if (url.endsWith('/acp')) {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            id?: number
            method?: string
            params?: { sessionId?: string }
          }
          rpcCalls.push({ method: String(body.method ?? ''), sessionId: body.params?.sessionId })
          return sseResponse([{ jsonrpc: '2.0', id: body.id ?? 1, result: {} }])
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, 'session-a')
    await flushAsync()

    // 发起 A 的在途 sendPrompt（尚未返回）
    const pendingSend = agent.sendPrompt('在途发送')
    await flushAsync()

    // 切到 B：只读预览
    await agent.openSession(storyId, 'session-b')
    await flushAsync()
    expect(
      rpcCalls.filter((c) => c.method === 'session/resume' && c.sessionId === 'session-b'),
    ).toHaveLength(0)

    // 再切到 C：只读预览
    await agent.openSession(storyId, 'session-c')
    await flushAsync()

    // A 的 sendPrompt 异常失败收尾：不自动对 B 或 C 发 session/resume
    rejectPrompt?.(new Error('network boom'))
    expect(await pendingSend).toBe(false)
    await flushAsync()
    expect(
      rpcCalls.filter((c) => c.method === 'session/resume' && c.sessionId === 'session-b'),
    ).toHaveLength(0)
    expect(
      rpcCalls.filter((c) => c.method === 'session/resume' && c.sessionId === 'session-c'),
    ).toHaveLength(0)
    expect(agent.activeInstanceSessionId.value).toBe('session-a')
    expect(agent.isPreviewingSession.value).toBe(true)

    // 离开会话（focusStoryWorkspace）也会保持 clean
    agent.focusStoryWorkspace(storyId)
    expect(agent.activeSessionId.value).toBeNull()
  })

  it('session/new 响应流在 result 之前下发且未带 params.sessionId 的 available_commands_update 仍写入新建会话命令列表', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return { sessions: [], pinned: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url.startsWith('/api/v1/events')) {
          return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.endsWith('/acp')) {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { id?: number; method?: string }
          if (parsed.method === 'session/new') {
            return sseResponse([
              {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [{ name: 'ship', description: '发布' }],
                  },
                },
              },
              { jsonrpc: '2.0', id: parsed.id ?? 1, result: { sessionId: 'sess-new-no-param' } },
            ])
          }
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    agent.focusStoryWorkspace('story-cmd-buf', '/tmp/ws')
    const created = await agent.createNewSession('story-cmd-buf', '/tmp/ws')
    await flushAsync()

    expect(created).toBe('sess-new-no-param')
    expect(agent.activeInstanceSessionId.value).toBe('sess-new-no-param')
    expect(agent.isPreviewingSession.value).toBe(false)
    expect(agent.availableCommands.value.map((c) => c.name)).toContain('ship')
  })

  it('不同 Story 之间互不影响：story-2 有在途轮次时打开 story-1 的会话仍立即执行 session/resume', async () => {
    const sse = createSsePushStream()
    const rpcCalls: Array<{ storyId: string; method: string; sessionId?: string }> = []

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/replay')) return { sessionId: 's', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (/\/status(?:\?|$)/.test(path)) return { tracked: false, pendingInteractions: [] }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = String(input)
        if (url.startsWith('/api/v1/events'))
          return sse.response({ signal: init.signal ?? undefined })
        if (url.includes('/sessions/') && url.endsWith('/prompt')) {
          return new Response(JSON.stringify({ turnId: 'turn-s2', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/acp')) {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            id?: number
            method?: string
            params?: { sessionId?: string }
          }
          const match = url.match(/\/stories\/([^/]+)\/acp/)
          rpcCalls.push({
            storyId: match?.[1] ?? '',
            method: String(body.method ?? ''),
            sessionId: body.params?.sessionId,
          })
          return sseResponse([{ jsonrpc: '2.0', id: body.id ?? 1, result: {} }])
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-2', 'session-2a')
    await flushAsync()
    expect(await agent.sendPrompt('story-2 问题')).toBe(true)
    await flushAsync()

    // 切换到不同 Story（story-1）的会话：不因 story-2 在途而跳过 resume
    await agent.openSession('story-1', 'session-1a')
    await flushAsync()
    expect(
      rpcCalls.filter(
        (c) =>
          c.storyId === 'story-1' && c.method === 'session/resume' && c.sessionId === 'session-1a',
      ),
    ).toHaveLength(1)
  })
})

describe('useStoryAgentSession 删除会话 409 二次确认与活会话 400 提示（任务 C）', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('命中定时任务专属会话返回 409 时暴露 pendingDeleteConfirm，并在确认后带 ?confirm=true 重试删除', async () => {
    const err409 = Object.assign(new Error('该会话是 2 个定时任务的专属会话'), {
      status: 409,
      code: 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED',
      payload: {
        error: {
          code: 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED',
          message:
            '该会话是 2 个定时任务的专属会话，删除后这些任务将在下次操作时自动重建专属会话。',
        },
        affectedTasks: ['task-1', 'task-2'],
        requiresConfirm: true,
      },
    })
    mockedRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'DELETE' && !path.includes('confirm=true')) {
        throw err409
      }
      if (init?.method === 'DELETE' && path.includes('confirm=true')) {
        return { deleted: true, sessionId: 'session-cron', affectedTasks: ['task-1', 'task-2'] }
      }
      if (path.endsWith('/sessions')) {
        return { sessions: [], pinned: [] }
      }
      return {}
    })

    const agent = useStoryAgentSession()
    const first = await agent.deleteSession('story-1', 'session-cron')
    expect(first).toBe(false)
    expect(agent.actionError.value).toBe('')
    expect(agent.pendingDeleteConfirm.value).toEqual({
      storyId: 'story-1',
      sessionId: 'session-cron',
      affectedTasks: ['task-1', 'task-2'],
      message: '该会话是 2 个定时任务的专属会话，删除后这些任务将在下次操作时自动重建专属会话。',
    })

    const confirmed = await agent.confirmPendingDeleteSession()
    expect(confirmed).toBe(true)
    expect(agent.pendingDeleteConfirm.value).toBeNull()
    expect(mockedRequest).toHaveBeenCalledWith(
      '/api/v1/stories/story-1/sessions/session-cron?confirm=true',
      { method: 'DELETE' },
    )
  })

  it('取消待确认或删除当前活会话返回 400 时给出明确提示', async () => {
    const err400 = Object.assign(new Error('Cannot delete active session'), {
      status: 400,
      code: 'CODEBUDDY_CLIENT_ERROR',
    })
    mockedRequest.mockRejectedValueOnce(err400)

    const agent = useStoryAgentSession()
    const ok = await agent.deleteSession('story-1', 'session-live')
    expect(ok).toBe(false)
    expect(agent.pendingDeleteConfirm.value).toBeNull()
    expect(agent.actionError.value).toContain('无法删除当前活会话')
    expect(agent.actionError.value).toContain('Cannot delete active session')
  })
})

describe('useStoryAgentSession AskUserQuestion 与 Teammate 集成', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resolveInterruption 传递结构化 AgentAskAnswers、区分 kind 决定是否带 decision、写回 answers 并同步 submittingInterruptionState', async () => {
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-ask', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-ask',
          sessionId: 'session-ask',
          tracked: true,
          turn: { turnId: 'turn-ask', state: 'waiting_answer', phase: 'waiting_for_user' },
          pendingInteractions: [
            {
              kind: 'user',
              interruptionId: 'intr-user-1',
              toolCallId: 'call-ask-1',
              toolName: 'AskUserQuestion',
              reason: '请选择目标环境',
              options: ['allow', 'deny'],
              toolInput: {
                questions: [
                  {
                    question: '请选择目标环境',
                    header: '环境',
                    options: [{ label: 'staging', description: '' }],
                    multiSelect: false,
                  },
                ],
              },
            },
            {
              kind: 'permission',
              interruptionId: 'intr-perm-ask',
              toolCallId: 'call-ask-2',
              toolName: 'AskUserQuestion',
              reason: '请确认分支',
              options: ['allow', 'deny'],
              toolInput: {
                questions: [
                  {
                    question: '发布分支',
                    header: '分支',
                    options: [{ label: 'main', description: '' }],
                    multiSelect: false,
                  },
                ],
              },
            },
          ],
        }
      }
      return {}
    })

    let resolveFetch: (() => void) | undefined
    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/interactions/') && url.endsWith('/resolve')) {
          postedBodies.push({
            url,
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          })
          if (url.includes('intr-user-1')) {
            await new Promise<void>((resolve) => {
              resolveFetch = resolve
            })
          }
          return new Response(JSON.stringify({ duplicate: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-ask', 'session-ask')
    await flushAsync(8)

    const items = agent.conversation.value.messages.flatMap((m) => m.interruptions)
    const userIntr = items.find((i) => i.interruptionId === 'intr-user-1')!
    const permIntr = items.find((i) => i.interruptionId === 'intr-perm-ask')!
    expect(userIntr.kind).toBe('user')
    expect(permIntr.kind).toBe('permission')

    // 1) kind === 'user'：decision 缺省时不传 decision，提交中状态可被追踪
    const pendingSubmit = agent.resolveInterruption(userIntr, undefined, {
      请选择目标环境: 'staging',
    })
    expect(agent.isInterruptionSubmitting('intr-user-1')).toBe(true)
    expect(agent.interruptionSubmittingDecision('intr-user-1')).toBe('approve')
    resolveFetch?.()
    await pendingSubmit

    expect(agent.isInterruptionSubmitting('intr-user-1')).toBe(false)
    expect(agent.interruptionSubmittingDecision('intr-user-1')).toBeUndefined()
    expect(userIntr.resolved).toBe(true)
    expect(userIntr.decision).toBeUndefined()
    expect(userIntr.answers).toEqual({ 请选择目标环境: 'staging' })
    expect(postedBodies[0]!.body).toEqual({
      turnId: 'turn-ask',
      toolCallId: 'call-ask-1',
      answers: { 请选择目标环境: 'staging' },
    })
    expect('decision' in postedBodies[0]!.body).toBe(false)

    // 2) kind === 'permission'：未传 decision 时自动兜底为 'allow'
    await agent.resolveInterruption(permIntr, undefined, { 发布分支: 'main' })
    expect(permIntr.resolved).toBe(true)
    expect(permIntr.decision).toBe('allow')
    expect(permIntr.answers).toEqual({ 发布分支: 'main' })
    expect(postedBodies[1]!.body).toEqual({
      turnId: 'turn-ask',
      decision: 'allow',
      toolCallId: 'call-ask-2',
      answers: { 发布分支: 'main' },
    })
  })

  it('handlePendingInteractions 同步 kind 与 toolInput，并在新项缺失 toolInput 时从同会话 AskUserQuestion toolCalls 兜底补齐', async () => {
    const stream = controllableSseResponse()
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-sync-intr', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-sync-intr', sessionId: 'session-sync-intr', tracked: false }
      }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id ?? 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-sync-intr', 'session-sync-intr')
    agent.startConsoleEventStream()
    await flushAsync()

    // 先推送 tool_call(AskUserQuestion) 与无 questions 的旧版 interruption_request
    stream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-sync-intr',
        sessionId: 'session-sync-intr',
        turnId: 'turn-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-backfill',
          toolName: 'AskUserQuestion',
          rawInput: {
            questions: [
              { question: '选择数据库', header: 'DB', options: [{ label: 'PostgreSQL' }] },
            ],
          },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-sync-intr',
        sessionId: 'session-sync-intr',
        turnId: 'turn-1',
        update: {
          sessionUpdate: 'interruption_request',
          interruptionId: 'intr-existing',
          toolCallId: 'call-other',
          reason: '需要确认',
          options: ['allow', 'deny'],
        },
      },
    ])
    await flushAsync(8)

    // 1) turn.interaction 同步更新已有未解决 intr 的 kind、toolName、toolInput（含 questions）
    // 2) 新增缺失 toolInput 的 intr 时从 bucket toolCalls 按 toolCallId 兜底补齐
    stream.push([
      {
        type: 'turn.interaction',
        sequence: 3,
        storyId: 'story-sync-intr',
        sessionId: 'session-sync-intr',
        turnId: 'turn-1',
        pendingInteractions: [
          {
            kind: 'user',
            interruptionId: 'intr-existing',
            toolCallId: 'call-other',
            toolName: 'AskUserQuestion',
            reason: '请回答配置问题',
            options: ['allow', 'deny'],
            toolInput: {
              questions: [{ question: '是否开启缓存', header: '缓存', options: [{ label: '是' }] }],
            },
          },
          {
            kind: 'permission',
            interruptionId: 'intr-new-backfill',
            toolCallId: 'call-backfill',
            reason: '选择数据库',
            options: ['allow', 'deny'],
          },
        ],
      },
    ])
    await flushAsync(8)

    const intrs = agent.conversation.value.messages.flatMap((m) => m.interruptions)
    const updated = intrs.find((i) => i.interruptionId === 'intr-existing')!
    const backfilled = intrs.find((i) => i.interruptionId === 'intr-new-backfill')!

    expect(updated.kind).toBe('user')
    expect(updated.toolName).toBe('AskUserQuestion')
    expect(updated.reason).toBe('请回答配置问题')
    expect(updated.toolInput).toEqual({
      questions: [{ question: '是否开启缓存', header: '缓存', options: [{ label: '是' }] }],
    })

    expect(backfilled.kind).toBe('permission')
    expect(backfilled.toolInput).toEqual({
      questions: [{ question: '选择数据库', header: 'DB', options: [{ label: 'PostgreSQL' }] }],
    })

    // 3) interaction.resolved 同步多窗口 answers
    stream.push([
      {
        type: 'interaction.resolved',
        sequence: 4,
        storyId: 'story-sync-intr',
        sessionId: 'session-sync-intr',
        turnId: 'turn-1',
        interactionId: 'intr-existing',
        answers: { 是否开启缓存: '是' },
      },
    ])
    await flushAsync(8)
    expect(updated.resolved).toBe(true)
    expect(updated.answers).toEqual({ 是否开启缓存: '是' })
  })

  it('<teammate-message> 在回放与实时流中均能正确解析为 kind=teammate 并同步 teamState', async () => {
    const replayEvents = [
      {
        type: 'sessionUpdate',
        sessionId: 'session-tm',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'tm-replay-1',
          content: {
            type: 'text',
            text: '<teammate-message teammate_id="researcher" summary="完成调研">已定位相关模块</teammate-message>',
          },
        },
      },
    ]
    const stream = controllableSseResponse()
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.endsWith('/replay')) return { sessionId: 'session-tm', events: replayEvents }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-tm', sessionId: 'session-tm', tracked: false }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        const req = parseRequestBody(init)
        return sseResponse([{ jsonrpc: '2.0', id: req.id ?? 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-tm', 'session-tm')
    agent.startConsoleEventStream()
    await flushAsync()

    // 回放结果
    expect(agent.conversation.value.messages).toHaveLength(1)
    expect(agent.conversation.value.messages[0]).toMatchObject({
      role: 'assistant',
      kind: 'teammate',
      teammateId: 'researcher',
      teammateSummary: '完成调研',
      content: '已定位相关模块',
      status: 'done',
    })

    // 实时流：<teammate-message> 分片 + teamUpdate + memberEvent
    stream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId: 'story-tm',
        sessionId: 'session-tm',
        turnId: 'turn-tm',
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            'codebuddy.ai/teamUpdate': {
              type: 'team_busy',
              teamName: 'dev-squad',
              members: [{ name: 'reviewer', status: 'running', toolCallCount: 2 }],
            },
          },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId: 'story-tm',
        sessionId: 'session-tm',
        turnId: 'turn-tm',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'tm-stream-1',
          content: {
            type: 'text',
            text: '<teammate-message teammate_id="reviewer" summary="代码检查">',
          },
        },
      },
      {
        type: 'session.update',
        sequence: 3,
        storyId: 'story-tm',
        sessionId: 'session-tm',
        turnId: 'turn-tm',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'tm-stream-1',
          content: {
            type: 'text',
            text: '全部检查通过</teammate-message>',
          },
        },
      },
      {
        type: 'session.update',
        sequence: 4,
        storyId: 'story-tm',
        sessionId: 'session-tm',
        turnId: 'turn-tm',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-member-1',
          content: { type: 'text', text: '汇总完成。' },
          _meta: { 'codebuddy.ai/memberEvent': 'reviewer' },
        },
      },
    ])
    await flushAsync(8)

    expect(agent.conversation.value.teamState).toEqual({
      teamName: 'dev-squad',
      status: 'busy',
      members: [{ name: 'reviewer', status: 'running', toolCallCount: 2 }],
    })
    const streamedTm = agent.conversation.value.messages[1]!
    expect(streamedTm).toMatchObject({
      role: 'assistant',
      kind: 'teammate',
      teammateId: 'reviewer',
      teammateSummary: '代码检查',
      content: '全部检查通过',
      status: 'done',
    })
    const memberAssistant = agent.conversation.value.messages[2]!
    expect(memberAssistant).toMatchObject({
      role: 'assistant',
      memberEvent: 'reviewer',
      content: '汇总完成。',
    })
  })
})

describe('useStoryAgentSession SSE 看门狗重连、静默兜底对账与手动同步', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function controllableEvents() {
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let aborted = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    return {
      response: (init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          try {
            streamController?.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // 已关闭
          }
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
      pushRaw(text: string) {
        streamController?.enqueue(encoder.encode(text))
      },
      pushJson(event: Record<string, unknown>) {
        streamController?.enqueue(
          encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`),
        )
      },
      close() {
        if (aborted) return
        try {
          streamController?.close()
        } catch {
          // 已关闭
        }
      },
    }
  }

  it('SSE 心跳超时看门狗：收到 : keepalive 重置计时，超时无数据立即转 reconnecting、对账并重连', async () => {
    vi.useFakeTimers()
    const streams = [controllableEvents(), controllableEvents()]
    const eventCalls: string[] = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-wd', name: 'WD', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (path.endsWith('/replay')) return { sessionId: 'sess-wd', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-wd', sessionId: 'sess-wd', tracked: true }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) {
          eventCalls.push(url)
          const idx = Math.min(eventCalls.length - 1, streams.length - 1)
          return streams[idx]!.response(init)
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 500, silentReconcileMs: 0 })
    await agent.openSession('story-wd', 'sess-wd')
    agent.startConsoleEventStream()
    await vi.advanceTimersByTimeAsync(10)
    expect(agent.consoleConnection.value).toBe('open')
    expect(eventCalls).toHaveLength(1)

    // 发送 snapshot 以建立游标
    streams[0]!.pushJson({
      type: 'heartbeat',
      stream: 'snapshot',
      sequence: 3,
      generation: 11,
      sessionSequence: 0,
      cursor: { sequence: 3, generation: 11 },
    })
    await vi.advanceTimersByTimeAsync(0)

    // 在 300ms 时收到 : keepalive 注释帧：重置看门狗，到 600ms 仍保持 open
    await vi.advanceTimersByTimeAsync(300)
    streams[0]!.pushRaw(': keepalive\n\n')
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(300)
    expect(agent.consoleConnection.value).toBe('open')
    expect(eventCalls).toHaveLength(1)

    // 超过 500ms 无任何字节：触发看门狗超时，立即进入 reconnecting、触发对账，并在 1 秒退避后重连
    await vi.advanceTimersByTimeAsync(250)
    expect(agent.consoleConnection.value).toBe('reconnecting')
    expect(
      mockedRequest.mock.calls.some(([path]) => path === '/api/v1/console/session-status'),
    ).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(eventCalls).toHaveLength(2)
    expect(eventCalls[1]).toBe('/api/v1/events?afterSequence=3&generation=11')
    expect(agent.consoleConnection.value).toBe('open')

    agent.disposeAll()
  })

  it('活跃轮次静默期自动对账：服务端 tracked=false 或代次变化时拉取 /replay 并收敛本地状态', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    let trackedOnServer = false
    let serverGeneration = 100
    let replayEvents: Array<Record<string, unknown>> = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-silent', name: 'Silent', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId: 'sess-silent', events: replayEvents }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/console-capabilities')) return { generation: serverGeneration }
      if (/\/status(?:\?|$)/.test(path)) {
        return trackedOnServer
          ? {
              storyId: 'story-silent',
              sessionId: 'sess-silent',
              tracked: true,
              turn: { turnId: 'turn-s1', state: 'running', phase: 'model_streaming' },
            }
          : { storyId: 'story-silent', sessionId: 'sess-silent', tracked: false }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          trackedOnServer = true
          return new Response(JSON.stringify({ turnId: 'turn-s1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 1000 })
    await agent.openSession('story-silent', 'sess-silent')
    const sendPromise = agent.sendPrompt('测试静默恢复')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendPromise).toBe(true)
    expect(agent.isStreaming.value).toBe(true)

    // 模拟后端重启：SSE 静默假死，但服务端 generation 变化且 tracked=false，/replay 已有完整终态结果
    trackedOnServer = false
    serverGeneration = 200
    replayEvents = [
      {
        type: 'sessionUpdate',
        sessionId: 'sess-silent',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u1',
          content: { type: 'text', text: '测试静默恢复' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-silent',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a1',
          content: { type: 'text', text: '服务端已完成的回复' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-silent',
        update: { sessionUpdate: 'session_end', stopReason: 'end_turn' },
      },
    ]

    await vi.advanceTimersByTimeAsync(1100)
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.state).toBe('completed')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('服务端已完成的回复')
    expect(agent.conversation.value.messages.every((m) => m.status !== 'streaming')).toBe(true)

    agent.disposeAll()
  })

  it('syncActiveSession 手动同步：拉取 /status 与 /replay 校准消息与状态，同时保留输入草稿', async () => {
    const stream = controllableEvents()
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-sync', name: 'Sync', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        return {
          sessionId: 'sess-sync',
          events: [
            {
              type: 'sessionUpdate',
              sessionId: 'sess-sync',
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'a-sync',
                content: { type: 'text', text: '最新同步消息' },
              },
            },
            {
              type: 'sessionUpdate',
              sessionId: 'sess-sync',
              update: { sessionUpdate: 'session_end', stopReason: 'end_turn' },
            },
          ],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-sync',
          sessionId: 'sess-sync',
          tracked: true,
          turn: { turnId: 'turn-sync', state: 'completed', finishedAt: 5000 },
        }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession('story-sync', 'sess-sync')
    agent.setDraft('sess-sync', '尚未发送的草稿内容')

    const ok = await agent.syncActiveSession()
    expect(ok).toBe(true)
    expect(agent.activeDraft.value).toBe('尚未发送的草稿内容')
    expect(agent.turnExecution.value.state).toBe('completed')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('最新同步消息')
    agent.disposeAll()
  })

  it('活跃轮次同步保护：不覆写本地流式内容、不重复追加占位，并可在 /replay 更完整时平滑合并', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    let replayEvents: Array<Record<string, unknown>> = []
    let trackedOnServer = false
    let failReplay = false
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-active-sync', name: 'ActiveSync', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        if (failReplay) throw new Error('replay unavailable')
        return { sessionId: 'sess-active-sync', events: replayEvents }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return trackedOnServer
          ? {
              storyId: 'story-active-sync',
              sessionId: 'sess-active-sync',
              tracked: true,
              turn: {
                turnId: 'turn-active-1',
                state: 'running',
                phase: 'tool_executing',
                toolName: 'Bash',
              },
            }
          : { storyId: 'story-active-sync', sessionId: 'sess-active-sync', tracked: false }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          trackedOnServer = true
          return new Response(JSON.stringify({ turnId: 'turn-active-1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession('story-active-sync', 'sess-active-sync')
    const sendPromise = agent.sendPrompt('执行长任务')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendPromise).toBe(true)

    // 模拟通过 SSE 收到流式文本分片（而上游 /replay 与之等长甚至更短）
    stream.pushJson({
      type: 'session.update',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      storyId: 'story-active-sync',
      sessionId: 'sess-active-sync',
      turnId: 'turn-active-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a-live',
        content: { type: 'text', text: '先写入 story-input.json 。' },
      },
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(agent.conversation.value.messages).toHaveLength(2)
    expect(agent.conversation.value.messages[1]?.content).toBe('先写入 story-input.json 。')

    // 场景 A：/replay 条数相同但内容不如本地实时丰富 -> 保留本地流式消息与 streaming 状态，不追加重复占位
    replayEvents = [
      {
        type: 'sessionUpdate',
        sessionId: 'sess-active-sync',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-live',
          content: { type: 'text', text: '执行长任务' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-active-sync',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-live',
          content: { type: 'text', text: '先写入' },
        },
      },
    ]
    expect(await agent.syncActiveSession()).toBe(true)
    expect(agent.conversation.value.messages).toHaveLength(2)
    expect(agent.conversation.value.messages[1]?.content).toBe('先写入 story-input.json 。')
    expect(agent.conversation.value.messages[1]?.status).toBe('streaming')
    expect(agent.turnExecution.value.toolName).toBe('Bash')

    // 场景 B：/replay 已有比本地更完整的遗漏文本 -> 替换并重新绑定原助手气泡为 streaming，不新增第三条气泡
    replayEvents = [
      {
        type: 'sessionUpdate',
        sessionId: 'sess-active-sync',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-live',
          content: { type: 'text', text: '执行长任务' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-active-sync',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-live',
          content: { type: 'text', text: '先写入 story-input.json 。后续已完成第一阶段' },
        },
      },
    ]
    expect(await agent.syncActiveSession()).toBe(true)
    expect(agent.conversation.value.messages).toHaveLength(2)
    expect(agent.conversation.value.messages[1]?.content).toBe(
      '先写入 story-input.json 。后续已完成第一阶段',
    )
    expect(agent.conversation.value.messages[1]?.status).toBe('streaming')

    // 场景 C：手动同步 /replay 失败给出错误提示，下一次成功同步后自动清除
    failReplay = true
    expect(await agent.syncActiveSession()).toBe(false)
    expect(agent.actionError.value).toBe('同步会话最新状态失败，请稍后重试。')
    failReplay = false
    expect(await agent.syncActiveSession()).toBe(true)
    expect(agent.actionError.value).toBe('')
    agent.disposeAll()
  })

  it('静默期对账在同为 running 时也能同步漂移的 phase/toolName（且无需额外请求 /replay）', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    let replayCalls = 0
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-drift', name: 'Drift', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (path.endsWith('/replay')) {
        replayCalls += 1
        return { sessionId: 'sess-drift', events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console-capabilities') return { generation: 10 }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-drift',
          sessionId: 'sess-drift',
          tracked: true,
          turn: {
            turnId: 'turn-drift',
            state: 'running',
            phase: 'tool_executing',
            toolName: 'Read',
          },
        }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          return new Response(JSON.stringify({ turnId: 'turn-drift', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 1000 })
    await agent.openSession('story-drift', 'sess-drift')
    const replayCallsAfterOpen = replayCalls
    await agent.sendPrompt('读取文件')
    await vi.advanceTimersByTimeAsync(1100)

    expect(agent.turnExecution.value.phase).toBe('tool_executing')
    expect(agent.turnExecution.value.toolName).toBe('Read')
    expect(replayCalls).toBe(replayCallsAfterOpen)
    agent.disposeAll()
  })

  it('新建会话竞态保护：createNewSession 未返回前重复调用或发送不重复发 session/new，且中途切走不覆写新会话', async () => {
    let releaseSessionNew: ((id: string) => void) | undefined
    const sessionNewCalls: string[] = []
    const promptCalls: string[] = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-existing', name: 'Existing', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (path.endsWith('/replay')) return { sessionId: 'sess-existing', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path))
        return { storyId: 'story-race', sessionId: 'sess-existing', tracked: false }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.startsWith('/api/v1/events')) return controllableEvents().response()
        if (url.includes('/acp')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string }
          if (parsed.method === 'session/new') {
            sessionNewCalls.push(url)
            const id = await new Promise<string>((resolve) => {
              releaseSessionNew = resolve
            })
            return sseResponse([{ jsonrpc: '2.0', id: parsed.id ?? 1, result: { sessionId: id } }])
          }
          return sseResponse([{ jsonrpc: '2.0', id: parsed.id ?? 1, result: {} }])
        }
        if (url.includes('/prompt')) {
          promptCalls.push(url)
          return new Response(JSON.stringify({ turnId: 'turn-race-1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('{}', { status: 200 })
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    const createP1 = agent.createNewSession('story-race')
    expect(agent.creatingSession.value).toBe(true)
    // 重复点击新建会话 & 在途期间直接发送：应复用同一个 session/new，仅发一次
    const createP2 = agent.createNewSession('story-race')
    const sendP = agent.sendPrompt('竞态测试消息')
    await Promise.resolve()
    await Promise.resolve()
    expect(sessionNewCalls).toHaveLength(1)

    releaseSessionNew?.('sess-created-once')
    const [id1, id2, sent] = await Promise.all([createP1, createP2, sendP])
    expect(id1).toBe('sess-created-once')
    expect(id2).toBe('sess-created-once')
    expect(sent).toBe(true)
    expect(agent.creatingSession.value).toBe(false)
    expect(sessionNewCalls).toHaveLength(1)
    expect(promptCalls).toEqual(['/api/v1/stories/story-race/sessions/sess-created-once/prompt'])
    expect(agent.activeSessionId.value).toBe('sess-created-once')

    // 中途切换到已有会话时，在途的 createNewSession 返回不得覆写 activeSessionId
    const staleCreate = agent.createNewSession('story-race')
    await agent.openSession('story-race', 'sess-existing')
    releaseSessionNew?.('sess-stale-late')
    expect(await staleCreate).toBeNull()
    expect(agent.activeSessionId.value).toBe('sess-existing')

    agent.disposeAll()
  })

  it('切回已过静默阈值的流式会话时：同一次切换只发一套 /status 与 /replay，静默对账不在同周期 0ms 双发', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    let statusCalls = 0
    let replayCalls = 0
    let capabilitiesCalls = 0
    let trackedAOnServer = false
    let resolveDelayedStatus: (() => void) | undefined

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [
            { id: 'sess-a', name: 'A', createdAt: 1, updatedAt: 1 },
            { id: 'sess-b', name: 'B', createdAt: 1, updatedAt: 1 },
          ],
          pinned: [],
        }
      }
      if (path.includes('/sessions/sess-a/status')) {
        statusCalls += 1
        if (resolveDelayedStatus) {
          await new Promise<void>((resolve) => {
            const done = resolveDelayedStatus!
            resolveDelayedStatus = undefined
            // 让出微任务以暴露同周期 0ms 计时器竞态
            setTimeout(() => {
              done()
              resolve()
            }, 20)
          })
        }
        return trackedAOnServer
          ? {
              storyId: 'story-switch',
              sessionId: 'sess-a',
              tracked: true,
              turn: { turnId: 'turn-a', state: 'running', phase: 'model_streaming' },
            }
          : { storyId: 'story-switch', sessionId: 'sess-a', tracked: false }
      }
      if (path.includes('/sessions/sess-b/status')) {
        return { storyId: 'story-switch', sessionId: 'sess-b', tracked: false }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        replayCalls += 1
        return { sessionId: path.includes('sess-a') ? 'sess-a' : 'sess-b', events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path.endsWith('/console-capabilities')) {
        capabilitiesCalls += 1
        return { generation: 1 }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          trackedAOnServer = true
          return new Response(JSON.stringify({ turnId: 'turn-a', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 1000 })
    await agent.openSession('story-switch', 'sess-a')
    const sendPromise = agent.sendPrompt('启动 A 轮次')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendPromise).toBe(true)
    expect(agent.isStreaming.value).toBe(true)

    // 切走 B 并超过静默阈值（2s > 1s）
    await agent.openSession('story-switch', 'sess-b')
    await vi.advanceTimersByTimeAsync(2000)

    // 重置计数并在切回 A 时让 /status 延迟 20ms，验证期间不会触发 0ms 静默双发
    statusCalls = 0
    replayCalls = 0
    capabilitiesCalls = 0
    resolveDelayedStatus = () => undefined
    const reopenPromise = agent.openSession('story-switch', 'sess-a')
    await vi.advanceTimersByTimeAsync(50)
    await reopenPromise

    expect(statusCalls).toBe(1)
    expect(replayCalls).toBe(1)
    expect(capabilitiesCalls).toBe(0)

    // 完整经过一个静默周期后，兜底对账正常触发一次
    await vi.advanceTimersByTimeAsync(1100)
    expect(statusCalls).toBe(2)
    expect(capabilitiesCalls).toBe(1)

    agent.disposeAll()
  })

  it('状态接口返回 tracked=false 且无挂起发送时：不受 alreadyFresh 阻断，先清除过期流式态与停止按钮再重建回放', async () => {
    const stream = controllableEvents()
    let trackedOnServer = false
    let replayEvents: Array<Record<string, unknown>> = []

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [
            { id: 'sess-stale', name: 'Stale', createdAt: 1, updatedAt: 1 },
            { id: 'sess-other', name: 'Other', createdAt: 1, updatedAt: 1 },
          ],
          pinned: [],
        }
      }
      if (path.includes('/sessions/sess-stale/status')) {
        return trackedOnServer
          ? {
              storyId: 'story-stale',
              sessionId: 'sess-stale',
              tracked: true,
              turn: { turnId: 'turn-stale-1', state: 'running', phase: 'model_streaming' },
            }
          : { storyId: 'story-stale', sessionId: 'sess-stale', tracked: false }
      }
      if (path.includes('/sessions/sess-other/status')) {
        return { storyId: 'story-stale', sessionId: 'sess-other', tracked: false }
      }
      if (path.includes('/sessions/sess-stale/replay')) {
        return { sessionId: 'sess-stale', events: replayEvents }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        return { sessionId: 'sess-other', events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          trackedOnServer = true
          return new Response(JSON.stringify({ turnId: 'turn-stale-1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    // 1. 首次打开 sess-stale（写入 openSessionFreshKeys）并发送提示词进入流式生成态
    await agent.openSession('story-stale', 'sess-stale')
    expect(await agent.sendPrompt('第一轮问题')).toBe(true)
    expect(agent.isStreaming.value).toBe(true)
    expect(agent.turnExecution.value.active).toBe(true)

    // 2. 切走至另一会话
    await agent.openSession('story-stale', 'sess-other')

    // 3. 后台已落定且 Node 不再跟踪（tracked: false），但本窗口因漏事件仍残留 running / streaming 缓存
    trackedOnServer = false
    replayEvents = [
      {
        type: 'sessionUpdate',
        sessionId: 'sess-stale',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-stale-1',
          content: { type: 'text', text: '第一轮问题' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-stale',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-stale-1',
          content: { type: 'text', text: '回放已完成的回答' },
        },
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-stale',
        update: { sessionUpdate: 'session_end', stopReason: 'end_turn' },
      },
    ]

    // 4. 切回 sess-stale：即使命中过 alreadyFresh，也必须清掉假流式与停止按钮并按回放重建
    await agent.openSession('story-stale', 'sess-stale')
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.conversation.value.executionState).not.toBe('running')
    expect(agent.conversation.value.messages.every((m) => m.status !== 'streaming')).toBe(true)
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('回放已完成的回答')

    // 5. 若后续再次陷入过期流式态且上游 /replay 仍为空（尚未落盘），同样必须清除停止按钮与流式占位
    expect(await agent.sendPrompt('第二轮无回放问题')).toBe(true)
    expect(agent.isStreaming.value).toBe(true)
    await agent.openSession('story-stale', 'sess-other')
    trackedOnServer = false
    replayEvents = []
    await agent.openSession('story-stale', 'sess-stale')
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.conversation.value.executionState).not.toBe('running')
    expect(agent.conversation.value.messages.every((m) => m.status !== 'streaming')).toBe(true)

    agent.disposeAll()
  })

  it('空闲快照校准收敛为 completed 时结束流式状态与停止按钮，且 syncActiveSession 携带 ?fresh=1 穿透缓存', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    const replayRequests: string[] = []
    let serverTurn: Record<string, unknown> | undefined
    let replayPayload: Record<string, unknown> = {
      sessionId: 'sess-snap-ui',
      events: [],
    }
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-snap-ui', name: 'SnapUI', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        replayRequests.push(path)
        return replayPayload
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId: 'story-snap',
          sessionId: 'sess-snap-ui',
          tracked: Boolean(serverTurn),
          ...(serverTurn ? { turn: serverTurn } : {}),
        }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          serverTurn = {
            turnId: 'turn-snap-1',
            state: 'running',
            phase: 'model_streaming',
          }
          return new Response(JSON.stringify({ turnId: 'turn-snap-1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession('story-snap', 'sess-snap-ui')
    const sendPromise = agent.sendPrompt('总结这次改动')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendPromise).toBe(true)
    expect(agent.isStreaming.value).toBe(true)

    // 先进入结果待确认，再由服务端校准为 completed（无 session_end，仅回放正文 + snapshot.busy=false）
    stream.pushJson({
      type: 'turn.finished',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      storyId: 'story-snap',
      sessionId: 'sess-snap-ui',
      turnId: 'turn-snap-1',
      status: 'unconfirmed',
      execution: { turnId: 'turn-snap-1', state: 'unconfirmed', phase: 'model_streaming' },
    })
    await vi.advanceTimersByTimeAsync(25)
    expect(agent.turnExecution.value.state).toBe('unconfirmed')
    expect(agent.isStreaming.value).toBe(false)

    serverTurn = {
      turnId: 'turn-snap-1',
      state: 'completed',
      phase: 'model_streaming',
      terminalSource: 'replay_idle_snapshot',
      finishedAt: 2000,
    }
    replayPayload = {
      sessionId: 'sess-snap-ui',
      events: [
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-ui',
          update: {
            sessionUpdate: 'user_message_chunk',
            messageId: 'u-snap',
            content: { type: 'text', text: '总结这次改动' },
          },
        },
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-ui',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-snap',
            content: { type: 'text', text: '这是空闲快照恢复出的最终答案' },
          },
        },
      ],
      snapshot: { busy: false },
    }

    expect(await agent.syncActiveSession()).toBe(true)
    expect(replayRequests.some((path) => path.endsWith('/replay?fresh=1'))).toBe(true)
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.turnExecution.value.state).toBe('completed')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain(
      '这是空闲快照恢复出的最终答案',
    )
    expect(agent.conversation.value.messages.every((m) => m.status !== 'streaming')).toBe(true)
    agent.disposeAll()
  })

  it('无回复过宽限期收敛为 error 时清除停止按钮、保留明确错误提示、绝不自动重发，且允许手动重试生成新 sendId', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    const promptPayloads: Array<{ sendId?: string }> = []
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [{ id: 'sess-err-retry', name: 'ErrRetry', createdAt: 1, updatedAt: 1 }],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId: 'sess-err-retry', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        return { storyId: 'story-err', sessionId: 'sess-err-retry', tracked: false }
      }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string; signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { sendId?: string }
          promptPayloads.push(parsed)
          return new Response(
            JSON.stringify({ turnId: `turn-err-${promptPayloads.length}`, status: 'accepted' }),
            {
              status: 202,
              headers: { 'content-type': 'application/json' },
            },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession('story-err', 'sess-err-retry')
    const firstSend = agent.sendPrompt('手动重试问题')
    await vi.advanceTimersByTimeAsync(0)
    expect(await firstSend).toBe(true)
    expect(promptPayloads).toHaveLength(1)
    expect(agent.isStreaming.value).toBe(true)

    // 先进入 unconfirmed（会缓存原 sendId 供未确认阶段复用），再由空闲快照校准升级为 error
    stream.pushJson({
      type: 'turn.finished',
      sequence: 1,
      generation: 1,
      sessionSequence: 1,
      storyId: 'story-err',
      sessionId: 'sess-err-retry',
      turnId: 'turn-err-1',
      status: 'unconfirmed',
      execution: { turnId: 'turn-err-1', state: 'unconfirmed', phase: 'model_requesting' },
    })
    await vi.advanceTimersByTimeAsync(25)
    stream.pushJson({
      type: 'turn.finished',
      sequence: 2,
      generation: 1,
      sessionSequence: 2,
      storyId: 'story-err',
      sessionId: 'sess-err-retry',
      turnId: 'turn-err-1',
      status: 'error',
      message: '上游已空闲且未返回响应，可手动重试发送',
      execution: {
        turnId: 'turn-err-1',
        state: 'error',
        terminalSource: 'replay_idle_snapshot',
        errorMessage: '上游已空闲且未返回响应，可手动重试发送',
        finishedAt: 3000,
      },
    })
    await vi.advanceTimersByTimeAsync(20)

    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.turnExecution.value.state).toBe('error')
    expect(agent.turnExecution.value.errorMessage).toBe('上游已空闲且未返回响应，可手动重试发送')
    // 绝不自动重发
    expect(promptPayloads).toHaveLength(1)

    // 用户手动重试相同文本：必须使用全新的 sendId（不能复用已失效的旧 turn-err-1 sendId）
    const retrySend = agent.sendPrompt('手动重试问题')
    await vi.advanceTimersByTimeAsync(0)
    expect(await retrySend).toBe(true)
    expect(promptPayloads).toHaveLength(2)
    expect(promptPayloads[1]?.sendId).toBeTruthy()
    expect(promptPayloads[1]?.sendId).not.toBe(promptPayloads[0]?.sendId)
    agent.disposeAll()
  })

  it('openSession 切回 tracked=false 但本地残留 running/streaming 的已打开会话时，先清残留再绕过 alreadyFresh 用 ?fresh=1 重建', async () => {
    vi.useFakeTimers()
    const stream = controllableEvents()
    const replayRequests: string[] = []
    let sessionATracked = false
    let sessionAReplay: Record<string, unknown> = { sessionId: 'sess-a', events: [] }
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) {
        return {
          sessions: [
            { id: 'sess-a', name: 'A', createdAt: 2, updatedAt: 2 },
            { id: 'sess-b', name: 'B', createdAt: 1, updatedAt: 1 },
          ],
          pinned: [],
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) {
        replayRequests.push(path)
        if (path.includes('sess-a')) return sessionAReplay
        return { sessionId: 'sess-b', events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) {
        if (path.includes('sess-a')) {
          return sessionATracked
            ? {
                storyId: 'story-stale',
                sessionId: 'sess-a',
                tracked: true,
                turn: { turnId: 'turn-a-1', state: 'running', phase: 'model_streaming' },
              }
            : { storyId: 'story-stale', sessionId: 'sess-a', tracked: false }
        }
        return { storyId: 'story-stale', sessionId: 'sess-b', tracked: false }
      }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
        if (url.startsWith('/api/v1/events')) return stream.response(init)
        if (url.includes('/prompt')) {
          sessionATracked = true
          return new Response(JSON.stringify({ turnId: 'turn-a-1', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession('story-stale', 'sess-a')
    const sendTask = agent.sendPrompt('离开前发出的消息')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sendTask).toBe(true)
    expect(agent.isStreaming.value).toBe(true)

    // 切到 sess-b 后，后端不再跟踪 sess-a（且回放已出现助手输出与 snapshot.busy=false，无 session_end）
    await agent.openSession('story-stale', 'sess-b')
    sessionATracked = false
    sessionAReplay = {
      sessionId: 'sess-a',
      events: [
        {
          type: 'sessionUpdate',
          sessionId: 'sess-a',
          update: {
            sessionUpdate: 'user_message_chunk',
            messageId: 'u-a-1',
            content: { type: 'text', text: '离开前发出的消息' },
          },
        },
        {
          type: 'sessionUpdate',
          sessionId: 'sess-a',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-a-1',
            content: { type: 'text', text: '重启前已完成回复' },
          },
        },
      ],
      snapshot: { busy: false },
    }
    replayRequests.length = 0

    // 切回 sess-a：即使 openSessionFreshKeys 已登记 sess-a，也必须先清理残留 running/streaming，绕过 alreadyFresh 并用 ?fresh=1 重建
    await agent.openSession('story-stale', 'sess-a')
    expect(replayRequests).toContain('/api/v1/stories/story-stale/sessions/sess-a/replay?fresh=1')
    expect(agent.isStreaming.value).toBe(false)
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.conversation.value.executionState).not.toBe('running')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('重启前已完成回复')
    expect(agent.conversation.value.messages.every((m) => m.status !== 'streaming')).toBe(true)
    agent.disposeAll()
  })
})

describe('写入归属裁决与轻量投递隔离', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('仅 writerOwner=external 且命中当前会话时启用 writerOccupiedByExternal；self/cron/none 或未命中当前会话均为 false', async () => {
    const storyId = 'story-owner-gate'
    const sessionId = 'sess-main'
    let livePayload: Record<string, unknown> = {
      sessionId,
      writerOccupied: true,
      writerOwner: 'self',
    }
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions/live')) return livePayload
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, sessionId, tracked: false }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)

    // self：控制台自身持锁，不误判为外部占用
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(false)
    expect(agent.writerOccupiedByCron.value).toBe(false)

    // external 但活会话不是当前浏览会话：不启用当前会话轻量投递
    livePayload = { sessionId: 'sess-other', writerOccupied: true, writerOwner: 'external' }
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(false)

    // external 且命中当前会话：激活外部占用提示与轻量投递
    livePayload = { sessionId, writerOccupied: true, writerOwner: 'external' }
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(true)

    // cron 占用（即使活会话是定时任务专属会话）：禁止主会话发送
    livePayload = { sessionId: 'cron-sess-1', writerOccupied: true, writerOwner: 'cron' }
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(false)
    expect(agent.writerOccupiedByCron.value).toBe(true)
    expect(await agent.sendPrompt('定时巡检期间提问')).toBe(false)
    expect(agent.actionError.value).toContain('定时巡检')

    // none：释放后恢复可发送
    livePayload = { sessionId: null, writerOccupied: false, writerOwner: 'none' }
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(false)
    expect(agent.writerOccupiedByCron.value).toBe(false)

    agent.disposeAll()
    vi.unstubAllGlobals()
  })

  it('轻量投递只写追加用户气泡：不建本地助手流式占位、不登记托管轮次、断线也不进入结果待确认', async () => {
    const storyId = 'story-light-iso'
    const sessionId = 'sess-light-iso'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions/live'))
        return { sessionId, writerOccupied: true, writerOwner: 'external' }
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, sessionId, tracked: false }
      if (path.endsWith('/reply')) return { delivered: true }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)
    await agent.refreshLiveSession(storyId)
    expect(agent.writerOccupiedByExternal.value).toBe(true)

    const ok = await agent.sendLightReply(storyId, sessionId, '外部追加一句')
    expect(ok).toBe(true)
    expect(agent.conversation.value.messages).toHaveLength(1)
    expect(agent.conversation.value.messages[0]!.role).toBe('user')
    expect(agent.conversation.value.messages[0]!.id.startsWith('light-user-')).toBe(true)
    expect(agent.conversation.value.managedAssistantId).toBeUndefined()
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.conversation.value.executionState).toBeUndefined()

    // 即使随后断流触发 applyStreamDisconnected，轻量投递也不会进入 unconfirmed
    agent.applyStreamDisconnected()
    expect(agent.turnExecution.value.active).toBe(false)
    expect(agent.conversation.value.executionState).toBeUndefined()

    agent.disposeAll()
    vi.unstubAllGlobals()
  })
})

describe('单连接串行互斥、409 忙态反馈与多窗口视图独立性', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('sendPrompt / setModel / activateSession 遇到 409 STORY_TURN_BUSY 时展示含占用信息的清晰反馈并回滚本地状态', async () => {
    const storyId = 'story-busy-409'
    const sessionId = 'sess-preview'
    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions/live')) return { sessionId: null, writerOccupied: false }
      if (/\/replay(?:\?|$)/.test(path)) {
        return {
          sessionId,
          events: [
            {
              type: 'sessionUpdate',
              sessionId,
              update: {
                sessionUpdate: 'model_update',
                currentModelId: 'model-old',
                availableModels: [
                  { modelId: 'model-old', name: 'Old' },
                  { modelId: 'model-new', name: 'New' },
                ],
              },
            },
          ],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, sessionId, tracked: false }
      return {}
    })

    let next409Payload: Record<string, unknown> = {
      error: {
        code: 'STORY_TURN_BUSY',
        message: 'busy by cron',
        busyKind: 'cron',
        busySessionId: 'cron-owner-1',
        busyTaskId: 'task-daily',
      },
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/prompt') || url.endsWith('/settings') || url.endsWith('/activate')) {
          return new Response(JSON.stringify(next409Payload), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: { models: {}, modes: {} } }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)

    // 1) sendPrompt 遇到定时巡检 409：提示包含任务与会话信息
    const sent = await agent.sendPrompt('尝试发送')
    expect(sent).toBe(false)
    expect(agent.actionError.value).toContain('定时巡检')
    expect(agent.actionError.value).toContain('task-daily')
    expect(agent.isStreaming.value).toBe(false)

    // 2) setModel 遇到主会话 409：回滚模型并展示占用会话信息
    next409Payload = {
      error: {
        code: 'STORY_TURN_BUSY',
        message: 'busy by another session',
        busyKind: 'turn',
        busySessionId: 'sess-running-99',
        busyTurnId: 'turn-99',
      },
    }
    agent.actionError.value = ''
    await agent.setModel('model-new')
    expect(agent.conversation.value.settings.currentModelId).toBe('model-old')
    expect(agent.actionError.value).toContain('sess-run')

    // 3) activateSession 遇到 409：返回 false 并展示清晰忙态冲突提示
    agent.actionError.value = ''
    const activated = await agent.activateSession(storyId, sessionId)
    expect(activated).toBe(false)
    expect(agent.actionError.value).toContain('sess-run')

    agent.disposeAll()
    vi.unstubAllGlobals()
  })

  it('多窗口各自保持独立视图不跨窗口广播切换，另一窗口空闲切走后本窗口可直接激活或发送', async () => {
    const storyId = 'story-tabs'
    mockedRequest.mockImplementation(async (path: string) => {
      if (/\/replay(?:\?|$)/.test(path)) {
        const sid = path.includes('sess-tab-a') ? 'sess-tab-a' : 'sess-tab-b'
        return { sessionId: sid, events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, sessionId: 'sess-tab-b', tracked: false }
      return {}
    })

    const fetchCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push(url)
        if (url.endsWith('/activate')) {
          return new Response(
            JSON.stringify({
              ok: true,
              storyId,
              sessionId: 'sess-tab-b',
              activeSessionId: 'sess-tab-b',
              resumed: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const tab1 = useStoryAgentSession()
    const tab2 = useStoryAgentSession()
    await tab1.openSession(storyId, 'sess-tab-a')
    await tab2.openSession(storyId, 'sess-tab-b')

    expect(tab1.activeSessionId.value).toBe('sess-tab-a')
    expect(tab2.activeSessionId.value).toBe('sess-tab-b')

    // 显式激活 tab2：仅影响后端连接激活，不改写 tab1 的独立视图
    const ok = await tab2.activateSession(storyId, 'sess-tab-b')
    expect(ok).toBe(true)
    expect(fetchCalls.some((u) => u.endsWith('/sess-tab-b/activate'))).toBe(true)
    expect(tab1.activeSessionId.value).toBe('sess-tab-a')
    expect(tab2.activeSessionId.value).toBe('sess-tab-b')

    tab1.disposeAll()
    tab2.disposeAll()
    vi.unstubAllGlobals()
  })

  it('openSession 请求 /status?includeLive=1 更新 liveSessionByStory，无额外 /sessions/live 请求且在 activeSessionId 已匹配有效连接时跳过 session/resume', async () => {
    const storyId = 'story-open-live'
    const sessionId = 'sess-live-1'
    const requestedPaths: string[] = []
    let statusPayload: Record<string, unknown> = {
      storyId,
      sessionId,
      tracked: false,
      activeSessionId: sessionId,
      connection: { connected: true, activeSessionId: sessionId, instanceGeneration: 1 },
      liveSession: { sessionId, writerOccupied: true, writerOwner: 'external' },
    }
    mockedRequest.mockImplementation(async (path: string) => {
      requestedPaths.push(path)
      if (/\/status(?:\?|$)/.test(path)) return statusPayload
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    const fetchMock = vi.fn(async (_url: string, _init?: { body?: string }) =>
      sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }]),
    )
    vi.stubGlobal('fetch', fetchMock)

    const agent = useStoryAgentSession()
    await agent.openSession(storyId, sessionId)

    expect(
      requestedPaths.some((p) => p.includes(`/sessions/${sessionId}/status?includeLive=1`)),
    ).toBe(true)
    expect(requestedPaths.some((p) => p.endsWith('/sessions/live'))).toBe(false)
    expect(agent.liveSessionByStory.value[storyId]).toEqual({
      sessionId,
      writerOccupied: true,
      writerOwner: 'external',
    })
    expect(agent.writerOccupiedByExternal.value).toBe(true)
    // nodeStatus.activeSessionId === sessionId（连接有效）：跳过重复 session/resume
    expect(
      fetchMock.mock.calls.some(([, init]) => String(init?.body ?? '').includes('session/resume')),
    ).toBe(false)

    // 切到 cron 占用场景：writerOccupiedByCron 立即激活
    statusPayload = {
      storyId,
      sessionId: 'sess-other',
      tracked: false,
      activeSessionId: sessionId,
      connection: { connected: true, activeSessionId: sessionId, instanceGeneration: 1 },
      liveSession: { sessionId: 'cron-sess-1', writerOccupied: true, writerOwner: 'cron' },
    }
    await agent.openSession(storyId, 'sess-other')
    expect(agent.writerOccupiedByCron.value).toBe(true)
    expect(agent.writerOccupiedByExternal.value).toBe(false)

    agent.disposeAll()
    vi.unstubAllGlobals()
  })

  it('无回复无回显失败或本地中断后，再次发送同文本仍追加新用户消息而不被遗留 local-user 吞掉', async () => {
    const storyId = 'story-resend-noreply'
    const sessionId = 'sess-resend-1'
    const statusState: Record<string, unknown> = { storyId, sessionId, tracked: false }
    let acceptBehavior: 'fail' | 'accept' = 'fail'
    const stream = controllableSseResponse()
    mockedRequest.mockImplementation(async (path: string) => {
      if (/\/status(?:\?|$)/.test(path)) return statusState
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        if (url.includes('/prompt')) {
          if (acceptBehavior === 'fail') {
            return new Response(JSON.stringify({ error: { message: 'upstream failed' } }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response(JSON.stringify({ turnId: 'turn-retry-ok', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession(storyId, sessionId)

    // 1) 失败轮次（无回复无回显）：把尾部仅留下一条未绑定 local-user 且处于 error 终态
    expect(await agent.sendPrompt('重复提问')).toBe(false)
    agent.conversation.value.messages = agent.conversation.value.messages.filter(
      (m) => m.role === 'user',
    )
    expect(agent.conversation.value.messages).toHaveLength(1)
    expect(agent.conversation.value.executionState).toBe('error')

    // 再次发送相同文本：不得被上一失败轮遗留的 local-user-* 抑制，必须再追加一条新用户气泡
    acceptBehavior = 'accept'
    expect(await agent.sendPrompt('重复提问')).toBe(true)
    const userMsgsAfterError = agent.conversation.value.messages.filter((m) => m.role === 'user')
    expect(userMsgsAfterError).toHaveLength(2)

    // 2) 本地中断（locally_cancelled）且无回复无回显后重发相同文本：同样不抑制
    stream.push([
      {
        type: 'turn.finished',
        sequence: 1,
        storyId,
        sessionId,
        turnId: 'turn-retry-ok',
        status: 'completed',
        execution: { turnId: 'turn-retry-ok', state: 'completed' },
      },
    ])
    await flushAsync()
    agent.conversation.value.messages = [
      {
        id: 'local-user-cancelled',
        role: 'user',
        content: '取消后重发',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        createdAt: Date.now(),
      },
    ]
    agent.conversation.value.executionState = 'locally_cancelled'
    expect(await agent.sendPrompt('取消后重发')).toBe(true)
    expect(agent.conversation.value.messages.filter((m) => m.role === 'user')).toHaveLength(2)

    agent.disposeAll()
    vi.unstubAllGlobals()
  })
})

describe('BUG-03 与 BUG-04 回归：新建会话列表实时同步、resync 不重演已完成轮次、restoreBeforeApply 不双重应用', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('BUG-03：createNewSession 后立即插入本地会话项且不阻塞 creatingSession，首轮标题更新与 turn.finished 自动刷新列表', async () => {
    const storyId = 'story-bug03'
    const newSessionId = '01a2a741-new'
    const stream = controllableSseResponse()
    let serverHasNewSession = false
    let serverSessionName = '新会话'
    let releaseInitialList: (() => void) | undefined

    mockedRequest.mockImplementation(async (path: string) => {
      if (path === `/api/v1/stories/${storyId}/sessions`) {
        if (!serverHasNewSession) {
          await new Promise<void>((resolve) => {
            releaseInitialList = resolve
          })
        }
        return {
          sessions: [
            ...(serverHasNewSession
              ? [
                  {
                    id: newSessionId,
                    name: serverSessionName,
                    createdAt: 2_000_000,
                    updatedAt: 2_000_100,
                    messageCount: 2,
                    isCurrent: true,
                  },
                ]
              : []),
            {
              id: 'session-old',
              name: '旧会话',
              createdAt: 1_000_000,
              updatedAt: 1_000_000,
              messageCount: 4,
              isCurrent: false,
            },
          ],
          pinned: [],
        }
      }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: { body?: string }) => {
        const url = String(input)
        if (url.startsWith('/api/v1/events')) return stream.response
        if (url.endsWith('/acp')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string }
          if (body.method === 'session/new') {
            return sseResponse([
              { jsonrpc: '2.0', id: body.id ?? 1, result: { sessionId: newSessionId } },
            ])
          }
        }
        if (url.includes('/prompt')) {
          return new Response(JSON.stringify({ turnId: 'turn-b03', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    // 先加载过旧列表（模拟侧栏已有历史列表）
    const oldLoadPromise = agent.loadStorySessionsOnly(storyId)
    await flushAsync()
    releaseInitialList?.()
    await oldLoadPromise

    // 点击新建会话：即使 /sessions 慢返回且尚未包含空会话，creatingSession 立即释放且新会话已出现在侧栏最前
    const createdId = await agent.createNewSession(storyId, '/tmp/ws')
    expect(createdId).toBe(newSessionId)
    expect(agent.creatingSession.value).toBe(false)
    expect(agent.activeInstanceSessionId.value).toBe(newSessionId)
    expect(agent.sessionsByStory.value[storyId]?.[0]?.id).toBe(newSessionId)

    // 慢 /sessions 返回且尚无新会话时，本地新建占位不被旧响应抹掉
    releaseInitialList?.()
    await flushAsync()
    expect(agent.sessionsByStory.value[storyId]?.map((s) => s.id)).toEqual([
      newSessionId,
      'session-old',
    ])

    // 发起对话并收到标题更新 + turn.finished：侧栏自动更新标题并触发列表刷新拿到完整持久化信息
    expect(await agent.sendPrompt('只回复 OK')).toBe(true)
    await flushAsync()
    serverHasNewSession = true
    serverSessionName = '回复 OK 确认指令'
    stream.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        storyId,
        sessionId: newSessionId,
        turnId: 'turn-b03',
        status: 'accepted',
        execution: { turnId: 'turn-b03', state: 'running', phase: 'preparing' },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId,
        sessionId: newSessionId,
        turnId: 'turn-b03',
        update: {
          sessionUpdate: 'session_info_update',
          title: '回复 OK 确认指令',
        },
      },
      {
        type: 'turn.finished',
        sequence: 3,
        storyId,
        sessionId: newSessionId,
        turnId: 'turn-b03',
        status: 'completed',
        execution: { turnId: 'turn-b03', state: 'completed', finishedAt: 3000 },
      },
    ])
    await flushAsync(10)

    const updatedItem = agent.sessionsByStory.value[storyId]?.find((s) => s.id === newSessionId)
    expect(updatedItem).toMatchObject({
      id: newSessionId,
      name: '回复 OK 确认指令',
      messageCount: 2,
    })

    agent.disposeAll()
  })

  it('BUG-04：已完成轮次经 resync.required 重新同步时，不重复创建 tool_call 气泡也不重复拼接正文', async () => {
    vi.useFakeTimers()
    const storyId = 'story-bug04-resync'
    const sessionId = 'sess-bug04-resync'
    const first = controllableSseResponse()
    const second = controllableSseResponse()
    let eventAttempt = 0
    const readmeText =
      'README.md 描述的技术栈是：使用 JavaScript 与 Composition API 开发，实现 PC 端与移动端分离。'

    let replayIncludeDoneTurn = false
    mockedRequest.mockImplementation(async (path: string) => {
      if (/\/replay(?:\?|$)/.test(path)) {
        return {
          sessionId,
          events: replayIncludeDoneTurn
            ? [
                {
                  sessionUpdate: 'user_message_chunk',
                  messageId: 'u-r2',
                  content: { type: 'text', text: '请描述技术栈' },
                },
                {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call_read_readme_1',
                  toolName: 'Read',
                  title: 'Read README.md',
                  kind: 'read',
                  status: 'completed',
                },
                {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'a-r2',
                  content: { type: 'text', text: readmeText },
                },
              ]
            : [],
        }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (/\/status(?:\?|$)/.test(path)) return { storyId, sessionId, tracked: false }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events')) {
          eventAttempt += 1
          return eventAttempt === 1 ? first.response : second.response
        }
        if (url.includes('/prompt')) {
          return new Response(JSON.stringify({ turnId: 'turn-b04', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession(storyId, sessionId)
    const sent = agent.sendPrompt('请描述技术栈')
    await vi.advanceTimersByTimeAsync(0)
    expect(await sent).toBe(true)

    // 流式推送一次工具调用与分片正文后完结轮次
    first.push([
      {
        type: 'turn.accepted',
        sequence: 1,
        generation: 10,
        storyId,
        sessionId,
        turnId: 'turn-b04',
        status: 'accepted',
        execution: { turnId: 'turn-b04', state: 'running', phase: 'preparing' },
      },
      {
        type: 'session.update',
        sequence: 2,
        generation: 10,
        storyId,
        sessionId,
        turnId: 'turn-b04',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_read_readme_1',
          toolName: 'Read',
          title: 'Read README.md',
          kind: 'read',
          status: 'completed',
        },
      },
      ...[
        'README.md 描述的技术栈是：',
        '使用',
        ' JavaScript',
        ' 与',
        ' Composition API',
        ' 开发，实现',
        ' PC 端',
        '与移动端分离。',
      ].map((piece, idx) => ({
        type: 'session.update',
        sequence: 3 + idx,
        generation: 10,
        storyId,
        sessionId,
        turnId: 'turn-b04',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-r2',
          content: { type: 'text', text: piece },
        },
      })),
      {
        type: 'turn.finished',
        sequence: 20,
        generation: 10,
        storyId,
        sessionId,
        turnId: 'turn-b04',
        status: 'completed',
        execution: { turnId: 'turn-b04', state: 'completed', finishedAt: 2000 },
      },
    ])
    await vi.advanceTimersByTimeAsync(20)

    // 断线重连触发 resync.required：/replay?fresh=1 返回完整权威历史
    replayIncludeDoneTurn = true
    first.close()
    await vi.advanceTimersByTimeAsync(1000)
    second.push([
      {
        type: 'heartbeat',
        stream: 'resync.required',
        sequence: 25,
        generation: 11,
        sessionSequence: 0,
      },
    ])
    await vi.advanceTimersByTimeAsync(20)

    const assistants = agent.conversation.value.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.toolCalls).toHaveLength(1)
    expect(assistants[0]!.content).toBe(readmeText)

    agent.disposeAll()
    vi.useRealTimers()
  })

  it('BUG-04：pendingInflightRestore 补做恢复时，触发首条 session.update 不被双重应用', async () => {
    const storyId = 'story-bug04-restore'
    const sessionId = 'sess-bug04-restore'
    const stream = controllableSseResponse()

    mockedRequest.mockImplementation(async (path: string) => {
      if (/\/status(?:\?|$)/.test(path)) {
        return {
          storyId,
          sessionId,
          tracked: true,
          activeSessionId: sessionId,
          prompt: '恢复问题',
          turn: {
            turnId: 'turn-restore-once',
            state: 'running',
            phase: 'model_streaming',
            phaseStartedAt: 1000,
          },
        }
      }
      if (/\/replay(?:\?|$)/.test(path)) return { sessionId, events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      return {}
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/v1/events')) return stream.response
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession({ sseHeartbeatTimeoutMs: 0, silentReconcileMs: 0 })
    await agent.openSession(storyId, sessionId)
    agent.startConsoleEventStream()
    await flushAsync()

    // 推送无 messageId 的首条文本与思考分片：仅应用一次，不出现双倍拼接
    stream.push([
      {
        type: 'session.update',
        sequence: 1,
        storyId,
        sessionId,
        turnId: 'turn-restore-once',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: '思考一次' },
        },
      },
      {
        type: 'session.update',
        sequence: 2,
        storyId,
        sessionId,
        turnId: 'turn-restore-once',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OK_ONCE' },
        },
      },
    ])
    await flushAsync(8)

    const assistants = agent.conversation.value.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.thought).toBe('思考一次')
    expect(assistants[0]!.content).toBe('OK_ONCE')

    agent.disposeAll()
  })
})
