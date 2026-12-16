import { describe, expect, it } from 'vitest'
import { createSseAccumulator, parseJobOutput, type JobOutputMessage } from './job-output'

/** 构造一条 SSE 事件块 */
function sse(data: object): string {
  return `event: message\ndata: ${JSON.stringify(data)}\n`
}

describe('parseJobOutput', () => {
  it('只保留用户与助手消息，过滤工具调用与心跳等噪音', () => {
    const raw = [
      sse({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] }),
      sse({
        type: 'function_call',
        name: 'Bash',
        arguments: '{}',
      }),
      sse({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '在的' }],
      }),
      'event: keepalive\ndata: {}\n',
      sse({ type: 'session-meta', id: 'x' }),
    ].join('\n')

    expect(parseJobOutput(raw)).toEqual([
      { role: 'user', text: '你好', timestamp: null },
      { role: 'assistant', text: '在的', timestamp: null },
    ])
  })

  it('拼接同条消息内的多个文本片段并保留时间戳', () => {
    const raw = sse({
      type: 'message',
      role: 'assistant',
      timestamp: 1795154963116,
      content: [
        { type: 'output_text', text: '第一行' },
        { type: 'output_text', text: '第二行' },
      ],
    })
    expect(parseJobOutput(raw)).toEqual([
      { role: 'assistant', text: '第一行\n第二行', timestamp: 1795154963116 },
    ])
  })

  it('忽略解析失败的半块与无正文消息', () => {
    const raw = [
      'event: message\ndata: {"type":"message","role":"user"', // 被截断的 JSON
      sse({ type: 'message', role: 'assistant', content: [] }), // 无正文
    ].join('\n')
    expect(parseJobOutput(raw)).toEqual([])
  })

  it('把助手文本中的 teammate-message 拆成独立的助手消息，保留摘要', () => {
    const raw = sse({
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: [
            '<teammate-message teammate_id="system" summary="任务完成">',
            '[Framework Auto-Notification]',
            'Teammate completed successfully.',
            '</teammate-message>',
          ].join('\n'),
        },
      ],
    })
    expect(parseJobOutput(raw)).toEqual([
      {
        role: 'assistant',
        summary: '任务完成',
        text: '[Framework Auto-Notification]\nTeammate completed successfully.',
        timestamp: null,
      },
    ])
  })

  it('保留通知块前后的普通文本，并按出现顺序排列', () => {
    const raw = sse({
      type: 'message',
      role: 'assistant',
      timestamp: 1795154963116,
      content: [
        {
          type: 'output_text',
          text: [
            '前面说明',
            '<teammate-message teammate_id="system" summary="A">通知A正文</teammate-message>',
            '中间文字',
            "<teammate-message teammate_id='task-planner'>通知B正文</teammate-message>",
            '后面说明',
          ].join('\n'),
        },
      ],
    })
    expect(parseJobOutput(raw)).toEqual([
      { role: 'assistant', text: '前面说明', timestamp: 1795154963116 },
      {
        role: 'assistant',
        summary: 'A',
        text: '通知A正文',
        timestamp: 1795154963116,
      },
      { role: 'assistant', text: '中间文字', timestamp: 1795154963116 },
      {
        role: 'assistant',
        text: '通知B正文',
        timestamp: 1795154963116,
      },
      { role: 'assistant', text: '后面说明', timestamp: 1795154963116 },
    ])
  })

  it('忽略无正文的通知块，不产出空消息', () => {
    const raw = sse({
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: [
            '保留',
            '<teammate-message teammate_id="system" summary="空"></teammate-message>',
          ].join('\n'),
        },
      ],
    })
    expect(parseJobOutput(raw)).toEqual([{ role: 'assistant', text: '保留', timestamp: null }])
  })

  it('空输入返回空数组', () => {
    expect(parseJobOutput('')).toEqual([])
  })
})

/** 构造带事件 id 的 SSE 事件块（以空行结尾） */
function sseWithId(id: string, data: object): string {
  return `id: ${id}\nevent: message\ndata: ${JSON.stringify(data)}\n\n`
}

/** 把若干 chunk 依次喂入累加器，汇总所有新增消息 */
function drain(acc: ReturnType<typeof createSseAccumulator>, chunks: string[]): JobOutputMessage[] {
  return chunks.flatMap((chunk) => acc.push(chunk))
}

describe('createSseAccumulator', () => {
  const userMsg = { type: 'message', role: 'user', content: [{ type: 'text', text: '你好' }] }
  const assistantMsg = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: '在的' }],
  }

  it('逐 chunk 喂入的结果与 parseJobOutput 全量解析一致', () => {
    const raw = sseWithId('1', userMsg) + sseWithId('2', assistantMsg)
    // 故意切成若干不均匀的片段，其中包含落在 JSON 中间的切点
    const chunks = [raw.slice(0, 12), raw.slice(12, 40), raw.slice(40, 70), raw.slice(70)]
    const fromAccumulator = drain(createSseAccumulator(), chunks)
    expect(fromAccumulator).toEqual(parseJobOutput(raw))
  })

  it('跨 chunk 的半块 JSON 留在缓冲，凑齐后一次性产出', () => {
    const acc = createSseAccumulator()
    const raw = sseWithId('1', userMsg)
    expect(acc.push(raw.slice(0, 30))).toEqual([])
    expect(acc.push(raw.slice(30))).toEqual([{ role: 'user', text: '你好', timestamp: null }])
  })

  it('重复事件 id 不产生重复消息（重连去重）', () => {
    const acc = createSseAccumulator()
    const first = acc.push(sseWithId('1', userMsg))
    const duplicate = acc.push(sseWithId('1', userMsg))
    expect(first).toEqual([{ role: 'user', text: '你好', timestamp: null }])
    expect(duplicate).toEqual([])
  })

  it('getLastEventId 返回最近解析到的事件 id', () => {
    const acc = createSseAccumulator()
    acc.push(sseWithId('10', userMsg))
    expect(acc.getLastEventId()).toBe('10')
    acc.push(sseWithId('11', assistantMsg))
    expect(acc.getLastEventId()).toBe('11')
  })

  it('flush 冲刷末尾缺少空行的残留块', () => {
    const acc = createSseAccumulator()
    const withoutTrailingBlank = `id: 1\nevent: message\ndata: ${JSON.stringify(userMsg)}\n`
    expect(acc.push(withoutTrailingBlank)).toEqual([])
    expect(acc.flush()).toEqual([{ role: 'user', text: '你好', timestamp: null }])
  })

  it('无 id 的噪音事件不参与去重且正常过滤', () => {
    const acc = createSseAccumulator()
    const result = acc.push('event: keepalive\ndata: {}\n\n')
    expect(result).toEqual([])
    expect(acc.getLastEventId()).toBe('')
  })
})
