import { describe, expect, it } from 'vitest'
import { parseJobOutput } from './job-output'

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
