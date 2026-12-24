import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACP_AGENT_PHASES,
  createFrameCoalescer,
  formatElapsed,
  formatUsagePercent,
  isActiveAgentPhase,
  resolveAgentPhaseLabel,
  resolveTurnPhaseLabel,
} from './acp-stream'
import {
  applySessionUpdate,
  consumeAcpSseStream,
  createEmptyConversationState,
  type AcpConversationState,
} from './acp-events'

/**
 * 构造一条 session_info_update 阶段推送（对齐 OpenAPI AgentPhaseInfo）。
 * @param phase AgentPhaseInfo.phase
 * @param extra 附加 meta 字段（toolName / startedAt / permissionResolved 等）
 * @returns SessionUpdate 事件
 */
function phaseUpdate(phase: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionUpdate: 'session_info_update',
    _meta: {
      'codebuddy.ai/agentPhase': { phase, startedAt: 1000, ...extra },
    },
  }
}

describe('acp-stream 帧合并器', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('同一帧内多次 push 只调度一次执行，且按入队顺序执行', () => {
    vi.useFakeTimers()
    const raf = vi.fn((cb: FrameRequestCallback) => {
      return setTimeout(() => cb(0), 16) as unknown as number
    })
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))

    const coalescer = createFrameCoalescer()
    const calls: number[] = []
    coalescer.push(() => calls.push(1))
    coalescer.push(() => calls.push(2))
    coalescer.push(() => calls.push(3))

    expect(raf).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
    vi.advanceTimersByTime(20)
    expect(calls).toEqual([1, 2, 3])
  })

  it('flushNow 立即同步执行队列并取消待调度帧', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 16),
    )
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))

    const coalescer = createFrameCoalescer()
    const calls: number[] = []
    coalescer.push(() => calls.push(1))
    coalescer.push(() => calls.push(2))
    coalescer.flushNow()
    expect(calls).toEqual([1, 2])

    // 已 flush，不应再有延迟执行
    vi.advanceTimersByTime(50)
    expect(calls).toEqual([1, 2])
  })

  it('单个任务抛错不影响同批其他任务', () => {
    vi.stubGlobal('requestAnimationFrame', undefined)
    vi.useFakeTimers()
    const coalescer = createFrameCoalescer()
    const calls: number[] = []
    coalescer.push(() => {
      throw new Error('boom')
    })
    coalescer.push(() => calls.push(2))
    coalescer.flushNow()
    expect(calls).toEqual([2])
  })

  it('cancel 清空队列且不再执行', () => {
    vi.stubGlobal('requestAnimationFrame', undefined)
    vi.useFakeTimers()
    const coalescer = createFrameCoalescer()
    const calls: number[] = []
    coalescer.push(() => calls.push(1))
    coalescer.cancel()
    vi.advanceTimersByTime(50)
    expect(calls).toEqual([])
  })
})

describe('AgentPhase 阶段文案', () => {
  it('已知阶段映射为中文标签与色调', () => {
    expect(resolveAgentPhaseLabel('preparing')).toEqual({ label: '准备中', tone: 'neutral' })
    expect(resolveAgentPhaseLabel('model_requesting')).toEqual({
      label: '等待模型响应',
      tone: 'brand',
    })
    expect(resolveAgentPhaseLabel('tool_executing', 'Read')).toEqual({
      label: '正在执行 Read',
      tone: 'brand',
    })
    expect(resolveAgentPhaseLabel('tool_executing')).toEqual({
      label: '正在执行工具',
      tone: 'brand',
    })
    expect(resolveAgentPhaseLabel('waiting_for_permission')).toEqual({
      label: '等待权限确认',
      tone: 'warning',
    })
    expect(resolveAgentPhaseLabel('idle')).toEqual({ label: '空闲', tone: 'success' })
  })

  it('未知阶段返回 null', () => {
    expect(resolveAgentPhaseLabel('unknown_phase')).toBeNull()
    expect(resolveAgentPhaseLabel(undefined)).toBeNull()
  })
})

describe('acp-events 流式状态合并', () => {
  let state: AcpConversationState

  beforeEach(() => {
    state = createEmptyConversationState()
  })

  it('session_info_update 阶段推送写入 agentPhase / lastPhase', () => {
    applySessionUpdate(state, phaseUpdate('tool_executing', { toolName: 'Bash' }))
    expect(state.agentPhase).toBe('tool_executing')
    expect(state.lastPhase).toEqual({
      phase: 'tool_executing',
      toolName: 'Bash',
      startedAt: 1000,
    })
  })

  it('session_end 将阶段复位为 idle，并归位仍在 streaming 的助手消息', () => {
    state.messages.push(
      {
        id: 'a1',
        role: 'assistant',
        content: '部分输出',
        thought: '',
        toolCalls: [
          {
            toolCallId: 't1',
            toolName: 'Bash',
            title: '执行命令',
            kind: 'execute',
            status: 'in_progress',
            diffs: [],
            locations: [],
          },
        ],
        plan: [],
        interruptions: [],
        status: 'streaming',
        createdAt: 1,
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'streaming',
        createdAt: 2,
      },
    )
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'cancelled' })
    expect(state.agentPhase).toBe('idle')
    expect(state.messages.every((m) => m.status === 'cancelled')).toBe(true)
    expect(state.messages[0]!.toolCalls[0]!.status).toBe('failed')
  })

  it('user_message_chunk 的重复整条广播不追加成两条，本地优化消息会被并入', () => {
    state.messages.push({
      id: 'local-user-1',
      role: 'user',
      content: '你好',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'done',
      createdAt: 1,
    })
    // 服务端回显同正文（messageId 不同）：合并为一条并补齐 messageId
    applySessionUpdate(state, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '你好' },
      _meta: { messageId: 'm1' },
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.messageId).toBe('m1')

    // 再收到相同 messageId 的整条重复广播：不重复追加
    applySessionUpdate(state, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '你好' },
      _meta: { messageId: 'm1' },
    })
    expect(state.messages[0]!.content).toBe('你好')
  })

  it('tool_call_update 分片内容拼接输出，title 可被覆写', () => {
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      toolName: 'Bash',
      title: 'Bash',
      kind: 'execute',
      status: 'in_progress',
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
      title: '运行测试',
      content: [{ type: 'content', content: { type: 'text', text: 'first' } }],
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      content: [{ type: 'content', content: { type: 'text', text: 'second' } }],
    })
    const tc = state.messages[0]!.toolCalls[0]!
    expect(tc.title).toBe('运行测试')
    expect(tc.status).toBe('completed')
    expect(tc.outputText).toBe('first\nsecond')
  })

  it('tool_call pending 状态归一为 in_progress 之外的原始态', () => {
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-2',
      toolName: 'Read',
      title: 'Read foo.ts',
      kind: 'read',
      status: 'pending',
    })
    expect(state.messages[0]!.toolCalls[0]!.status).toBe('pending')
  })

  it('interruption_request 带 toolCallId 关联，permissionResolved 时精确标记该审批', () => {
    applySessionUpdate(state, {
      sessionUpdate: 'interruption_request',
      interruptionId: 'i1',
      reason: '需要执行命令',
      options: ['allow', 'deny'],
      toolName: 'Bash',
      toolCallId: 'tc-9',
    })
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/permissionResolved': true,
        'codebuddy.ai/toolCallId': 'tc-9',
        'codebuddy.ai/decision': 'allow',
      },
    })
    const intr = state.messages[0]!.interruptions[0]!
    expect(intr.toolCallId).toBe('tc-9')
    expect(intr.resolved).toBe(true)
    expect(intr.decision).toBe('allow')
  })
})

describe('流式阶段判定与 usage 解析', () => {
  it('进行中阶段与 idle 的区分', () => {
    expect(isActiveAgentPhase('model_requesting')).toBe(true)
    expect(isActiveAgentPhase('tool_executing')).toBe(true)
    expect(isActiveAgentPhase('retrying')).toBe(true)
    expect(isActiveAgentPhase('idle')).toBe(false)
    expect(isActiveAgentPhase(undefined)).toBeNull()
    expect(isActiveAgentPhase('unknown')).toBe(false)
  })

  it('formatUsagePercent 输出上下文用量百分比', () => {
    expect(formatUsagePercent({ used: 78015, size: 1000000 })).toBe('上下文 8%')
  })

  it('usage_update 写入 state.usage，streamKeepalive 不改状态', () => {
    const state = createEmptyConversationState()
    applySessionUpdate(state, {
      sessionUpdate: 'usage_update',
      used: 78015,
      size: 1000000,
    })
    expect(state.usage).toEqual({ used: 78015, size: 1000000 })
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/streamKeepalive': true },
    })
    expect(state.agentPhase).toBeUndefined()
    expect(state.usage).toEqual({ used: 78015, size: 1000000 })
  })

  it('SSE 解析器按 event: message + 空行分隔事件并忽略 heartbeat 注释', async () => {
    const payload = [
      ': heartbeat',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/agentPhase":{"phase":"model_requesting","startedAt":1}}}}}',
      '',
      ': heartbeat',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"usage_update","used":78015,"size":1000000}}}',
      '',
    ].join('\n')
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload))
        controller.close()
      },
    })
    const received: Array<Record<string, unknown>> = []
    await consumeAcpSseStream(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      (m) => received.push(m),
    )
    expect(received).toHaveLength(2)
    expect(received[0]!.method).toBe('session/update')
  })

  it('NDJSON 风格（无空行分隔）每条 data 行独立成事件', async () => {
    const payload =
      'data: {"jsonrpc":"2.0","method":"a"}\n' + 'data: {"jsonrpc":"2.0","method":"b"}\n'
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload))
        controller.close()
      },
    })
    const received: Array<Record<string, unknown>> = []
    await consumeAcpSseStream(new Response(body), (m) => received.push(m))
    expect(received.map((m) => m.method)).toEqual(['a', 'b'])
  })

  it('收到 : keepalive 注释帧或任意数据块时触发 onActivity 探测回调', async () => {
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    const onActivity = vi.fn()
    const received: Array<Record<string, unknown>> = []
    const task = consumeAcpSseStream(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      (m) => received.push(m),
      undefined,
      { onActivity },
    )
    streamController!.enqueue(encoder.encode(': keepalive\n\n'))
    await Promise.resolve()
    expect(onActivity).toHaveBeenCalledTimes(1)
    expect(received).toHaveLength(0)

    streamController!.enqueue(encoder.encode('data: {"jsonrpc":"2.0","method":"ping"}\n\n'))
    streamController!.close()
    await task
    expect(onActivity).toHaveBeenCalledTimes(2)
    expect(received).toHaveLength(1)
  })
})

describe('用户提供样本：agentPhase 流转 + usage_update + heartbeat', () => {
  it('解析 GET /acp 的 SSE 样本（event: message、: heartbeat、streamKeepalive）', async () => {
    const sample = [
      ': heartbeat',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/agentPhase":{"phase":"preparing","startedAt":1797481056852}}}}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"usage_update","used":78015,"size":1000000,"_meta":{}}}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/agentPhase":{"phase":"tool_executing","startedAt":1797481070745,"toolName":"Bash","toolCallId":"call_1"}}}}}',
      '',
      ': heartbeat',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/streamKeepalive":true}}}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/agentPhase":{"phase":"idle","startedAt":1797481084961}}}}}',
      '',
    ].join('\n')
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sample))
        controller.close()
      },
    })
    const received: Array<Record<string, unknown>> = []
    await consumeAcpSseStream(new Response(body), (m) => received.push(m))
    expect(received).toHaveLength(5)

    const state = createEmptyConversationState()
    for (const evt of received) {
      const params = evt.params as { update: Record<string, unknown> }
      applySessionUpdate(state, params.update)
    }
    expect(state.agentPhase).toBe('idle')
    expect(state.usage).toEqual({ used: 78015, size: 1000000 })
  })

  it('tool_executing 阶段带 toolCallId 时 lastPhase 可输出工具名与关联调用', () => {
    const state = createEmptyConversationState()
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/agentPhase': {
          phase: 'tool_executing',
          startedAt: 1,
          toolName: 'Read',
          toolCallId: 'call_6491116eda414416b4204b4c',
        },
      },
    })
    expect(state.lastPhase?.phase).toBe('tool_executing')
    expect(state.lastPhase?.toolName).toBe('Read')
  })
})

describe('compact 内部消息标记', () => {
  it('两种 _meta 键名的 isCompactInternal 都生成一条 kind=compact 的压缩上下文消息，不写入摘要原文', () => {
    const state = createEmptyConversationState()
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'cmp_1',
      content: { type: 'text', text: '<cb_summary>压缩摘要</cb_summary>' },
      _meta: {
        'codebuddy.ai/isCompactInternal': true,
        'codebuddy.ai/compactType': 'pre-message-auto',
      },
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.kind).toBe('compact')
    expect(state.messages[0]!.compactType).toBe('pre-message-auto')
    expect(state.messages[0]!.messageId).toBe('cmp_1')
    expect(state.messages[0]!.content).toBe('')
    expect(state.messages[0]!.status).toBe('done')

    // 另一种无前缀键名 + 不同 messageId：再生成一条
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'cmp_2',
      content: { type: 'text', text: '摘要2' },
      _meta: { isCompactInternal: true },
    })
    expect(state.messages).toHaveLength(2)
    expect(state.messages[1]!.kind).toBe('compact')
  })

  it('相同 messageId 的 compact 分片合并为同一消息，不重复插入', () => {
    const state = createEmptyConversationState()
    for (const text of ['<cb_summary>', '片段', '</cb_summary>']) {
      applySessionUpdate(state, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'cmp_same',
        content: { type: 'text', text },
        _meta: { 'codebuddy.ai/isCompactInternal': true },
      })
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.kind).toBe('compact')
    expect(state.messages[0]!.content).toBe('')
  })

  it('普通 agent_message_chunk 正常累积，不受过滤影响', () => {
    const state = createEmptyConversationState()
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '你好' },
      _meta: {},
    })
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '世界' },
      _meta: {},
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.kind).toBeUndefined()
    expect(state.messages[0]!.content).toBe('你好世界')
  })
})

describe('轮次执行状态与已用时间', () => {
  it('按阶段/工具与起始时间生成阶段文案与已用时间', async () => {
    expect(resolveTurnPhaseLabel('tool_executing', 'Bash')).toEqual({
      label: '正在执行 Bash',
      tone: 'brand',
    })
    expect(resolveTurnPhaseLabel('unknown_phase')).toBeNull()
    expect(formatElapsed(1000, 1000)).toBe('0 秒')
    expect(formatElapsed(1000, 65_000)).toBe('1 分 4 秒')
    expect(formatElapsed(1000, 3_661_000)).toBe('1 小时 1 分')
    expect(formatElapsed(undefined, 5000)).toBeNull()
  })

  it('已知阶段枚举包含九种上游阶段与空闲', () => {
    expect(ACP_AGENT_PHASES).toEqual([
      'preparing',
      'model_requesting',
      'model_streaming',
      'model_done',
      'tool_executing',
      'waiting_for_permission',
      'waiting_for_user',
      'retrying',
      'idle',
    ])
  })
})
