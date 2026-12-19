import { describe, expect, it } from 'vitest'
import type {
  AgentMessage,
  AgentMessagePart,
  AgentToolCall,
  AgentToolCatalogItem,
  StoryContextCard,
} from '@devtask/shared'
import {
  buildThinkingSummary,
  mapMessagesToBubbleItems,
  mapStagedCardsToAttachmentItems,
  mapToolCallsToThoughtItems,
  partitionMessageParts,
  partitionMessageToolCalls,
  resolveToolActionSummary,
  resolveToolDurationMs,
  resolveToolsTotalDurationMs,
} from './agent-elx'

function buildToolCall(overrides: Partial<AgentToolCall> = {}): AgentToolCall {
  return {
    id: 'tc-1',
    toolName: 'mcp__devtask__get_story_context_card',
    source: 'devtask_mcp',
    risk: 'read_auto',
    status: 'done',
    targetLabel: 'story:1001',
    paramsPreview: '{"cardId":"tapd:1001"}',
    resultPreview: '{"cards":[]}',
    summary: '拉取需求卡详情',
    ...overrides,
  }
}

function buildMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id: 'msg-1',
    sessionId: 'sess-1',
    role: 'assistant',
    parts: [],
    citedCards: [],
    status: 'done',
    createdAt: '2026-12-13T01:00:00.000Z',
    ...overrides,
  }
}

function textPart(id: string, text: string): AgentMessagePart {
  return { type: 'text', id, text }
}

function toolPart(tc: AgentToolCall): AgentMessagePart {
  return { type: 'tool', id: tc.id, toolCall: tc }
}

describe('agent-elx mappers', () => {
  it('maps user and assistant messages to BubbleList items with accurate loading states', () => {
    const items = mapMessagesToBubbleItems([
      buildMessage({
        id: 'u1',
        role: 'user',
        parts: [textPart('u:u1', '查一下进度')],
      }),
      buildMessage({
        id: 'a-thinking',
        role: 'assistant',
        status: 'streaming',
        parts: [],
      }),
      buildMessage({
        id: 'a-tooling',
        role: 'assistant',
        status: 'streaming',
        parts: [toolPart(buildToolCall({ status: 'running' }))],
      }),
      buildMessage({
        id: 'a-texting',
        role: 'assistant',
        status: 'streaming',
        parts: [textPart('t:1', '部分正文')],
      }),
    ])

    expect(items[0]).toMatchObject({
      id: 'u1',
      placement: 'end',
      variant: 'filled',
      shape: 'corner',
      content: '查一下进度',
      loading: false,
    })
    expect(items[1]).toMatchObject({
      id: 'a-thinking',
      placement: 'start',
      variant: 'borderless',
      loading: true,
      content: '',
    })
    expect(items[2]).toMatchObject({
      id: 'a-tooling',
      placement: 'start',
      loading: false,
    })
    expect(items[3]).toMatchObject({
      id: 'a-texting',
      loading: false,
      content: '部分正文',
    })
  })

  it('collects message text from all text parts joined with blank lines', () => {
    const items = mapMessagesToBubbleItems([
      buildMessage({
        id: 'a-multi',
        parts: [textPart('t:1', '第一段'), textPart('t:2', '第二段')],
      }),
    ])
    expect(items[0]?.content).toBe('第一段\n\n第二段')
  })

  it('partitions interactive approval and AskUserQuestion calls away from ThoughtChain timeline steps', () => {
    const { timelineTools, interactiveTools } = partitionMessageToolCalls([
      buildToolCall({ id: 'read-1', status: 'done' }),
      buildToolCall({
        id: 'write-pending',
        toolName: 'Bash',
        source: 'native',
        risk: 'confirm_required',
        status: 'awaiting_approval',
      }),
      buildToolCall({
        id: 'ask-done',
        toolName: 'AskUserQuestion',
        source: 'native',
        risk: 'confirm_required',
        status: 'approved',
      }),
      buildToolCall({
        id: 'write-rejected',
        toolName: 'Bash',
        source: 'native',
        risk: 'confirm_required',
        status: 'rejected',
      }),
      buildToolCall({
        id: 'timed-out',
        toolName: 'Bash',
        source: 'native',
        risk: 'native_confirm',
        status: 'rejected',
        approval: {
          approvalId: 'appr-1',
          toolCallId: 'timed-out',
          toolName: 'Bash',
          risk: 'native_confirm',
          status: 'timed_out',
          paramsPreview: '{}',
          requestedAt: '2026-12-13T01:00:00.000Z',
        },
      }),
    ])

    expect(timelineTools.map((tc) => tc.id)).toEqual(['read-1', 'write-rejected'])
    expect(interactiveTools.map((tc) => tc.id)).toEqual(['write-pending', 'ask-done', 'timed-out'])
  })

  it('partitions tools from message parts (partitionMessageParts)', () => {
    const message = buildMessage({
      parts: [
        textPart('t:1', 'hello'),
        toolPart(buildToolCall({ id: 'read-1', status: 'done' })),
        toolPart(buildToolCall({ id: 'pending-1', status: 'awaiting_approval' })),
      ],
    })
    const { timelineTools, interactiveTools } = partitionMessageParts(message)
    expect(timelineTools.map((tc) => tc.id)).toEqual(['read-1'])
    expect(interactiveTools.map((tc) => tc.id)).toEqual(['pending-1'])
  })

  it('maps timeline tool calls to collapsible ThoughtChain nodes with icon / action / duration / risk tag', () => {
    const catalog: AgentToolCatalogItem[] = [
      {
        name: 'get_story_context_card',
        fullName: 'mcp__devtask__get_story_context_card',
        labelZh: '查询需求详情',
        category: 'context',
        categoryLabel: '上下文与刷新',
        risk: 'read_auto',
        requiresApproval: false,
        description: '读取卡片快照',
      },
    ]

    const items = mapToolCallsToThoughtItems(
      [
        buildToolCall({ id: 't-run', status: 'running', resultPreview: undefined }),
        buildToolCall({
          id: 't-ok',
          status: 'done',
          startedAt: '2026-12-13T01:00:00.000Z',
          finishedAt: '2026-12-13T01:00:01.500Z',
        }),
        buildToolCall({
          id: 't-err',
          toolName: 'Bash',
          source: 'native',
          risk: 'native_confirm',
          status: 'rejected',
          paramsPreview: '{"command":"rm -rf"}',
          resultPreview: undefined,
          elapsedSeconds: 2,
          approval: {
            approvalId: 'app-1',
            toolCallId: 't-err',
            toolName: 'Bash',
            risk: 'native_confirm',
            status: 'rejected',
            paramsPreview: '{"command":"rm -rf"}',
            requestedAt: '2026-12-13T01:00:00.000Z',
            expiresAt: '2026-12-13T01:05:00.000Z',
            reason: '危险命令',
          },
        }),
        buildToolCall({
          id: 't-empty',
          paramsPreview: '{}',
          resultPreview: undefined,
          summary: undefined,
        }),
      ],
      catalog,
      (tc) => tc.status,
    )

    expect(items[0]).toMatchObject({
      id: 't-run',
      status: 'loading',
      isDefaultExpand: false,
      icon: 'read',
    })
    // 运行中不展示耗时
    expect(items[0]!.durationMs).toBeUndefined()

    expect(items[1]).toMatchObject({
      id: 't-ok',
      status: 'success',
      isCanExpand: true,
      thinkTitle: '拉取需求卡详情',
      icon: 'read',
      action: 'tapd:1001',
      durationMs: 1500,
    })
    expect(items[1]!.thinkContent).toContain('调用参数：')
    expect(items[1]!.thinkContent).toContain('返回结果 · 返回 0 张需求上下文卡')

    expect(items[2]).toMatchObject({
      id: 't-err',
      status: 'error',
      icon: 'execute',
      riskTag: '需确认',
      durationMs: 2000,
    })
    expect(items[2]!.thinkContent).toContain('审批备注：危险命令')

    expect(items[3]!.isCanExpand).toBe(false)
    // 无入参时 action 回退 targetLabel（story:1001）；无 targetLabel 且无入参时为空串（见 BUG-04 用例）
    expect(items[3]!.action).toBe('story:1001')
  })

  it('resolves duration from elapsedSeconds first, then startedAt/finishedAt; running tools have none', () => {
    expect(
      resolveToolDurationMs({
        status: 'running',
        startedAt: '2026-12-13T01:00:00.000Z',
        elapsedSeconds: 3,
      }),
    ).toBeUndefined()
    expect(
      resolveToolDurationMs({
        status: 'awaiting_approval',
        startedAt: '2026-12-13T01:00:00.000Z',
      }),
    ).toBeUndefined()
    expect(
      resolveToolDurationMs({
        status: 'done',
        startedAt: '2026-12-13T01:00:00.000Z',
        finishedAt: '2026-12-13T01:00:02.000Z',
        elapsedSeconds: 5,
      }),
    ).toBe(5000)
    expect(
      resolveToolDurationMs({
        status: 'done',
        startedAt: '2026-12-13T01:00:00.000Z',
        finishedAt: '2026-12-13T01:00:02.000Z',
      }),
    ).toBe(2000)
    expect(resolveToolDurationMs({ status: 'done' })).toBeUndefined()

    // 总耗时：时间跨度优先，其次 durationMs 汇总，均无则 undefined
    expect(
      resolveToolsTotalDurationMs([
        buildToolCall({
          status: 'done',
          startedAt: '2026-12-13T01:00:00.000Z',
          finishedAt: '2026-12-13T01:00:01.000Z',
        }),
        buildToolCall({
          status: 'done',
          startedAt: '2026-12-13T01:00:00.500Z',
          finishedAt: '2026-12-13T01:00:03.000Z',
          elapsedSeconds: 1,
        }),
      ]),
    ).toBe(3000)
    expect(
      resolveToolsTotalDurationMs([
        buildToolCall({ status: 'done', elapsedSeconds: 2 }),
        buildToolCall({ status: 'done' }),
      ]),
    ).toBe(2000)
    expect(resolveToolsTotalDurationMs([buildToolCall({ status: 'done' })])).toBeUndefined()
  })

  it('extracts action summary by tool semantics (file name / pattern / command / skill / first string arg)', () => {
    expect(
      resolveToolActionSummary(
        buildToolCall({
          toolName: 'Read',
          paramsPreview: '{"file_path":"D:\\\\proj\\\\src\\\\a.vue"}',
        }),
      ),
    ).toBe('a.vue')
    expect(
      resolveToolActionSummary(
        buildToolCall({ toolName: 'Grep', paramsPreview: '{"pattern":"foo|bar"}' }),
      ),
    ).toBe('foo|bar')
    expect(
      resolveToolActionSummary(
        buildToolCall({
          toolName: 'Bash',
          paramsPreview: '{"command":"npm run test\\necho done"}',
        }),
      ),
    ).toBe('npm run test')
    expect(
      resolveToolActionSummary(
        buildToolCall({
          toolName: 'Bash',
          paramsPreview: '{"description":"运行单测","command":"x"}',
        }),
      ),
    ).toBe('运行单测')
    expect(
      resolveToolActionSummary(
        buildToolCall({ toolName: 'Skill', paramsPreview: '{"skill":"start"}' }),
      ),
    ).toBe('start')
    expect(
      resolveToolActionSummary(
        buildToolCall({ toolName: 'Custom', paramsPreview: '{"foo":"bar"}' }),
      ),
    ).toBe('bar')
    expect(resolveToolActionSummary(buildToolCall({ paramsPreview: '{}' }))).toBe('')
    expect(resolveToolActionSummary(buildToolCall({ paramsPreview: 'not-json' }))).toBe('')
  })

  it('BUG-04: rejected / aborted / error 工具的 thinkTitle 不使用拒绝/错误原文，action 为空时不产生空串', () => {
    const catalog: AgentToolCatalogItem[] = []
    const items = mapToolCallsToThoughtItems(
      [
        // 被拒绝的审批工具：resultPreview 被后端写入拒绝文案，不得作为主标题
        buildToolCall({
          id: 't-rejected',
          toolName: 'mcp__devtask__trigger_devops_build',
          status: 'rejected',
          summary: undefined,
          targetLabel: undefined,
          paramsPreview: '{}',
          resultPreview: '用户拒绝执行该操作：风险过高',
          error: '用户拒绝执行该操作：风险过高',
          approval: {
            approvalId: 'appr-rej',
            toolCallId: 't-rejected',
            toolName: 'mcp__devtask__trigger_devops_build',
            risk: 'confirm_required',
            status: 'rejected',
            paramsPreview: '{}',
            requestedAt: '2026-12-13T01:00:00.000Z',
            reason: '风险过高',
          },
        }),
        // 被中断工具，带 targetLabel：标题用 targetLabel，action 回退 targetLabel
        buildToolCall({
          id: 't-aborted',
          toolName: 'Bash',
          status: 'aborted',
          summary: undefined,
          targetLabel: 'npm run build',
          paramsPreview: '{}',
          resultPreview: '中断前输出',
        }),
        // 正常完成且无参无 targetLabel 的工具：action 为空串（模板不渲染空节点）
        buildToolCall({
          id: 't-groups',
          toolName: 'mcp__devtask__list_devops_groups',
          status: 'done',
          summary: undefined,
          targetLabel: undefined,
          paramsPreview: '{}',
          resultPreview: '{"groups":["JenkinsFrontweb"]}',
        }),
        // 正常工具：保留 resultPreview 摘要作为标题兜底
        buildToolCall({
          id: 't-normal',
          toolName: 'mcp__devtask__get_story_context_card',
          status: 'done',
          summary: undefined,
          targetLabel: undefined,
          paramsPreview: '{}',
          resultPreview: '{"cards":[]}',
        }),
      ],
      catalog,
      (tc) => tc.status,
    )

    // 拒绝工具：主标题为工具中文展示名，而非拒绝文案；拒绝原文仅在展开详情
    expect(items[0]!.thinkTitle).toBe('trigger_devops_build')
    expect(items[0]!.thinkTitle).not.toContain('用户拒绝执行该操作')
    expect(items[0]!.thinkTitle).not.toContain('风险过高')
    expect(items[0]!.thinkContent).toContain('错误信息：用户拒绝执行该操作：风险过高')
    expect(items[0]!.thinkContent).toContain('审批备注：风险过高')
    expect(items[0]!.action).toBe('')

    // 中断工具：标题与 action 都取 targetLabel
    expect(items[1]!.thinkTitle).toBe('npm run build')
    expect(items[1]!.action).toBe('npm run build')

    // 正常无参工具：action 为空串；标题用结果摘要兜底
    expect(items[2]!.action).toBe('')
    expect(items[2]!.thinkTitle).toBe('返回结构化结果（groups）')
  })

  it('maps staged StoryContextCards into Attachments / FilesCard items', () => {
    const card: StoryContextCard = {
      cardId: 'tapd:1138260062001031810',
      kind: 'full_story',
      snapshotAt: '2026-12-13T01:00:00.000Z',
      tapd: {
        tapdStoryId: '1138260062001031810',
        title: '客服需求统计修复',
        status: '开发中',
        iterationName: 'Sprint 12',
        owner: 'caijiepeng',
        priority: 'High',
        hierarchy: 'standalone',
        bugNew: 0,
        bugReopened: 0,
      },
      workspace: {
        name: 'kf-stat',
        localPath: 'D:\\ws\\kf-stat',
        repos: [],
        missingProjects: [],
      },
      story: {
        storyId: 's-1',
        mode: 'run',
        phase: 2,
        harnessActive: false,
      },
      crons: [],
    }

    const items = mapStagedCardsToAttachmentItems([card])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      uid: 'tapd:1138260062001031810',
      fileType: 'link',
      showDelIcon: true,
    })
    expect(items[0]!.name).toContain('客服需求统计修复')
    expect(items[0]!.description).toContain('kf-stat')
    expect(items[0]!.description).toContain('Phase 2')
  })

  it('builds Thinking summary across running, done, error, and aborted tool timelines', () => {
    const catalog: AgentToolCatalogItem[] = [
      {
        name: 'get_story_context_card',
        fullName: 'mcp__devtask__get_story_context_card',
        labelZh: '查询需求详情',
        category: 'context',
        categoryLabel: '上下文与刷新',
        risk: 'read_auto',
        requiresApproval: false,
        description: '读取卡片快照',
      },
    ]

    expect(buildThinkingSummary([], 'done', catalog)).toBeNull()

    const running = buildThinkingSummary(
      [buildToolCall({ status: 'running' })],
      'streaming',
      catalog,
    )
    expect(running).toMatchObject({
      status: 'thinking',
      defaultExpanded: true,
      autoCollapse: true,
      label: '正在执行：查询需求详情',
    })

    // 多个运行中工具
    const runningMany = buildThinkingSummary(
      [
        buildToolCall({ id: 'r1', status: 'running' }),
        buildToolCall({ id: 'r2', status: 'running' }),
      ],
      'streaming',
      catalog,
    )
    expect(runningMany?.label).toBe('正在执行 2 项工具调用…')

    // 完成态：startedAt 最小值 → finishedAt 最大值 作为总耗时
    const finished = buildThinkingSummary(
      [
        buildToolCall({
          id: '1',
          startedAt: '2026-12-13T01:00:00.000Z',
          finishedAt: '2026-12-13T01:00:01.000Z',
        }),
        buildToolCall({
          id: '2',
          startedAt: '2026-12-13T01:00:01.000Z',
          finishedAt: '2026-12-13T01:00:04.000Z',
        }),
      ],
      'done',
      catalog,
    )
    expect(finished).toMatchObject({
      status: 'end',
      defaultExpanded: false,
      label: '已执行 2 项工具 · 4 秒',
    })

    // 无 startedAt/finishedAt、仅 durationMs 汇总
    const sumFinished = buildThinkingSummary(
      [
        buildToolCall({ id: '1', elapsedSeconds: 1.5 }),
        buildToolCall({ id: '2', elapsedSeconds: 2.5 }),
      ],
      'done',
      catalog,
    )
    expect(sumFinished?.label).toBe('已执行 2 项工具 · 4 秒')

    // 取不到任何耗时：省略耗时段，不出现 NaN / 0 毫秒
    const noDuration = buildThinkingSummary(
      [buildToolCall({ id: '1' }), buildToolCall({ id: '2' })],
      'done',
      catalog,
    )
    expect(noDuration?.label).toBe('已执行 2 项工具')
    expect(noDuration?.label).not.toMatch(/NaN|毫秒/)

    // 耗时 < 1 秒：使用 formatDuration 的「不足 1 秒」文案
    const subSecond = buildThinkingSummary(
      [
        buildToolCall({
          id: '1',
          startedAt: '2026-12-13T01:00:00.000Z',
          finishedAt: '2026-12-13T01:00:00.400Z',
        }),
      ],
      'done',
      catalog,
    )
    expect(subSecond?.label).toBe('已执行 1 项工具 · 不足 1 秒')

    const failed = buildThinkingSummary([buildToolCall({ status: 'rejected' })], 'done', catalog)
    expect(failed).toMatchObject({
      status: 'error',
      defaultExpanded: false,
      label: '执行过程（1 步 · 含 1 项异常）',
    })

    const aborted = buildThinkingSummary([buildToolCall({ status: 'aborted' })], 'aborted', catalog)
    expect(aborted).toMatchObject({
      status: 'cancel',
      defaultExpanded: false,
      label: '已中断执行（1 步工具调用）',
    })
  })
})
