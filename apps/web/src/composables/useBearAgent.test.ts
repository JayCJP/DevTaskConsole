import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentMessage,
  AgentSession,
  AgentSessionDetail,
  AgentSseEvent,
  AgentToolCall,
  StoryContextCard,
  StoryContextCardListResponse,
} from '@devtask/shared'

vi.mock('../api/client', () => ({
  apiRequest: vi.fn(),
  readConsoleToken: vi.fn(() => 'secret-token'),
}))

import { apiRequest, readConsoleToken } from '../api/client'
import { useBearAgent } from './useBearAgent'

const mockedApiRequest = vi.mocked(apiRequest)
const mockedReadToken = vi.mocked(readConsoleToken)

const nowIso = '2026-12-10T10:00:00.000Z'

function makeCard(overrides?: Partial<StoryContextCard>): StoryContextCard {
  return {
    cardId: 'tapd:1138260062001098412',
    kind: 'full_story',
    tapd: {
      tapdStoryId: '1138260062001098412',
      title: '直播间连麦弱网重连优化',
      status: '开发中',
      iterationName: '2026-W50',
      owner: '蔡杰鹏',
      priority: 'High',
      bugNew: 2,
      bugReopened: 1,
      hierarchy: 'parent',
    },
    workspace: {
      name: 'story-1098412-rtc',
      localPath: 'D:/workspaces/story-1098412-rtc',
      repos: [{ name: 'vzan-live-web', branch: 'feat/1098412' }],
      missingProjects: [],
    },
    story: {
      storyId: 'story-1098412',
      mode: 'fixbugs',
      phase: 3,
      harnessActive: false,
    },
    instance: {
      status: 'running',
      port: 60214,
    },
    crons: [],
    snapshotAt: nowIso,
    ...overrides,
  }
}

function makeSession(overrides?: Partial<AgentSession>): AgentSession {
  return {
    id: 'sess-1',
    title: '连麦重连发布核对',
    model: 'claude-sonnet-4',
    pinnedCardIds: ['tapd:1138260062001098412'],
    status: 'idle',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  }
}

beforeEach(() => {
  mockedApiRequest.mockReset()
  mockedReadToken.mockReset()
  mockedReadToken.mockReturnValue('secret-token')
  vi.unstubAllGlobals()
})

describe('useBearAgent — 会话管理与卡片预填', () => {
  it('初始化时并行拉取实时卡片与会话列表，加载首会话详情并按路由参数预附着卡片', async () => {
    const cardA = makeCard()
    const cardB = makeCard({
      cardId: 'ws:local-hotfix',
      kind: 'workspace_only',
      tapd: undefined,
      story: undefined,
      workspace: {
        name: 'local-hotfix',
        localPath: 'D:/workspaces/local-hotfix',
        repos: [],
        missingProjects: [],
      },
    })
    const sess1 = makeSession()
    const detail1: AgentSessionDetail = { ...sess1, messages: [] }

    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') {
        return { cards: [cardA, cardB], snapshotAt: nowIso } satisfies StoryContextCardListResponse
      }
      if (path === '/api/v1/agent/sessions') {
        return { sessions: [sess1] }
      }
      if (path === '/api/v1/agent/sessions/sess-1') {
        return detail1
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize({ storyId: 'story-1098412' })

    expect(agent.cards.value).toHaveLength(2)
    expect(agent.sessions.value).toHaveLength(1)
    expect(agent.activeSessionId.value).toBe('sess-1')
    expect(agent.stagedCardIds.value).toEqual(['tapd:1138260062001098412'])
    expect(agent.stagedCards.value[0]?.cardId).toBe('tapd:1138260062001098412')
  })

  it('支持新建、重命名、切换模型、切换与删除会话', async () => {
    const sess1 = makeSession({ id: 'sess-1', title: '旧会话', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', title: '新对话', pinnedCardIds: [] })
    const renamed = { ...sess2, title: '发布门控核查' }
    const switchedModel = { ...renamed, model: 'claude-opus-4' }

    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions' && method === 'GET') return { sessions: [sess1] }
      if (path === '/api/v1/agent/sessions/sess-1' && method === 'GET') {
        return { ...sess1, messages: [] }
      }
      if (path === '/api/v1/agent/sessions' && method === 'POST') return sess2
      if (path === '/api/v1/agent/sessions/sess-2' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string; model?: string }
        return body.title ? renamed : switchedModel
      }
      if (path === '/api/v1/agent/sessions/sess-2' && method === 'DELETE') {
        return { deleted: true, sessionId: 'sess-2' }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()

    const created = await agent.createSession()
    expect(created?.id).toBe('sess-2')
    expect(agent.activeSessionId.value).toBe('sess-2')
    expect(agent.sessions.value.map((s) => s.id)).toEqual(['sess-2', 'sess-1'])

    await agent.renameSession('sess-2', '发布门控核查')
    expect(agent.activeSession.value?.title).toBe('发布门控核查')

    await agent.setModel('claude-opus-4')
    expect(agent.activeSession.value?.model).toBe('claude-opus-4')

    await agent.deleteSession('sess-2')
    expect(agent.sessions.value.map((s) => s.id)).toEqual(['sess-1'])
    expect(agent.activeSessionId.value).toBe('sess-1')
  })
})

/** 将一组 SSE 事件编码为可控分段推送的 ReadableStream Response */
function createSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function encodeSseEvent(event: AgentSseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

describe('useBearAgent — SSE 流式对话与错误回滚', () => {
  it('携带 x-devtask-token 发送消息并归并 text_delta、tool_start、tool_result 与 turn_done', async () => {
    const card = makeCard()
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [card], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const runningTool: AgentToolCall = {
      id: 'tc-1',
      toolName: 'devtask.get_story_context_snapshot',
      source: 'devtask_mcp',
      risk: 'read_auto',
      status: 'running',
      summary: '查询最新快照',
      paramsPreview: '{"cardIds":["tapd:1138260062001098412"]}',
    }
    const doneTool: AgentToolCall = {
      ...runningTool,
      status: 'done',
      resultPreview: '已获取 1 张最新卡片',
    }
    const persistedUser: AgentMessage = {
      id: 'msg-u1',
      sessionId: 'sess-1',
      role: 'user',
      content: '检查状态',
      citedCards: [card],
      toolCalls: [],
      status: 'done',
      createdAt: nowIso,
    }
    const persistedAssistant: AgentMessage = {
      id: 'msg-a1',
      sessionId: 'sess-1',
      role: 'assistant',
      content: '已完成检查，实例运行正常。',
      citedCards: [],
      toolCalls: [doneTool],
      status: 'done',
      createdAt: nowIso,
    }
    const updatedSession: AgentSession = {
      ...sess,
      pinnedCardIds: [card.cardId],
      status: 'idle',
      updatedAt: '2026-12-10T10:01:00.000Z',
    }

    const ssePayload =
      encodeSseEvent({
        type: 'text_delta',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        delta: '已完成检查，',
      }) +
      encodeSseEvent({
        type: 'tool_start',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        toolCall: runningTool,
      }) +
      encodeSseEvent({
        type: 'tool_result',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        toolCall: doneTool,
      }) +
      encodeSseEvent({
        type: 'text_delta',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        delta: '实例运行正常。',
      }) +
      encodeSseEvent({
        type: 'turn_done',
        sessionId: 'sess-1',
        userMessage: persistedUser,
        assistantMessage: persistedAssistant,
        session: updatedSession,
      })

    // 刻意在事件中间切分字节块，验证跨分片拼接
    const splitAt = Math.floor(ssePayload.length / 2)
    const fetchMock = vi.fn(async () =>
      createSseResponse([ssePayload.slice(0, splitAt), ssePayload.slice(splitAt)]),
    )
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard(card.cardId)
    agent.draftText.value = '检查状态'

    await agent.sendMessage()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/agent/sessions/sess-1/messages')
    expect(init.method).toBe('POST')
    const headers = new Headers(init.headers)
    expect(headers.get('x-devtask-token')).toBe('secret-token')
    expect(JSON.parse(String(init.body))).toEqual({
      content: '检查状态',
      cardIds: [card.cardId],
    })

    expect(agent.draftText.value).toBe('')
    expect(agent.stagedCardIds.value).toEqual([])
    expect(agent.isBusy.value).toBe(false)
    expect(agent.activeMessages.value).toHaveLength(2)
    expect(agent.activeMessages.value[0]?.id).toBe('msg-u1')
    expect(agent.activeMessages.value[0]?.citedCards).toHaveLength(1)
    expect(agent.activeMessages.value[1]).toMatchObject({
      id: 'msg-a1',
      content: '已完成检查，实例运行正常。',
      status: 'done',
    })
    expect(agent.activeMessages.value[1]?.toolCalls[0]?.status).toBe('done')
    expect(agent.activeSession.value?.pinnedCardIds).toEqual([card.cardId])
  })

  it('按 blockId 累积 content_block 分块，按 kind 区分叙述段与结构化段，并在 turn_done 后保留', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const persistedAssistant: AgentMessage = {
      id: 'msg-cb',
      sessionId: 'sess-1',
      role: 'assistant',
      content: '这是叙述段。',
      citedCards: [],
      toolCalls: [],
      status: 'done',
      createdAt: nowIso,
    }
    const ssePayload =
      encodeSseEvent({
        type: 'content_block',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        blockId: 'b-md',
        kind: 'markdown',
        text: '这是叙述',
      }) +
      encodeSseEvent({
        type: 'content_block',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        blockId: 'b-md',
        kind: 'markdown',
        text: '段。',
      }) +
      encodeSseEvent({
        type: 'content_block',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        blockId: 'b-ui',
        kind: 'openui-lang',
        text: 'root = ',
      }) +
      encodeSseEvent({
        type: 'content_block',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        blockId: 'b-ui',
        kind: 'openui-lang',
        text: 'Metric("实例数", 3)',
      }) +
      encodeSseEvent({
        type: 'turn_done',
        sessionId: 'sess-1',
        userMessage: {
          id: 'msg-u-cb',
          sessionId: 'sess-1',
          role: 'user',
          content: '展示指标',
          citedCards: [],
          toolCalls: [],
          status: 'done',
          createdAt: nowIso,
        },
        assistantMessage: persistedAssistant,
        session: { ...sess, status: 'idle' },
      })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => createSseResponse([ssePayload])),
    )
    const agent = useBearAgent()
    await agent.initialize()
    agent.draftText.value = '展示指标'
    await agent.sendMessage()

    const assistant = agent.activeMessages.value[1]
    expect(assistant?.contentBlocks).toEqual([
      { blockId: 'b-md', kind: 'markdown', text: '这是叙述段。' },
      { blockId: 'b-ui', kind: 'openui-lang', text: 'root = Metric("实例数", 3)' },
    ])
    expect(assistant?.status).toBe('done')
  })

  it('发送被接受后清空 stagedCardIds 避免后续轮次重复附着，切换或新建会话时也清空 stagedCardIds', async () => {
    const card = makeCard()
    const sess1 = makeSession({ id: 'sess-1', title: '会话 1', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', title: '会话 2', pinnedCardIds: [] })
    const sess3 = makeSession({ id: 'sess-3', title: '新会话 3', pinnedCardIds: [] })

    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (path === '/api/v1/agent/cards') return { cards: [card], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions' && method === 'GET') {
        return { sessions: [sess1, sess2] }
      }
      if (path === '/api/v1/agent/sessions/sess-1' && method === 'GET') {
        return { ...sess1, messages: [] }
      }
      if (path === '/api/v1/agent/sessions/sess-2' && method === 'GET') {
        return { ...sess2, messages: [] }
      }
      if (path === '/api/v1/agent/sessions' && method === 'POST') return sess3
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const fetchBodies: Array<{ content: string; cardIds: string[] }> = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; cardIds: string[] }
      fetchBodies.push(body)
      return createSseResponse([
        encodeSseEvent({
          type: 'turn_done',
          sessionId: 'sess-1',
          userMessage: {
            id: `u-${fetchBodies.length}`,
            sessionId: 'sess-1',
            role: 'user',
            content: body.content,
            citedCards: body.cardIds.length > 0 ? [card] : [],
            toolCalls: [],
            status: 'done',
            createdAt: nowIso,
          },
          assistantMessage: {
            id: `a-${fetchBodies.length}`,
            sessionId: 'sess-1',
            role: 'assistant',
            content: '已处理',
            citedCards: [],
            toolCalls: [],
            status: 'done',
            createdAt: nowIso,
          },
          session: { ...sess1, pinnedCardIds: [card.cardId], status: 'idle' },
        }),
      ])
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()

    // 1. 暂存卡片后发送第一轮，发送被接受后 stagedCardIds 清空，第二轮不再重复携带
    agent.stageCard(card.cardId)
    expect(agent.stagedCardIds.value).toEqual([card.cardId])
    await agent.sendMessage('第一轮消息')
    expect(agent.stagedCardIds.value).toEqual([])
    expect(fetchBodies[0]).toEqual({ content: '第一轮消息', cardIds: [card.cardId] })

    await agent.sendMessage('第二轮消息')
    expect(fetchBodies[1]).toEqual({ content: '第二轮消息', cardIds: [] })

    // 2. 切换会话清空 stagedCardIds
    agent.stageCard(card.cardId)
    expect(agent.stagedCardIds.value).toEqual([card.cardId])
    await agent.selectSession('sess-2')
    expect(agent.stagedCardIds.value).toEqual([])

    // 3. 新建会话清空 stagedCardIds
    agent.stageCard(card.cardId)
    expect(agent.stagedCardIds.value).toEqual([card.cardId])
    await agent.createSession()
    expect(agent.activeSessionId.value).toBe('sess-3')
    expect(agent.stagedCardIds.value).toEqual([])
  })

  it('未配置 API Key 返回 503 时回滚乐观消息并保留错误提示、草稿与已暂存卡片', async () => {
    const card = makeCard()
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [card], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: 'AGENT_API_KEY_MISSING', message: '尚未配置小熊 Agent API Key。' },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard(card.cardId)
    agent.draftText.value = '请帮我查询看板'

    await agent.sendMessage()

    expect(agent.error.value).toContain('尚未配置小熊 Agent API Key')
    expect(agent.activeMessages.value).toHaveLength(0)
    expect(agent.draftText.value).toBe('请帮我查询看板')
    expect(agent.stagedCardIds.value).toEqual([card.cardId])
    expect(agent.activeSession.value?.status).toBe('idle')
    expect(agent.isBusy.value).toBe(false)
  })
})

/** 创建可控逐步推帧的 ReadableStream，便于在流式暂停期间触发审批、中断或单会话串行检查 */
function createControllableSseStream() {
  const encoder = new TextEncoder()
  let streamController!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
    },
  })
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
    push(event: AgentSseEvent) {
      streamController.enqueue(encoder.encode(encodeSseEvent(event)))
    },
    close() {
      streamController.close()
    },
  }
}

/** 让出微任务队列，确保 ReadableStream reader 消费完刚推入的帧 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('useBearAgent — 审批、中断与单会话串行保护', () => {
  it('收到 approval_required 后挂起待审批，提交确认后流式继续并完成本轮', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      if (path === '/api/v1/agent/approvals/appr-1' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ decision: 'approve' })
        return {
          approvalId: 'appr-1',
          sessionId: 'sess-1',
          toolCallId: 'tc-bash',
          decision: 'approve',
          status: 'approved',
          decidedAt: nowIso,
        }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const sse = createControllableSseStream()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sse.response),
    )

    const agent = useBearAgent()
    await agent.initialize()

    const sendPromise = agent.sendMessage('帮我执行 git status')
    await flushMicrotasks()

    const approvalRecord = {
      approvalId: 'appr-1',
      toolCallId: 'tc-bash',
      toolName: 'Bash',
      risk: 'native_confirm' as const,
      status: 'pending' as const,
      targetLabel: 'D:/workspaces/story-1098412-rtc',
      paramsPreview: 'git status -sb',
      requestedAt: nowIso,
      expiresAt: '2026-12-10T10:05:00.000Z',
    }
    sse.push({
      type: 'approval_required',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      toolCall: {
        id: 'tc-bash',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        summary: '查看工作区改动',
        paramsPreview: 'git status -sb',
        approvalId: 'appr-1',
      },
      approval: approvalRecord,
    })
    await flushMicrotasks()

    expect(agent.isBusy.value).toBe(true)
    expect(agent.activeSession.value?.status).toBe('awaiting_approval')
    expect(agent.pendingApprovals.value).toHaveLength(1)
    expect(agent.pendingApprovals.value[0]?.toolCall.approval?.expiresAt).toBe(
      '2026-12-10T10:05:00.000Z',
    )

    // 挂起期间单会话串行锁阻止重复发送
    await agent.sendMessage('重复发送的消息')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)

    const ok = await agent.resolveApproval('appr-1', 'approve')
    expect(ok).toBe(true)
    expect(agent.pendingApprovals.value).toHaveLength(0)

    sse.push({
      type: 'approval_resolved',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      toolCallId: 'tc-bash',
      approval: {
        ...approvalRecord,
        status: 'approved',
        decision: 'approve',
        decidedAt: nowIso,
      },
    })
    sse.push({
      type: 'turn_done',
      sessionId: 'sess-1',
      userMessage: {
        id: 'msg-u1',
        sessionId: 'sess-1',
        role: 'user',
        content: '帮我执行 git status',
        citedCards: [],
        toolCalls: [],
        status: 'done',
        createdAt: nowIso,
      },
      assistantMessage: {
        id: 'msg-a1',
        sessionId: 'sess-1',
        role: 'assistant',
        content: '工作区干净。',
        citedCards: [],
        toolCalls: [
          {
            id: 'tc-bash',
            toolName: 'Bash',
            source: 'native',
            risk: 'native_confirm',
            status: 'done',
            paramsPreview: 'git status -sb',
            resultPreview: 'nothing to commit',
            approvalId: 'appr-1',
          },
        ],
        status: 'done',
        createdAt: nowIso,
      },
      session: { ...sess, status: 'idle' },
    })
    sse.close()
    await sendPromise

    expect(agent.isBusy.value).toBe(false)
    expect(agent.activeSession.value?.status).toBe('idle')
    expect(agent.activeMessages.value[1]?.content).toBe('工作区干净。')
  })

  it('提交 AskUserQuestion 答复时携带 answers 并写回本地审批记录', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      if (path === '/api/v1/agent/approvals/appr-ask' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({
          decision: 'approve',
          answers: { '构建哪个应用？': 'customerservice' },
        })
        return {
          approvalId: 'appr-ask',
          sessionId: 'sess-1',
          toolCallId: 'tc-ask',
          decision: 'approve',
          status: 'approved',
          decidedAt: nowIso,
          answers: { '构建哪个应用？': 'customerservice' },
        }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const sse = createControllableSseStream()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sse.response),
    )

    const agent = useBearAgent()
    await agent.initialize()
    const sendPromise = agent.sendMessage('构建一下')
    await flushMicrotasks()

    sse.push({
      type: 'approval_required',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      toolCall: {
        id: 'tc-ask',
        toolName: 'AskUserQuestion',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        paramsPreview: '{}',
        approvalId: 'appr-ask',
      },
      approval: {
        approvalId: 'appr-ask',
        toolCallId: 'tc-ask',
        toolName: 'AskUserQuestion',
        risk: 'native_confirm',
        status: 'pending',
        paramsPreview: '{}',
        questions: [
          {
            question: '构建哪个应用？',
            header: '构建应用',
            multiSelect: false,
            options: [{ label: 'customerservice', description: '客服系统' }],
          },
        ],
        requestedAt: nowIso,
      },
    })
    await flushMicrotasks()

    const ok = await agent.resolveApproval('appr-ask', 'approve', undefined, {
      '构建哪个应用？': 'customerservice',
    })
    expect(ok).toBe(true)
    expect(agent.activeMessages.value[1]?.toolCalls[0]?.approval?.answers).toEqual({
      '构建哪个应用？': 'customerservice',
    })

    sse.close()
    await sendPromise
  })

  it('点击停止生成调用 /abort 并按 turn_aborted 收尾，且不同会话互不阻塞', async () => {
    const sess1 = makeSession({ id: 'sess-1', title: '会话 1', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', title: '会话 2', pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess1, sess2] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess1, messages: [] }
      if (path === '/api/v1/agent/sessions/sess-2') return { ...sess2, messages: [] }
      if (path === '/api/v1/agent/sessions/sess-1/abort' && init?.method === 'POST') {
        return { sessionId: 'sess-1', aborted: true, status: 'aborted' }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const sse1 = createControllableSseStream()
    const sse2 = createControllableSseStream()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/sess-1/messages')) return sse1.response
      if (url.includes('/sess-2/messages')) return sse2.response
      throw new Error(`Unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()

    // 会话 1 开始流式生成
    const send1 = agent.sendMessage('在会话 1 执行长任务')
    await flushMicrotasks()
    expect(agent.isBusy.value).toBe(true)

    // 切换到会话 2：不受会话 1 阻塞，可以立刻发消息
    await agent.selectSession('sess-2')
    expect(agent.isBusy.value).toBe(false)
    const send2 = agent.sendMessage('在会话 2 提问')
    await flushMicrotasks()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(agent.isBusy.value).toBe(true)

    // 切回会话 1 并主动停止生成
    await agent.selectSession('sess-1')
    expect(agent.isBusy.value).toBe(true)
    const aborted = await agent.abortCurrentTurn('sess-1')
    expect(aborted).toBe(true)
    sse1.push({
      type: 'turn_aborted',
      sessionId: 'sess-1',
      reason: '用户主动停止',
      session: { ...sess1, status: 'aborted' },
    })
    sse1.close()
    await send1

    expect(agent.activeSession.value?.status).toBe('aborted')
    expect(agent.isBusy.value).toBe(false)

    // 结束会话 2 的流
    sse2.push({
      type: 'turn_done',
      sessionId: 'sess-2',
      userMessage: {
        id: 'u2',
        sessionId: 'sess-2',
        role: 'user',
        content: '在会话 2 提问',
        citedCards: [],
        toolCalls: [],
        status: 'done',
        createdAt: nowIso,
      },
      assistantMessage: {
        id: 'a2',
        sessionId: 'sess-2',
        role: 'assistant',
        content: '会话 2 回复完成',
        citedCards: [],
        toolCalls: [],
        status: 'done',
        createdAt: nowIso,
      },
      session: { ...sess2, status: 'idle' },
    })
    sse2.close()
    await send2

    expect(agent.isSessionBusy('sess-2')).toBe(false)
  })

  it('收到 approval_resolved(timed_out) 与 turn_error 时正确更新工具状态与错误提示', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected ${path}`)
    })

    const ssePayload =
      encodeSseEvent({
        type: 'approval_required',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        toolCall: {
          id: 'tc-deploy',
          toolName: 'devtask.deploy_multiple',
          source: 'devtask_mcp',
          risk: 'confirm_required',
          status: 'awaiting_approval',
          paramsPreview: '{"env":"pre"}',
          approvalId: 'appr-timeout',
        },
        approval: {
          approvalId: 'appr-timeout',
          toolCallId: 'tc-deploy',
          toolName: 'devtask.deploy_multiple',
          risk: 'confirm_required',
          status: 'pending',
          paramsPreview: '{"env":"pre"}',
          requestedAt: nowIso,
          expiresAt: nowIso,
        },
      }) +
      encodeSseEvent({
        type: 'approval_resolved',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        toolCallId: 'tc-deploy',
        approval: {
          approvalId: 'appr-timeout',
          toolCallId: 'tc-deploy',
          toolName: 'devtask.deploy_multiple',
          risk: 'confirm_required',
          status: 'timed_out',
          paramsPreview: '{"env":"pre"}',
          requestedAt: nowIso,
          decidedAt: nowIso,
          reason: '审批超时自动拒绝',
        },
      }) +
      encodeSseEvent({
        type: 'turn_error',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        code: 'AGENT_EXECUTION_ERROR',
        message: '模型调用超时',
        session: { ...sess, status: 'idle' },
      })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => createSseResponse([ssePayload])),
    )

    const agent = useBearAgent()
    await agent.initialize()
    await agent.sendMessage('部署到 pre')

    expect(agent.error.value).toBe('模型调用超时')
    expect(agent.activeSession.value?.status).toBe('idle')
    const tc = agent.activeMessages.value[1]?.toolCalls[0]
    expect(tc?.status).toBe('rejected')
    expect(tc?.approval?.status).toBe('timed_out')
    expect(agent.pendingApprovals.value).toHaveLength(0)
  })
})

describe('useBearAgent — 按会话草稿隔离、加载态与目录错误重试', () => {
  it('按会话隔离未发草稿与暂存卡片，切回原会话时保留且删除会话时一并清理', async () => {
    const cardA = makeCard({ cardId: 'tapd:1001' })
    const cardB = makeCard({ cardId: 'tapd:1002' })
    const sess1 = makeSession({ id: 'sess-1', title: '会话 A', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', title: '会话 B', pinnedCardIds: [] })

    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (path === '/api/v1/agent/cards') return { cards: [cardA, cardB], snapshotAt: nowIso }
      if (path === '/api/v1/agent/catalog') return { tools: [], templates: [] }
      if (path === '/api/v1/agent/sessions' && method === 'GET') {
        return { sessions: [sess1, sess2] }
      }
      if (path === '/api/v1/agent/sessions/sess-1' && method === 'GET') {
        return { ...sess1, messages: [] }
      }
      if (path === '/api/v1/agent/sessions/sess-2' && method === 'GET') {
        return { ...sess2, messages: [] }
      }
      if (path === '/api/v1/agent/sessions/sess-2' && method === 'DELETE') {
        return { deleted: true, sessionId: 'sess-2' }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()

    agent.draftText.value = '会话 A 的草稿'
    agent.stageCard('tapd:1001')

    await agent.selectSession('sess-2')
    expect(agent.draftText.value).toBe('')
    expect(agent.stagedCardIds.value).toEqual([])

    agent.draftText.value = '会话 B 的草稿'
    agent.stageCard('tapd:1002')

    // 切回会话 A，草稿与暂存卡片完好保留
    await agent.selectSession('sess-1')
    expect(agent.draftText.value).toBe('会话 A 的草稿')
    expect(agent.stagedCardIds.value).toEqual(['tapd:1001'])

    // 切回会话 B 再删除会话 B，回到会话 A 仍互不干扰
    await agent.selectSession('sess-2')
    expect(agent.draftText.value).toBe('会话 B 的草稿')
    expect(agent.stagedCardIds.value).toEqual(['tapd:1002'])
    await agent.deleteSession('sess-2')
    expect(agent.activeSessionId.value).toBe('sess-1')
    expect(agent.draftText.value).toBe('会话 A 的草稿')
    expect(agent.stagedCardIds.value).toEqual(['tapd:1001'])
  })

  it('首次切换会话期间暴露 detailLoading，目录加载失败记录 catalogError 且支持重试恢复', async () => {
    const sess1 = makeSession({ id: 'sess-1', title: '会话 1', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', title: '会话 2', pinnedCardIds: [] })
    let catalogAttempt = 0
    let resolveDetail2!: (val: AgentSessionDetail) => void
    const detail2Promise = new Promise<AgentSessionDetail>((resolve) => {
      resolveDetail2 = resolve
    })

    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess1, sess2] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess1, messages: [] }
      if (path === '/api/v1/agent/sessions/sess-2') return detail2Promise
      if (path === '/api/v1/agent/catalog') {
        catalogAttempt += 1
        if (catalogAttempt === 1) throw new Error('网络超时')
        return {
          tools: [
            {
              name: 'get_board',
              fullName: 'mcp__devtask__get_board',
              labelZh: '获取需求看板',
              category: 'tapd',
              categoryLabel: 'TAPD',
              risk: 'read_auto',
              requiresApproval: false,
              description: '读取看板数据',
            },
          ],
          templates: [],
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()
    expect(agent.catalogError.value).toBe('网络超时')
    expect(agent.catalogTools.value).toHaveLength(0)

    // 重试加载目录恢复
    await agent.refreshCatalog()
    expect(agent.catalogError.value).toBe('')
    expect(agent.catalogTools.value).toHaveLength(1)

    // 首次切换会话 2 期间 detailLoading 为 true，完成后复位 false
    const selectPromise = agent.selectSession('sess-2')
    expect(agent.detailLoading.value).toBe(true)
    resolveDetail2({ ...sess2, messages: [] })
    await selectPromise
    expect(agent.detailLoading.value).toBe(false)
  })

  it('切页回来加载活跃 streaming 会话时自动轮询直至终态，并支持具名错误重试', async () => {
    vi.useFakeTimers()
    try {
      const sessStreaming = makeSession({ id: 'sess-live', status: 'streaming', pinnedCardIds: [] })
      const sessDone = makeSession({ id: 'sess-live', status: 'idle', pinnedCardIds: [] })
      let detailCalls = 0

      mockedApiRequest.mockImplementation(async (path: string) => {
        if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
        if (path === '/api/v1/agent/catalog') return { tools: [], templates: [] }
        if (path === '/api/v1/agent/sessions') return { sessions: [sessStreaming] }
        if (path === '/api/v1/agent/sessions/sess-live') {
          detailCalls += 1
          if (detailCalls === 1) {
            return { ...sessStreaming, messages: [] }
          }
          return {
            ...sessDone,
            messages: [
              {
                id: 'msg-final',
                sessionId: 'sess-live',
                role: 'assistant',
                content: '后台轮次已完成',
                citedCards: [],
                toolCalls: [],
                status: 'done',
                createdAt: nowIso,
              },
            ],
          }
        }
        throw new Error(`Unexpected path: ${path}`)
      })

      const agent = useBearAgent()
      await agent.initialize()
      expect(agent.activeSession.value?.status).toBe('streaming')
      expect(detailCalls).toBe(1)

      // 推进 1.5s 轮询定时器，自动拉到终态并停止轮询
      await vi.advanceTimersByTimeAsync(1_600)
      expect(detailCalls).toBe(2)
      expect(agent.activeSession.value?.status).toBe('idle')
      expect(agent.activeMessages.value[0]?.content).toBe('后台轮次已完成')

      // 再推进 5s 不再触发多余请求
      await vi.advanceTimersByTimeAsync(5_000)
      expect(detailCalls).toBe(2)
      agent.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('发送失败不挂无效重试按钮，加载详情失败挂载具名「重试加载会话」', async () => {
    const sess1 = makeSession({ id: 'sess-1', pinnedCardIds: [] })
    const sess2 = makeSession({ id: 'sess-2', pinnedCardIds: [] })
    let sess2Attempts = 0

    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/catalog') return { tools: [], templates: [] }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess1, sess2] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess1, messages: [] }
      if (path === '/api/v1/agent/sessions/sess-2') {
        sess2Attempts += 1
        if (sess2Attempts === 1) throw new Error('会话详情拉取失败')
        return { ...sess2, messages: [] }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()

    await agent.selectSession('sess-2')
    expect(agent.error.value).toBe('会话详情拉取失败')
    expect(agent.errorRetryLabel.value).toBe('重试加载会话')
    expect(agent.errorRetryAction.value).not.toBeNull()

    await agent.retryLastError()
    expect(agent.error.value).toBe('')
    expect(sess2Attempts).toBe(2)
  })

  it('离线历史卡禁止加入本次引用，忙态切换模型支持预约并在轮次结束后自动生效', async () => {
    const liveCard = makeCard({ cardId: 'tapd:live-1' })
    const sessBusy = makeSession({
      id: 'sess-busy',
      model: 'auto',
      status: 'awaiting_approval',
      pinnedCardIds: ['tapd:offline-old'],
    })
    const patchedSession: AgentSession = { ...sessBusy, model: 'kimi-k3.1-pro-hi', status: 'idle' }
    let patchedModelBody: Record<string, unknown> | undefined

    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (path === '/api/v1/agent/cards') return { cards: [liveCard], snapshotAt: nowIso }
      if (path === '/api/v1/agent/catalog') return { tools: [], templates: [] }
      if (path === '/api/v1/agent/sessions' && method === 'GET') return { sessions: [sessBusy] }
      if (path === '/api/v1/agent/sessions/sess-busy' && method === 'GET') {
        return { ...sessBusy, messages: [] }
      }
      if (path === '/api/v1/agent/sessions/sess-busy' && method === 'PATCH') {
        patchedModelBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return patchedSession
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()

    // F1: 离线历史卡片拒绝附着到 stagedCardIds
    expect(agent.isCardLive('tapd:offline-old')).toBe(false)
    expect(agent.stageCard('tapd:offline-old')).toBe(false)
    expect(agent.stagedCardIds.value).toEqual([])
    expect(agent.stageCard('tapd:live-1')).toBe(true)
    expect(agent.stagedCardIds.value).toEqual(['tapd:live-1'])

    // F3: 忙态/待审批下预约切换模型，不立即发 PATCH
    const queued = await agent.selectModel('kimi-k3.1-pro-hi')
    expect(queued).toEqual({ applied: 'queued', model: 'kimi-k3.1-pro-hi' })
    expect(agent.pendingModel.value).toBe('kimi-k3.1-pro-hi')
    expect(patchedModelBody).toBeUndefined()

    // 空闲态立即 PATCH 生效
    await agent.setModel('kimi-k3.1-pro-hi')
    expect(patchedModelBody).toEqual({ model: 'kimi-k3.1-pro-hi' })
    expect(agent.activeModel.value).toBe('kimi-k3.1-pro-hi')
    expect(agent.pendingModel.value).toBe('')
    agent.dispose()
  })

  it('消费 usage_update SSE 实时刷新会话上下文容量与积分，并在 catalog 加载模型上限', async () => {
    const sess = makeSession({ id: 'sess-usage', model: 'glm-5.3' })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/catalog') {
        return {
          tools: [],
          templates: [],
          models: [{ id: 'glm-5.3', maxInputTokens: 200_000, credits: 'x1.00' }],
        }
      }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-usage') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const ssePayload = [
      `event: usage_update\ndata: ${JSON.stringify({
        type: 'usage_update',
        sessionId: 'sess-usage',
        messageId: 'asst-1',
        usage: {
          contextUsed: 42_000,
          contextWindow: 200_000,
          credits: 1.5,
          creditStatus: 'known',
          lastTurnCredits: 1.5,
          billedTokens: {
            inputTokens: 42_000,
            outputTokens: 300,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
          modelCalls: 1,
          updatedAt: nowIso,
        },
      } satisfies AgentSseEvent)}\n\n`,
      `event: turn_done\ndata: ${JSON.stringify({
        type: 'turn_done',
        sessionId: 'sess-usage',
        userMessage: {
          id: 'user-1',
          sessionId: 'sess-usage',
          role: 'user',
          content: '检查状态',
          citedCards: [],
          toolCalls: [],
          status: 'done',
          createdAt: nowIso,
        },
        assistantMessage: {
          id: 'asst-1',
          sessionId: 'sess-usage',
          role: 'assistant',
          content: '已完成',
          citedCards: [],
          toolCalls: [],
          status: 'done',
          createdAt: nowIso,
        },
        session: {
          ...sess,
          usage: {
            contextUsed: 42_500,
            contextWindow: 200_000,
            credits: 1.5,
            creditStatus: 'known',
            lastTurnCredits: 1.5,
            billedTokens: {
              inputTokens: 42_000,
              outputTokens: 350,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
            modelCalls: 1,
            updatedAt: nowIso,
          },
        },
      } satisfies AgentSseEvent)}\n\n`,
    ].join('')

    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload))
        controller.close()
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 })),
    )

    const agent = useBearAgent()
    await agent.initialize()
    expect(agent.catalogModels.value).toEqual([
      { id: 'glm-5.3', maxInputTokens: 200_000, credits: 'x1.00' },
    ])

    await agent.sendMessage('检查状态')
    expect(agent.activeSession.value?.usage?.contextUsed).toBe(42_500)
    expect(agent.activeSession.value?.usage?.contextWindow).toBe(200_000)
    expect(agent.activeSession.value?.usage?.credits).toBe(1.5)
    agent.dispose()
  })

  it('支持 /compact 上下文压缩与 /clear 清空会话上下文', async () => {
    const sess = makeSession({
      sdkSessionId: 'sdk-s1',
      pinnedCardIds: ['tapd:100'],
      usage: {
        contextUsed: 95_000,
        contextWindow: 200_000,
        creditStatus: 'known',
        credits: 2,
        billedTokens: {
          inputTokens: 95_000,
          outputTokens: 500,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
        modelCalls: 3,
        updatedAt: nowIso,
      },
    })

    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        return {
          ...sess,
          messages: [
            {
              id: 'm1',
              sessionId: 'sess-1',
              role: 'user',
              content: 'hello',
              citedCards: [],
              toolCalls: [],
              status: 'done',
              createdAt: nowIso,
            },
          ],
        }
      }
      if (path === '/api/v1/agent/sessions/sess-1/clear' && init?.method === 'POST') {
        return {
          cleared: true,
          session: {
            ...sess,
            sdkSessionId: undefined,
            usage: undefined,
          },
        }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const compactDoneEvent: AgentSseEvent = {
      type: 'turn_done',
      sessionId: 'sess-1',
      userMessage: {
        id: 'u-cmp',
        sessionId: 'sess-1',
        role: 'user',
        content: '/compact 保留关键报错',
        citedCards: [],
        toolCalls: [],
        status: 'done',
        createdAt: nowIso,
      },
      assistantMessage: {
        id: 'a-cmp',
        sessionId: 'sess-1',
        role: 'assistant',
        content: '已完成上下文压缩（95,000 → 12,000 tokens）。',
        citedCards: [],
        toolCalls: [],
        status: 'done',
        createdAt: nowIso,
      },
      session: {
        ...sess,
        usage: {
          ...sess.usage!,
          contextUsed: 12_000,
        },
      },
    }

    const encoder = new TextEncoder()
    const compactStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`event: turn_done\ndata: ${JSON.stringify(compactDoneEvent)}\n\n`),
        )
        controller.close()
      },
    })
    const fetchMock = vi.fn(async () => new Response(compactStream, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()

    const compactOk = await agent.compactContext('保留关键报错')
    expect(compactOk).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/agent/sessions/sess-1/compact',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ instructions: '保留关键报错' }),
      }),
    )
    expect(agent.activeSession.value?.usage?.contextUsed).toBe(12_000)

    const clearOk = await agent.clearActiveContext()
    expect(clearOk).toBe(true)
    expect(agent.activeMessages.value).toHaveLength(0)
    expect(agent.activeSession.value?.sdkSessionId).toBeUndefined()
    expect(agent.activeSession.value?.usage).toBeUndefined()

    // 清空后无 sdkSessionId，执行 /compact 应拦截并提示
    const blockedCompact = await agent.compactContext()
    expect(blockedCompact).toBe(false)
    expect(agent.error.value).toContain('尚无已建立的对话上下文')
    agent.dispose()
  })
})
