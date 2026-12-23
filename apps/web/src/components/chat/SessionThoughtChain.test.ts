import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SessionThoughtChain from './SessionThoughtChain.vue'
import type { AcpThoughtChainItem } from '../../utils/acp-events'

/** 构造一条 ACP 工具调用节点 */
function buildItem(overrides: Partial<AcpThoughtChainItem> = {}): AcpThoughtChainItem {
  return {
    id: 'call-1',
    title: '读取需求 · 读取 · 已完成',
    thinkTitle: 'Read',
    thinkContent: '返回 2 张需求卡',
    status: 'success',
    isCanExpand: false,
    isDefaultExpand: false,
    toolCall: {
      toolCallId: 'call-1',
      toolName: 'Read',
      title: '读取需求',
      kind: 'read',
      status: 'completed',
      diffs: [],
      locations: [],
    },
    ...overrides,
  }
}

const dotColors = { loading: '#aaa', success: '#0f0', error: '#f00' }

/**
 * 切片：SessionThoughtChain 按 ACP props 渲染触发器状态、工具时间线、展开折叠与圆点颜色。
 */
describe('SessionThoughtChain 挂载', () => {
  it('按 status 渲染触发器状态类与缺省标签', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: { status: 'thinking', content: '正在检索', items: [buildItem()], dotColors },
    })
    const trigger = wrapper.find('.ac-thinking__trigger')
    expect(trigger.classes()).toContain('ac-thinking__trigger--thinking')
    expect(trigger.find('.ac-thinking__label').text()).toBe('思考中...')
  })

  it('defaultExpanded=true 且无工具节点时展示 ACP 思考正文', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: 'end',
        content: '已完成推理',
        defaultExpanded: true,
        items: [],
        dotColors,
      },
    })
    expect(wrapper.find('.ac-thinking__content-wrapper').exists()).toBe(true)
    expect(wrapper.text()).toContain('已完成推理')
  })

  it('有工具节点时渲染 ACP 时间线', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: 'end',
        defaultExpanded: true,
        items: [buildItem()],
        dotColors,
        bare: true,
      },
    })
    expect(wrapper.text()).toContain('Read')
    expect(wrapper.find('.ac-thought-chain__item-dot').exists()).toBe(true)
  })

  it('标题超过 20 个字时截断省略，完整内容保留在 title 属性', () => {
    const longTitle = '读取需求文档并分析其中的接口定义与字段约束说明，确认每个模块的职责边界'
    const wrapper = mount(SessionThoughtChain, {
      props: { status: null, items: [buildItem({ thinkTitle: longTitle })], dotColors, bare: true },
    })
    const title = wrapper.find('.ac-thought-chain__title')
    expect(title.text()).toBe(`${longTitle.slice(0, 20)}…`)
    expect(title.attributes('title')).toBe(longTitle)

    const shortWrapper = mount(SessionThoughtChain, {
      props: { status: null, items: [buildItem({ thinkTitle: '短标题' })], dotColors, bare: true },
    })
    expect(shortWrapper.find('.ac-thought-chain__title').text()).toBe('短标题')
  })

  it('节点名称后展示执行内容摘要，超过 120 字截断省略', () => {
    const longPath = 'a'.repeat(150)
    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: null,
        items: [
          buildItem({
            toolCall: {
              ...buildItem().toolCall,
              locations: [{ path: longPath, line: 42 }],
            },
          }),
        ],
        dotColors,
        bare: true,
      },
    })
    const action = wrapper.find('.ac-thought-chain__action')
    expect(action.exists()).toBe(true)
    expect(action.text()).toBe(`${longPath}:42`.slice(0, 120) + '…')
    expect(action.attributes('title')).toBe(`${longPath}:42`)

    // 无 locations/diffs 时退回输入首行
    const inputWrapper = mount(SessionThoughtChain, {
      props: {
        status: null,
        items: [
          buildItem({
            toolCall: {
              ...buildItem().toolCall,
              inputText: 'git status --short',
            },
          }),
        ],
        dotColors,
        bare: true,
      },
    })
    expect(inputWrapper.find('.ac-thought-chain__action').text()).toBe('git status --short')
  })

  it('按工具类型取不同执行内容：Read/Edit 取文件名，Grep 取 pattern，Bash 取 description，DeferExecuteTool 取 toolName+参数，ToolSearch 取工具名，Skill 取 skill', () => {
    const make = (
      toolName: string,
      rawInput: Record<string, unknown>,
      locations = [] as Array<{ path: string; line?: number }>,
    ) =>
      buildItem({
        thinkTitle: toolName,
        toolCall: { ...buildItem().toolCall, toolName, rawInput, locations },
      })
    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: null,
        items: [
          make('Read', {
            file_path: 'd:\\proj\\src\\views\\HistoryOneToOne.vue',
            offset: 1,
            limit: 10,
          }),
          make('Edit', { file_path: 'd:\\proj\\src\\api\\imasstapi.request.js' }),
          make('Grep', { pattern: 'offlineCountDisplay|离线会话池（', path: 'x' }),
          make('Bash', {
            command: 'cd x && git status',
            description: '查看工作区状态、当前分支和远程',
          }),
          make('DeferExecuteTool', {
            toolName: 'mcp__GitLab__gitlab_search_repositories',
            params: { search: 'CustomerServiceSystem' },
          }),
          make('ToolSearch', {
            tool_names: [
              'mcp__GitLab__gitlab_list_projects',
              'mcp__GitLab__gitlab_create_merge_request',
            ],
          }),
          make('Skill', { skill: 'start' }),
          make('Bash', { command: 'git status --short' }),
        ],
        dotColors,
        bare: true,
      },
    })
    const actions = wrapper.findAll('.ac-thought-chain__action').map((n) => n.text())
    expect(actions).toEqual([
      'HistoryOneToOne.vue',
      'imasstapi.request.js',
      'offlineCountDisplay|离线会话池（',
      '查看工作区状态、当前分支和远程',
      'mcp__GitLab__gitlab_search_repositories CustomerServiceSystem',
      'mcp__GitLab__gitlab_list_projects, mcp__GitLab__gitlab_create_merge_request',
      'start',
      'git status --short',
    ])
  })

  it('执行内容为空时不渲染摘要节点', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: { status: null, items: [buildItem()], dotColors, bare: true },
    })
    expect(wrapper.find('.ac-thought-chain__action').exists()).toBe(false)
  })

  it('点击触发器切换展开态，loading 占位禁用交互', async () => {
    const wrapper = mount(SessionThoughtChain, {
      props: { status: 'end', content: '正文', items: [], dotColors },
    })
    const trigger = wrapper.find('.ac-thinking__trigger')
    await trigger.trigger('click')
    expect(wrapper.find('.ac-thinking__content-wrapper').exists()).toBe(true)
    await trigger.trigger('click')
    expect(wrapper.find('.ac-thinking__content-wrapper').exists()).toBe(false)

    await wrapper.setProps({ loading: true })
    expect(wrapper.find('.ac-thinking__trigger').attributes('disabled')).toBeDefined()
  })

  it('bare 模式仅渲染 ACP 工具时间线，无 Thinking 触发器', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: { status: null, items: [buildItem()], dotColors, bare: true },
    })
    expect(wrapper.find('.ac-thinking__trigger').exists()).toBe(false)
    expect(wrapper.classes()).toContain('ac-thought-chain-root')
    expect(wrapper.text()).toContain('Read')
  })

  it('error 状态显示错误状态类与缺省文案', () => {
    const wrapper = mount(SessionThoughtChain, {
      props: { status: 'error', content: '原始报错', items: [], dotColors },
    })
    const trigger = wrapper.find('.ac-thinking__trigger')
    expect(trigger.classes()).toContain('ac-thinking__trigger--error')
    expect(trigger.find('.ac-thinking__label').text()).toBe('思考遇到问题')
  })

  it('正确动态绑定 data-icon-key，并为 Agent/TeamCreate/TeamDelete/AskUserQuestion/SendMessage 映射语义图标', () => {
    const makeTool = (toolName: string, kind = 'other') =>
      buildItem({
        id: `id-${toolName}`,
        thinkTitle: toolName,
        toolCall: { ...buildItem().toolCall, toolCallId: `id-${toolName}`, toolName, kind },
      })
    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: null,
        items: [
          makeTool('Read', 'read'),
          makeTool('SendMessage', 'other'),
          makeTool('AskUserQuestion', 'other'),
          makeTool('Agent', 'other'),
          makeTool('TeamCreate', 'other'),
          makeTool('TeamDelete', 'other'),
        ],
        dotColors,
        bare: true,
      },
    })
    const iconKeys = wrapper
      .findAll('.ac-thought-chain__kind-icon')
      .map((node) => node.attributes('data-icon-key'))
    expect(iconKeys).toEqual(['read', 'send', 'think', 'think', 'think', 'think'])
    expect(iconKeys).not.toContain('resolveItemIconKey(item)')
  })

  it('为 SendMessage / TaskCreate / TaskUpdate / TaskOutput / Agent / TeamCreate / TeamDelete / AskUserQuestion 生成人类可读摘要，且跳过纯 JSON 括号行', () => {
    const make = (
      toolName: string,
      rawInput: Record<string, unknown> | undefined,
      extra: Partial<AcpThoughtChainItem['toolCall']> = {},
    ) =>
      buildItem({
        id: `id-${toolName}-${Math.random()}`,
        thinkTitle: toolName,
        toolCall: { ...buildItem().toolCall, toolName, rawInput, ...extra },
      })

    const wrapper = mount(SessionThoughtChain, {
      props: {
        status: null,
        items: [
          make('SendMessage', {
            recipient: 'overview',
            summary: '确认概况渲染测试',
            content: '详细消息内容',
          }),
          make('SendMessage', { summary: '仅摘要通知' }),
          make('SendMessage', { content: '第一行内容\n第二行内容' }),
          make('TaskCreate', { subject: '实现 ACP 解析', description: '详细描述' }),
          make('TaskCreate', { description: '仅描述第一行\n第二行' }),
          make('TaskUpdate', { taskId: '1', status: 'completed' }),
          make('TaskUpdate', { taskId: '2', status: 'in_progress', subject: '联调测试' }),
          make('TaskOutput', { task_id: 'bg-task-42' }),
          make('Agent', { description: '调研前端架构' }),
          make('Agent', { subagent_type: 'Explore', name: 'overview' }),
          make('TeamCreate', { team_name: 'qa-team' }),
          make('TeamDelete', { team_name: 'qa-team' }),
          make('AskUserQuestion', {
            questions: [{ header: '选择构建目标', question: '请选择要构建的应用？' }],
          }),
          make('AskUserQuestion', {
            questions: [{ question: '是否继续执行发布？' }],
          }),
          make('CustomTool', undefined, {
            inputText: '{\n  "target": "apps/web"\n}',
          }),
          make('EmptyJsonTool', undefined, {
            inputText: '{\n}',
            outputText: '[\n  "done"\n]',
          }),
          make('PureBracesTool', undefined, {
            inputText: '{\n}',
            outputText: '{\n}',
          }),
        ],
        dotColors,
        bare: true,
      },
    })

    const actions = wrapper.findAll('.ac-thought-chain__action').map((n) => n.text())
    expect(actions).toEqual([
      '→ @overview · 确认概况渲染测试',
      '仅摘要通知',
      '第一行内容',
      '实现 ACP 解析',
      '仅描述第一行',
      '#1 → completed',
      '#2 → in_progress · 联调测试',
      'bg-task-42',
      '调研前端架构',
      'Explore · overview',
      'qa-team',
      'qa-team',
      '选择构建目标',
      '是否继续执行发布？',
      '"target": "apps/web"',
      '"done"',
    ])
  })
})
