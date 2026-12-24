import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), readConsoleToken: vi.fn() }))

import { apiRequest } from '../api/client'
import { useStoryAgentSession } from './useStoryAgentSession'
import ChatBubbleList from '../components/chat/ChatBubbleList.vue'
import type { ChatBubbleItem } from '../utils/chat-view-model'

const mockedRequest = vi.mocked(apiRequest)

/** 构造符合 codeBuddySessionListResponseSchema 的会话列表响应 */
function sessionListPayload() {
  return {
    sessions: [
      {
        id: 'session-a',
        name: '会话 A',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      {
        id: 'session-b',
        name: '会话 B',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    pinned: [],
  }
}

/** 构造 text/event-stream 响应，事件体为 JSON-RPC 消息数组 */
function sseResponse(messages: Record<string, unknown>[]): Response {
  const body = messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 等待若干轮宏任务刷新 */
async function flushAsync(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** 可手动推送/断开的页面级事件流响应 */
function controllableEventsResponse() {
  const encoder = new TextEncoder()
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let aborted = false
  let pushSeq = 0
  const raw: string[] = []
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
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    push(event: Record<string, unknown>) {
      // 服务端全局单调序号：按真实事件流递增（调用方传 0 表示自动编号）
      pushSeq += 1
      const normalized = event.sequence === 0 ? { ...event, sequence: pushSeq } : event
      raw.push(JSON.stringify(normalized).slice(0, 80))
      streamController?.enqueue(
        encoder.encode(
          `event: ${String(normalized.type)}\ndata: ${JSON.stringify(normalized)}\n\n`,
        ),
      )
    },
    raw,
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

/** 页面级 SSE 事件帧（带归属与全局序号） */
function updateEvent(
  sequence: number,
  sessionId: string,
  text: string,
  messageId: string,
): Record<string, unknown> {
  return {
    type: 'session.update',
    sequence,
    generation: 7,
    sessionSequence: sequence,
    storyId: 'story-1',
    sessionId,
    turnId: 'turn-a',
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    },
  }
}

/**
 * 构造多会话测试环境：
 * - 会话 A 的 /replay 返回历史消息 `A 历史`；会话 B 的 /replay 为空
 * - 页面级 SSE 由可控流驱动
 * - /prompt 受理固定返回 turn-a / turn-b（依 URL 中 sessionId 判断）
 */
function setupMultiSession() {
  mockedRequest.mockImplementation(async (path: string) => {
    if (path.endsWith('/sessions')) return sessionListPayload()
    if (path.includes('/sessions/session-a/replay')) {
      return {
        sessionId: 'session-a',
        events: [
          {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'hist-a',
            content: { type: 'text', text: 'A 历史' },
            _meta: { 'codebuddy.ai/messageId': 'hist-a' },
          },
        ],
      }
    }
    if (path.includes('/replay')) return { sessionId: 'session-b', events: [] }
    if (path.endsWith('/cost')) return { totalCost: 0 }
    if (path.endsWith('/sessions/live')) return { sessionId: 'session-a', writerOccupied: false }
    if (path === '/api/v1/console/session-status') return { sessions: [] }
    return {}
  })
  const sse = controllableEventsResponse()
  const sseCalls: string[] = []
  const promptCalls: Array<{ url: string; body: string }> = []
  const fetchMock = vi.fn(
    async (url: string, init: { body?: string; method?: string; signal?: AbortSignal } = {}) => {
      if (url.startsWith('/api/v1/events')) {
        sseCalls.push(url)
        return sse.response({ signal: init.signal })
      }
      if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
        promptCalls.push({ url, body: String(init.body ?? '') })
        const turnId = url.includes('session-a') ? 'turn-a' : 'turn-b'
        return new Response(JSON.stringify({ turnId, status: 'accepted', duplicate: false }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/cancel')) {
        return new Response(JSON.stringify({ turnId: 'turn-a', status: 'requested' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return { sse, sseCalls, promptCalls, fetchMock }
}

describe('useStoryAgentSession 多会话状态隔离与后台进度', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('A 生成中切到 B 再切回 A：B 不串话且忽略非当前会话的 session.update，切回 A 保留已收内容并继续接收增量', async () => {
    const { sse } = setupMultiSession()
    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(await agent.sendPrompt('A 的问题')).toBe(true)
    await flushAsync()
    expect(agent.activeSessionId.value).toBe('session-a')

    // A 收到首段输出
    sse.push(updateEvent(1, 'session-a', 'A 首段', 'a-msg'))
    await flushAsync()
    expect(agent.conversation.value.messages.some((m) => m.content.includes('A 首段'))).toBe(true)

    // 切到 B 查看历史：B 的视图只含 B 自己的内容，不含 A 的消息
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    expect(agent.activeSessionId.value).toBe('session-b')
    expect(agent.conversation.value.messages.some((m) => m.content.includes('A 首段'))).toBe(false)

    // 单会话模式：停留在 B 时收到 A 的 session.update 不串入 B，也不在后台继续写入 A 的对话桶
    sse.push(updateEvent(2, 'session-a', ' A 后台期间忽略', 'a-msg'))
    await flushAsync()
    expect(
      agent.conversation.value.messages.some((m) => m.content.includes('A 后台期间忽略')),
    ).toBe(false)
    // 左侧会话列表：A 仍显示执行中标记，B 没有标记
    expect(agent.sessionExecutionMarks.value['story-1\u0000session-a']?.kind).toBe('running')
    expect(agent.sessionExecutionMarks.value['story-1\u0000session-b']).toBeUndefined()

    // 切回 A：保留切走前已收内容，并继续接收切回后的实时增量
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    sse.push(updateEvent(3, 'session-a', ' A 切回新增', 'a-msg'))
    await flushAsync()
    const aAssistant = agent.conversation.value.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content)
      .join('|')
    expect(aAssistant).toContain('A 首段')
    expect(aAssistant).not.toContain('A 后台期间忽略')
    expect(aAssistant).toContain('A 切回新增')
  })

  it('A 生成中在 B 不能并发发送、不能误停 A；回到 A 仍可正常停止 A', async () => {
    const { promptCalls, fetchMock, sse } = setupMultiSession()
    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(await agent.sendPrompt('A 长任务')).toBe(true)
    await flushAsync()
    sse.push(updateEvent(1, 'session-a', 'A 输出中', 'a-msg'))
    await flushAsync()
    expect(promptCalls).toHaveLength(1)

    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    // B 不可并发发送：同一页面全局只允许一个主动生成轮次
    expect(agent.sessionSendingBlocked.value).toBe(true)
    expect(await agent.sendPrompt('B 的问题')).toBe(false)
    expect(promptCalls).toHaveLength(1)
    expect(agent.activeSessionId.value).toBe('session-b')
    // B 视图不显示「停止生成」（该按钮只作用于当前正在生成的会话）
    expect(agent.isStreaming.value).toBe(false)
    // 即使直接调用 cancelTurn，也不能误停后台生成的 A
    await agent.cancelTurn()
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/cancel'))).toHaveLength(0)

    // 回到 A：仍处于生成中，停止只作用于 A 的轮次
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(agent.isStreaming.value).toBe(true)
    await agent.cancelTurn()
    const cancelCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/cancel'))
    expect(cancelCalls).toHaveLength(1)
    expect(String(cancelCalls[0]![0])).toContain('/sessions/session-a/cancel')
    expect(promptCalls).toHaveLength(1)
  })

  it('按会话独立保留草稿与用量，切换、历史刷新、重连都不清空草稿', async () => {
    const { sse } = setupMultiSession()
    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    agent.setDraft('session-a', 'A 的草稿')
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    agent.setDraft('session-b', 'B 的草稿')
    expect(agent.activeDraft.value).toBe('B 的草稿')

    // 切换：草稿按会话隔离
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(agent.activeDraft.value).toBe('A 的草稿')

    // 历史刷新、用量读取：草稿保留
    await agent.openSession('story-1', 'session-a')
    await agent.refreshSessionCost('story-1', 'session-a')
    await flushAsync()
    expect(agent.activeDraft.value).toBe('A 的草稿')

    // 重连（页面级 SSE 意外断开）：草稿保留
    sse.close()
    await flushAsync()
    expect(agent.activeDraft.value).toBe('A 的草稿')
  })

  it('删除会话只清对应状态，不删除其它会话草稿；清理需求释放其全部会话状态', async () => {
    setupMultiSession()
    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    agent.setDraft('session-a', 'A 草稿')
    agent.setDraft('session-b', 'B 草稿')

    await agent.deleteSession('story-1', 'session-b')
    await flushAsync()
    // B 已删除：草稿清空、当前会话退回；A 的草稿保留
    expect(agent.draftOf('story-1', 'session-b')).toBe('')
    expect(agent.draftOf('story-1', 'session-a')).toBe('A 草稿')
    expect(agent.activeSessionId.value).toBeNull()

    agent.clearStorySessions('story-1')
    expect(agent.draftOf('story-1', 'session-a')).toBe('')
    expect(agent.sessionExecutionMarks.value['story-1\u0000session-a']).toBeUndefined()
  })

  it('后台会话更新不抢焦点；用户上翻保留阅读位置并提示新内容，在底部时跟随输出', async () => {
    const { sse } = setupMultiSession()
    const agent = useStoryAgentSession()
    // 焦点始终留在用户当前操作的元素上：后台更新不触发任何 focus 调用
    const activeElement = document.createElement('input')
    document.body.appendChild(activeElement)
    activeElement.focus()
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    // 页面级 SSE 在首轮发送前尚未建立时后台不会送达更新；此处以真实托管发送建立订阅
    expect(await agent.sendPrompt('A 的问题')).toBe(true)
    await flushAsync()

    // 非当前会话更新：不产生新内容提示
    sse.push(updateEvent(1, 'session-b', 'B 后台', 'b-msg'))
    await flushAsync()
    expect(agent.unseenUpdateCount.value).toBe(0)

    // 当前会话在底部：跟随输出，不提示未读
    agent.setScrollState('story-1', 'session-a', { atBottom: true })
    sse.push(updateEvent(2, 'session-a', '第1段', 'a-msg'))
    await flushAsync()
    expect(agent.unseenUpdateCount.value).toBe(0)

    // 用户上翻阅读：保留阅读位置并累计新内容提示
    agent.setScrollState('story-1', 'session-a', { atBottom: false })
    sse.push(updateEvent(3, 'session-a', '第2段', 'a-msg'))
    await flushAsync()
    sse.push(updateEvent(4, 'session-a', '第3段', 'a-msg'))
    await flushAsync()
    expect(agent.unseenUpdateCount.value).toBe(2)
    expect(document.activeElement).toBe(activeElement)
    expect(focusSpy).not.toHaveBeenCalled()

    // 回到底部后清零
    agent.setScrollState('story-1', 'session-a', { atBottom: true })
    expect(agent.unseenUpdateCount.value).toBe(0)
    focusSpy.mockRestore()
    activeElement.remove()
  })

  it('在 A 停止后立即切到 B：A 的取消未确认结果仍写回 A，不串到 B', async () => {
    const { fetchMock, sse } = setupMultiSession()
    let releaseCancel: ((response: Response) => void) | undefined
    fetchMock.mockImplementation(
      async (url: string, init: { body?: string; signal?: AbortSignal } = {}) => {
        if (url.startsWith('/api/v1/events')) return sse.response({ signal: init.signal })
        if (url.includes('/prompt') && !init.body?.includes('session/prompt')) {
          return new Response(JSON.stringify({ turnId: 'turn-a', status: 'accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('/cancel')) {
          return new Promise((resolve) => {
            releaseCancel = resolve
          })
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      },
    )
    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(await agent.sendPrompt('A 长任务')).toBe(true)
    await flushAsync()
    sse.push(updateEvent(1, 'session-a', 'A 输出中', 'a-msg'))
    await flushAsync()

    const cancelTask = agent.cancelTurn()
    await flushAsync()
    // 取消请求在途时切到 B
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    releaseCancel?.(
      new Response(JSON.stringify({ status: 'unconfirmed', errorMessage: '上游未确认取消' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await cancelTask
    await flushAsync()

    // B 视图不受 A 的取消结果影响
    expect(agent.conversation.value.cancelStatus).toBeUndefined()
    const aBucket = agent.conversationsBySession.value['story-1\u0000session-a']
    expect(aBucket?.cancelStatus).toBe('unconfirmed')
    expect(aBucket?.executionState).toBe('locally_cancelled')
  })

  it('ChatBubbleList 在后台/上翻时不强制滚底，底部时跟随；新内容提示可点击回到底部', async () => {
    const scrollTo = vi.fn()
    Element.prototype.scrollTo = scrollTo
    const items: ChatBubbleItem[] = [
      {
        id: 'm1',
        key: 'm1',
        placement: 'start',
        shape: 'corner',
        variant: 'borderless',
        content: '第一段',
        loading: false,
        maxWidth: '96%',
      },
    ]
    const wrapper = mount(ChatBubbleList, {
      props: { items, showBackButton: true, unseenCount: 0 },
      slots: { content: '<p>{{ item.content }}</p>' },
    })
    // 初始在底部：新内容到达时跟随滚底
    scrollTo.mockClear()
    await wrapper.setProps({
      items: [{ ...items[0]!, content: '第一段续写' }],
    })
    await flushAsync(4)
    expect(scrollTo).toHaveBeenCalled()

    // 用户上翻（距离底部超过阈值）：新内容到达不强制滚底
    const list = wrapper.find('.elx-bubble-list__list').element as HTMLElement
    Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(list, 'clientHeight', { value: 300, configurable: true })
    Object.defineProperty(list, 'scrollTop', { value: 100, writable: true, configurable: true })
    await wrapper.find('.elx-bubble-list__list').trigger('scroll')
    scrollTo.mockClear()
    await wrapper.setProps({
      items: [{ ...items[0]!, content: '第一段续写更多' }],
      unseenCount: 2,
    })
    await flushAsync(4)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(wrapper.find('.job-output-scroll-bottom-btn').text()).toContain('2')
    await wrapper.find('.job-output-scroll-bottom-btn').trigger('click')
    expect(scrollTo).toHaveBeenCalled()
  })

  it('在途切换 B 仅作只读回放预览并从 /status 元数据缓存填充设置与斜杠命令；A 结束后不被动抢占激活，显式激活后切活', async () => {
    const { sse } = setupMultiSession()
    const rpcMethods: Array<{ method: string; sessionId?: string }> = []
    const activateCalls: string[] = []
    let turnBusy = false
    let activeOnNode = 'session-a'

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.includes('/sessions/session-b/replay')) {
        return {
          sessionId: 'session-b',
          events: [
            {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'hist-b',
              content: { type: 'text', text: 'B 只读历史' },
              _meta: { 'codebuddy.ai/messageId': 'hist-b' },
            },
          ],
        }
      }
      if (path.includes('/replay')) {
        return { sessionId: 'session-a', events: [] }
      }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (path.includes('/sessions/session-a/status')) {
        return {
          storyId: 'story-1',
          sessionId: 'session-a',
          tracked: turnBusy,
          activeSessionId: activeOnNode,
          metadata: {
            availableModels: [
              { modelId: 'model-a', name: 'Model A' },
              { modelId: 'model-b', name: 'Model B' },
            ],
            availableModes: [{ id: 'default', name: '默认' }],
            configOptions: [
              {
                type: 'select',
                id: 'thought_level',
                name: '思考深度',
                currentValue: 'medium',
                options: [{ value: 'medium', name: '中' }],
              },
            ],
            availableCommands: [{ name: 'plan', description: '规划方案' }],
            currentModelId: 'model-a',
            currentModeId: 'default',
            source: 'session',
            updatedAt: 100,
          },
        }
      }
      if (path.includes('/sessions/session-b/status')) {
        return {
          storyId: 'story-1',
          sessionId: 'session-b',
          tracked: false,
          activeSessionId: activeOnNode,
          ...(turnBusy
            ? {
                instanceBusy: {
                  kind: 'turn',
                  storyId: 'story-1',
                  sessionId: 'session-a',
                  turnId: 'turn-a',
                },
              }
            : {}),
          metadata: {
            availableModels: [
              { modelId: 'model-a', name: 'Model A' },
              { modelId: 'model-b', name: 'Model B' },
            ],
            availableModes: [{ id: 'default', name: '默认' }],
            configOptions: [
              {
                type: 'select',
                id: 'thought_level',
                name: '思考深度',
                currentValue: 'medium',
                options: [{ value: 'medium', name: '中' }],
              },
            ],
            availableCommands: [{ name: 'plan', description: '规划方案' }],
            currentModelId: 'model-b',
            currentModeId: 'default',
            source: 'session',
            updatedAt: 100,
          },
        }
      }
      return {}
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: { body?: string; signal?: AbortSignal } = {}) => {
        const url = String(input)
        if (url.startsWith('/api/v1/events')) {
          return sse.response({ signal: init.signal })
        }
        if (url.includes('/sessions/session-a/prompt')) {
          turnBusy = true
          return new Response(
            JSON.stringify({ turnId: 'turn-a', status: 'accepted', duplicate: false }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/sessions/session-b/activate')) {
          activateCalls.push(url)
          if (turnBusy) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 'STORY_TURN_BUSY',
                  busyKind: 'turn',
                  busySessionId: 'session-a',
                  message: 'busy',
                },
              }),
              { status: 409, headers: { 'content-type': 'application/json' } },
            )
          }
          activeOnNode = 'session-b'
          return new Response(
            JSON.stringify({
              ok: true,
              storyId: 'story-1',
              sessionId: 'session-b',
              activeSessionId: 'session-b',
              resumed: true,
              result: {
                models: {
                  availableModels: [
                    { modelId: 'model-a', name: 'Model A' },
                    { modelId: 'model-b', name: 'Model B' },
                  ],
                  currentModelId: 'model-b',
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/acp')) {
          const parsed = JSON.parse(String(init.body ?? '{}')) as {
            id?: number
            method?: string
            params?: { sessionId?: string }
          }
          rpcMethods.push({
            method: String(parsed.method ?? ''),
            sessionId: parsed.params?.sessionId,
          })
          return sseResponse([{ jsonrpc: '2.0', id: parsed.id ?? 1, result: {} }])
        }
        return sseResponse([{ jsonrpc: '2.0', id: 1, result: {} }])
      }),
    )

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(agent.activeInstanceSessionId.value).toBe('session-a')
    expect(agent.isPreviewingSession.value).toBe(false)

    // 启动 A 的在途轮次
    expect(await agent.sendPrompt('A 执行中')).toBe(true)
    sse.push({
      type: 'turn.accepted',
      sequence: 1,
      sessionSequence: 1,
      generation: 7,
      storyId: 'story-1',
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'accepted',
      execution: { turnId: 'turn-a', state: 'running', phase: 'preparing' },
    })
    await flushAsync()

    // 切到 B：只读预览、不发 session/resume(B)、保留草稿、设置栏与斜杠命令完整可用
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    agent.setDraft('session-b', 'B 预览草稿')
    expect(
      rpcMethods.some(
        (m) =>
          (m.method === 'session/resume' || m.method === 'session/load') &&
          m.sessionId === 'session-b',
      ),
    ).toBe(false)
    expect(agent.activeInstanceSessionId.value).toBe('session-a')
    expect(agent.isPreviewingSession.value).toBe(true)
    expect(agent.actionError.value).toBe('')
    expect(agent.conversation.value.messages.map((m) => m.content)).toContain('B 只读历史')
    expect(agent.conversation.value.settings.availableModels).toHaveLength(2)
    expect(agent.conversation.value.settings.currentModelId).toBe('model-b')
    expect(agent.availableCommands.value.map((c) => c.name)).toContain('plan')
    expect(agent.settingsUnavailable.value).toBe(false)

    // A 在途期间尝试显式激活 B：409 冲突提示
    expect(await agent.activateSession('story-1', 'session-b')).toBe(false)
    expect(agent.actionError.value).toContain('正在执行轮次')
    expect(agent.actionError.value).toContain('session-')

    // A 结束后：绝不后台自动抢占激活 B；草稿继续保留
    turnBusy = false
    sse.push({
      type: 'turn.finished',
      sequence: 2,
      sessionSequence: 2,
      generation: 7,
      storyId: 'story-1',
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'completed',
      execution: { turnId: 'turn-a', state: 'completed' },
    })
    await flushAsync()
    expect(
      rpcMethods.some(
        (m) =>
          (m.method === 'session/resume' || m.method === 'session/load') &&
          m.sessionId === 'session-b',
      ),
    ).toBe(false)
    expect(activateCalls).toHaveLength(1)
    expect(agent.activeInstanceSessionId.value).toBe('session-a')
    expect(agent.isPreviewingSession.value).toBe(true)
    expect(agent.activeDraft.value).toBe('B 预览草稿')

    // 空闲后显式点击激活 B：切活成功
    expect(await agent.activateSession('story-1', 'session-b')).toBe(true)
    expect(activateCalls).toHaveLength(2)
    expect(agent.activeInstanceSessionId.value).toBe('session-b')
    expect(agent.isPreviewingSession.value).toBe(false)
  })

  it('BUG-02 回归：A 本地中断后切到 B 只读预览期间挂有 instanceBusy，随后 A 后台取消完结时立即释放 B 的 instanceBusy', async () => {
    const { sse } = setupMultiSession()
    let sessionABusyOnServer = true

    mockedRequest.mockImplementation(async (path: string) => {
      if (path.endsWith('/sessions')) return sessionListPayload()
      if (path.includes('/sessions/session-b/replay')) {
        return { sessionId: 'session-b', events: [] }
      }
      if (path.includes('/replay')) return { sessionId: 'session-a', events: [] }
      if (path.endsWith('/cost')) return { totalCost: 0 }
      if (path === '/api/v1/console/session-status') return { sessions: [] }
      if (path.includes('/sessions/session-a/status')) {
        return {
          storyId: 'story-1',
          sessionId: 'session-a',
          tracked: sessionABusyOnServer,
          activeSessionId: 'session-a',
        }
      }
      if (path.includes('/sessions/session-b/status')) {
        return {
          storyId: 'story-1',
          sessionId: 'session-b',
          tracked: false,
          activeSessionId: 'session-a',
          ...(sessionABusyOnServer
            ? {
                instanceBusy: {
                  kind: 'turn',
                  storyId: 'story-1',
                  sessionId: 'session-a',
                  turnId: 'turn-a',
                },
              }
            : {}),
        }
      }
      return {}
    })

    const agent = useStoryAgentSession()
    await agent.openSession('story-1', 'session-a')
    await flushAsync()
    expect(await agent.sendPrompt('A 取消过渡测试')).toBe(true)
    sse.push({
      type: 'turn.accepted',
      sequence: 1,
      sessionSequence: 1,
      generation: 7,
      storyId: 'story-1',
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'accepted',
      execution: { turnId: 'turn-a', state: 'running', phase: 'preparing' },
    })
    await flushAsync()

    // 在 A 上点击停止：进入 locally_cancelled，远端尚未彻底完结
    await agent.cancelTurn()
    await flushAsync()

    // 切到 B 只读预览：/status 返回 A 仍占着 instanceBusy
    await agent.openSession('story-1', 'session-b')
    await flushAsync()
    expect(agent.isPreviewingSession.value).toBe(true)
    expect(agent.instanceBusy.value).toMatchObject({
      kind: 'turn',
      sessionId: 'session-a',
      turnId: 'turn-a',
    })

    // A 在后台彻底取消完结：SSE 推送 turn.finished(cancelled)
    sessionABusyOnServer = false
    sse.push({
      type: 'turn.finished',
      sequence: 2,
      sessionSequence: 2,
      generation: 7,
      storyId: 'story-1',
      sessionId: 'session-a',
      turnId: 'turn-a',
      status: 'cancelled',
      execution: { turnId: 'turn-a', state: 'cancelled', finishedAt: 2000 },
    })
    await flushAsync()

    // 停留在 B 不切走：instanceBusy 自动释放，A 仍保留本地中断标记与远端事实
    expect(agent.activeSessionId.value).toBe('session-b')
    expect(agent.isPreviewingSession.value).toBe(true)
    expect(agent.instanceBusy.value).toBeNull()
    const bucketA = agent.conversationsBySession.value['story-1\u0000session-a']
    expect(bucketA?.executionState).toBe('locally_cancelled')
    expect(bucketA?.remoteStopReason).toBe('cancelled')

    agent.disposeAll()
  })
})
