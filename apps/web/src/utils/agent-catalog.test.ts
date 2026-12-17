import { describe, expect, it } from 'vitest'
import type { AgentPromptTemplate, AgentToolCatalogItem, StoryContextCard } from '@devtask/shared'
import {
  filterMcpTools,
  findFirstPlaceholderRange,
  formatMcpToolReference,
  formatToolParamsDisplay,
  formatToolResultDisplay,
  insertTextAtCursor,
  isEmptyToolParams,
  rankPromptTemplates,
  resolveToolDisplayName,
  toolRiskLabel,
} from './agent-catalog'

const SAMPLE_TOOLS: AgentToolCatalogItem[] = [
  {
    name: 'list_story_context_cards',
    fullName: 'mcp__devtask__list_story_context_cards',
    labelZh: '查询全部需求上下文卡',
    description: '实时聚合所有卡片的 5 维快照',
    category: 'context',
    categoryLabel: '上下文与刷新',
    risk: 'read_auto',
    requiresApproval: false,
  },
  {
    name: 'create_workspace_merge_requests',
    fullName: 'mcp__devtask__create_workspace_merge_requests',
    labelZh: '按工作区批量建 MR',
    description: '按工作区向目标基线分支批量创建 GitLab MR',
    category: 'gitlab',
    categoryLabel: 'GitLab',
    risk: 'confirm_required',
    requiresApproval: true,
  },
]

const SAMPLE_TEMPLATES: AgentPromptTemplate[] = [
  {
    id: 'health',
    title: '需求全景体检',
    summary: '汇总全貌',
    category: '排查诊断',
    recommendedWhen: 'always',
    toolNames: ['list_story_context_cards'],
    requiresApproval: false,
    prompt: '请检查需求全貌。',
  },
  {
    id: 'init',
    title: '初始化工作区并绑定 TAPD',
    summary: '未建工作区专用',
    category: '工作区管理',
    recommendedWhen: 'tapd_unbound',
    toolNames: ['init_workspace'],
    requiresApproval: true,
    prompt: '请初始化工作区（仓库：[填写仓库名]）。',
  },
  {
    id: 'mr',
    title: '批量建 MR',
    summary: '带工作区专用',
    category: 'GitLab 提测',
    recommendedWhen: 'has_workspace',
    toolNames: ['create_workspace_merge_requests'],
    requiresApproval: true,
    prompt: '请向 [pre] 建 MR。',
  },
]

describe('agent-catalog helpers', () => {
  it('formats MCP tool reference with Chinese label and exact short name', () => {
    expect(formatMcpToolReference(SAMPLE_TOOLS[1]!)).toBe(
      '「按工作区批量建 MR (create_workspace_merge_requests)」',
    )
  })

  it('inserts snippet at cursor and strips trigger # when requested', () => {
    const res = insertTextAtCursor(
      '请调用 # 帮我建MR',
      '「按工作区批量建 MR (create_workspace_merge_requests)」',
      5,
      5,
      '#',
    )
    expect(res.text).toBe('请调用 「按工作区批量建 MR (create_workspace_merge_requests)」 帮我建MR')
    expect(res.nextCursor).toBe(
      4 + '「按工作区批量建 MR (create_workspace_merge_requests)」'.length,
    )

    const appendRes = insertTextAtCursor(
      '先检查再',
      '「查询全部需求上下文卡 (list_story_context_cards)」',
      4,
      4,
    )
    expect(appendRes.text).toBe('先检查再「查询全部需求上下文卡 (list_story_context_cards)」')
  })

  it('finds the first bracket placeholder range for quick user editing', () => {
    const prompt = '请向 [pre] 环境触发 [vzan-live-web] 构建'
    const range = findFirstPlaceholderRange(prompt)
    expect(range).toEqual({ start: 3, end: 8 })
    expect(prompt.slice(range!.start, range!.end)).toBe('[pre]')
    expect(findFirstPlaceholderRange('没有占位符')).toBeNull()
  })

  it('filters MCP tools by category and Chinese/English keyword', () => {
    expect(filterMcpTools(SAMPLE_TOOLS, 'gitlab', '')).toHaveLength(1)
    expect(filterMcpTools(SAMPLE_TOOLS, 'all', '批量建')).toHaveLength(1)
    expect(filterMcpTools(SAMPLE_TOOLS, 'all', 'list_story')).toHaveLength(1)
    expect(filterMcpTools(SAMPLE_TOOLS, 'devops', 'MR')).toHaveLength(0)
  })

  it('ranks prompt templates dynamically based on staged StoryContextCards', () => {
    const unboundCard: StoryContextCard = {
      cardId: 'tapd:1102344',
      kind: 'tapd_unbound',
      crons: [],
      snapshotAt: '2026-12-10T00:00:00.000Z',
    }
    const workspaceCard: StoryContextCard = {
      cardId: 'tapd:1098412',
      kind: 'full_story',
      workspace: {
        name: 'story-1098412',
        localPath: 'D:/ws/story-1098412',
        repos: [{ name: 'vzan-live-web', branch: 'feat/x' }],
        missingProjects: [],
      },
      crons: [],
      snapshotAt: '2026-12-10T00:00:00.000Z',
    }

    expect(rankPromptTemplates(SAMPLE_TEMPLATES, [unboundCard])[0]?.id).toBe('init')
    expect(rankPromptTemplates(SAMPLE_TEMPLATES, [workspaceCard])[0]?.id).toBe('mr')
    expect(rankPromptTemplates(SAMPLE_TEMPLATES, [])[0]?.id).toBe('health')
  })

  it('maps risk levels to concise Chinese badges', () => {
    expect(toolRiskLabel('read_auto')).toBe('只读自动')
    expect(toolRiskLabel('local_low')).toBe('本地低风险')
    expect(toolRiskLabel('confirm_required')).toBe('需审批')
    expect(toolRiskLabel('native_confirm')).toBe('需审批')
  })

  it('unwraps MCP JSON envelope into concise summary and formatted JSON, and detects empty params', () => {
    expect(isEmptyToolParams('{}')).toBe(true)
    expect(isEmptyToolParams('  ')).toBe(true)
    expect(isEmptyToolParams('{"a":1}')).toBe(false)
    expect(formatToolParamsDisplay('{"env":"pre"}')).toBe('{\n  "env": "pre"\n}')

    const rawMcp = JSON.stringify([
      {
        type: 'text',
        text: JSON.stringify({ cards: [{ cardId: 'tapd:1' }, { cardId: 'tapd:2' }] }),
      },
    ])
    const formatted = formatToolResultDisplay(rawMcp)
    expect(formatted.summary).toBe('返回 2 张需求上下文卡')
    expect(formatted.formatted).toContain('"cardId": "tapd:1"')

    const bugMcp = JSON.stringify([
      {
        type: 'text',
        text: JSON.stringify({
          tapdStoryId: '100',
          bugs: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }],
        }),
      },
    ])
    expect(formatToolResultDisplay(bugMcp).summary).toBe('返回 3 条缺陷')

    const singleBugMcp = JSON.stringify([
      {
        type: 'text',
        text: JSON.stringify({
          bugId: '1138260062009999001',
          bug: { id: '1138260062009999001', status: 'reopened', statusLabel: '重新打开' },
        }),
      },
    ])
    expect(formatToolResultDisplay(singleBugMcp).summary).toBe('缺陷 #9999001 · 重新打开')

    const singleStoryMcp = JSON.stringify([
      {
        type: 'text',
        text: JSON.stringify({
          tapdStoryId: '1138260062001098412',
          story: { title: '直播间弱网重连优化' },
        }),
      },
    ])
    expect(formatToolResultDisplay(singleStoryMcp).summary).toBe(
      '需求 #1098412 · 直播间弱网重连优化',
    )

    const bashOut = formatToolResultDisplay('Stdout: ego-qa-ok\nExit Code: 0')
    expect(bashOut.summary).toBe('Stdout: ego-qa-ok')

    // 被截断的 MCP JSON：摘要不退化成原文，formatted 美化成多行
    const truncatedMcp = JSON.stringify([
      {
        type: 'text',
        text: '{"cards":[{"cardId":"tapd:1","title":"需求一"},{"cardId":"tapd:2"',
      },
    ])
    const truncated = formatToolResultDisplay(truncatedMcp)
    expect(truncated.summary).toContain('张需求上下文卡')
    expect(truncated.summary).toContain('截断')
    expect(truncated.summary).not.toContain('{"cards"')
    expect(truncated.formatted).toContain('\n')

    const truncatedMr = formatToolResultDisplay(
      JSON.stringify([{ type: 'text', text: '{"mergeRequests":[{"id":"471","title":"MR"' }]),
    )
    expect(truncatedMr.summary).toContain('个合并请求')
    expect(truncatedMr.formatted).toContain('\n')
  })

  it('resolves Chinese tool label from catalog or native fallback', () => {
    expect(resolveToolDisplayName('mcp__devtask__list_story_context_cards', SAMPLE_TOOLS)).toEqual({
      labelZh: '查询全部需求上下文卡',
      shortName: 'list_story_context_cards',
    })
    expect(resolveToolDisplayName('Bash', SAMPLE_TOOLS)).toEqual({
      labelZh: '执行 Shell 命令',
      shortName: 'Bash',
    })
    expect(resolveToolDisplayName('AskUserQuestion', SAMPLE_TOOLS)).toEqual({
      labelZh: '向你提问确认',
      shortName: 'AskUserQuestion',
    })
  })

  it('parses AskUserQuestion items from approval.questions or paramsPreview fallback', async () => {
    const { resolveAskQuestions } = await import('./agent-catalog')

    const fromApproval = resolveAskQuestions({
      paramsPreview: '{}',
      approval: {
        approvalId: 'appr-1',
        toolCallId: 'tc-1',
        toolName: 'AskUserQuestion',
        risk: 'native_confirm',
        status: 'pending',
        paramsPreview: '{}',
        requestedAt: '2026-12-11T08:00:00.000Z',
        questions: [
          {
            question: '请选择构建应用？',
            header: '构建应用',
            multiSelect: true,
            options: [{ label: 'customerservice', description: '客服系统' }],
          },
        ],
      },
    })
    expect(fromApproval).toHaveLength(1)
    expect(fromApproval[0]?.multiSelect).toBe(true)

    const fromPreview = resolveAskQuestions({
      paramsPreview: JSON.stringify({
        questions: [
          {
            question: '选择环境？',
            header: '环境',
            options: [{ label: 'dev', description: '开发环境' }],
          },
        ],
      }),
    })
    expect(fromPreview).toEqual([
      {
        question: '选择环境？',
        header: '环境',
        multiSelect: false,
        options: [{ label: 'dev', description: '开发环境' }],
      },
    ])
  })

  it('parses /clear and /compact slash commands cleanly while ignoring ordinary text', async () => {
    const { parseAgentSlashCommand } = await import('./agent-catalog')

    expect(parseAgentSlashCommand('/clear')).toEqual({ type: 'clear' })
    expect(parseAgentSlashCommand('  /CLEAR  ')).toEqual({ type: 'clear' })
    expect(parseAgentSlashCommand('/清空')).toEqual({ type: 'clear' })
    expect(parseAgentSlashCommand('/compact')).toEqual({ type: 'compact' })
    expect(parseAgentSlashCommand('/compact 保留 TAPD 缺陷与报错细节')).toEqual({
      type: 'compact',
      instructions: '保留 TAPD 缺陷与报错细节',
    })
    expect(parseAgentSlashCommand('/压缩 仅保留结论')).toEqual({
      type: 'compact',
      instructions: '仅保留结论',
    })
    expect(parseAgentSlashCommand('/unknown command')).toBeNull()
    expect(parseAgentSlashCommand('请帮我排查需求')).toBeNull()
  })
})
