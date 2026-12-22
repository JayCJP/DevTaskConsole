import { beforeEach, describe, expect, it, vi } from 'vitest'
import { collectMessageText, type AgentMessage, type AgentMessagePart } from '@devtask/shared'
import type {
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
import { recomputeMessageTurnStatus, useBearAgent } from './useBearAgent'
import { notifyWorkspacesUpdated } from './useWorkspaceEvents'
import { toolCallsOf } from '../utils/agent-parts'

vi.mock('./useWorkspaceEvents', () => ({
  notifyWorkspacesUpdated: vi.fn(),
}))

const mockedNotifyWorkspacesUpdated = vi.mocked(notifyWorkspacesUpdated)

const mockedApiRequest = vi.mocked(apiRequest)
const mockedReadToken = vi.mocked(readConsoleToken)

const nowIso = '2026-12-10T10:00:00.000Z'

/**
 * 构造用户消息（单个 text 片段，按方案统一约定 `u:<messageId>`）。
 * @param id 消息 id
 * @param sessionId 会话 id
 * @param text 用户输入文本
 * @param overrides 可选覆盖字段
 * @returns 用户消息对象
 */
function makeUserMessage(
  id: string,
  sessionId: string,
  text: string,
  overrides: Partial<AgentMessage> = {},
): AgentMessage {
  return {
    id,
    sessionId,
    role: 'user',
    parts: [{ type: 'text', id: `u:${id}`, text }],
    citedCards: [],
    status: 'done',
    createdAt: nowIso,
    ...overrides,
  }
}

/**
 * 构造助手消息（默认空 parts，可传入片段列表）。
 * @param id 消息 id
 * @param sessionId 会话 id
 * @param parts 消息片段
 * @param overrides 可选覆盖字段
 * @returns 助手消息对象
 */
function makeAssistantMessage(
  id: string,
  sessionId: string,
  parts: AgentMessagePart[],
  overrides: Partial<AgentMessage> = {},
): AgentMessage {
  return {
    id,
    sessionId,
    role: 'assistant',
    parts,
    citedCards: [],
    status: 'done',
    createdAt: nowIso,
    ...overrides,
  }
}

/**
 * 构造文本片段。
 * @param id 片段 id
 * @param text 文本内容
 * @returns 文本片段
 */
function textPart(id: string, text = ''): AgentMessagePart {
  return { type: 'text', id, text }
}

/**
 * 构造工具片段。
 * @param toolCall 工具调用
 * @returns 工具片段
 */
function toolPart(toolCall: AgentToolCall): AgentMessagePart {
  return { type: 'tool', id: toolCall.id, toolCall }
}

/**
 * 构造推理思考片段（默认流式中，可覆盖）。
 * @param id 片段 id
 * @param overrides 可选覆盖字段
 * @returns 推理片段
 */
function reasoningPart(
  id: string,
  overrides: Partial<Extract<AgentMessagePart, { type: 'reasoning' }>> = {},
): AgentMessagePart {
  return {
    type: 'reasoning',
    id,
    text: '',
    status: 'streaming',
    startedAt: nowIso,
    ...overrides,
  }
}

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
  it('工作区变更工具 done 只广播一次，非白名单工具不广播', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const initCall: AgentToolCall = {
      id: 'tc-ws-1',
      toolName: 'init_workspace',
      source: 'devtask_mcp',
      risk: 'confirm_required',
      status: 'done',
      summary: '初始化工作区',
      paramsPreview: '{}',
    }
    const unrelatedCall: AgentToolCall = {
      id: 'tc-list',
      toolName: 'list_workspaces',
      source: 'devtask_mcp',
      risk: 'read_auto',
      status: 'done',
      summary: '列出工作区',
      paramsPreview: '{}',
    }
    const userMessage = makeUserMessage('msg-u-ws', 'sess-1', '创建工作区')
    const assistantMessage = makeAssistantMessage('msg-a-ws', 'sess-1', [], { status: 'done' })
    const ssePayload = [
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a-ws',
        index: 0,
        part: toolPart(initCall),
      }),
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a-ws',
        index: 0,
        part: toolPart(initCall),
      }),
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a-ws',
        index: 1,
        part: toolPart(unrelatedCall),
      }),
      encodeSseEvent({
        type: 'turn_done',
        sessionId: 'sess-1',
        userMessage,
        assistantMessage,
        session: sess,
      }),
    ].join('')
    const fetchMock = vi.fn(async () => createSseResponse([ssePayload]))
    vi.stubGlobal('fetch', fetchMock)
    mockedNotifyWorkspacesUpdated.mockClear()

    const agent = useBearAgent()
    await agent.initialize()
    agent.draftText.value = '创建工作区'
    await agent.sendMessage()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockedNotifyWorkspacesUpdated).toHaveBeenCalledTimes(1)
  })

  it('编辑用户消息后重发：截断目标及其后的本地消息并调用编辑接口', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    const priorUser = makeUserMessage('msg-u0', 'sess-1', '第一轮问题')
    const priorAssistant = makeAssistantMessage('msg-a0', 'sess-1', [textPart('t0', '第一轮回答')])
    const targetUser = makeUserMessage('msg-u1', 'sess-1', '原始问题')
    const oldAssistant = makeAssistantMessage('msg-a1-old', 'sess-1', [
      textPart('t1-old', '旧回答'),
    ])
    const detail = { ...sess, messages: [priorUser, priorAssistant, targetUser, oldAssistant] }

    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return detail
      throw new Error(`Unexpected path: ${path}`)
    })

    const editedUser = makeUserMessage('msg-u1-new', 'sess-1', '修改后的问题')
    const newAssistant = makeAssistantMessage('msg-a2', 'sess-1', [textPart('t2', '新回答')])
    const updatedSession: AgentSession = { ...sess, status: 'idle' }
    const ssePayload = encodeSseEvent({
      type: 'turn_done',
      sessionId: 'sess-1',
      userMessage: editedUser,
      assistantMessage: newAssistant,
      session: updatedSession,
    })
    const fetchMock = vi.fn(async () => createSseResponse([ssePayload]))
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()
    expect(agent.activeMessages.value.map((msg) => msg.id)).toEqual([
      'msg-u0',
      'msg-a0',
      'msg-u1',
      'msg-a1-old',
    ])

    const ok = await agent.editAndResendMessage('msg-u1', '  修改后的问题  ')
    expect(ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/agent/sessions/sess-1/messages/msg-u1/edit')
    expect(JSON.parse(String(init.body))).toEqual({ content: '修改后的问题', cardIds: [] })
    expect(agent.activeMessages.value.map((msg) => msg.id)).toEqual([
      'msg-u0',
      'msg-a0',
      'msg-u1-new',
      'msg-a2',
    ])
    expect(agent.activeMessages.value.map((msg) => collectMessageText(msg))).toEqual([
      '第一轮问题',
      '第一轮回答',
      '修改后的问题',
      '新回答',
    ])
  })

  it('编辑重发前置校验失败或 HTTP 失败时回滚为完整原消息列表', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    const targetUser = makeUserMessage('msg-u1', 'sess-1', '原始问题')
    const oldAssistant = makeAssistantMessage('msg-a1-old', 'sess-1', [
      textPart('t1-old', '旧回答'),
    ])
    const detail = { ...sess, messages: [targetUser, oldAssistant] }

    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return detail
      throw new Error(`Unexpected path: ${path}`)
    })

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'AGENT_SESSION_BUSY', message: '会话正忙' } }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()

    expect(await agent.editAndResendMessage('msg-u1', '   ')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await agent.editAndResendMessage('msg-a1-old', '编辑助手消息')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    expect(await agent.editAndResendMessage('msg-u1', '修改后的问题')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(agent.activeMessages.value.map((msg) => msg.id)).toEqual(['msg-u1', 'msg-a1-old'])
  })

  it('携带 x-devtask-token 发送消息并归并 part、part_delta、tool 快照与 turn_done', async () => {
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
    const persistedUser = makeUserMessage('msg-u1', 'sess-1', '检查状态', { citedCards: [card] })
    const persistedAssistant = makeAssistantMessage(
      'msg-a1',
      'sess-1',
      [textPart('t:step-1:1', '已完成检查，实例运行正常。'), toolPart(doneTool)],
      { status: 'done' },
    )
    const updatedSession: AgentSession = {
      ...sess,
      pinnedCardIds: [card.cardId],
      status: 'idle',
      updatedAt: '2026-12-10T10:01:00.000Z',
    }

    const ssePayload =
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 0,
        part: reasoningPart('r:step-1:0', { status: 'streaming' }),
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        partId: 'r:step-1:0',
        delta: '先确认工具结果',
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 1,
        part: toolPart(runningTool),
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 1,
        part: toolPart(doneTool),
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 2,
        part: textPart('t:step-1:1', ''),
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        partId: 't:step-1:1',
        delta: '已完成检查，',
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        partId: 't:step-1:1',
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
    expect(agent.activeMessages.value[1]?.id).toBe('msg-a1')
    expect(agent.activeMessages.value[1]?.status).toBe('done')
    expect(collectMessageText(agent.activeMessages.value[1]!)).toBe('已完成检查，实例运行正常。')
    // 终态以服务端 assistantMessage.parts 为准（包含 done 的工具快照）
    expect(toolCallsOf(agent.activeMessages.value[1]!.parts)[0]?.status).toBe('done')
    expect(agent.activeSession.value?.pinnedCardIds).toEqual([card.cardId])
  })

  it('part/part_delta 流式累积推理与文本片段、按 part.id 幂等覆盖，turn_done 后采用服务端 parts', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const persistedAssistant = makeAssistantMessage(
      'msg-cb',
      'sess-1',
      [
        reasoningPart('r:step-1:0', {
          text: '先想一想',
          status: 'done',
          durationMs: 1200,
          finishedAt: nowIso,
        }),
        textPart('t:step-1:1', '这是叙述段。'),
        { type: 'openui', id: 'tool:tc-ui', text: 'root = Metric("实例数", 3)', status: 'done' },
      ],
      { status: 'done' },
    )
    const ssePayload =
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        index: 0,
        part: reasoningPart('r:step-1:0'),
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        partId: 'r:step-1:0',
        delta: '先想',
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        partId: 'r:step-1:0',
        delta: '一想',
      }) +
      // 迟到短快照（status=done）不应覆盖已累积的更长的推理文本
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        index: 0,
        part: reasoningPart('r:step-1:0', { status: 'done', text: '先想' }),
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        index: 1,
        part: textPart('t:step-1:1', ''),
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        partId: 't:step-1:1',
        delta: '这是叙述',
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        partId: 't:step-1:1',
        delta: '段。',
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        index: 2,
        part: { type: 'openui', id: 'tool:tc-ui', text: 'root = ', status: 'streaming' },
      }) +
      encodeSseEvent({
        type: 'part_delta',
        sessionId: 'sess-1',
        messageId: 'msg-cb',
        partId: 'tool:tc-ui',
        delta: 'Metric("实例数", 3)',
      }) +
      encodeSseEvent({
        type: 'turn_done',
        sessionId: 'sess-1',
        userMessage: makeUserMessage('msg-u-cb', 'sess-1', '展示指标'),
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
    expect(assistant?.status).toBe('done')
    expect(assistant?.parts).toEqual(persistedAssistant.parts)
    expect(assistant?.parts.map((p) => p.id)).toEqual(['r:step-1:0', 't:step-1:1', 'tool:tc-ui'])
  })

  it('流式过程中实时累积 parts（part_delta 占位兜底、乱序 index 排序），且不等待 turn_done', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })
    const sse = createControllableSseStream()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sse.response),
    )
    const agent = useBearAgent()
    await agent.initialize()
    const sendPromise = agent.sendMessage('流式检查')
    await flushMicrotasks()

    // 乐观占位：用户消息为单 text 片段，助手消息 parts 为空且 streaming
    expect(agent.activeMessages.value).toHaveLength(2)
    expect(agent.activeMessages.value[0]?.parts).toEqual([
      { type: 'text', id: `u:${agent.activeMessages.value[0]!.id}`, text: '流式检查' },
    ])
    expect(agent.activeMessages.value[1]?.parts).toEqual([])
    expect(agent.activeMessages.value[1]?.status).toBe('streaming')

    // delta 先于 part 到达：按前缀建占位片段（r: → reasoning streaming，startedAt=now）
    sse.push({
      type: 'part_delta',
      sessionId: 'sess-1',
      messageId: 'msg-live',
      partId: 'r:step-1:0',
      delta: '思考中',
    })
    await flushMicrotasks()
    const liveAssistant = agent.activeMessages.value[1]!
    expect(liveAssistant.parts).toHaveLength(1)
    expect(liveAssistant.parts[0]).toMatchObject({
      type: 'reasoning',
      id: 'r:step-1:0',
      text: '思考中',
      status: 'streaming',
    })
    expect(liveAssistant.status).toBe('streaming')

    // 文本片段：index=1 新建，随后 delta 追加
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-live',
      index: 1,
      part: textPart('t:step-1:1', ''),
    })
    sse.push({
      type: 'part_delta',
      sessionId: 'sess-1',
      messageId: 'msg-live',
      partId: 't:step-1:1',
      delta: '你好',
    })
    await flushMicrotasks()
    expect(collectMessageText(agent.activeMessages.value[1]!)).toBe('你好')

    sse.push({
      type: 'turn_done',
      sessionId: 'sess-1',
      userMessage: makeUserMessage('msg-u', 'sess-1', '流式检查'),
      assistantMessage: makeAssistantMessage('msg-live', 'sess-1', [
        reasoningPart('r:step-1:0', { text: '思考中', status: 'done' }),
        textPart('t:step-1:1', '你好'),
      ]),
      session: { ...sess, status: 'idle' },
    })
    sse.close()
    await sendPromise
    expect(agent.activeSession.value?.status).toBe('idle')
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
          userMessage: makeUserMessage(`u-${fetchBodies.length}`, 'sess-1', body.content, {
            citedCards: body.cardIds.length > 0 ? [card] : [],
          }),
          assistantMessage: makeAssistantMessage(
            `a-${fetchBodies.length}`,
            'sess-1',
            [textPart(`t:${fetchBodies.length}`, '已处理')],
            { status: 'done' },
          ),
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
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      index: 0,
      part: toolPart({
        id: 'tc-bash',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        summary: '查看工作区改动',
        paramsPreview: 'git status -sb',
        approvalId: 'appr-1',
        approval: approvalRecord,
      }),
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

    // resolveApproval 提交前先验证：审批通过后本地乐观回写（parts 中 toolCall.status → approved）
    const approvePromise = agent.resolveApproval('appr-1', 'approve')
    const ok = await approvePromise
    expect(ok).toBe(true)
    expect(agent.pendingApprovals.value).toHaveLength(0)
    const locallyApproved = toolCallsOf(agent.activeMessages.value[1]!.parts)[0]
    expect(locallyApproved?.status).toBe('approved')
    expect(locallyApproved?.approval?.status).toBe('approved')
    expect(agent.activeMessages.value[1]?.status).toBe('streaming')
    expect(agent.activeSession.value?.status).toBe('streaming')

    // 服务端随后推送的 part 快照以服务端为准覆盖乐观回写（这里服务端给出 done + 结果预览）
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      index: 0,
      part: toolPart({
        id: 'tc-bash',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'done',
        paramsPreview: 'git status -sb',
        resultPreview: 'nothing to commit',
        approvalId: 'appr-1',
      }),
    })
    await flushMicrotasks()
    const serverOverridden = toolCallsOf(agent.activeMessages.value[1]!.parts)[0]
    expect(serverOverridden?.status).toBe('done')
    expect(serverOverridden?.resultPreview).toBe('nothing to commit')

    sse.push({
      type: 'turn_done',
      sessionId: 'sess-1',
      userMessage: makeUserMessage('msg-u1', 'sess-1', '帮我执行 git status'),
      assistantMessage: makeAssistantMessage(
        'msg-a1',
        'sess-1',
        [
          toolPart({
            id: 'tc-bash',
            toolName: 'Bash',
            source: 'native',
            risk: 'native_confirm',
            status: 'done',
            paramsPreview: 'git status -sb',
            resultPreview: 'nothing to commit',
            approvalId: 'appr-1',
          }),
          textPart('t:step-1:1', '工作区干净。'),
        ],
        { status: 'done' },
      ),
      session: { ...sess, status: 'idle' },
    })
    sse.close()
    await sendPromise

    expect(agent.isBusy.value).toBe(false)
    expect(agent.activeSession.value?.status).toBe('idle')
    expect(collectMessageText(agent.activeMessages.value[1]!)).toBe('工作区干净。')
  })

  it('part(tool running) 不改变消息状态；part(tool awaiting_approval) 推导消息与会话为 awaiting_approval；回落快照收敛回 streaming', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      if (path === '/api/v1/agent/approvals/appr-sync' && init?.method === 'POST') {
        return {
          approvalId: 'appr-sync',
          sessionId: 'sess-1',
          toolCallId: 'tc-write',
          decision: 'reject',
          status: 'rejected',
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
    const sendPromise = agent.sendMessage('写个文件')
    await flushMicrotasks()

    // 1) tool running：消息与会话保持 streaming
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      index: 0,
      part: toolPart({
        id: 'tc-write',
        toolName: 'Write',
        source: 'native',
        risk: 'native_confirm',
        status: 'running',
        paramsPreview: '{}',
      }),
    })
    await flushMicrotasks()
    expect(agent.activeMessages.value[1]?.status).toBe('streaming')
    expect(agent.activeSession.value?.status).toBe('streaming')
    expect(agent.pendingApprovals.value).toHaveLength(0)

    // 2) tool awaiting_approval：消息与会话推导为 awaiting_approval
    const approvalRecord = {
      approvalId: 'appr-sync',
      toolCallId: 'tc-write',
      toolName: 'Write',
      risk: 'native_confirm' as const,
      status: 'pending' as const,
      paramsPreview: '{}',
      requestedAt: nowIso,
      expiresAt: '2026-12-10T10:05:00.000Z',
    }
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      index: 0,
      part: toolPart({
        id: 'tc-write',
        toolName: 'Write',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        paramsPreview: '{}',
        approvalId: 'appr-sync',
        approval: approvalRecord,
      }),
    })
    await flushMicrotasks()
    expect(agent.activeMessages.value[1]?.status).toBe('awaiting_approval')
    expect(agent.activeSession.value?.status).toBe('awaiting_approval')
    expect(agent.pendingApprovals.value).toHaveLength(1)
    expect(agent.isBusy.value).toBe(true)

    // 3) 审批被拒后服务端推送 rejected 快照：消息与会话从 awaiting_approval 回落 streaming
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      index: 0,
      part: toolPart({
        id: 'tc-write',
        toolName: 'Write',
        source: 'native',
        risk: 'native_confirm',
        status: 'rejected',
        paramsPreview: '{}',
        approvalId: 'appr-sync',
        approval: { ...approvalRecord, status: 'rejected', decision: 'reject', decidedAt: nowIso },
      }),
    })
    await flushMicrotasks()
    expect(agent.activeMessages.value[1]?.status).toBe('streaming')
    expect(agent.activeSession.value?.status).toBe('streaming')
    expect(agent.pendingApprovals.value).toHaveLength(0)

    // 4) 终态后迟到的 part / part_delta 一律忽略
    sse.push({
      type: 'turn_aborted',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      reason: '用户主动停止',
      assistantMessage: makeAssistantMessage(
        'msg-sync',
        'sess-1',
        [textPart('t:final', '已放弃写入')],
        { status: 'aborted' },
      ),
      session: { ...sess, status: 'aborted' },
    })
    sse.push({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      index: 5,
      part: textPart('t:late', '迟到片段'),
    })
    sse.push({
      type: 'part_delta',
      sessionId: 'sess-1',
      messageId: 'msg-sync',
      partId: 't:final',
      delta: '迟到增量',
    })
    sse.close()
    await sendPromise

    expect(agent.activeSession.value?.status).toBe('aborted')
    const finalMsg = agent.activeMessages.value[1]!
    expect(finalMsg.status).toBe('aborted')
    expect(finalMsg.parts.map((p) => p.id)).toEqual(['t:final'])
    expect(collectMessageText(finalMsg)).toBe('已放弃写入')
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
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      index: 0,
      part: toolPart({
        id: 'tc-ask',
        toolName: 'AskUserQuestion',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        paramsPreview: '{}',
        approvalId: 'appr-ask',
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
      }),
    })
    await flushMicrotasks()

    const ok = await agent.resolveApproval('appr-ask', 'approve', undefined, {
      '构建哪个应用？': 'customerservice',
    })
    expect(ok).toBe(true)
    // 乐观回写：parts 中匹配 tool 片段更新为 approved + approval 终态（answers 由服务端快照携带）
    const askTool = toolCallsOf(agent.activeMessages.value[1]!.parts)[0]
    expect(askTool?.status).toBe('approved')
    expect(askTool?.approval?.status).toBe('approved')
    expect(askTool?.approval?.decision).toBe('approve')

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

    // 切回会话 1 并主动停止生成（服务端推送完整 turn_aborted，assistantMessage 必填）
    await agent.selectSession('sess-1')
    expect(agent.isBusy.value).toBe(true)
    const aborted = await agent.abortCurrentTurn('sess-1')
    expect(aborted).toBe(true)
    sse1.push({
      type: 'turn_aborted',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      reason: '用户主动停止',
      assistantMessage: makeAssistantMessage(
        'msg-a1',
        'sess-1',
        [reasoningPart('r:step-1:0', { text: '思考到一半', status: 'aborted', durationMs: 500 })],
        { status: 'aborted' },
      ),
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
      userMessage: makeUserMessage('u2', 'sess-2', '在会话 2 提问'),
      assistantMessage: makeAssistantMessage('a2', 'sess-2', [textPart('t:2', '会话 2 回复完成')]),
      session: { ...sess2, status: 'idle' },
    })
    sse2.close()
    await send2

    expect(agent.isSessionBusy('sess-2')).toBe(false)
  })

  it('本地停止且未收到终态事件时以 finalizeLocallyAbortedTurn 闭合片段与状态，不再合成 SSE 事件', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/catalog') return { tools: [], templates: [] }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      if (path === '/api/v1/agent/sessions/sess-1/abort' && init?.method === 'POST') {
        return { sessionId: 'sess-1', aborted: true, status: 'aborted' }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })
    // 可被中断的 SSE 流：推完 part 后挂起；服务端未能在 1.5s 内发出终态事件时本地 abort 兜底
    const encoder = new TextEncoder()
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    let abortSignal: AbortSignal | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      abortSignal = init?.signal ?? undefined
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const agent = useBearAgent()
    await agent.initialize()
    const sendPromise = agent.sendMessage('执行长任务')
    await flushMicrotasks()

    // 监听 signal 的 abort：真实 fetch 在 abort 时会以 AbortError 拒绝 Reader
    abortSignal?.addEventListener('abort', () => {
      streamController.error(new DOMException('The operation was aborted.', 'AbortError'))
    })

    streamController.enqueue(
      encoder.encode(
        encodeSseEvent({
          type: 'part',
          sessionId: 'sess-1',
          messageId: 'msg-local',
          index: 0,
          part: reasoningPart('r:step-1:0', { text: '推理到一半', status: 'streaming' }),
        }) +
          encodeSseEvent({
            type: 'part',
            sessionId: 'sess-1',
            messageId: 'msg-local',
            index: 1,
            part: toolPart({
              id: 'tc-run',
              toolName: 'Bash',
              source: 'native',
              risk: 'native_confirm',
              status: 'running',
              paramsPreview: '{}',
            }),
          }) +
          encodeSseEvent({
            type: 'part',
            sessionId: 'sess-1',
            messageId: 'msg-local',
            index: 2,
            part: { type: 'task', id: 'task:t1', taskId: 't1', title: '子任务', status: 'running' },
          }),
      ),
    )
    await flushMicrotasks()

    vi.useFakeTimers()
    try {
      // 停止生成：/abort 返回 aborted=true 时延迟 1.5s 兜底 abort；期间服务端未发出终态事件
      await agent.abortCurrentTurn('sess-1')
      await vi.advanceTimersByTimeAsync(1_500)
      await sendPromise
    } finally {
      vi.useRealTimers()
    }

    const assistant = agent.activeMessages.value[1]!
    expect(assistant.status).toBe('aborted')
    expect(assistant.parts[0]).toMatchObject({ type: 'reasoning', status: 'aborted' })
    expect((assistant.parts[0] as { finishedAt?: string }).finishedAt).toBeTruthy()
    expect((assistant.parts[1] as { toolCall: { status: string } }).toolCall.status).toBe('aborted')
    expect((assistant.parts[2] as { status: string }).status).toBe('stopped')
    expect(agent.activeSession.value?.status).toBe('aborted')
    expect(agent.isBusy.value).toBe(false)
    expect(agent.error.value).toBe('')
    agent.dispose()
  })

  it('part(tool) 推送超时终态快照与 turn_error（assistantMessage 必填）时正确更新工具状态与错误提示', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const approvalRecord = {
      approvalId: 'appr-timeout',
      toolCallId: 'tc-deploy',
      toolName: 'devtask.deploy_multiple',
      risk: 'confirm_required' as const,
      status: 'pending' as const,
      paramsPreview: '{"env":"pre"}',
      requestedAt: nowIso,
      expiresAt: nowIso,
    }
    const timedOutTool: AgentToolCall = {
      id: 'tc-deploy',
      toolName: 'devtask.deploy_multiple',
      source: 'devtask_mcp',
      risk: 'confirm_required',
      status: 'rejected',
      paramsPreview: '{"env":"pre"}',
      approvalId: 'appr-timeout',
      approval: {
        ...approvalRecord,
        status: 'timed_out',
        decidedAt: nowIso,
        reason: '审批超时自动拒绝',
      },
    }
    const errorAssistant = makeAssistantMessage('msg-a1', 'sess-1', [toolPart(timedOutTool)], {
      status: 'aborted',
    })
    const ssePayload =
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 0,
        part: toolPart({
          id: 'tc-deploy',
          toolName: 'devtask.deploy_multiple',
          source: 'devtask_mcp',
          risk: 'confirm_required',
          status: 'awaiting_approval',
          paramsPreview: '{"env":"pre"}',
          approvalId: 'appr-timeout',
          approval: approvalRecord,
        }),
      }) +
      encodeSseEvent({
        type: 'part',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        index: 0,
        part: toolPart(timedOutTool),
      }) +
      encodeSseEvent({
        type: 'turn_error',
        sessionId: 'sess-1',
        messageId: 'msg-a1',
        code: 'AGENT_EXECUTION_ERROR',
        message: '模型调用超时',
        assistantMessage: errorAssistant,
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
    const tc = toolCallsOf(agent.activeMessages.value[1]!.parts)[0]
    expect(tc?.status).toBe('rejected')
    expect(tc?.approval?.status).toBe('timed_out')
    expect(agent.activeMessages.value[1]?.status).toBe('aborted')
    expect(agent.pendingApprovals.value).toHaveLength(0)
  })

  it('审批提交返回 404（服务重启已中断）时中止僵持 SSE、刷新会话详情并移除陈旧审批卡', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    const approvalRecord = {
      approvalId: 'appr-gone',
      toolCallId: 'tc-init',
      toolName: 'mcp__devtask__init_workspace',
      risk: 'confirm_required' as const,
      status: 'pending' as const,
      paramsPreview: '{"workspace":"qa"}',
      requestedAt: nowIso,
      expiresAt: nowIso,
    }
    const recoveredAssistant = makeAssistantMessage(
      'msg-a1',
      'sess-1',
      [
        toolPart({
          id: 'tc-init',
          toolName: 'mcp__devtask__init_workspace',
          source: 'devtask_mcp',
          risk: 'confirm_required',
          status: 'aborted',
          paramsPreview: '{"workspace":"qa"}',
          approvalId: 'appr-gone',
          approval: {
            ...approvalRecord,
            status: 'aborted',
            decidedAt: nowIso,
            reason: '因服务重启已中断',
          },
        }),
        {
          type: 'notice',
          id: 'notice:restart-interrupted',
          kind: 'info',
          text: '[因服务重启已中断]',
        },
      ],
      { status: 'aborted' },
    )
    let approvalFailed = false
    let detailCalls = 0
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        detailCalls += 1
        if (!approvalFailed) return { ...sess, messages: [] }
        return {
          ...sess,
          status: 'aborted',
          messages: [
            makeUserMessage('msg-u1', 'sess-1', '为这个需求新建工作区绑定这个需求'),
            recoveredAssistant,
          ],
        }
      }
      if (path === '/api/v1/agent/approvals/appr-gone' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ decision: 'reject', reason: '先不要创建' })
        approvalFailed = true
        throw Object.assign(new Error('审批请求不存在：appr-gone'), { status: 404 })
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const encoder = new TextEncoder()
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    let abortSignal: AbortSignal | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        abortSignal = init?.signal ?? undefined
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }),
    )

    const agent = useBearAgent()
    await agent.initialize()
    const sendPromise = agent.sendMessage('为这个需求新建工作区绑定这个需求')
    await flushMicrotasks()
    abortSignal?.addEventListener('abort', () => {
      streamController.error(new DOMException('The operation was aborted.', 'AbortError'))
    })
    streamController.enqueue(
      encoder.encode(
        encodeSseEvent({
          type: 'part',
          sessionId: 'sess-1',
          messageId: 'msg-a1',
          index: 0,
          part: toolPart({
            id: 'tc-init',
            toolName: 'mcp__devtask__init_workspace',
            source: 'devtask_mcp',
            risk: 'confirm_required',
            status: 'awaiting_approval',
            paramsPreview: '{"workspace":"qa"}',
            approvalId: 'appr-gone',
            approval: approvalRecord,
          }),
        }),
      ),
    )
    await flushMicrotasks()
    expect(agent.pendingApprovals.value).toHaveLength(1)

    const ok = await agent.resolveApproval('appr-gone', 'reject', '先不要创建')
    await sendPromise
    expect(ok).toBe(false)
    expect(agent.error.value).toContain('审批请求不存在')
    expect(agent.error.value).toContain('审批已失效')
    expect(agent.errorRetryAction.value).toBeNull()
    expect(agent.pendingApprovals.value).toHaveLength(0)
    expect(agent.activeSession.value?.status).toBe('aborted')
    expect(agent.isBusy.value).toBe(false)
    expect(detailCalls).toBeGreaterThanOrEqual(2)
    const assistant = agent.activeMessages.value[1]!
    expect(assistant.status).toBe('aborted')
    expect(
      assistant.parts.some(
        (part) => part.type === 'notice' && part.text.includes('因服务重启已中断'),
      ),
    ).toBe(true)
    expect(toolCallsOf(assistant.parts)[0]).toMatchObject({
      status: 'aborted',
      approvalId: 'appr-gone',
      approval: { status: 'aborted', reason: '因服务重启已中断' },
    })
    agent.dispose()
  })

  it('SSE 流无终态结束时释放控制器后启动轮询，并同步服务端重启恢复后的中断状态', async () => {
    const sess = makeSession({ pinnedCardIds: [] })
    let recovered = false
    let detailCalls = 0
    const recoveredAssistant = makeAssistantMessage(
      'msg-a1',
      'sess-1',
      [
        toolPart({
          id: 'tc-init',
          toolName: 'mcp__devtask__init_workspace',
          source: 'devtask_mcp',
          risk: 'confirm_required',
          status: 'aborted',
          paramsPreview: '{}',
          approvalId: 'appr-lost',
          approval: {
            approvalId: 'appr-lost',
            toolCallId: 'tc-init',
            toolName: 'mcp__devtask__init_workspace',
            risk: 'confirm_required',
            status: 'aborted',
            paramsPreview: '{}',
            requestedAt: nowIso,
            expiresAt: nowIso,
            decidedAt: nowIso,
            reason: '因服务重启已中断',
          },
        }),
        {
          type: 'notice',
          id: 'notice:restart-interrupted',
          kind: 'info',
          text: '[因服务重启已中断]',
        },
      ],
      { status: 'aborted' },
    )
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        detailCalls += 1
        if (!recovered) return { ...sess, messages: [] }
        return {
          ...sess,
          status: 'aborted',
          messages: [
            makeUserMessage('msg-u1', 'sess-1', '为这个需求新建工作区绑定这个需求'),
            recoveredAssistant,
          ],
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    const ssePayload = encodeSseEvent({
      type: 'part',
      sessionId: 'sess-1',
      messageId: 'msg-a1',
      index: 0,
      part: toolPart({
        id: 'tc-init',
        toolName: 'mcp__devtask__init_workspace',
        source: 'devtask_mcp',
        risk: 'confirm_required',
        status: 'awaiting_approval',
        paramsPreview: '{}',
        approvalId: 'appr-lost',
      }),
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => createSseResponse([ssePayload])),
    )

    const agent = useBearAgent()
    await agent.initialize()
    expect(detailCalls).toBe(1)
    await agent.sendMessage('为这个需求新建工作区绑定这个需求')
    // 服务端在流断开后完成重启恢复：轮询必须真正发出并拉回 aborted + 中断提示
    recovered = true
    expect(agent.isBusy.value).toBe(false)
    await vi.waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(2), { timeout: 1_500 })
    await vi.waitFor(() =>
      expect(
        agent.activeMessages.value[1]?.parts.some(
          (part) => part.type === 'notice' && part.text.includes('因服务重启已中断'),
        ),
      ).toBe(true),
    )
    expect(agent.activeSession.value?.status).toBe('aborted')
    expect(agent.pendingApprovals.value).toHaveLength(0)
    agent.dispose()
  })
})

describe('recomputeMessageTurnStatus 状态推导', () => {
  it('存在 awaiting_approval 工具 → awaiting_approval；否则从 awaiting_approval 回落 streaming；终态不改变', () => {
    const awaitingParts: AgentMessagePart[] = [
      toolPart({
        id: 'tc-1',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'awaiting_approval',
        paramsPreview: '{}',
      }),
    ]
    expect(recomputeMessageTurnStatus(awaitingParts, 'streaming')).toBe('awaiting_approval')
    expect(recomputeMessageTurnStatus(awaitingParts, 'awaiting_approval')).toBe('awaiting_approval')

    const resolvedParts: AgentMessagePart[] = [
      toolPart({
        id: 'tc-1',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'done',
        paramsPreview: '{}',
      }),
    ]
    expect(recomputeMessageTurnStatus(resolvedParts, 'awaiting_approval')).toBe('streaming')
    expect(recomputeMessageTurnStatus(resolvedParts, 'streaming')).toBe('streaming')
    expect(recomputeMessageTurnStatus(resolvedParts, 'aborted')).toBe('aborted')
    expect(recomputeMessageTurnStatus(resolvedParts, 'done')).toBe('done')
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
              makeAssistantMessage('msg-final', 'sess-live', [
                textPart('t:final', '后台轮次已完成'),
              ]),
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
      expect(collectMessageText(agent.activeMessages.value[0]!)).toBe('后台轮次已完成')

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
        userMessage: makeUserMessage('user-1', 'sess-usage', '检查状态'),
        assistantMessage: makeAssistantMessage('asst-1', 'sess-usage', [
          textPart('t:usage', '已完成'),
        ]),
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

  it('消费 session_title SSE 时即时更新当前会话标题（终态前即可见）', async () => {
    const sess = makeSession({ id: 'sess-title', title: '新会话' })
    mockedApiRequest.mockImplementation(async (path: string) => {
      if (path === '/api/v1/agent/cards') return { cards: [], snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-title') return { ...sess, messages: [] }
      throw new Error(`Unexpected path: ${path}`)
    })

    const titleEvent: AgentSseEvent = {
      type: 'session_title',
      sessionId: 'sess-title',
      title: '弱网重连排查方案',
    }
    const doneEvent: AgentSseEvent = {
      type: 'turn_done',
      sessionId: 'sess-title',
      userMessage: makeUserMessage('u-title', 'sess-title', '排查弱网重连'),
      assistantMessage: makeAssistantMessage('a-title', 'sess-title', [
        textPart('t:title', '收到'),
      ]),
      session: { ...sess, title: '弱网重连排查方案' },
    }

    // 先推 title 事件并暂停，待断言即时刷新后再放行终态事件
    let releaseDone!: () => void
    const doneGate = new Promise<void>((resolve) => {
      releaseDone = resolve
    })
    let chunkIndex = 0
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (chunkIndex === 0) {
          chunkIndex = 1
          controller.enqueue(encoder.encode(encodeSseEvent(titleEvent)))
          return
        }
        if (chunkIndex === 1) {
          chunkIndex = 2
          await doneGate
          controller.enqueue(encoder.encode(encodeSseEvent(doneEvent)))
          controller.close()
        }
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 })),
    )

    const agent = useBearAgent()
    await agent.initialize()
    expect(agent.activeSession.value?.title).toBe('新会话')

    const sending = agent.sendMessage('排查弱网重连')
    await vi.waitFor(() => expect(agent.activeSession.value?.title).toBe('弱网重连排查方案'))
    releaseDone()
    await sending

    expect(agent.activeSession.value?.title).toBe('弱网重连排查方案')
    expect(agent.sessions.value.find((item) => item.id === 'sess-title')?.title).toBe(
      '弱网重连排查方案',
    )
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
          messages: [makeUserMessage('m1', 'sess-1', 'hello')],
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
      userMessage: makeUserMessage('u-cmp', 'sess-1', '/compact 保留关键报错'),
      assistantMessage: makeAssistantMessage('a-cmp', 'sess-1', [
        textPart('t:cmp', '已完成上下文压缩（95,000 → 12,000 tokens）。'),
      ]),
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

describe('useBearAgent — 移出会话引用上下文', () => {
  /** 构造三张卡片，其中两张实时、一张历史离线（仅钉住可见） */
  function setupCards() {
    return [
      makeCard({ cardId: 'tapd:a', tapd: { ...makeCard().tapd!, title: '需求 A' } }),
      makeCard({ cardId: 'tapd:b', tapd: { ...makeCard().tapd!, title: '需求 B' } }),
      makeCard({ cardId: 'tapd:offline', tapd: { ...makeCard().tapd!, title: '历史 C' } }),
    ]
  }

  it('移除 pinned 卡片时调用 PATCH 全量写回并同步更新本地会话与 staged 区', async () => {
    const cards = setupCards()
    const sess = makeSession({ pinnedCardIds: ['tapd:a', 'tapd:b', 'tapd:offline'] })
    const patchedIds = ['tapd:a', 'tapd:offline']
    const patch = vi.fn(async (_path: string, init?: RequestInit) => {
      expect(init?.method).toBe('PATCH')
      expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({ pinnedCardIds: patchedIds })
      return { ...sess, pinnedCardIds: patchedIds }
    })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards, snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        return init?.method === 'PATCH' ? patch(path, init) : { ...sess, messages: [] }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard('tapd:b') // 同一张卡同时在 pinned 与 staged 中
    expect(agent.sessionPinnedCards.value.map((c) => c.cardId)).toEqual([
      'tapd:a',
      'tapd:b',
      'tapd:offline',
    ])

    const result = await agent.unpinCard('tapd:b')
    expect(result).toEqual({ removed: true, pinned: true, wasStaged: true })
    expect(patch).toHaveBeenCalledOnce()
    expect(agent.activeSession.value?.pinnedCardIds).toEqual(patchedIds)
    expect(agent.stagedCardIds.value).toEqual([])
    expect(agent.sessionPinnedCards.value.map((c) => c.cardId)).toEqual(['tapd:a', 'tapd:offline'])
    agent.dispose()
  })

  it('仅 staged 未 pinned 的卡片只做本地 unstage，不发起 PATCH', async () => {
    const cards = setupCards()
    const sess = makeSession({ pinnedCardIds: ['tapd:a'] })
    const patch = vi.fn()
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards, snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        if (init?.method === 'PATCH') patch(path, init)
        return { ...sess, messages: [] }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard('tapd:b')
    expect(agent.sessionPinnedCards.value.map((c) => c.cardId)).toEqual(['tapd:a', 'tapd:b'])

    const result = await agent.unpinCard('tapd:b')
    expect(result).toEqual({ removed: true, pinned: false, wasStaged: true })
    expect(patch).not.toHaveBeenCalled()
    expect(agent.stagedCardIds.value).toEqual([])
    expect(agent.sessionPinnedCards.value.map((c) => c.cardId)).toEqual(['tapd:a'])
    agent.dispose()
  })

  it('PATCH 失败时回滚 pinned 与 staged，并通过 setError 支持重试', async () => {
    const cards = setupCards()
    const sess = makeSession({ pinnedCardIds: ['tapd:a', 'tapd:b'] })
    let attempts = 0
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards, snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        if (init?.method === 'PATCH') {
          attempts += 1
          if (attempts === 1) throw new Error('network down')
          return { ...sess, pinnedCardIds: ['tapd:a'] }
        }
        return { ...sess, messages: [] }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard('tapd:b')

    const failed = await agent.unpinCard('tapd:b')
    expect(failed.removed).toBe(false)
    expect(agent.activeSession.value?.pinnedCardIds).toEqual(['tapd:a', 'tapd:b'])
    expect(agent.stagedCardIds.value).toEqual(['tapd:b'])
    expect(agent.error.value).toBe('network down')
    expect(agent.errorRetryLabel.value).toBe('重试移出引用')

    await agent.retryLastError()
    expect(attempts).toBe(2)
    expect(agent.activeSession.value?.pinnedCardIds).toEqual(['tapd:a'])
    expect(agent.stagedCardIds.value).toEqual([])
    expect(agent.error.value).toBe('')
    agent.dispose()
  })

  it('对不存在或已移除的卡片重复调用不发起请求（幂等）', async () => {
    const cards = setupCards()
    const sess = makeSession({ pinnedCardIds: ['tapd:a'] })
    const patch = vi.fn()
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards, snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        if (init?.method === 'PATCH') patch()
        return { ...sess, messages: [] }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()

    expect(await agent.unpinCard('tapd:not-there')).toEqual({
      removed: false,
      pinned: false,
      wasStaged: false,
    })
    expect(patch).not.toHaveBeenCalled()
    agent.dispose()
  })

  it('restorePinned 全量恢复 pinned 与 staged，供撤销动作使用', async () => {
    const cards = setupCards()
    const sess = makeSession({ pinnedCardIds: ['tapd:a'] })
    mockedApiRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/agent/cards') return { cards, snapshotAt: nowIso }
      if (path === '/api/v1/agent/sessions') return { sessions: [sess] }
      if (path === '/api/v1/agent/sessions/sess-1') {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { pinnedCardIds: string[] }
          return { ...sess, pinnedCardIds: body.pinnedCardIds }
        }
        return { ...sess, messages: [] }
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
    })

    const agent = useBearAgent()
    await agent.initialize()
    agent.stageCard('tapd:b')
    await agent.unpinCard('tapd:a')
    expect(agent.activeSession.value?.pinnedCardIds).toEqual([])

    const restored = await agent.restorePinned('sess-1', ['tapd:a', 'tapd:b'], ['tapd:b'])
    expect(restored?.pinnedCardIds).toEqual(['tapd:a', 'tapd:b'])
    expect(agent.activeSession.value?.pinnedCardIds).toEqual(['tapd:a', 'tapd:b'])
    expect(agent.stagedCardIds.value).toEqual(['tapd:b'])
    agent.dispose()
  })
})
