import { describe, expect, it } from 'vitest'
import type {
  AgentMessagePart,
  AgentOpenUiPart,
  AgentReasoningPart,
  AgentTaskPart,
  AgentTextPart,
  AgentToolCall,
  AgentToolPart,
} from '@devtask/shared'
import {
  appendPartDelta,
  buildRenderItems,
  finalizeLocallyAbortedTurn,
  isInteractiveToolCall,
  partitionToolCalls,
  toolCallsOf,
  upsertPart,
} from './agent-parts'

const NOW = '2026-12-10T10:00:00.000Z'

function textPart(id: string, text: string): AgentTextPart {
  return { type: 'text', id, text }
}

function reasoningPart(overrides: Partial<AgentReasoningPart> = {}): AgentReasoningPart {
  return {
    type: 'reasoning',
    id: 'r:step-1:0',
    text: '思考正文',
    status: 'streaming',
    startedAt: NOW,
    ...overrides,
  }
}

function toolCall(overrides: Partial<AgentToolCall> = {}): AgentToolCall {
  return {
    id: 'tc-1',
    toolName: 'Read',
    source: 'native',
    risk: 'read_auto',
    status: 'done',
    paramsPreview: '{}',
    ...overrides,
  }
}

function toolPart(tc: AgentToolCall): AgentToolPart {
  return { type: 'tool', id: tc.id, toolCall: tc }
}

function openUiPart(overrides: Partial<AgentOpenUiPart> = {}): AgentOpenUiPart {
  return {
    type: 'openui',
    id: 'tool:tc-1',
    text: 'root = Text("hi")',
    status: 'done',
    ...overrides,
  }
}

function taskPart(overrides: Partial<AgentTaskPart> = {}): AgentTaskPart {
  return {
    type: 'task',
    id: 'task:t1',
    taskId: 't1',
    title: '子任务',
    status: 'running',
    ...overrides,
  }
}

describe('upsertPart', () => {
  it('新增片段按 index 插入排序（乱序 index 也能正确落位）', () => {
    let parts: AgentMessagePart[] = []
    parts = upsertPart(parts, 1, textPart('t:b', 'B'))
    expect(parts.map((p) => p.id)).toEqual(['t:b'])
    parts = upsertPart(parts, 0, reasoningPart({ id: 'r:a' }))
    expect(parts.map((p) => p.id)).toEqual(['r:a', 't:b'])
    parts = upsertPart(parts, 2, textPart('t:c', 'C'))
    expect(parts.map((p) => p.id)).toEqual(['r:a', 't:b', 't:c'])
  })

  it('命中同 id 原位覆盖并保留原 index，忽略传入 index', () => {
    const a = reasoningPart({ id: 'r:a', status: 'streaming' })
    const b = textPart('t:b', 'B')
    const parts: AgentMessagePart[] = [a, b]
    const next = upsertPart(
      parts,
      5,
      reasoningPart({ id: 'r:a', status: 'done', durationMs: 1200, text: '思考正文完整' }),
    )
    expect(next.map((p) => p.id)).toEqual(['r:a', 't:b'])
    expect(next[0]).toMatchObject({ status: 'done', durationMs: 1200, text: '思考正文完整' })
    // 不修改入参
    expect(parts[0]).toBe(a)
  })

  it('可流式片段被迟到短快照命中时保留更长文本，其余字段以快照为准', () => {
    const parts: AgentMessagePart[] = [
      reasoningPart({ text: '已经累积了更长的思考正文', status: 'streaming' }),
    ]
    const next = upsertPart(
      parts,
      0,
      reasoningPart({ text: '已', status: 'done', durationMs: 800 }),
    )
    expect(next[0]).toMatchObject({
      text: '已经累积了更长的思考正文',
      status: 'done',
      durationMs: 800,
    })
  })

  it('同 index 冲突时保持到达顺序插在其后（首个 i>=index 位置插入）', () => {
    let parts: AgentMessagePart[] = []
    parts = upsertPart(parts, 1, textPart('t:b', '2'))
    parts = upsertPart(parts, 0, textPart('t:a', '1'))
    expect(parts.map((p) => p.id)).toEqual(['t:a', 't:b'])
    // 再次占用 index 0（与现有下标 0 冲突）：按规则插在其后
    parts = upsertPart(parts, 0, textPart('t:c', '3'))
    expect(parts.map((p) => p.id)).toEqual(['t:c', 't:a', 't:b'])
  })
})

describe('appendPartDelta', () => {
  it('向已有可流式片段追加文本', () => {
    const parts: AgentMessagePart[] = [
      textPart('t:1', '你'),
      reasoningPart({ id: 'r:1', text: '想' }),
    ]
    const next = appendPartDelta(parts, 't:1', '好', NOW)
    expect((next[0] as AgentTextPart).text).toBe('你好')
    const nextReason = appendPartDelta(next, 'r:1', '一下', NOW)
    expect((nextReason[1] as AgentReasoningPart).text).toBe('想一下')
    // 不修改原数组
    expect((parts[0] as AgentTextPart).text).toBe('你')
  })

  it('part 未到达时按前缀创建占位片段兜底', () => {
    const textNext = appendPartDelta([], 't:step-1:0', '正文', NOW)
    expect(textNext).toEqual([{ type: 'text', id: 't:step-1:0', text: '正文' }])

    const reasoningNext = appendPartDelta(textNext, 'r:step-1:1', '推理', NOW)
    expect(reasoningNext[1]).toEqual({
      type: 'reasoning',
      id: 'r:step-1:1',
      text: '推理',
      status: 'streaming',
      startedAt: NOW,
    })

    const openUiNext = appendPartDelta(reasoningNext, 'tool:tc-9', 'root = ', NOW)
    expect(openUiNext[2]).toEqual({
      type: 'openui',
      id: 'tool:tc-9',
      text: 'root = ',
      status: 'streaming',
    })

    // 后续到达的 part 与占位合并（不再新增）
    const merged = upsertPart(openUiNext, 2, openUiPart({ id: 'tool:tc-9', text: '' }))
    expect(merged).toHaveLength(3)
    expect((merged[2] as AgentOpenUiPart).text).toBe('root = ')
  })

  it('未知前缀与非可流式片段忽略并原样返回', () => {
    const parts: AgentMessagePart[] = [toolPart(toolCall())]
    expect(appendPartDelta(parts, 'img:1:0', 'x', NOW)).toEqual(parts)
    expect(appendPartDelta(parts, 'tc-1', 'x', NOW)).toEqual(parts)
    expect(appendPartDelta(parts, '', 'x', NOW)).toEqual(parts)
    expect(appendPartDelta(parts, 't:1', '', NOW)).toEqual(parts)
  })
})

describe('toolCallsOf / isInteractiveToolCall / partitionToolCalls', () => {
  it('按出现顺序提取 tool 片段中的工具调用', () => {
    const parts: AgentMessagePart[] = [
      textPart('t:1', 'x'),
      toolPart(toolCall({ id: 'a' })),
      reasoningPart(),
      toolPart(toolCall({ id: 'b' })),
    ]
    expect(toolCallsOf(parts).map((tc) => tc.id)).toEqual(['a', 'b'])
  })

  it('交互工具判定覆盖 awaiting_approval / AskUserQuestion / timed_out', () => {
    expect(isInteractiveToolCall(toolCall({ status: 'awaiting_approval' }))).toBe(true)
    expect(
      isInteractiveToolCall(toolCall({ toolName: 'AskUserQuestion', status: 'approved' })),
    ).toBe(true)
    expect(
      isInteractiveToolCall(
        toolCall({
          status: 'rejected',
          approval: {
            approvalId: 'appr-1',
            toolCallId: 'tc-1',
            toolName: 'Bash',
            risk: 'native_confirm',
            status: 'timed_out',
            paramsPreview: '{}',
            requestedAt: NOW,
          },
        }),
      ),
    ).toBe(true)
    expect(isInteractiveToolCall(toolCall({ status: 'done' }))).toBe(false)
    expect(isInteractiveToolCall(toolCall({ status: 'rejected' }))).toBe(false)
  })

  it('partitionToolCalls 按交互语义分区并保持顺序', () => {
    const { timelineTools, interactiveTools } = partitionToolCalls([
      toolCall({ id: 'a' }),
      toolCall({ id: 'b', status: 'awaiting_approval' }),
      toolCall({ id: 'c', toolName: 'AskUserQuestion' }),
      toolCall({ id: 'd', status: 'aborted' }),
    ])
    expect(timelineTools.map((tc) => tc.id)).toEqual(['a', 'd'])
    expect(interactiveTools.map((tc) => tc.id)).toEqual(['b', 'c'])
  })
})

describe('buildRenderItems', () => {
  it('按片段顺序生成渲染项且 key 稳定（type:id），相邻 tool 合并为一组', () => {
    const parts: AgentMessagePart[] = [
      reasoningPart({ id: 'r:1' }),
      toolPart(toolCall({ id: 'tc-1' })),
      toolPart(toolCall({ id: 'tc-2' })),
      textPart('t:1', '正文'),
      openUiPart({ id: 'tool:tc-1' }),
      taskPart(),
      { type: 'notice', id: 'notice:compacting', kind: 'compacting', text: '正在压缩上下文…' },
    ]
    const items = buildRenderItems(parts)
    expect(items.map((item) => `${item.kind}:${item.key}`)).toEqual([
      'reasoning:reasoning:r:1',
      'tools:tools:tc-1',
      'text:text:t:1',
      'openui:openui:tool:tc-1',
      'task:task:task:t1',
      'notice:notice:notice:compacting',
    ])
    const tools = items[1]!
    expect(tools.kind === 'tools' && tools.toolCalls.map((tc) => tc.id)).toEqual(['tc-1', 'tc-2'])
  })

  it('交互工具作分组分隔符：[tool1, approvalTool, tool2] 分为两组且不渲染审批工具', () => {
    const parts: AgentMessagePart[] = [
      toolPart(toolCall({ id: 'tool1' })),
      toolPart(toolCall({ id: 'approvalTool', status: 'awaiting_approval' })),
      toolPart(toolCall({ id: 'tool2' })),
    ]
    const items = buildRenderItems(parts)
    expect(items).toHaveLength(2)
    expect(items.map((item) => item.key)).toEqual(['tools:tool1', 'tools:tool2'])
    expect(items.every((item) => item.kind === 'tools')).toBe(true)
  })

  it('text 片段的 OpenUI 兜底由判定函数注入，空文本不判定', () => {
    const evaluator = (part: AgentTextPart): boolean => part.text.startsWith('root =')
    const parts: AgentMessagePart[] = [
      textPart('t:1', 'root = Text("x")'),
      textPart('t:2', '普通正文'),
      textPart('t:3', ''),
    ]
    const items = buildRenderItems(parts, evaluator)
    expect(items[0]).toMatchObject({ kind: 'text', fallbackOpenUi: true })
    expect(items[1]).toMatchObject({ kind: 'text', fallbackOpenUi: false })
    expect(items[2]).toMatchObject({ kind: 'text', fallbackOpenUi: false })
  })

  it('同一 parts 引用与判定函数复用上次结果；text 片段引用未变时复用兜底判定', () => {
    let calls = 0
    const evaluator = (part: AgentTextPart): boolean => {
      calls += 1
      return part.text.includes('root')
    }
    const stableText = textPart('t:keep', '普通说明')
    const firstParts: AgentMessagePart[] = [stableText, textPart('t:stream', '流式1')]
    const first = buildRenderItems(firstParts, evaluator)
    const callsAfterFirst = calls

    // 同一数组引用 + 同一函数：直接复用
    expect(buildRenderItems(firstParts, evaluator)).toBe(first)
    expect(calls).toBe(callsAfterFirst)

    // 新数组但稳定 text 片段引用未变：不重复判定该片段，只判定新片段
    const secondParts: AgentMessagePart[] = [
      stableText,
      textPart('t:stream', '流式2'),
      textPart('t:new', 'root = Text("x")'),
    ]
    const second = buildRenderItems(secondParts, evaluator)
    expect(calls).toBe(callsAfterFirst + 2)
    expect(second[0]).toMatchObject({ fallbackOpenUi: false })
    expect(second[2]).toMatchObject({ fallbackOpenUi: true })
  })
})

describe('finalizeLocallyAbortedTurn', () => {
  it('闭合 streaming 片段与运行中工具/任务；本轮 done 的 reasoning 一并置 aborted（BUG-03），已 aborted/error 不变', () => {
    const now = '2026-12-10T10:00:02.500Z'
    const runningApproval = toolCall({
      id: 'awaiting',
      status: 'awaiting_approval',
      approval: {
        approvalId: 'appr-1',
        toolCallId: 'awaiting',
        toolName: 'Bash',
        risk: 'native_confirm',
        status: 'pending',
        paramsPreview: '{}',
        requestedAt: NOW,
      },
    })
    const doneReasoning = reasoningPart({
      id: 'r:done',
      status: 'done',
      text: 'ok',
      startedAt: '2026-12-10T10:00:01.000Z',
      finishedAt: '2026-12-10T10:00:01.800Z',
      durationMs: 800,
    })
    const alreadyAbortedReasoning = reasoningPart({
      id: 'r:aborted',
      status: 'aborted',
      text: '已中断',
      startedAt: '2026-12-10T10:00:00.500Z',
    })
    const errorReasoning = reasoningPart({
      id: 'r:error',
      status: 'error',
      text: '出错',
      startedAt: '2026-12-10T10:00:00.600Z',
    })
    const parts: AgentMessagePart[] = [
      reasoningPart({ id: 'r:1', startedAt: '2026-12-10T10:00:00.000Z' }),
      doneReasoning,
      toolPart(toolCall({ id: 'running', status: 'running' })),
      toolPart(runningApproval),
      toolPart(toolCall({ id: 'done', status: 'done' })),
      taskPart({ status: 'running' }),
      taskPart({ id: 'task:t2', taskId: 't2', status: 'completed' }),
      openUiPart({ status: 'streaming' }),
      openUiPart({ id: 'tool:done', status: 'done' }),
      textPart('t:1', '未完成正文保持原样'),
      alreadyAbortedReasoning,
      errorReasoning,
    ]
    const next = finalizeLocallyAbortedTurn(parts, now)
    expect(next[0]).toMatchObject({
      status: 'aborted',
      finishedAt: now,
      durationMs: 2_500,
    })
    // done 的 reasoning 同步置 aborted，finishedAt 取闭合时刻、durationMs 按 startedAt 计算
    expect(next[1]).toMatchObject({
      status: 'aborted',
      text: 'ok',
      finishedAt: now,
      durationMs: 1_500,
    })
    expect((next[2] as AgentToolPart).toolCall.status).toBe('aborted')
    const awaitingTool = (next[3] as AgentToolPart).toolCall
    expect(awaitingTool.status).toBe('aborted')
    expect(awaitingTool.approval?.status).toBe('aborted')
    expect((next[4] as AgentToolPart).toolCall.status).toBe('done')
    expect((next[5] as AgentTaskPart).status).toBe('stopped')
    expect((next[6] as AgentTaskPart).status).toBe('completed')
    expect((next[7] as AgentOpenUiPart).status).toBe('aborted')
    expect((next[8] as AgentOpenUiPart).status).toBe('done')
    expect(next[9]).toBe(parts[9])
    // 已 aborted / error 的 reasoning 保持原样（不重写 finishedAt）
    expect(next[10]).toBe(alreadyAbortedReasoning)
    expect(next[11]).toBe(errorReasoning)
    // 不修改入参
    expect((parts[0] as AgentReasoningPart).status).toBe('streaming')
    expect((parts[1] as AgentReasoningPart).status).toBe('done')
    expect((parts[2] as AgentToolPart).toolCall.status).toBe('running')
  })
})
