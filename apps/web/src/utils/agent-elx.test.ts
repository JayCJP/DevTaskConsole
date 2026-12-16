import { describe, expect, it } from 'vitest'
import type {
  AgentMessage,
  AgentToolCall,
  AgentToolCatalogItem,
  StoryContextCard,
} from '@devtask/shared'
import {
  buildThinkingSummary,
  mapMessagesToBubbleItems,
  mapStagedCardsToAttachmentItems,
  mapToolCallsToThoughtItems,
  partitionMessageToolCalls,
  resolveThinkingStatusVisual,
  resolveThoughtStatusVisual,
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
    content: '',
    citedCards: [],
    toolCalls: [],
    status: 'done',
    createdAt: '2026-12-13T01:00:00.000Z',
    ...overrides,
  }
}

describe('agent-elx mappers', () => {
  it('maps user and assistant messages to BubbleList items with accurate loading states', () => {
    const items = mapMessagesToBubbleItems([
      buildMessage({ id: 'u1', role: 'user', content: '查一下进度' }),
      buildMessage({
        id: 'a-thinking',
        role: 'assistant',
        status: 'streaming',
        content: '',
        toolCalls: [],
      }),
      buildMessage({
        id: 'a-tooling',
        role: 'assistant',
        status: 'streaming',
        content: '',
        toolCalls: [buildToolCall({ status: 'running' })],
      }),
    ])

    expect(items[0]).toMatchObject({
      id: 'u1',
      placement: 'end',
      variant: 'filled',
      shape: 'corner',
      loading: false,
    })
    expect(items[1]).toMatchObject({
      id: 'a-thinking',
      placement: 'start',
      variant: 'borderless',
      loading: true,
    })
    expect(items[2]).toMatchObject({
      id: 'a-tooling',
      placement: 'start',
      loading: false,
    })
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
    ])

    expect(timelineTools.map((tc) => tc.id)).toEqual(['read-1', 'write-rejected'])
    expect(interactiveTools.map((tc) => tc.id)).toEqual(['write-pending', 'ask-done'])
  })

  it('maps timeline tool calls to collapsible ThoughtChain nodes with status and formatted details', () => {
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
        buildToolCall({ id: 't-ok', status: 'done' }),
        buildToolCall({
          id: 't-err',
          toolName: 'Bash',
          source: 'native',
          status: 'rejected',
          paramsPreview: '{"command":"rm -rf"}',
          resultPreview: undefined,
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

    expect(items[0]).toMatchObject({ id: 't-run', status: 'loading', isDefaultExpand: false })
    expect(items[1]).toMatchObject({
      id: 't-ok',
      status: 'success',
      isCanExpand: true,
      thinkTitle: '返回 0 张需求上下文卡',
    })
    expect(items[1]!.thinkContent).toContain('调用参数：')
    expect(items[1]!.thinkContent).toContain('返回结果 · 返回 0 张需求上下文卡')
    expect(items[2]).toMatchObject({ id: 't-err', status: 'error' })
    expect(items[2]!.thinkContent).toContain('审批备注：危险命令')
    expect(items[3]!.isCanExpand).toBe(false)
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

    const finished = buildThinkingSummary(
      [buildToolCall({ id: '1' }), buildToolCall({ id: '2' })],
      'done',
      catalog,
    )
    expect(finished).toMatchObject({
      status: 'end',
      defaultExpanded: false,
      label: '已完成 2 步工具调用（查询需求详情 等）',
    })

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

  it('maps thinking status to the native trigger icon and spinner flag', () => {
    // 原生思考链触发器需复刻 Thinking 组件的状态图标：thinking 转圈、end 成功、error/cancel 失败
    expect(resolveThinkingStatusVisual('thinking')).toEqual({
      icon: 'loading',
      spinning: true,
      defaultLabel: '思考中...',
    })
    expect(resolveThinkingStatusVisual('end')).toEqual({
      icon: 'success',
      spinning: false,
      defaultLabel: '思考完成',
    })
    expect(resolveThinkingStatusVisual('error')).toEqual({
      icon: 'error',
      spinning: false,
      defaultLabel: '思考遇到问题',
    })
    expect(resolveThinkingStatusVisual('cancel')).toEqual({
      icon: 'error',
      spinning: false,
      defaultLabel: '中断思考',
    })
    expect(resolveThinkingStatusVisual('start')).toEqual({
      icon: 'start',
      spinning: false,
      defaultLabel: '开始思考',
    })
  })

  it('normalizes thought chain item status to a dot color key', () => {
    // 时间线节点的圆点颜色键与 dotBackgroundColor 映射一一对应，未知/缺省按 success 处理
    expect(resolveThoughtStatusVisual('loading')).toBe('loading')
    expect(resolveThoughtStatusVisual('error')).toBe('error')
    expect(resolveThoughtStatusVisual('success')).toBe('success')
    expect(resolveThoughtStatusVisual(undefined)).toBe('success')
  })
})
