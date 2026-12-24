import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyCancelObservation,
  applyExecutionUnconfirmed,
  applyLocalCancel,
  applySessionInitResult,
  applySessionUpdate,
  buildConversationFromReplay,
  createEmptyAcpSettings,
  createEmptyConversationState,
  deriveSessionExecutionMark,
  isAskUserQuestionInterruption,
  isExecutionTerminal,
  parseConfigOptions,
  resolveAcpInterruptionQuestions,
  resolveAcpToolIconKey,
  resolveLocalCancelBanner,
  type AcpConversationState,
} from './acp-events'

function buildState(): AcpConversationState {
  return createEmptyConversationState()
}

/** 构造一条 session_info_update 阶段推送。 */
function phaseUpdate(phase: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionUpdate: 'session_info_update',
    _meta: { 'codebuddy.ai/agentPhase': { phase, startedAt: 1000, ...extra } },
  }
}

/**
 * 构造一条用户消息分片（实时/回放/通知流共用）。
 * @param text 分片文本
 * @param messageId 消息 ID（可选）
 * @param options.metaKey messageId 所在的 meta 键名，默认 `codebuddy.ai/messageId`
 * @param options.topLevel 是否同时写入 update.messageId
 * @returns SessionUpdate 事件
 */
function userChunk(
  text: string,
  messageId?: string,
  options: { metaKey?: 'codebuddy.ai/messageId' | 'messageId'; topLevel?: boolean } = {},
): Record<string, unknown> {
  const metaKey = options.metaKey ?? 'codebuddy.ai/messageId'
  return {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text },
    ...(messageId && options.topLevel ? { messageId } : {}),
    ...(messageId ? { _meta: { [metaKey]: messageId } } : {}),
  }
}

/**
 * 构造一条助手消息分片（实时/回放/通知流共用）。
 * @param text 分片文本
 * @param messageId 消息 ID（可选）
 * @param options.metaKey messageId 所在的 meta 键名，默认 `codebuddy.ai/messageId`
 * @returns SessionUpdate 事件
 */
function agentChunk(
  text: string,
  messageId?: string,
  options: { metaKey?: 'codebuddy.ai/messageId' | 'messageId' } = {},
): Record<string, unknown> {
  const metaKey = options.metaKey ?? 'codebuddy.ai/messageId'
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId ? { _meta: { [metaKey]: messageId } } : {}),
  }
}

/**
 * 构造一条回放事件（与上游 `/sessions/:id/replay` 返回形状一致）。
 * @param update SessionUpdate 更新体
 * @returns 回放事件
 */
function replayEvent(update: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'sessionUpdate',
    sessionId: 'session-1',
    update,
    _meta: update._meta,
  }
}

/**
 * 构造一条本地用户消息（local-user- / light-user- 前缀），用于对齐相关断言。
 * @param id 消息 id
 * @param content 消息正文
 * @returns 本地用户消息对象
 */
function localUser(id: string, content: string): AcpConversationState['messages'][number] {
  return {
    id,
    role: 'user',
    content,
    thought: '',
    toolCalls: [],
    plan: [],
    interruptions: [],
    status: 'done',
    createdAt: 1,
  }
}

describe('available_commands_update 解析', () => {
  it('全量覆盖 availableCommands，并保留 input.hint 与含特殊字符的命令名', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'clear', description: 'Clear the terminal' },
        { name: 'code-review', description: 'Review changes', input: { hint: '[--fix] [target]' } },
        { name: 'model:lite', description: 'Lite model', input: { hint: '[list]' } },
        { name: 'skills安全审计', description: '中文技能' },
      ],
    })
    expect(state.availableCommands).toEqual([
      { name: 'clear', description: 'Clear the terminal' },
      { name: 'code-review', description: 'Review changes', inputHint: '[--fix] [target]' },
      { name: 'model:lite', description: 'Lite model', inputHint: '[list]' },
      { name: 'skills安全审计', description: '中文技能' },
    ])
  })

  it('非法条目被丢弃（无 name / 非对象），description 缺失补空串', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [null, { description: '无名字' }, { name: '  ' }, { name: 'ok' }],
    })
    expect(state.availableCommands).toEqual([{ name: 'ok', description: '' }])
  })

  it('两次更新为全量替换而非追加', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'a' }, { name: 'b' }],
    })
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'c' }],
    })
    expect(state.availableCommands.map((c) => c.name)).toEqual(['c'])
  })

  it('availableCommands 非数组时清空为 []', () => {
    const state = buildState()
    state.availableCommands = [{ name: 'old', description: '' }]
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: 'oops',
    })
    expect(state.availableCommands).toEqual([])
  })
})

describe('/clear 会话重置通知', () => {
  it('sessionReset 清空所有消息、复位阶段与用量，界面回到正常空闲态', () => {
    const state = buildState()
    state.messages.push({
      id: 'local-user-1',
      role: 'user',
      content: '/clear',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'done',
      createdAt: 1,
    })
    state.messages.push({
      id: 'local-assistant-1',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 2,
    })
    state.agentPhase = 'preparing'
    state.lastPhase = { phase: 'preparing' }
    state.usage = { used: 100, size: 1000 }

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/sessionReset': true,
        'codebuddy.ai/newSessionId': 'new-session-id',
      },
    })

    expect(state.messages).toEqual([])
    expect(state.agentPhase).toBe('idle')
    expect(state.lastPhase).toEqual({ phase: 'idle' })
    expect(state.usage).toBeUndefined()
    expect(state.replayingHistory).toBe(false)
  })
})

describe('user_message_chunk 本地消息对齐与两种 messageId 键兼容', () => {
  it('light-user- 本地气泡遇到真实用户分片补齐 messageId，重复回显不再新增消息', () => {
    const state = buildState()
    state.messages.push(localUser('light-user-1710000000000', '轻量消息'))

    applySessionUpdate(state, userChunk('轻量消息', 'light:story:session:171'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.messageId).toBe('light:story:session:171')

    // 同一 messageId 的重复回显（通知流补推）不再新增
    applySessionUpdate(state, userChunk('轻量消息', 'light:story:session:171'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('轻量消息')
  })

  it('light-user- 收到其它 messageId 的同内容回显（合成用户事件）时去重不新增', () => {
    const state = buildState()
    state.messages.push(localUser('light-user-1710000000001', '收到请回复'))
    applySessionUpdate(state, userChunk('收到请回复', 'light:other-id'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('收到请回复')
  })

  it('local-user- 本地气泡兼容裸 messageId 键（_meta.messageId）', () => {
    const state = buildState()
    state.messages.push(localUser('local-user-1710000000002', '你好'))

    applySessionUpdate(state, userChunk('你好', 'm-bare', { metaKey: 'messageId' }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.messageId).toBe('m-bare')
  })

  it('light-user- 兼容带命名空间前缀的 messageId 键，并补齐 top-level messageId', () => {
    const state = buildState()
    state.messages.push(localUser('light-user-1710000000003', '轻量对齐'))

    applySessionUpdate(state, userChunk('轻量对齐', 'ns-1', { topLevel: true }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.messageId).toBe('ns-1')
  })

  it('已存在同 messageId 用户消息时，同内容整条直接去重不拼接', () => {
    const state = buildState()
    applySessionUpdate(state, userChunk('你好', 'm-1'), { isReplay: true })
    expect(state.messages).toHaveLength(1)

    applySessionUpdate(state, userChunk('你好', 'm-1'), { isReplay: true })
    expect(state.messages[0]!.content).toBe('你好')

    // 实时流重复回显同 messageId：同样不新增、不拼接
    applySessionUpdate(state, userChunk('你好', 'm-1'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('你好')
  })

  it('回放内同一 messageId 的合法多分片按序拼接，重复分片不重复追加', () => {
    const state = buildState()
    for (const piece of ['你好', '世界', '世界']) {
      applySessionUpdate(state, userChunk(piece, 'm-multi'), { isReplay: true })
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('你好世界')
  })

  it('本地消息之后同一 messageId 的分片到达时只补齐 messageId，不重复拼接', () => {
    const state = buildState()
    state.messages.push(localUser('local-user-1710000000004', '你好'))
    applySessionUpdate(state, userChunk('你好', 'm-local'), { isReplay: true })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.messageId).toBe('m-local')
    expect(state.messages[0]!.content).toBe('你好')
  })

  it('旧轮次的回放分片回灌时不再拼接到已完成的旧消息', () => {
    const state = buildState()
    applySessionUpdate(state, userChunk('第一问', 'u-old'), { isReplay: true })
    applySessionUpdate(state, userChunk('第一答', 'a-old'), { isReplay: true })
    applySessionUpdate(state, userChunk('第二问', 'u-new'), { isReplay: true })
    // 旧分片再次出现（重复日志）
    applySessionUpdate(state, userChunk('第一问', 'u-old'), { isReplay: true })
    expect(state.messages.map((m) => m.content)).toEqual(['第一问', '第一答', '第二问'])
  })

  it('同文多发（不同真实 messageId）在有/无助手回复的轮次后均保留为独立气泡不被吞掉', () => {
    // 场景 A：历史已有同文轮次及助手回复，回放或实时再收到不同 messageId 的同文消息
    const withReply = buildConversationFromReplay([
      replayEvent(userChunk('输出一个九九乘法表', 'u-turn-1')),
      replayEvent(agentChunk('1x1=1', 'a-turn-1')),
      replayEvent(userChunk('输出一个九九乘法表', 'u-turn-2')),
      replayEvent(agentChunk('再次输出 1x1=1', 'a-turn-2')),
    ])
    expect(withReply.messages.map((m) => [m.role, m.content, m.messageId])).toEqual([
      ['user', '输出一个九九乘法表', 'u-turn-1'],
      ['assistant', '1x1=1', 'a-turn-1'],
      ['user', '输出一个九九乘法表', 'u-turn-2'],
      ['assistant', '再次输出 1x1=1', 'a-turn-2'],
    ])

    // 场景 B：上一轮未收到任何助手回复便结束，紧接再发同文新轮次（不同真实 messageId）
    const withoutReply = buildState()
    applySessionUpdate(withoutReply, userChunk('输出一个九九乘法表', 'u-noreply-1'), {
      isReplay: true,
    })
    applySessionUpdate(withoutReply, userChunk('输出一个九九乘法表', 'u-noreply-2'))
    expect(withoutReply.messages.map((m) => [m.role, m.content, m.messageId])).toEqual([
      ['user', '输出一个九九乘法表', 'u-noreply-1'],
      ['user', '输出一个九九乘法表', 'u-noreply-2'],
    ])
  })

  it('light: 合成标识在未落定尾部可被后续真实 UUID 覆写升级而不产生双气泡；已跨过非流式助手回复的历史 light: 不跨轮误合并', () => {
    // 场景 A：local light-user- 先绑定 light: 合成标识，再收到真实 UUID 升级
    const liveState = buildState()
    liveState.messages.push(localUser('light-user-1710000000010', '继续'))
    applySessionUpdate(liveState, userChunk('继续', 'light:STORY-1:sess-1:1710000000010'))
    expect(liveState.messages).toHaveLength(1)
    expect(liveState.messages[0]!.messageId).toBe('light:STORY-1:sess-1:1710000000010')

    applySessionUpdate(liveState, userChunk('继续', '550e8400-e29b-41d4-a716-446655440000'))
    expect(liveState.messages).toHaveLength(1)
    expect(liveState.messages[0]!.id).toBe('light-user-1710000000010')
    expect(liveState.messages[0]!.messageId).toBe('550e8400-e29b-41d4-a716-446655440000')

    // 场景 B：回放序列内先有合成 light: 事件、后有真实 UUID 事件，合并为单气泡
    const replayState = buildConversationFromReplay([
      replayEvent(userChunk('继续', 'light:STORY-1:sess-1:1710000000020')),
      replayEvent(userChunk('继续', 'uuid-real-replay-1')),
      replayEvent(agentChunk('收到', 'a-replay-1')),
      // 下一轮又发同文本「继续」，不回并到上一轮
      replayEvent(userChunk('继续', 'uuid-real-replay-2')),
    ])
    expect(replayState.messages.map((m) => [m.role, m.content, m.messageId])).toEqual([
      ['user', '继续', 'uuid-real-replay-1'],
      ['assistant', '收到', 'a-replay-1'],
      ['user', '继续', 'uuid-real-replay-2'],
    ])

    // 场景 C：尾部已有流式助手占位（local-assistant-）时，同轮本地乐观用户气泡仍能对齐真实 messageId
    const streamingState = buildState()
    streamingState.messages.push(localUser('local-user-1710000000030', '你好'))
    streamingState.messages.push({
      id: 'local-assistant-1710000000030',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 2,
    })
    applySessionUpdate(streamingState, userChunk('你好', 'uuid-stream-1'))
    expect(streamingState.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(streamingState.messages[0]!.messageId).toBe('uuid-stream-1')
  })
})

describe('agent_message_chunk 去重与合法多分片拼接', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('同一 messageId 的重复分片不重复追加（POST/GET 双流）', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('你好', 'am-1'))
    applySessionUpdate(state, agentChunk('你好', 'am-1'))
    applySessionUpdate(state, agentChunk('世界', 'am-1'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('你好世界')

    // 双流重复到达最后一个分片：不追加
    applySessionUpdate(state, agentChunk('世界', 'am-1'))
    expect(state.messages[0]!.content).toBe('你好世界')
  })

  it('首分片重复到达（双流）不会新建多余消息', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('流式', 'am-first'))
    applySessionUpdate(state, agentChunk('流式', 'am-first'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('流式')
  })

  it('同一消息的合法重复分片（连续相同字符）按到达顺序保留', () => {
    const state = buildState()
    for (const piece of ['哈', '哈', '哈']) {
      applySessionUpdate(state, agentChunk(piece, 'am-repeat'))
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('哈哈哈')
  })

  it('兼容裸 messageId 与 codebuddy.ai/messageId 两种键，重复分片跨键去重', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('片段', 'am-key', { metaKey: 'codebuddy.ai/messageId' }))
    applySessionUpdate(state, agentChunk('片段', 'am-key', { metaKey: 'messageId' }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('片段')
  })

  it('不同 messageId 的助手消息各自成条，不互相去重', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('第一段', 'am-a'))
    applySessionUpdate(state, agentChunk('第一段', 'am-b'))
    expect(state.messages).toHaveLength(2)
    expect(state.messages.map((m) => m.content)).toEqual(['第一段', '第一段'])
  })

  it('去重记录过期后，同内容分片可重新拼接，避免误杀后续合法输出', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const state = buildState()
    applySessionUpdate(state, agentChunk('好的', 'am-ttl'))
    vi.advanceTimersByTime(60_000)
    applySessionUpdate(state, agentChunk('好的', 'am-ttl'))
    expect(state.messages[0]!.content).toBe('好的好的')
  })

  it('跨回合无 messageId 的重复首分片不应把上一回合消息重复拼进来', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('好的'))
    expect(state.messages[0]!.content).toBe('好的')
    // session_end 后新回合同样以「好的」开头（无 messageId）：应新建助手消息
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    applySessionUpdate(state, agentChunk('好的'))
    expect(state.messages).toHaveLength(2)
    expect(state.messages[1]!.content).toBe('好的')
  })

  it('无 messageId 的分片仍按原逻辑累积，不误删相同文本', () => {
    const state = buildState()
    applySessionUpdate(state, agentChunk('重复'))
    applySessionUpdate(state, agentChunk('重复'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('重复重复')
  })
})

describe('tool_call_update 去重', () => {
  it('同一 toolCallId 相同内容重复到达时不重复拼接 outputText', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
      rawOutput: { type: 'text', text: 'ok' },
    }
    applySessionUpdate(state, update)
    applySessionUpdate(state, update)
    const tc = state.messages[0]!.toolCalls[0]!
    // 结构化 rawOutput 按原展示口径格式化为 JSON；rawOutputText 仍填充原始文本
    expect(tc.outputText).toBe(JSON.stringify({ type: 'text', text: 'ok' }, null, 2))
    expect(tc.rawOutputText).toBe('ok')
    expect(tc.status).toBe('completed')
  })

  it('同一 toolCallId 的不同内容仍正常拼接输出', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-2',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-2',
      content: [{ type: 'content', content: { type: 'text', text: 'first' } }],
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-2',
      content: [{ type: 'content', content: { type: 'text', text: 'second' } }],
    })
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('first\nsecond')
  })

  it('已拼接过的内容作为新分片再次到达时不重复拼接（回放重复）', () => {
    const state = buildState()
    const events = [
      replayEvent({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-r',
        toolName: 'Bash',
        title: '执行',
        kind: 'execute',
        status: 'in_progress',
      }),
      replayEvent({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-r',
        status: 'completed',
        rawOutput: { type: 'text', text: 'done' },
      }),
      replayEvent({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-r',
        status: 'completed',
        rawOutput: { type: 'text', text: 'done' },
      }),
    ]
    for (const event of events) {
      applySessionUpdate(state, event, { isReplay: true })
    }
    // 重复的 rawOutput 更新只拼接一次（结构化格式化口径），rawOutputText 仍填充原始文本
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe(
      JSON.stringify({ type: 'text', text: 'done' }, null, 2),
    )
    expect(state.messages[0]!.toolCalls[0]!.rawOutputText).toBe('done')
  })

  it('同一 toolCallId 相同 combinedOutput 精确去重：非连续重复也跳过，A/B 交错不重复追加', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-dup',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    const output = (text: string) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-dup',
      content: [{ type: 'content', content: { type: 'text', text } }],
    })
    // A → B → A → B：A、B 各只追加一次（无论是否连续到达），拼接顺序为首次到达顺序
    applySessionUpdate(state, output('A'))
    applySessionUpdate(state, output('B'))
    applySessionUpdate(state, output('A'))
    applySessionUpdate(state, output('B'))
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('A\nB')
  })

  it('前文是 a\\nb、新更新是 b（此前未作为独立更新出现过）时仍追加，不被误判为重复', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    const output = (text: string) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-sub',
      content: [{ type: 'content', content: { type: 'text', text } }],
    })
    // 前文为 a\nb（前一条 combinedOutput 精确为 'a\nb'，末尾恰好包含 '\nb'）
    applySessionUpdate(state, output('a\nb'))
    // 新更新 combinedOutput 为 'b'：精确内容此前未应用过，必须追加
    applySessionUpdate(state, output('b'))
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('a\nb\nb')
    // 再次到达相同的 'b'：已应用过，跳过
    applySessionUpdate(state, output('b'))
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('a\nb\nb')
  })

  it('buildConversationFromReplay 重建同样按精确内容去重（非连续重复与末尾子串均按规则处理）', () => {
    const toolCall = replayEvent({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-replay',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    const output = (text: string) =>
      replayEvent({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-replay',
        content: [{ type: 'content', content: { type: 'text', text } }],
      })
    const state = buildConversationFromReplay([
      toolCall,
      output('a\nb'),
      output('a\nb'), // 重复（跨流/重连）
      output('b'), // 前文末尾子串，但从未作为独立更新出现过 → 追加
    ])
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('a\nb\nb')
  })

  it('工具输出展示口径：结构化 toolResult/rawOutput 仍格式化为 JSON，同时填充 rawOutputText 供详情展示', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-fmt',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    // 结构化 rawOutput（含 text 字段）：outputText 保持不变的结构化格式化口径（JSON 缩进）
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-fmt',
      rawOutput: { type: 'text', text: 'raw text' },
    })
    const tc = state.messages[0]!.toolCalls[0]!
    expect(tc.outputText).toBe(JSON.stringify({ type: 'text', text: 'raw text' }, null, 2))
    expect(tc.rawOutputText).toBe('raw text')
  })

  it('toolResult 为对象时格式化为 JSON，字符串时原样输出并填充 rawOutputText', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-fmt-2',
      toolName: 'Bash',
      title: '执行',
      kind: 'execute',
      status: 'in_progress',
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-fmt-2',
      toolResult: { exitCode: 0, stdout: 'ok' },
    })
    const tc = state.messages[0]!.toolCalls[0]!
    expect(tc.outputText).toBe(JSON.stringify({ exitCode: 0, stdout: 'ok' }, null, 2))
    expect(tc.rawOutputText).toBeUndefined()

    // 字符串 toolResult：原样输出，rawOutputText 同步填充
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-fmt-2',
      toolResult: 'plain result',
    })
    expect(tc.outputText).toBe(
      `${JSON.stringify({ exitCode: 0, stdout: 'ok' }, null, 2)}\nplain result`,
    )
    expect(tc.rawOutputText).toBe('plain result')
  })
})

describe('回放与追加增量混合重建', () => {
  it('全量快照 + 追加增量重建时不重复渲染同一条用户/助手消息', () => {
    const events = [
      replayEvent(userChunk('你好', 'u-1')),
      replayEvent(agentChunk('你好！', 'a-1')),
      // 追加日志：用户发消息 + 助手回复
      replayEvent(userChunk('再问一次', 'u-2')),
      replayEvent(agentChunk('好的', 'a-2')),
      // 重复追加（双流采集/重连补推）：同一事件重复出现
      replayEvent(agentChunk('好的', 'a-2')),
      replayEvent(userChunk('再问一次', 'u-2')),
    ]
    const state = buildConversationFromReplay(events)
    expect(state.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', '你好'],
      ['assistant', '你好！'],
      ['user', '再问一次'],
      ['assistant', '好的'],
    ])
    expect(state.messages.every((m) => m.status === 'done')).toBe(true)
  })

  it('回放内同一助手消息的多分片按序拼接且重复分片不重复', () => {
    const events = [
      replayEvent(agentChunk('第一句，', 'a-multi')),
      replayEvent(agentChunk('第一句，', 'a-multi')),
      replayEvent(agentChunk('第二句。', 'a-multi')),
    ]
    const state = buildConversationFromReplay(events)
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('第一句，第二句。')
  })

  it('historyReplay 开始/结束边界状态切换正确，结束时归位 streaming 助手消息', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/historyReplay': 'start' },
    })
    expect(state.replayingHistory).toBe(true)
    applySessionUpdate(state, agentChunk('历史内容', 'a-h'))
    const assistant = state.messages[0]!
    expect(assistant.status).toBe('streaming')

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/historyReplay': 'end' },
    })
    expect(state.replayingHistory).toBe(false)
    expect(assistant.status).toBe('done')

    // 边界之后的新实时消息重新进入流式状态，不受历史边界残留影响
    applySessionUpdate(state, agentChunk('实时内容', 'a-live'))
    expect(state.messages[1]!.status).toBe('streaming')
    expect(state.messages[1]!.content).toBe('实时内容')
  })
})

describe('轮次执行事实与终态收敛', () => {
  it('model_done 不是整轮结束；等待审批归入 waiting_permission，权限解决后清除待处理项', () => {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'a-exec',
      role: 'assistant',
      content: '正文',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_done', startedAt: 2000 } },
    })
    expect(state.executionState).toBe('running')
    expect(state.messages[0]!.status).toBe('streaming')

    applySessionUpdate(state, phaseUpdate('waiting_for_permission', { toolName: 'Write' }))
    expect(state.executionState).toBe('waiting_permission')
    expect(state.executionToolName).toBe('Write')

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/permissionResolved': true,
        'codebuddy.ai/toolCallId': 'call-1',
        'codebuddy.ai/decision': 'allow',
      },
    })
    expect(state.executionState).toBe('running')
    expect(state.executionToolName).toBeUndefined()
  })

  it('session_end(end_turn) 才收敛为 completed；缺少终态由结果待确认工具收敛为 unconfirmed', () => {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'a-1',
      role: 'assistant',
      content: '已完成',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    applySessionUpdate(state, phaseUpdate('model_streaming'))
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.executionState).toBe('completed')
    expect(state.messages[0]!.status).toBe('done')

    const pending = createEmptyConversationState()
    pending.messages.push(
      {
        id: 'local-assistant-1',
        role: 'assistant',
        content: '部分正文',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'streaming',
        createdAt: 1,
      },
      {
        id: 'local-assistant-2',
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
    applySessionUpdate(
      pending,
      phaseUpdate('tool_executing', { toolName: 'Bash', startedAt: 3000 }),
    )
    applyExecutionUnconfirmed(pending)
    expect(pending.executionState).toBe('unconfirmed')
    // 保留最后已知阶段与时间，不置成功
    expect(pending.agentPhase).toBe('tool_executing')
    expect(pending.executionToolName).toBe('Bash')
    expect(pending.executionPhaseStartedAt).toBe(3000)
    // 结果待确认后迟到的 session_end(end_turn) 不得改写终态为成功
    applySessionUpdate(pending, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(pending.executionState).toBe('unconfirmed')
    expect(pending.messages[0]!.status).toBe('done')
    expect(pending.messages[1]!.status).toBe('error')
    expect(pending.messages[1]!.errorMessage).toBe('结果待确认')
  })

  it('session_end(cancelled/refusal) 分别收敛为 cancelled / refusal，且迟到的 session_end 不重复改写终态', () => {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'a-2',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    applySessionUpdate(state, phaseUpdate('model_streaming'))
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'cancelled' })
    expect(state.executionState).toBe('cancelled')
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.executionState).toBe('cancelled')

    const refused = createEmptyConversationState()
    refused.messages.push({
      id: 'a-3',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    applySessionUpdate(refused, phaseUpdate('model_streaming'))
    applySessionUpdate(refused, {
      sessionUpdate: 'session_end',
      stopReason: 'refusal',
      errorMessage: '拒绝执行',
    })
    expect(refused.executionState).toBe('refusal')
    expect(refused.messages[0]!.status).toBe('error')
  })

  it('会话列表状态标记：执行中 / 待审批 / 等待回答 / 结果待确认，空闲与未知不显示', () => {
    const running = createEmptyConversationState()
    running.executionState = 'running'
    expect(deriveSessionExecutionMark('running')).toEqual({ kind: 'running', label: '执行中' })

    const permission = createEmptyConversationState()
    applySessionUpdate(permission, phaseUpdate('waiting_for_permission', { toolName: 'Bash' }))
    expect(deriveSessionExecutionMark(permission.executionState)).toEqual({
      kind: 'permission',
      label: '待审批',
    })
    const answer = createEmptyConversationState()
    applySessionUpdate(answer, phaseUpdate('waiting_for_user'))
    expect(deriveSessionExecutionMark(answer.executionState)).toEqual({
      kind: 'answer',
      label: '等待回答',
    })
    expect(deriveSessionExecutionMark('unconfirmed')).toEqual({
      kind: 'unconfirmed',
      label: '结果待确认',
    })
    expect(deriveSessionExecutionMark('completed')).toBeNull()
    expect(deriveSessionExecutionMark('cancelled')).toBeNull()
    expect(deriveSessionExecutionMark(undefined)).toBeNull()
  })
})

describe('托管轮次：模型输出多段不提前收尾，只由明确终态收敛', () => {
  it('托管占位消息内 model_done 与第二个 messageId 不结束轮次，session_end 才收尾', () => {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'local-assistant-9',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    state.managedAssistantId = 'local-assistant-9'
    state.executionState = 'running'
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-1',
      content: { type: 'text', text: '先看目录' },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_done', startedAt: 1000 } },
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.status).toBe('streaming')
    expect(state.executionState).toBe('running')
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-2',
      content: { type: 'text', text: '再执行工具' },
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('先看目录再执行工具')
    expect(state.messages[0]!.status).toBe('streaming')
    // 双推重复分片不重复累积
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-2',
      content: { type: 'text', text: '再执行工具' },
    })
    expect(state.messages[0]!.content).toBe('先看目录再执行工具')
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.messages[0]!.status).toBe('done')
    expect(state.executionState).toBe('completed')
  })

  it('同会话连续两轮托管分片按目标消息隔离，第 2 轮不串接第 1 轮正文（BUG-01）', () => {
    const state = createEmptyConversationState()
    // 第 1 轮托管占位
    state.messages.push({
      id: 'local-assistant-1',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    state.managedAssistantId = 'local-assistant-1'
    state.executionState = 'running'
    applySessionUpdate(
      state,
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-r1',
        content: { type: 'text', text: '第一轮正文' },
      },
      { source: 'post' },
    )
    for (let i = 0; i < 3; i += 1) {
      applySessionUpdate(
        state,
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-r1',
          content: { type: 'text', text: '哈' },
        },
        { source: 'post' },
      )
    }
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.messages[0]!.content).toBe('第一轮正文哈哈哈')
    expect(state.messages[0]!.status).toBe('done')
    expect(state.executionState).toBe('completed')

    // 第 2 轮新建托管占位：分片序列应从空开始，不能拼接第 1 轮内容，且同字符上限仍独立生效
    state.messages.push({
      id: 'local-assistant-2',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 2,
    })
    state.managedAssistantId = 'local-assistant-2'
    state.executionState = 'running'
    applySessionUpdate(
      state,
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-r2',
        content: { type: 'text', text: '第二轮正文' },
      },
      { source: 'post' },
    )
    // 第 2 轮双流重复推送与单字符 3 次上限均在本轮独立计数
    applySessionUpdate(
      state,
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-r2',
        content: { type: 'text', text: '第二轮正文' },
      },
      { source: 'notify' },
    )
    for (let i = 0; i < 4; i += 1) {
      applySessionUpdate(
        state,
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-r2',
          content: { type: 'text', text: '哈' },
        },
        { source: 'post' },
      )
    }
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.messages[0]!.content).toBe('第一轮正文哈哈哈')
    expect(state.messages[1]!.content).toBe('第二轮正文哈哈哈')
  })
})

describe('本地中断与迟到远端结果', () => {
  /** 构造托管轮次状态：已输出正文 + 进行中的工具，流式阶段为 model_streaming */
  function buildStreamingManagedState(): AcpConversationState {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'local-assistant-1',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    state.managedAssistantId = 'local-assistant-1'
    state.executionState = 'running'
    state.agentPhase = 'model_streaming'
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'a-1',
      content: { type: 'text', text: '已输出的第一段' },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      toolName: 'Bash',
      title: '执行命令',
      kind: 'execute',
      status: 'in_progress',
    })
    return state
  }

  it('点击停止立即结束本地动画、保留已输出正文与工具记录，标记为本地已中断而非远端已取消', () => {
    const state = buildStreamingManagedState()
    applyLocalCancel(state)

    expect(state.executionState).toBe('locally_cancelled')
    expect(isExecutionTerminal(state.executionState)).toBe(true)
    expect(typeof state.locallyCancelledAt).toBe('number')
    // 本地动画立即结束：消息不再是 streaming
    const msg = state.messages[0]!
    expect(msg.status).toBe('cancelled')
    // 保留已输出正文与工具记录（工具标记为中断但记录仍在）
    expect(msg.content).toBe('已输出的第一段')
    expect(msg.toolCalls).toHaveLength(1)
    expect(msg.toolCalls[0]!.toolName).toBe('Bash')
    expect(msg.toolCalls[0]!.status).toBe('failed')
    // 不复用远端终态 cancelled：在远端确认前不宣称远端已停止
    expect(state.executionState).not.toBe('cancelled')
    // 会话列表不再显示执行中/待处理标记
    expect(deriveSessionExecutionMark(state.executionState)).toBeNull()
    // 正在执行的工具阶段标签被清除
    expect(state.agentPhase).toBe('idle')
    expect(state.executionToolName).toBeUndefined()
  })

  it('迟到远端结果可更新远端事实，但不改写本地中断标记、不重启动画', () => {
    const state = buildStreamingManagedState()
    applyLocalCancel(state)
    const cancelledAt = state.locallyCancelledAt
    const msg = state.messages[0]!

    // 远端迟到上报 session_end(end_turn)：只记录远端事实
    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.executionState).toBe('locally_cancelled')
    expect(state.locallyCancelledAt).toBe(cancelledAt)
    expect(state.remoteStopReason).toBe('end_turn')
    // 不重新启动生成动画：消息保持 cancelled，正文未变
    expect(msg.status).toBe('cancelled')
    expect(msg.content).toBe('已输出的第一段')

    // 迟到的阶段/正文更新也不把本地中断改回 running 或重启流式
    applySessionUpdate(state, phaseUpdate('model_streaming'))
    expect(state.executionState).toBe('locally_cancelled')
    expect(state.agentPhase).toBe('idle')
    expect(msg.status).toBe('cancelled')
  })

  it('取消观察状态（请求中/未确认）独立于本地中断标记，不宣称为远端已停止', () => {
    const state = buildStreamingManagedState()
    applyLocalCancel(state)
    applyCancelObservation(state, 'requested')
    expect(state.cancelStatus).toBe('requested')
    expect(state.cancelError).toBeUndefined()
    expect(state.executionState).toBe('locally_cancelled')

    applyCancelObservation(state, 'unconfirmed', 'cancel failed')
    expect(state.cancelStatus).toBe('unconfirmed')
    expect(state.cancelError).toBe('cancel failed')
    // 未确认也不把本地中断改写成远端已取消
    expect(state.executionState).toBe('locally_cancelled')
  })

  it('本地已中断后 SSE 断流不进入结果待确认，不改写本地中断标记', () => {
    const state = buildStreamingManagedState()
    applyLocalCancel(state)
    applyExecutionUnconfirmed(state)
    expect(state.executionState).toBe('locally_cancelled')
    expect(state.messages[0]!.status).toBe('cancelled')
  })
})

describe('本地中断横幅文案', () => {
  it('已请求取消显示「已中断 · 等待远端确认」；未确认显示「本地已中断，远端停止未确认」并保留重新核对与重试入口', () => {
    const state = createEmptyConversationState()
    applyCancelObservation(state, 'requested')
    expect(resolveLocalCancelBanner(state)).toEqual({
      kind: 'cancelled-requested',
      tone: 'warn',
      text: '已中断 · 等待远端确认',
      recheckable: false,
      retryable: false,
    })

    applyCancelObservation(state, 'unconfirmed', 'cancel exploded')
    expect(resolveLocalCancelBanner(state)).toEqual({
      kind: 'cancelled-unconfirmed',
      tone: 'err',
      text: '本地已中断，远端停止未确认',
      recheckable: true,
      retryable: true,
    })
  })

  it('默认（未请求远端取消）不宣称已请求远端确认', () => {
    const state = createEmptyConversationState()
    expect(resolveLocalCancelBanner(state).text).toBe('已中断 · 等待远端确认')
    expect(resolveLocalCancelBanner(state).recheckable).toBe(false)
    expect(resolveLocalCancelBanner(state).retryable).toBe(false)
  })

  it('远端已确认取消后横幅收敛为「已中断」，不再停留在「等待远端确认」', () => {
    const state = createEmptyConversationState()
    applyLocalCancel(state)
    applyCancelObservation(state, 'requested')
    expect(resolveLocalCancelBanner(state).text).toBe('已中断 · 等待远端确认')
    // 远端终态到达：与事实一致（已停止），本地中断标记保持不变
    state.remoteStopReason = 'cancelled'
    const banner = resolveLocalCancelBanner(state)
    expect(banner.kind).toBe('cancelled-confirmed')
    expect(banner.tone).toBe('info')
    expect(banner.text).toBe('已中断')
    expect(banner.recheckable).toBe(false)
    expect(banner.retryable).toBe(false)
    expect(state.executionState).toBe('locally_cancelled')
  })

  it('本地中断后远端以完成 / 失败收尾：提示迟到结果，不谎报远端已停止', () => {
    const state = createEmptyConversationState()
    applyLocalCancel(state)
    applyCancelObservation(state, 'requested')
    state.remoteStopReason = 'completed'
    expect(resolveLocalCancelBanner(state).text).toBe('本地已中断 · 远端已完成该轮次')
    state.remoteStopReason = 'end_turn'
    expect(resolveLocalCancelBanner(state).text).toBe('本地已中断 · 远端已完成该轮次')
    state.remoteStopReason = 'error'
    expect(resolveLocalCancelBanner(state).text).toBe('本地已中断 · 远端执行失败')
  })

  it('远端已确认取消后，之前的未确认提示同样收敛（远端事实优先）', () => {
    const state = createEmptyConversationState()
    applyLocalCancel(state)
    applyCancelObservation(state, 'unconfirmed', 'boom')
    state.remoteStopReason = 'cancelled'
    expect(resolveLocalCancelBanner(state).kind).toBe('cancelled-confirmed')
  })
})

describe('会话配置项类型与非法子项', () => {
  it('顶层值保留字符串、布尔值与数值（true / false / 0 / 数值均不丢，不被转成字符串）', () => {
    const parsed = parseConfigOptions([
      { type: 'select', id: 'mode_flag', name: '安全模式', currentValue: true, options: [] },
      { type: 'select', id: 'auto_flag', name: '自动放行', currentValue: false, options: [] },
      { type: 'select', id: 'max_turns', name: '最大轮数', currentValue: 0, options: [] },
      { type: 'select', id: 'budget', name: '预算', currentValue: 12.5, options: [] },
      {
        type: 'select',
        id: 'thought_level',
        name: '思考强度',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
    ])
    expect(
      parsed.options.map((opt) => [opt.id, opt.currentValue, typeof opt.currentValue]),
    ).toEqual([
      ['mode_flag', true, 'boolean'],
      ['auto_flag', false, 'boolean'],
      ['max_turns', 0, 'number'],
      ['budget', 12.5, 'number'],
      ['thought_level', 'high', 'string'],
    ])
    expect(parsed.skippedSubOptions).toEqual([])
    expect(parsed.skippedConfigs).toEqual([])
  })

  it('子选项仅接受字符串 value：非法子项单独跳过并记录配置标识，不丢弃整个配置', () => {
    const parsed = parseConfigOptions([
      {
        type: 'select',
        id: 'thought_level',
        name: '思考强度',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 123, name: '非法数值' },
          { name: '缺少值' },
          { value: null, name: '非法空值' },
          { value: 'high', name: 'High' },
        ],
      },
      { type: 'select', id: 'broken', currentValue: { invalid: true } },
    ])
    // 整个配置仍在（未丢弃），合法字符串子项保留
    expect(parsed.options).toHaveLength(1)
    expect(parsed.options[0]?.id).toBe('thought_level')
    expect(parsed.options[0]?.options.map((opt) => opt.value)).toEqual(['low', 'high'])
    // 每个非法子项都记录其配置标识
    expect(parsed.skippedSubOptions.every((item) => item.configId === 'thought_level')).toBe(true)
    expect(parsed.skippedSubOptions.length).toBe(3)
    // 顶层值类型不合法的整项被跳过并记录
    expect(parsed.skippedConfigs.map((item) => item.configId)).toContain('broken')
  })

  it('config_option_update 通过 applySessionUpdate 写入设置时保留布尔值；applySessionInitResult 同样保留原类型', () => {
    const state = createEmptyConversationState()
    applySessionUpdate(state, {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { type: 'select', id: 'safe_mode', name: '安全模式', currentValue: false, options: [] },
        { type: 'select', id: 'max_turns', name: '最大轮数', currentValue: 0, options: [] },
      ],
    })
    expect(state.settings.configOptions[0]?.currentValue).toBe(false)
    expect(state.settings.configOptions[1]?.currentValue).toBe(0)

    const next = applySessionInitResult(createEmptyAcpSettings(), {
      configOptions: [
        { type: 'select', id: 'safe_mode', name: '安全模式', currentValue: true, options: [] },
      ],
    })
    expect(next.configOptions[0]?.currentValue).toBe(true)
  })

  it('布尔项无需子选项也可渲染（options 为空数组）', () => {
    const parsed = parseConfigOptions([
      { type: 'select', id: 'flag', name: 'Flag', currentValue: true },
    ])
    expect(parsed.options).toHaveLength(1)
    expect(parsed.options[0]?.options).toEqual([])
    expect(parsed.options[0]?.currentValue).toBe(true)
  })
})

describe('<teammate-message> 解析与角色隔离', () => {
  it('单分片 <teammate-message> 转换为 assistant/teammate 并剥离首尾标签与提取属性', () => {
    const state = buildState()
    applySessionUpdate(
      state,
      userChunk(
        '<teammate-message teammate_id="overview" summary="确认概况渲染测试">\n已完成全部校验。\n</teammate-message>',
        'tm-1',
      ),
    )

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({
      role: 'assistant',
      kind: 'teammate',
      teammateId: 'overview',
      teammateSummary: '确认概况渲染测试',
      content: '已完成全部校验。',
      status: 'done',
      messageId: 'tm-1',
    })
  })

  it('多分片流式 <teammate-message> 按相同 messageId 拼接，未闭合时暂隐尾标签片段，闭合后完整提取', () => {
    const state = buildState()
    applySessionUpdate(
      state,
      userChunk('<teammate-message teammate_id="qa" summary="测试进度">\n第一部分', 'tm-stream'),
    )
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({
      role: 'assistant',
      kind: 'teammate',
      teammateId: 'qa',
      teammateSummary: '测试进度',
      content: '第一部分',
      status: 'streaming',
    })

    // 尾标签被截断在 `</teammate-`：暂隐未闭合尾标签片段
    applySessionUpdate(state, userChunk('，第二部分</teammate-', 'tm-stream'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('第一部分，第二部分')
    expect(state.messages[0]!.status).toBe('streaming')

    // 尾标签补全到达：完整剥离并收敛为 done
    applySessionUpdate(state, userChunk('message>', 'tm-stream'))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('第一部分，第二部分')
    expect(state.messages[0]!.status).toBe('done')

    // 重复投递完整或尾部分片不再重复拼接
    applySessionUpdate(
      state,
      userChunk(
        '<teammate-message teammate_id="qa" summary="测试进度">\n第一部分，第二部分</teammate-message>',
        'tm-stream',
      ),
    )
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe('第一部分，第二部分')
  })
})

describe('OpenAPI Team / Subagent 元数据与工具图标解析', () => {
  it('session_info_update 解析 codebuddy.ai/teamUpdate 推进 state.teamState', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/teamUpdate': { type: 'team_created', teamName: 'qa-team' },
      },
    })
    expect(state.teamState).toEqual({
      teamName: 'qa-team',
      status: 'created',
      members: [],
    })

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/teamUpdate': {
          type: 'member_status_change',
          teamName: 'qa-team',
          members: [
            {
              name: 'overview',
              agentType: 'Explore',
              color: 'blue',
              description: '概况检查',
              status: 'running',
              taskId: 't-1',
              sessionId: 's-1',
              toolCallCount: 3,
              tokenUsage: { inputTokens: 120, outputTokens: 45 },
            },
          ],
        },
      },
    })
    expect(state.teamState?.members).toEqual([
      {
        name: 'overview',
        agentType: 'Explore',
        color: 'blue',
        description: '概况检查',
        status: 'running',
        taskId: 't-1',
        sessionId: 's-1',
        toolCallCount: 3,
        tokenUsage: { inputTokens: 120, outputTokens: 45 },
      },
    ])

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/teamUpdate': { type: 'team_busy', teamName: 'qa-team' } },
    })
    expect(state.teamState?.status).toBe('busy')

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/teamUpdate': { type: 'team_idle' } },
    })
    expect(state.teamState?.status).toBe('idle')
    expect(state.teamState?.members).toHaveLength(1)

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/teamUpdate': { type: 'team_deleted' } },
    })
    expect(state.teamState?.status).toBe('deleted')
  })

  it('tool_call / tool_call_update / agent_message_chunk / agent_thought_chunk 解析 subagent 与 memberEvent 元数据', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: '子代理思考' },
      _meta: {
        'codebuddy.ai/memberEvent': 'researcher',
        'codebuddy.ai/parentToolCallId': 'parent-1',
      },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub-1',
      toolName: 'Agent',
      title: 'Agent 调研',
      kind: 'other',
      status: 'in_progress',
      _meta: {
        'codebuddy.ai/isSubagent': true,
        'codebuddy.ai/subagentType': 'Explore',
        'codebuddy.ai/isBackground': true,
        'codebuddy.ai/parentToolCallId': 'parent-1',
        'codebuddy.ai/planContent': '## 计划',
        'codebuddy.ai/memberEvent': 'researcher',
      },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '子代理输出' },
      _meta: {
        'codebuddy.ai/messageId': 'am-sub-1',
        'codebuddy.ai/memberEvent': 'researcher',
        'codebuddy.ai/parentToolCallId': 'parent-1',
      },
    })

    const msg = state.messages[0]!
    expect(msg.memberEvent).toBe('researcher')
    expect(msg.parentToolCallId).toBe('parent-1')
    expect(msg.toolCalls[0]).toMatchObject({
      toolCallId: 'tc-sub-1',
      isSubagent: true,
      subagentType: 'Explore',
      isBackground: true,
      parentToolCallId: 'parent-1',
      planContent: '## 计划',
      memberName: 'researcher',
    })
  })

  it('resolveAcpToolIconKey 对 AskUserQuestion / Agent / TeamCreate / TeamDelete 返回合适图标键', () => {
    const makeTc = (toolName: string) => ({
      toolCallId: 'id',
      toolName,
      title: toolName,
      kind: 'other',
      status: 'completed' as const,
      diffs: [],
      locations: [],
    })
    expect(resolveAcpToolIconKey(makeTc('AskUserQuestion'))).toBe('think')
    expect(resolveAcpToolIconKey(makeTc('Agent'))).toBe('think')
    expect(resolveAcpToolIconKey(makeTc('TeamCreate'))).toBe('think')
    expect(resolveAcpToolIconKey(makeTc('TeamDelete'))).toBe('think')
  })
})

describe('AskUserQuestion 中断解析与辅助提取', () => {
  it('session_info_update._meta["codebuddy.ai/interruptionRequest"] 写入 interruptions 并从 tool_call.rawInput 补齐 questions，permissionResolved 回写 answers', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-ask-1',
      toolName: 'AskUserQuestion',
      title: '向用户提问',
      kind: 'other',
      status: 'in_progress',
      rawInput: {
        questions: [
          {
            header: '部署环境',
            question: '请选择目标环境',
            multiSelect: false,
            options: [
              { label: 'staging', description: '预发环境' },
              { label: 'prod', description: '生产环境' },
            ],
          },
        ],
      },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/interruptionRequest': {
          id: 'intr-ask-1',
          toolCallId: 'tc-ask-1',
          toolName: 'AskUserQuestion',
          reason: '请回答问题',
        },
      },
    })
    // 重复推送同 id 去重
    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/interruptionRequest': {
          interruptionId: 'intr-ask-1',
          toolCallId: 'tc-ask-1',
          toolName: 'AskUserQuestion',
          reason: '请回答问题',
        },
      },
    })

    const msg = state.messages[0]!
    expect(msg.interruptions).toHaveLength(1)
    const intr = msg.interruptions[0]!
    expect(intr).toMatchObject({
      interruptionId: 'intr-ask-1',
      kind: 'user',
      toolCallId: 'tc-ask-1',
      toolName: 'AskUserQuestion',
      options: ['allow', 'deny'],
    })
    expect(state.executionState).toBe('waiting_answer')
    expect(isAskUserQuestionInterruption(intr)).toBe(true)
    expect(resolveAcpInterruptionQuestions(intr, msg.toolCalls)).toEqual([
      {
        header: '部署环境',
        question: '请选择目标环境',
        multiSelect: false,
        options: [
          { label: 'staging', description: '预发环境' },
          { label: 'prod', description: '生产环境' },
        ],
      },
    ])

    applySessionUpdate(state, {
      sessionUpdate: 'session_info_update',
      _meta: {
        'codebuddy.ai/permissionResolved': true,
        'codebuddy.ai/toolCallId': 'tc-ask-1',
        'codebuddy.ai/decision': 'allow',
        'codebuddy.ai/answers': { 请选择目标环境: 'staging' },
      },
    })
    expect(intr.resolved).toBe(true)
    expect(intr.decision).toBe('allow')
    expect(intr.answers).toEqual({ 请选择目标环境: 'staging' })
  })
})

describe('托管轮次插入 teammate/user 消息后的消息边界轮转', () => {
  it('托管轮次中插入 teammate-message 后，新 messageId 的输出与工具调用落入新助手消息而非粘回旧消息，旧工具仍原位更新', () => {
    const state = createEmptyConversationState()
    state.messages.push({
      id: 'local-assistant-team',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    state.managedAssistantId = 'local-assistant-team'
    state.executionState = 'running'

    // 第一段：主 Agent 派发子任务
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-lead-1',
      content: { type: 'text', text: '正在派发子任务' },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-bg-1',
      toolName: 'Agent',
      title: '派发调研',
      kind: 'other',
      status: 'in_progress',
    })

    // 中途收到 teammate-message
    applySessionUpdate(
      state,
      userChunk(
        '<teammate-message teammate_id="overview" summary="调研完成">结果已整理</teammate-message>',
        'tm-mid-1',
      ),
    )

    // 之前发起的后台工具状态更新：仍原位更新第一条消息中的 tc-bg-1
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-bg-1',
      status: 'completed',
      rawOutput: { type: 'text', text: 'ok' },
    })
    expect(state.messages[0]!.toolCalls[0]!.status).toBe('completed')

    // 收到新的不同 messageId 助手正文与新工具：自动轮转到 teammate 之后的新助手消息
    applySessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-lead-2',
      content: { type: 'text', text: '汇总如下' },
    })
    applySessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-after-1',
      toolName: 'TeamDelete',
      title: '清理团队',
      kind: 'other',
      status: 'completed',
    })

    expect(state.messages.map((m) => [m.role, m.kind ?? 'normal', m.content])).toEqual([
      ['assistant', 'normal', '正在派发子任务'],
      ['assistant', 'teammate', '结果已整理'],
      ['assistant', 'normal', '汇总如下'],
    ])
    expect(state.messages[0]!.status).toBe('done')
    expect(state.messages[2]!.toolCalls.map((t) => t.toolCallId)).toEqual(['tc-after-1'])
    expect(state.managedAssistantId).toBe(state.messages[2]!.id)

    applySessionUpdate(state, { sessionUpdate: 'session_end', stopReason: 'end_turn' })
    expect(state.messages[2]!.status).toBe('done')
    expect(state.executionState).toBe('completed')
  })
})

describe('BUG-04 回归：流式分片空格保留、合并文本跨流去重与 tool_call 原位更新', () => {
  it('非托管/回放分片经 recordAgentChunkArrival 拼接时保留词边界空格', () => {
    const state = buildState()
    const chunks = [
      'README.md 描述的技术栈是：',
      '使用',
      ' JavaScript',
      ' 与',
      ' Composition API',
      '，实现',
      ' PC 端',
      '和',
      ' Vue Router 4',
    ]
    for (const chunk of chunks) {
      applySessionUpdate(state, agentChunk(chunk, 'msg-space-1'), { source: 'post' })
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe(
      'README.md 描述的技术栈是：使用 JavaScript 与 Composition API，实现 PC 端和 Vue Router 4',
    )
  })

  it('增量流式分片与合并后整段正文同 messageId 到达时不重复拼接（含空格差异与正反序）', () => {
    // 1) 托管轮次：先收到增量分片 ["OK", "_T", "2"]，后收到整段 "OK_T2"
    const managed1 = createEmptyConversationState()
    managed1.messages.push({
      id: 'local-assistant-ok',
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: 1,
    })
    managed1.managedAssistantId = 'local-assistant-ok'
    managed1.executionState = 'running'
    applySessionUpdate(managed1, agentChunk('OK', 'm-ok'), { source: 'post' })
    applySessionUpdate(managed1, agentChunk('_T', 'm-ok'), { source: 'post' })
    applySessionUpdate(managed1, agentChunk('2', 'm-ok'), { source: 'post' })
    applySessionUpdate(managed1, agentChunk('OK_T2', 'm-ok'), { source: 'post' })
    expect(managed1.messages[0]!.content).toBe('OK_T2')

    // 2) 先收到含空格合并整段（如 /replay），再收到无界空格差异的增量分片
    const state = buildState()
    const merged =
      'README.md 描述的技术栈是：使用 JavaScript 与 Composition API 开发，实现 PC 端与移动端分离。'
    applySessionUpdate(state, agentChunk(merged, 'm-readme'), { isReplay: true })
    for (const piece of [
      'README.md',
      ' 描述的技术栈是：',
      '使用',
      'JavaScript',
      ' 与',
      ' Composition API',
      ' 开发，实现',
      'PC 端',
      '与移动端分离。',
    ]) {
      applySessionUpdate(state, agentChunk(piece, 'm-readme'), {
        source: 'post',
        isReplay: true,
      })
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.content).toBe(merged)
  })

  it('助手气泡已收尾为 done 后再次收到同 toolCallId 的 tool_call 时原位更新，不新建重复工具气泡', () => {
    const state = buildConversationFromReplay([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_read_readme',
        toolName: 'Read',
        title: 'Read README.md',
        kind: 'read',
        status: 'completed',
      },
      agentChunk('README.md 描述的技术栈是：Vue 3', 'm-readme-2'),
    ])
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.status).toBe('done')

    applySessionUpdate(
      state,
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_read_readme',
        toolName: 'Read',
        title: 'Read README.md',
        kind: 'read',
        status: 'completed',
      },
      { source: 'post', isReplay: true },
    )
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]!.toolCalls).toHaveLength(1)
    expect(state.messages[0]!.toolCalls[0]!.toolCallId).toBe('call_read_readme')
  })
})
