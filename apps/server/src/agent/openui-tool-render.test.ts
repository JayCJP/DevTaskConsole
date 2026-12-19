import { describe, expect, it } from 'vitest'
import {
  buildOpenUiLangForToolResult,
  extractMcpPayloadText,
  quoteOpenUiString,
} from './openui-tool-render.js'

/** 把对象序列化为 MCP content-block 数组字符串（复刻 SDK 常见的工具结果外层包装） */
function wrapAsContentBlocks(payload: unknown): string {
  return JSON.stringify([{ type: 'text', text: JSON.stringify(payload) }])
}

/** 取 OpenUI Lang 程序中的组件调用行（便于断言） */
function storyCardLines(text: string): string[] {
  return text.split('\n').filter((line) => line.includes('= StoryCard('))
}

describe('OpenUI 工具结果字符串转义', () => {
  it('转义反斜杠、双引号、换行与制表符', () => {
    const quoted = quoteOpenUiString('路径 D:\\a "x"\n第二行\t尾')
    expect(quoted).toBe('"路径 D:\\\\a \\"x\\"\\n第二行\\t尾"')
  })

  it('extractMcpPayloadText 脱掉 MCP content-block 外壳并拼接 text', () => {
    const raw = JSON.stringify([
      { type: 'text', text: '{"a":1}' },
      { type: 'text', text: '{"b":2}' },
    ])
    expect(extractMcpPayloadText(raw)).toBe('{"a":1}\n{"b":2}')
    // 普通 JSON 文本原样返回
    expect(extractMcpPayloadText('{"cards":[]}')).toBe('{"cards":[]}')
    // 非 content-block 的 JSON 数组原样返回
    expect(extractMcpPayloadText('[1,2]')).toBe('[1,2]')
  })
})

describe('展示类工具 → 结构化 OpenUI Lang', () => {
  it('list_story_context_cards 生成 StoryCard 组合与汇总提示', () => {
    const payload = {
      cards: [
        {
          cardId: 'tapd:1138260062001029062',
          kind: 'full_story',
          tapd: {
            tapdStoryId: '1138260062001029062',
            title: '【客服】1v1客服支持分组和接待指定门店用户',
            status: 'status_9',
            iterationName: '',
            owner: '蔡杰鹏',
            priority: '',
            bugNew: 0,
            bugReopened: 0,
            hierarchy: 'parent',
          },
          story: { storyId: '1v1客服分组接待门店', mode: 'run', phase: 0, harnessActive: false },
          workspace: {
            name: 'supply-cs',
            localPath: 'D:\\test-blanch\\supply-cs',
            repos: [],
            missingProjects: [],
          },
          crons: [],
          snapshotAt: '2026-12-19T13:20:59.750Z',
        },
        {
          cardId: 'ws:agent-group',
          kind: 'workspace_only',
          workspace: {
            name: 'agent-group',
            localPath: 'D:\\test-blanch\\agent-group',
            repos: [],
            missingProjects: [],
          },
          story: { storyId: 'agent-group', mode: 'fixbugs', phase: 2, harnessActive: true },
          crons: [],
          snapshotAt: '2026-12-19T13:20:59.750Z',
        },
      ],
      total: 107,
      snapshotAt: '2026-12-19T13:20:59.750Z',
    }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_story_context_cards',
      wrapAsContentBlocks(payload),
    )
    expect(text).toContain('root = Stack("vertical", 8, [card0, card1, note])')
    expect(storyCardLines(text)).toHaveLength(2)
    expect(text).toContain(
      'card0 = StoryCard("tapd:1138260062001029062", "【客服】1v1客服支持分组和接待指定门店用户", "已发布", "1138260062001029062", "supply-cs", "run · Phase 0")',
    )
    expect(text).toContain(
      'card1 = StoryCard("ws:agent-group", "agent-group", "", "", "agent-group", "fixbugs · Phase 2")',
    )
    expect(text).toContain('共 107 张需求上下文卡')
    expect(text).toContain('仅展示前 2 张')
    // 不再出现原始 JSON / 工具名前缀形式
    expect(text).not.toContain('list_story_context_cards：')
    expect(text).not.toContain('\\"cards\\"')
  })

  it('get_story_context_card 生成单张 StoryCard 根节点', () => {
    const payload = {
      card: {
        cardId: 'tapd:1',
        kind: 'full_story',
        tapd: { tapdStoryId: '1', title: '单卡需求', status: 'status_7' },
        crons: [],
        snapshotAt: '2026-12-19T13:20:59.750Z',
      },
      snapshotAt: '2026-12-19T13:20:59.750Z',
    }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__get_story_context_card',
      wrapAsContentBlocks(payload),
    )
    expect(text).toBe('root = StoryCard("tapd:1", "单卡需求", "已提测", "1", "", "")')
  })

  it('list_story_context_cards 空列表回退 Text 提示', () => {
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_story_context_cards',
      wrapAsContentBlocks({ cards: [], total: 0, snapshotAt: '2026-12-19T13:20:59.750Z' }),
    )
    expect(text).toBe('root = Text("未找到需求上下文卡。")')
  })

  it('list_story_context_cards 超过上限时截断卡片数并附说明', () => {
    const cards = Array.from({ length: 12 }, (_, idx) => ({
      cardId: `tapd:${idx}`,
      kind: 'full_story',
      tapd: { tapdStoryId: String(idx), title: `需求${idx}`, status: 'status_4' },
      crons: [],
      snapshotAt: '2026-12-19T13:20:59.750Z',
    }))
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_story_context_cards',
      wrapAsContentBlocks({ cards, total: 12, snapshotAt: '2026-12-19T13:20:59.750Z' }),
    )
    expect(storyCardLines(text)).toHaveLength(8)
    expect(text).toContain('共 12 张需求上下文卡')
  })

  it('list_workspaces 生成工作区专用表格（含绑定状态与路径）', () => {
    const payload = {
      workspaces: [
        {
          name: '1102-opt',
          path: 'D:\\test-blanch\\1102-opt',
          projects: [{ name: 'CustomerServiceSystem', branch: 'feat/1102-opt' }],
          tapdStoryId: '1138260062001031789',
        },
        {
          name: 'agent-group',
          path: 'D:\\test-blanch\\agent-group',
          projects: [],
          tapdStoryId: null,
        },
      ],
      total: 9,
    }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_workspaces',
      JSON.stringify(payload),
    )
    expect(text).toContain('Table(["工作区", "项目数", "分支", "绑定 TAPD", "路径"]')
    expect(text).toContain('"工作区": "1102-opt"')
    expect(text).toContain('"项目数": "1 个"')
    expect(text).toContain('"绑定 TAPD": "1138260062001031789"')
    expect(text).toContain('"路径": "D:\\\\test-blanch\\\\1102-opt"')
    expect(text).toContain('"绑定 TAPD": "未绑定"')
    expect(text).toContain('共 9 个工作区，仅展示前 2 个')
  })

  it('list_devops_groups 等对象数组生成通用 Table', () => {
    const payload = {
      groups: [{ name: 'JenkinsDockerDotnet' }, { name: 'JenkinsDockerFrontweb' }],
      total: 6,
    }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_devops_groups',
      wrapAsContentBlocks(payload),
    )
    expect(text).toContain('Table(["名称"]')
    expect(text).toContain('"名称": "JenkinsDockerDotnet"')
    expect(text).toContain('共 6 条，仅展示前 2 条')
  })

  it('标量数组生成单列通用 Table', () => {
    const payload = { branches: ['dev', 'test', 'pre'], total: 3 }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__list_devops_branches',
      wrapAsContentBlocks(payload),
    )
    expect(text).toContain('Table(["分支"]')
    expect(text).toContain('"分支": "dev"')
  })

  it('get_tapd_story 详情生成 Markdown Text（不把 children 数组误判为表格）', () => {
    const payload = {
      tapdStoryId: '1138',
      source: 'live',
      story: {
        title: '弱网重连优化',
        status: 'status_9',
        owner: '蔡杰鹏',
        priority: 'high',
        description: '### 背景\n- 支持 **重连**',
      },
      children: [{ tapdStoryId: '1139', title: '子需求A', status: 'status_7' }],
    }
    const text = buildOpenUiLangForToolResult(
      'mcp__devtask__get_tapd_story',
      wrapAsContentBlocks(payload),
    )
    expect(text.startsWith('root = Text(')).toBe(true)
    expect(text).toContain('## 弱网重连优化')
    expect(text).toContain('- **状态**：已发布')
    expect(text).toContain('### 子需求')
    expect(text).toContain('- 子需求A（1139） · 已提测')
    expect(text).toContain('### 描述')
    expect(text).not.toContain('root = Table(')
  })

  it('未知对象载荷兜底为 JSON 代码块 Text（保留缩进与换行）', () => {
    const text = buildOpenUiLangForToolResult('mcp__devtask__list_workspaces', '{"count":2}')
    expect(text).toContain('## list_workspaces')
    expect(text).toContain('```json\\n{\\n  \\"count\\": 2\\n}\\n```')
  })

  it('无法解析的纯文本兜底为 text 代码块', () => {
    const text = buildOpenUiLangForToolResult('mcp__devtask__list_workspaces', 'hello world')
    expect(text).toContain('```text\\nhello world\\n```')
  })

  it('空结果给出明确提示', () => {
    const text = buildOpenUiLangForToolResult('mcp__devtask__list_workspaces', '')
    expect(text).toBe('root = Text("list_workspaces：无返回内容")')
  })
})
