import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import type { ActionEvent } from '@openuidev/vue-lang'
import type { AgentMessage, AgentMessagePart, AgentToolCall } from '@devtask/shared'

/** 把 AgentOpenUiBlock 替换为轻量桩：仅记录 props 并转发 action，避免在单测中真实执行 Renderer */
vi.mock('./AgentOpenUiBlock.vue', () => ({
  // eslint-disable-next-line vue/one-component-per-file
  default: defineComponent({
    name: 'AgentOpenUiBlockStub',
    props: {
      text: { type: String, default: '' },
      isStreaming: { type: Boolean, default: false },
    },
    emits: ['action'],
    setup(props) {
      return () =>
        h('div', {
          class: 'stub-openui',
          'data-text': props.text,
          'data-streaming': String(props.isStreaming),
        })
    },
  }),
}))

/** 把 AgentResultBlock 替换为轻量桩：输出纯文本便于断言 */
vi.mock('./AgentResultBlock.vue', () => ({
  // eslint-disable-next-line vue/one-component-per-file
  default: defineComponent({
    name: 'AgentResultBlockStub',
    props: { content: { type: String, default: '' } },
    setup(props) {
      return () => h('div', { class: 'stub-result' }, props.content)
    },
  }),
}))

/** 把 AgentThoughtChain 替换为轻量桩：输出节点 id 列表，避免 ElementPlus 挂载开销 */
vi.mock('./AgentThoughtChain.vue', () => ({
  // eslint-disable-next-line vue/one-component-per-file
  default: defineComponent({
    name: 'AgentThoughtChainStub',
    props: {
      summary: { type: Object, default: null },
      items: { type: Array, default: () => [] },
      dotColors: { type: Object, default: () => ({}) },
      loading: { type: Boolean, default: false },
      variantClass: { type: String, default: '' },
    },
    setup(props, { slots }) {
      return () =>
        h('div', { class: 'stub-chain' }, [
          // 模拟 ThoughtChain 默认 label 逻辑：优先 summary.label，空串回退状态默认文案
          h(
            'span',
            { class: 'stub-chain__label' },
            slots.label?.()
              ? slots.label()
              : (props.summary as { label?: string } | null)?.label?.trim() || '思考中...',
          ),
          h(
            'span',
            { class: 'stub-chain__items' },
            (props.items as Array<{ id: string }>).map((item) => item.id).join(','),
          ),
        ])
    },
  }),
}))

import AgentMessageParts from './AgentMessageParts.vue'
import { looksLikeOpenUiLangProgram } from '../../utils/openui-result'

const NOW = '2026-12-10T10:00:00.000Z'

/** 构造助手消息（默认 done） */
function makeMessage(
  parts: AgentMessagePart[],
  overrides: Partial<AgentMessage> = {},
): AgentMessage {
  return {
    id: 'msg-1',
    sessionId: 'sess-1',
    role: 'assistant',
    parts,
    citedCards: [],
    status: 'done',
    createdAt: NOW,
    ...overrides,
  }
}

/** 构造工具调用 */
function toolCall(overrides: Partial<AgentToolCall> = {}): AgentToolCall {
  return {
    id: 'tc-1',
    toolName: 'Read',
    source: 'native',
    risk: 'read_auto',
    status: 'done',
    paramsPreview: '{"file_path":"a.ts"}',
    ...overrides,
  }
}

const OPENUI_TEXT = 'root = Text("hello")'

describe('AgentMessageParts 渲染核心', () => {
  it('按片段顺序渲染各类片段（reasoning / tools 组 / text / openui / image / task / notice）', async () => {
    // 预先让 OpenUI 兜底判定 memo 命中（先调用一次真实判定，确保判定的确定性）
    expect(looksLikeOpenUiLangProgram(OPENUI_TEXT)).toBe(true)
    const parts: AgentMessagePart[] = [
      { type: 'openui', id: 'tool:tc-ui-0', text: OPENUI_TEXT, status: 'done' },
      {
        type: 'reasoning',
        id: 'r:step-1:0',
        text: '先想一想',
        status: 'done',
        startedAt: NOW,
        durationMs: 1200,
      },
      { type: 'tool', id: 'tc-1', toolCall: toolCall({ id: 'tc-1' }) },
      { type: 'tool', id: 'tc-2', toolCall: toolCall({ id: 'tc-2', toolName: 'Grep' }) },
      { type: 'text', id: 't:step-1:1', text: '这是叙述正文' },
      {
        type: 'image',
        id: 'img:1',
        mediaType: 'image/png',
        source: { type: 'url', url: 'https://example.com/a.png' },
      },
      { type: 'task', id: 'task:t1', taskId: 't1', title: '后台子任务', status: 'running' },
      { type: 'notice', id: 'notice:info', kind: 'info', text: '图片过大已省略' },
    ]
    const wrapper = mount(AgentMessageParts, {
      props: { message: makeMessage(parts), isStreaming: false },
    })

    // 渲染项顺序与 parts 顺序一致：openui → reasoning → tools 组（相邻工具合并）→ text → image → task → notice
    const html = wrapper.html()
    const order = [
      html.indexOf('stub-openui'),
      html.indexOf('va-reasoning'),
      html.indexOf('stub-chain'),
      html.indexOf('stub-result'),
      html.indexOf('va-image-part'),
      html.indexOf('va-task-part'),
      html.indexOf('va-notice-row'),
    ]
    expect(order.every((idx) => idx >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    // reasoning 块渲染完成文案与耗时（默认折叠为一行）
    expect(wrapper.find('.va-reasoning__label').text()).toBe('已深度思考 1 秒')
    expect(wrapper.find('.va-reasoning__trigger').attributes('aria-expanded')).toBe('false')

    // 相邻工具合并为一组，总览标题使用业务 summary.label（完成态 + 无耗时信息 → 已执行 N 项工具）
    expect(wrapper.find('.stub-chain__items').text()).toBe('tc-1,tc-2')
    expect(wrapper.find('.stub-chain__label').text()).toBe('已执行 2 项工具')

    // 普通正文走 AgentResultBlock
    expect(wrapper.find('.stub-result').text()).toBe('这是叙述正文')

    // openui 片段走 AgentOpenUiBlock，is-streaming 透传（done 时为 false）
    const openUi = wrapper.findAll('.stub-openui')
    expect(openUi).toHaveLength(1)
    expect(openUi[0]!.attributes('data-text')).toBe(OPENUI_TEXT)
    expect(openUi[0]!.attributes('data-streaming')).toBe('false')

    // 图片 / 任务 / 提示
    expect(wrapper.find('.va-image-part img').attributes('src')).toBe('https://example.com/a.png')
    expect(wrapper.find('.va-image-part img').attributes('loading')).toBe('lazy')
    expect(wrapper.find('.va-task-part__title').text()).toBe('后台子任务')
    expect(wrapper.find('.va-notice-row__text').text()).toBe('图片过大已省略')
  })

  it('text 片段为完整 OpenUI Lang 程序时改走 AgentOpenUiBlock（is-streaming=false）', () => {
    const wrapper = mount(AgentMessageParts, {
      props: {
        message: makeMessage([{ type: 'text', id: 't:ui', text: OPENUI_TEXT }]),
        isStreaming: true,
      },
    })
    const openUi = wrapper.find('.stub-openui')
    expect(openUi.exists()).toBe(true)
    expect(openUi.attributes('data-text')).toBe(OPENUI_TEXT)
    // 兜底渲染不走流式交互
    expect(openUi.attributes('data-streaming')).toBe('false')
    expect(wrapper.find('.stub-result').exists()).toBe(false)
  })

  it('普通 Markdown 文本不被误判为 OpenUI，走 AgentResultBlock', () => {
    const md = '# 标题\n\n- 列表项\n\n`root = x` 不是完整程序'
    const wrapper = mount(AgentMessageParts, {
      props: { message: makeMessage([{ type: 'text', id: 't:md', text: md }]), isStreaming: false },
    })
    expect(wrapper.find('.stub-openui').exists()).toBe(false)
    expect(wrapper.find('.stub-result').text()).toBe(md)
  })

  it('openui 片段 is-streaming 透传：片段 streaming 且消息流式中时为 true，否则 false', async () => {
    const streamingPart: AgentMessagePart = {
      type: 'openui',
      id: 'tool:tc-stream',
      text: 'root = Text("x")',
      status: 'streaming',
    }
    const wrapper = mount(AgentMessageParts, {
      props: {
        message: makeMessage([streamingPart], { status: 'streaming' }),
        isStreaming: true,
      },
    })
    expect(wrapper.find('.stub-openui').attributes('data-streaming')).toBe('true')

    // 片段已 done 但消息仍在流式中 → false
    await wrapper.setProps({
      message: makeMessage([{ ...streamingPart, status: 'done' } as AgentMessagePart], {
        status: 'streaming',
      }),
      isStreaming: true,
    })
    await nextTick()
    expect(wrapper.find('.stub-openui').attributes('data-streaming')).toBe('false')

    // 片段 streaming 但消息已非流式 → false
    await wrapper.setProps({
      message: makeMessage([streamingPart], { status: 'done' }),
      isStreaming: false,
    })
    await nextTick()
    expect(wrapper.find('.stub-openui').attributes('data-streaming')).toBe('false')
  })

  it('OpenUI 片段的 action 事件经 openui-action 上抛给父级', async () => {
    const wrapper = mount(AgentMessageParts, {
      props: {
        message: makeMessage([
          { type: 'openui', id: 'tool:tc-ui', text: OPENUI_TEXT, status: 'done' },
        ]),
        isStreaming: false,
      },
    })
    const action = {
      type: 'approve',
      params: { approvalId: 'appr-1' },
    } as unknown as ActionEvent
    wrapper.findComponent({ name: 'AgentOpenUiBlockStub' }).vm.$emit('action', action)
    await flushPromises()
    const emitted = wrapper.emitted('openui-action')
    expect(emitted).toHaveLength(1)
    expect(emitted![0]![0]).toEqual(action)
  })

  it('审批类工具不进入渲染项（不渲染工具链），交互工具作为分组分隔符拆分相邻时间线组', () => {
    const parts: AgentMessagePart[] = [
      { type: 'tool', id: 'tool-a', toolCall: toolCall({ id: 'tool-a' }) },
      {
        type: 'tool',
        id: 'approval-tool',
        toolCall: toolCall({
          id: 'approval-tool',
          status: 'awaiting_approval',
          approvalId: 'appr-1',
        }),
      },
      { type: 'tool', id: 'tool-b', toolCall: toolCall({ id: 'tool-b' }) },
      {
        type: 'tool',
        id: 'ask-tool',
        toolCall: toolCall({ id: 'ask-tool', toolName: 'AskUserQuestion', status: 'approved' }),
      },
    ]
    const wrapper = mount(AgentMessageParts, {
      props: { message: makeMessage(parts), isStreaming: false },
    })
    const chains = wrapper.findAll('.stub-chain')
    // 交互工具把时间线拆成两组：[tool-a] 与 [tool-b]
    expect(chains).toHaveLength(2)
    expect(chains[0]!.find('.stub-chain__items').text()).toBe('tool-a')
    expect(chains[1]!.find('.stub-chain__items').text()).toBe('tool-b')
    // 审批工具 / AskUserQuestion 不进入工具链文本
    expect(wrapper.text()).not.toContain('approval-tool')
    expect(wrapper.text()).not.toContain('ask-tool')
  })

  it('BUG-01: 工具轨迹总览标题使用业务 summary.label（运行中/完成/中断/错误）', () => {
    const cases: Array<{
      parts: AgentMessagePart[]
      status: AgentMessage['status']
      expected: string
    }> = [
      {
        parts: [
          {
            type: 'tool',
            id: 'tc-run',
            toolCall: toolCall({ id: 'tc-run', toolName: 'Read', status: 'running' }),
          },
        ],
        status: 'streaming',
        expected: '正在执行：读取文件',
      },
      {
        parts: [
          {
            type: 'tool',
            id: 'tc-ok-1',
            toolCall: toolCall({
              id: 'tc-ok-1',
              toolName: 'Read',
              status: 'done',
              startedAt: NOW,
              finishedAt: '2026-12-10T10:00:04.000Z',
            }),
          },
          {
            type: 'tool',
            id: 'tc-ok-2',
            toolCall: toolCall({ id: 'tc-ok-2', toolName: 'Grep', status: 'done' }),
          },
        ],
        status: 'done',
        expected: '已执行 2 项工具 · 4 秒',
      },
      {
        parts: [
          {
            type: 'tool',
            id: 'tc-aborted',
            toolCall: toolCall({ id: 'tc-aborted', toolName: 'Bash', status: 'aborted' }),
          },
        ],
        status: 'aborted',
        expected: '已中断执行（1 步工具调用）',
      },
      {
        parts: [
          {
            type: 'tool',
            id: 'tc-rejected',
            toolCall: toolCall({ id: 'tc-rejected', toolName: 'Bash', status: 'rejected' }),
          },
        ],
        status: 'done',
        expected: '执行过程（1 步 · 含 1 项异常）',
      },
    ]
    for (const item of cases) {
      const wrapper = mount(AgentMessageParts, {
        props: {
          message: makeMessage(item.parts, { status: item.status }),
          isStreaming: item.status === 'streaming',
        },
      })
      expect(wrapper.find('.stub-chain__label').text()).toBe(item.expected)
      wrapper.unmount()
    }
  })
})
