import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectMessageText, collectMessageToolCalls, type AgentSseEvent } from '@devtask/shared'
import { AgentOrchestrator } from './orchestrator.js'
import type { AgentSdkQueryHandle, AgentSdkQueryRequest, AgentSdkRuntime } from './runtime.js'
import { AppSettingsStore } from '../settings/app-settings-store.js'
import { AgentSessionStore } from '../storage/agent-sessions-store.js'
import { resetDatabaseForTests } from '../storage/database.js'

const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 把 SSE 事件序列归一化为可跨重构比较的稳定形态（忽略随机 id 与绝对时间）。
 * @param events 原始事件序列
 * @returns 归一化后的序列
 */
function normalizeEvents(events: readonly AgentSseEvent[]): Array<Record<string, unknown>> {
  return events.map((event) => {
    if (event.type === 'part') {
      const part = event.part as { type: string; status?: string; text?: string }
      return {
        type: 'part',
        partType: part.type,
        ...(part.status ? { status: part.status } : {}),
        ...(typeof part.text === 'string' ? { text: part.text } : {}),
      }
    }
    if (event.type === 'part_delta') return { type: 'part_delta', delta: event.delta }
    return { type: event.type }
  })
}

/**
 * 运行一次固定 SDK 事件重放并返回 SSE 归一化序列与持久化消息。
 * @param events 固定 SDK 事件序列
 * @returns 归一化事件与助手消息状态
 */
async function replay(events: unknown[]): Promise<{
  normalized: Array<Record<string, unknown>>
  rawEvents: AgentSseEvent[]
  messageStatus: string | undefined
  messageText: string
}> {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-replay-'))
  directories.push(dataDirectory)
  const sessions = new AgentSessionStore(dataDirectory)
  const appSettings = new AppSettingsStore(dataDirectory)
  await appSettings.set('agentApiKey', 'replay-api-key')
  const session = await sessions.createSession({ title: '重放基线', model: 'claude-sonnet-4' })
  const runtime: AgentSdkRuntime = {
    startQuery(_request: AgentSdkQueryRequest): AgentSdkQueryHandle {
      return {
        async interrupt() {},
        async setModel() {},
        async *[Symbol.asyncIterator]() {
          for (const event of events) {
            yield event as never
          }
        },
      }
    },
  }
  const orchestrator = new AgentOrchestrator({
    sessions,
    appSettings,
    workspacesRoot: dataDirectory,
    loadStoryContextCardsByIds: async () => [],
    runtime,
    lookupContextWindow: () => 100_000,
    env: { CODEBUDDY_API_KEY: 'replay-api-key' },
  })
  const prepared = await orchestrator.prepareTurn(session.id, { content: '重放', cardIds: [] })
  const rawEvents: AgentSseEvent[] = []
  await orchestrator.runTurn(prepared, (event) => {
    rawEvents.push(event)
  })
  const detail = await sessions.getSessionDetail(session.id)
  const assistant = detail?.messages.find((message) => message.role === 'assistant')
  const text =
    assistant?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
  await orchestrator.shutdown()
  return {
    normalized: normalizeEvents(rawEvents),
    rawEvents,
    messageStatus: assistant?.status,
    messageText: text,
  }
}

/**
 * 创建用于固定事件重放的编排器与临时会话。
 * @param runtime 注入的假 SDK 运行时
 * @param options 可选编排器配置（审批超时等）
 * @returns 编排器、会话存储与会话 ID
 */
async function createReplayOrchestrator(
  runtime: AgentSdkRuntime,
  options: { approvalTimeoutMs?: number } = {},
): Promise<{
  orchestrator: AgentOrchestrator
  sessions: AgentSessionStore
  sessionId: string
}> {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-replay-'))
  directories.push(dataDirectory)
  const sessions = new AgentSessionStore(dataDirectory)
  const appSettings = new AppSettingsStore(dataDirectory)
  await appSettings.set('agentApiKey', 'replay-api-key')
  const session = await sessions.createSession({ title: '重放基线', model: 'claude-sonnet-4' })
  const orchestrator = new AgentOrchestrator({
    sessions,
    appSettings,
    workspacesRoot: dataDirectory,
    loadStoryContextCardsByIds: async () => [],
    runtime,
    lookupContextWindow: () => 100_000,
    env: { CODEBUDDY_API_KEY: 'replay-api-key' },
    ...(options.approvalTimeoutMs !== undefined
      ? { approvalTimeoutMs: options.approvalTimeoutMs }
      : {}),
  })
  return { orchestrator, sessions, sessionId: session.id }
}

/**
 * 构造固定的 SDK init 事件。
 * @param sessionId SDK 会话 ID
 * @returns SDK init 事件
 */
function initEvent(sessionId: string): unknown {
  return {
    type: 'system',
    subtype: 'init',
    uuid: `sys-${sessionId}`,
    session_id: sessionId,
    tools: [],
    model: 'claude-sonnet-4',
    permission_mode: 'default',
  }
}

/**
 * 构造固定的成功 result 事件。
 * @param sessionId SDK 会话 ID
 * @param result 结果文本
 * @returns SDK result 事件
 */
function successResult(sessionId: string, result = ''): unknown {
  return {
    type: 'result',
    subtype: 'success',
    uuid: `res-${sessionId}`,
    session_id: sessionId,
    duration_ms: 10,
    duration_api_ms: 8,
    is_error: false,
    num_turns: 1,
    result,
    total_cost_usd: 0,
    usage: { input_tokens: 5, output_tokens: 5 },
    permission_denials: [],
  }
}

/**
 * 筛选事件序列中的轮次终态事件。
 * @param events SSE 事件序列
 * @returns 终态事件列表
 */
function terminalEvents(events: readonly AgentSseEvent[]): AgentSseEvent[] {
  return events.filter(
    (event) =>
      event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted',
  )
}

/**
 * 构造需要人工审批的工具运行假运行时：调用 `canUseTool` 等待外部审批结算后再回送工具结果。
 * @param sessionId SDK 会话 ID
 * @param toolUseID 工具调用 ID
 * @param permissionLog 记录 PermissionResult.behavior 的数组
 * @returns 假 SDK 运行时
 */
function approvalRuntime(
  sessionId: string,
  toolUseID: string,
  permissionLog: string[],
): AgentSdkRuntime {
  return {
    startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
      return {
        async interrupt() {},
        async setModel() {},
        async *[Symbol.asyncIterator]() {
          yield initEvent(sessionId) as never
          const permission = await request.canUseTool(
            'UnknownTool',
            { action: 'dangerous' },
            { signal: request.abortController.signal, toolUseID },
          )
          permissionLog.push(permission.behavior)
          yield {
            type: 'user',
            session_id: sessionId,
            parent_tool_use_id: null,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseID,
                  content: permission.behavior === 'deny' ? permission.message : 'ok',
                  ...(permission.behavior === 'deny' ? { is_error: true } : {}),
                },
              ],
            },
          } as never
          yield successResult(sessionId) as never
        },
      }
    },
  }
}

describe('agent SDK event replay baseline', () => {
  it('normal turn emits a stable part/delta/turn_done sequence with a single terminal event', async () => {
    const result = await replay([
      {
        type: 'system',
        subtype: 'init',
        uuid: 'sys-1',
        session_id: 'sdk-replay-1',
        tools: [],
        model: 'claude-sonnet-4',
        permission_mode: 'default',
      },
      {
        type: 'stream_event',
        uuid: 'ev-1',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '你好，' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'ev-2',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '世界' },
        },
      },
      {
        type: 'assistant',
        uuid: 'asst-1',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        message: {
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: '你好，世界' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 4 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'res-1',
        session_id: 'sdk-replay-1',
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: false,
        num_turns: 1,
        result: '你好，世界',
        total_cost_usd: 0,
        usage: { input_tokens: 3, output_tokens: 4 },
        permission_denials: [],
      },
    ])

    expect(result.messageStatus).toBe('done')
    expect(result.messageText).toBe('你好，世界')
    const terminalEvents = result.rawEvents.filter(
      (event) =>
        event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted',
    )
    expect(terminalEvents).toHaveLength(1)
    expect(terminalEvents[0]?.type).toBe('turn_done')
    expect(result.rawEvents.at(-1)?.type).toBe('turn_done')
    expect(result.normalized).toEqual([
      { type: 'usage_update' },
      { type: 'part', partType: 'text', text: '' },
      { type: 'part_delta', delta: '你好，' },
      { type: 'part_delta', delta: '世界' },
      { type: 'usage_update' },
      { type: 'turn_done' },
    ])
  })

  it('error result emits exactly one turn_error and appends nothing after the terminal event', async () => {
    const result = await replay([
      {
        type: 'result',
        subtype: 'error_during_execution',
        uuid: 'res-err',
        session_id: 'sdk-replay-err',
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: true,
        num_turns: 1,
        result: 'upstream failed',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 0 },
        permission_denials: [],
      },
    ])

    const terminalEvents = result.rawEvents.filter(
      (event) =>
        event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted',
    )
    expect(terminalEvents).toHaveLength(1)
    expect(terminalEvents[0]?.type).toBe('turn_error')
    expect(result.rawEvents.at(-1)?.type).toBe('turn_error')
    expect(result.messageStatus).toBe('aborted')
  })

  it('approval approve resolves the tool call through the approval snapshot and emits a single terminal event', async () => {
    const permissionLog: string[] = []
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(
      approvalRuntime('sdk-replay-approve', 'tc-replay-approve', permissionLog),
    )
    const prepared = await orchestrator.prepareTurn(sessionId, {
      content: '执行需要审批的操作',
      cardIds: [],
    })
    const events: AgentSseEvent[] = []
    const submitted = new Set<string>()
    const pendingSubmits: Promise<unknown>[] = []
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
      if (event.type === 'part' && event.part.type === 'tool') {
        const approval = event.part.toolCall.approval
        if (approval?.status === 'pending' && !submitted.has(approval.approvalId)) {
          submitted.add(approval.approvalId)
          pendingSubmits.push(
            Promise.resolve().then(() =>
              orchestrator.submitApproval(approval.approvalId, 'approve'),
            ),
          )
        }
      }
    })
    await Promise.all(pendingSubmits)

    expect(permissionLog).toEqual(['allow'])
    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_done')
    const detail = await sessions.getSessionDetail(sessionId)
    const assistant = detail?.messages.find((message) => message.role === 'assistant')
    const tool = assistant ? collectMessageToolCalls(assistant)[0] : undefined
    expect(tool?.approval?.status).toBe('approved')
    expect(tool?.status).toBe('done')
    await orchestrator.shutdown()
  })

  it('approval reject marks the tool rejected, preserves the reason and emits a single terminal event', async () => {
    const permissionLog: string[] = []
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(
      approvalRuntime('sdk-replay-reject', 'tc-replay-reject', permissionLog),
    )
    const prepared = await orchestrator.prepareTurn(sessionId, {
      content: '执行需要审批的操作',
      cardIds: [],
    })
    const events: AgentSseEvent[] = []
    const submitted = new Set<string>()
    const pendingSubmits: Promise<unknown>[] = []
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
      if (event.type === 'part' && event.part.type === 'tool') {
        const approval = event.part.toolCall.approval
        if (approval?.status === 'pending' && !submitted.has(approval.approvalId)) {
          submitted.add(approval.approvalId)
          pendingSubmits.push(
            Promise.resolve().then(() =>
              orchestrator.submitApproval(approval.approvalId, 'reject', '不要执行'),
            ),
          )
        }
      }
    })
    await Promise.all(pendingSubmits)

    expect(permissionLog).toEqual(['deny'])
    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_done')
    const detail = await sessions.getSessionDetail(sessionId)
    const assistant = detail?.messages.find((message) => message.role === 'assistant')
    const tool = assistant ? collectMessageToolCalls(assistant)[0] : undefined
    expect(tool?.approval?.status).toBe('rejected')
    expect(tool?.approval?.reason).toBe('不要执行')
    expect(tool?.status).toBe('rejected')
    await orchestrator.shutdown()
  })

  it('approval timeout auto-rejects with timed_out and still ends the turn once', async () => {
    const permissionLog: string[] = []
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(
      approvalRuntime('sdk-replay-timeout', 'tc-replay-timeout', permissionLog),
      { approvalTimeoutMs: 20 },
    )
    const prepared = await orchestrator.prepareTurn(sessionId, {
      content: '执行需要审批的操作',
      cardIds: [],
    })
    const events: AgentSseEvent[] = []
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
    })

    expect(permissionLog).toEqual(['deny'])
    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_done')
    const detail = await sessions.getSessionDetail(sessionId)
    const assistant = detail?.messages.find((message) => message.role === 'assistant')
    const tool = assistant ? collectMessageToolCalls(assistant)[0] : undefined
    expect(tool?.approval?.status).toBe('timed_out')
    expect(tool?.status).toBe('rejected')
    await orchestrator.shutdown()
  })

  it('stream interruption emits turn_error once with no trailing parts and persists aborted message', async () => {
    const runtime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield initEvent('sdk-replay-break') as never
            yield {
              type: 'stream_event',
              uuid: 'ev-break',
              session_id: 'sdk-replay-break',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '部分输出' },
              },
            } as never
            throw new Error('连接中断')
          },
        }
      },
    }
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(runtime)
    const prepared = await orchestrator.prepareTurn(sessionId, { content: '会断流', cardIds: [] })
    const events: AgentSseEvent[] = []
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
    })

    expect(events.some((event) => event.type === 'part_delta')).toBe(true)
    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_error')
    expect(events.at(-1)?.type).toBe('turn_error')
    const terminalIndex = events.findIndex((event) => event.type === 'turn_error')
    expect(
      events
        .slice(terminalIndex + 1)
        .some((event) => event.type === 'part' || event.type === 'part_delta'),
    ).toBe(false)
    const detail = await sessions.getSessionDetail(sessionId)
    const assistant = detail?.messages.find((message) => message.role === 'assistant')
    expect(assistant?.status).toBe('aborted')
    await orchestrator.shutdown()
  })

  it('active abort emits turn_aborted once, persists aborted state and appends nothing after terminal', async () => {
    let releaseInterrupt: (() => void) | undefined
    const interruptGate = new Promise<void>((resolveGate) => {
      releaseInterrupt = resolveGate
    })
    const runtime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {
            releaseInterrupt?.()
          },
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield initEvent('sdk-replay-abort') as never
            yield {
              type: 'stream_event',
              uuid: 'ev-abort',
              session_id: 'sdk-replay-abort',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '开始输出' },
              },
            } as never
            await interruptGate
            throw Object.assign(new Error('aborted'), { name: 'AbortError' })
          },
        }
      },
    }
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(runtime)
    const prepared = await orchestrator.prepareTurn(sessionId, { content: '需要中断', cardIds: [] })
    const events: AgentSseEvent[] = []
    let abortPromise: Promise<unknown> | undefined
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
      if (event.type === 'part_delta' && !abortPromise) {
        abortPromise = orchestrator.abortSession(sessionId, '用户已停止生成')
      }
    })
    await abortPromise

    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_aborted')
    expect(events.at(-1)?.type).toBe('turn_aborted')
    const terminalIndex = events.findIndex((event) => event.type === 'turn_aborted')
    expect(
      events
        .slice(terminalIndex + 1)
        .some((event) => event.type === 'part' || event.type === 'part_delta'),
    ).toBe(false)
    const detail = await sessions.getSessionDetail(sessionId)
    const assistant = detail?.messages.find((message) => message.role === 'assistant')
    expect(assistant?.status).toBe('aborted')
    await orchestrator.shutdown()
  })

  it('edit-resend replaces the edited turn and later turns and resets the SDK session', async () => {
    const requests: Array<{ prompt: string; resumeSessionId?: string }> = []
    let call = 0
    const runtime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        requests.push({
          prompt: request.prompt,
          ...(request.resumeSessionId ? { resumeSessionId: request.resumeSessionId } : {}),
        })
        const turn = ++call
        const sdkId = turn === 3 ? 'sdk-replay-edited' : 'sdk-replay-edit'
        const reply = turn === 1 ? '第一轮回答' : turn === 2 ? '第二轮回答' : '编辑后回答'
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield initEvent(sdkId) as never
            yield {
              type: 'assistant',
              uuid: `asst-edit-${turn}`,
              session_id: sdkId,
              parent_tool_use_id: null,
              message: {
                id: `msg-edit-${turn}`,
                type: 'message',
                role: 'assistant',
                model: request.model ?? 'claude-sonnet-4',
                content: [{ type: 'text', text: reply }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 5, output_tokens: 5 },
              },
            } as never
            yield successResult(sdkId, reply) as never
          },
        }
      },
    }
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(runtime)
    const runMessage = async (content: string): Promise<AgentSseEvent[]> => {
      const prepared = await orchestrator.prepareTurn(sessionId, { content, cardIds: [] })
      const events: AgentSseEvent[] = []
      await orchestrator.runTurn(prepared, (event) => {
        events.push(event)
      })
      return events
    }
    await runMessage('第一轮问题')
    await runMessage('第二轮问题')
    let detail = await sessions.getSessionDetail(sessionId)
    expect(detail?.messages).toHaveLength(4)
    const secondUser = detail?.messages[2]
    const edited = await orchestrator.prepareEditedTurn(sessionId, secondUser!.id, {
      content: '第二轮问题（已编辑）',
      cardIds: [],
    })
    const editEvents: AgentSseEvent[] = []
    await orchestrator.runTurn(edited, (event) => {
      editEvents.push(event)
    })

    expect(terminalEvents(editEvents)).toHaveLength(1)
    expect(terminalEvents(editEvents)[0]?.type).toBe('turn_done')
    detail = await sessions.getSessionDetail(sessionId)
    expect(detail?.messages.map((message) => collectMessageText(message))).toEqual([
      '第一轮问题',
      '第一轮回答',
      '第二轮问题（已编辑）',
      '编辑后回答',
    ])
    expect(detail?.sdkSessionId).toBe('sdk-replay-edited')
    expect(requests).toHaveLength(3)
    expect(requests[2]?.resumeSessionId).toBeUndefined()
    expect(requests[2]?.prompt).toContain('recovered_conversation_summary')
    await orchestrator.shutdown()
  })

  it('compact replay emits compacting notice boundaries, shrinks usage and emits one terminal event', async () => {
    const requests: Array<{ prompt: string; resumeSessionId?: string }> = []
    let call = 0
    const runtime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        requests.push({
          prompt: request.prompt,
          ...(request.resumeSessionId ? { resumeSessionId: request.resumeSessionId } : {}),
        })
        const turn = ++call
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            if (turn === 1) {
              yield initEvent('sdk-replay-compact') as never
              yield {
                type: 'assistant',
                uuid: 'asst-compact-1',
                session_id: 'sdk-replay-compact',
                parent_tool_use_id: null,
                message: {
                  id: 'msg-compact-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [{ type: 'text', text: '首轮完成' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 20_000, output_tokens: 300 },
                },
              } as never
              yield {
                ...(successResult('sdk-replay-compact', '首轮完成') as object),
                usage: { input_tokens: 20_000, output_tokens: 300 },
                _meta: { 'codebuddy.ai/contextUsed': 20_000 },
              } as never
              return
            }
            yield initEvent('sdk-replay-compact') as never
            yield {
              type: 'system',
              subtype: 'compact_boundary',
              uuid: 'cb-replay',
              session_id: 'sdk-replay-compact',
              compact_metadata: { trigger: 'manual', pre_tokens: 20_000 },
            } as never
            yield {
              ...(successResult('sdk-replay-compact', '') as object),
              _meta: { 'codebuddy.ai/contextUsed': 4_500 },
            } as never
          },
        }
      },
    }
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(runtime)
    const first = await orchestrator.prepareTurn(sessionId, { content: '先完成一轮', cardIds: [] })
    await orchestrator.runTurn(first, () => {})
    const compact = await orchestrator.prepareCompactTurn(sessionId, '保留关键报错')
    const events: AgentSseEvent[] = []
    await orchestrator.runTurn(compact, (event) => {
      events.push(event)
    })

    expect(requests[1]?.prompt).toBe('/compact 保留关键报错')
    expect(requests[1]?.resumeSessionId).toBe('sdk-replay-compact')
    expect(
      events.some(
        (event) =>
          event.type === 'part' && event.part.type === 'notice' && event.part.status === 'running',
      ),
    ).toBe(true)
    expect(
      events.some(
        (event) =>
          event.type === 'part' && event.part.type === 'notice' && event.part.status === 'done',
      ),
    ).toBe(true)
    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_done')
    const doneEvent = terminals[0] as Extract<AgentSseEvent, { type: 'turn_done' }>
    expect(doneEvent.session.usage?.contextUsed).toBe(4_500)
    expect(collectMessageText(doneEvent.assistantMessage)).toContain('已完成上下文压缩')
    expect(await sessions.getSession(sessionId)).toBeDefined()
    await orchestrator.shutdown()
  })

  it('service shutdown aborts an active turn with service reason and persists aborted state', async () => {
    let releaseInterrupt: (() => void) | undefined
    const interruptGate = new Promise<void>((resolveGate) => {
      releaseInterrupt = resolveGate
    })
    const runtime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {
            releaseInterrupt?.()
          },
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield initEvent('sdk-replay-shutdown') as never
            yield {
              type: 'stream_event',
              uuid: 'ev-shutdown',
              session_id: 'sdk-replay-shutdown',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '服务关闭前输出' },
              },
            } as never
            await interruptGate
            throw Object.assign(new Error('aborted'), { name: 'AbortError' })
          },
        }
      },
    }
    const { orchestrator, sessions, sessionId } = await createReplayOrchestrator(runtime)
    const prepared = await orchestrator.prepareTurn(sessionId, { content: '等待关闭', cardIds: [] })
    const events: AgentSseEvent[] = []
    let shutdownPromise: Promise<void> | undefined
    await orchestrator.runTurn(prepared, (event) => {
      events.push(event)
      if (event.type === 'part_delta' && !shutdownPromise) {
        shutdownPromise = orchestrator.shutdown()
      }
    })
    await shutdownPromise

    const terminals = terminalEvents(events)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('turn_aborted')
    expect((terminals[0] as Extract<AgentSseEvent, { type: 'turn_aborted' }>).reason).toBe(
      '服务关闭已中断',
    )
    expect(events.at(-1)?.type).toBe('turn_aborted')
    const detail = await sessions.getSessionDetail(sessionId)
    expect(detail?.messages.find((message) => message.role === 'assistant')?.status).toBe('aborted')
  })

  it('terminal payloads and empty-output fallback stay equivalent after persistence extraction', async () => {
    // 1) 无任何输出片段的正常轮次：done 终态带空文本兜底片段（t:fallback:<n>）并落盘 status=done
    const emptyDone = await replay([successResult('sdk-replay-empty')])
    const doneEvent = terminalEvents(emptyDone.rawEvents)[0] as Extract<
      AgentSseEvent,
      { type: 'turn_done' }
    >
    expect(doneEvent.type).toBe('turn_done')
    expect(doneEvent.assistantMessage.status).toBe('done')
    expect(doneEvent.assistantMessage.parts).toHaveLength(1)
    expect(doneEvent.assistantMessage.parts[0]).toMatchObject({ type: 'text', text: '' })
    expect(doneEvent.assistantMessage.parts[0]?.id).toMatch(/^t:fallback:\d+$/)
    expect(doneEvent.session.status).toBe('idle')
    expect(emptyDone.messageStatus).toBe('done')

    // 2) error result：唯一终态为 turn_error，落盘助手消息 aborted、会话 idle，且终态后无片段事件
    const failed = await replay([
      {
        type: 'result',
        subtype: 'error_during_execution',
        uuid: 'res-err-equivalence',
        session_id: 'sdk-replay-err',
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: true,
        num_turns: 1,
        result: 'upstream failed',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 0 },
        permission_denials: [],
      },
    ])
    const errorEvent = terminalEvents(failed.rawEvents)[0] as Extract<
      AgentSseEvent,
      { type: 'turn_error' }
    >
    expect(errorEvent.type).toBe('turn_error')
    expect(errorEvent.code).toBe('AGENT_RESULT_ERROR_DURING_EXECUTION')
    expect(errorEvent.assistantMessage.status).toBe('aborted')
    expect(errorEvent.session?.status).toBe('idle')
    expect(failed.rawEvents.at(-1)?.type).toBe('turn_error')
  })
})
