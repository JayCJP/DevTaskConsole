import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applySessionUpdate,
  buildConversationFromReplay,
  createEmptyConversationState,
  type AcpConversationState,
} from './acp-events'

function buildState(): AcpConversationState {
  return createEmptyConversationState()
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
    expect(tc.outputText).toBe('ok')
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
    expect(state.messages[0]!.toolCalls[0]!.outputText).toBe('done')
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
