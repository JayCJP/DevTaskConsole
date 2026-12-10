import { describe, expect, it } from 'vitest'
import type { Requirement, StoryContextCard } from '@devtask/shared'
import {
  cardKindLabel,
  cardShortId,
  cardTitle,
  computeApprovalRemainingSec,
  extractAgentSseEvents,
  requirementToAgentRouteQuery,
  resolvePreattachedCardId,
} from './agent-cards'

const nowIso = '2026-12-10T10:00:00.000Z'

const sampleCards: StoryContextCard[] = [
  {
    cardId: 'tapd:1138260062001098412',
    kind: 'full_story',
    tapd: {
      tapdStoryId: '1138260062001098412',
      title: '直播间连麦弱网重连优化',
      status: '开发中',
      iterationName: '2026-W50',
      owner: '蔡杰鹏',
      priority: 'High',
      bugNew: 2,
      bugReopened: 1,
      hierarchy: 'parent',
    },
    workspace: {
      name: 'story-1098412-rtc',
      localPath: 'D:/workspaces/story-1098412-rtc',
      repos: [{ name: 'vzan-live-web', branch: 'feat/1098412', dirty: true }],
      missingProjects: [],
    },
    story: {
      storyId: 'story-1098412',
      mode: 'fixbugs',
      phase: 3,
      harnessActive: false,
    },
    instance: {
      status: 'running',
      port: 60214,
      activeJobs: 1,
    },
    crons: [],
    snapshotAt: nowIso,
  },
  {
    cardId: 'ws:local-hotfix',
    kind: 'workspace_only',
    workspace: {
      name: 'local-hotfix',
      localPath: 'D:/workspaces/local-hotfix',
      repos: [{ name: 'vzan-live-web', branch: 'hotfix/leak' }],
      missingProjects: [],
    },
    crons: [],
    snapshotAt: nowIso,
  },
  {
    cardId: 'story:story-local-only',
    kind: 'workspace_only',
    story: {
      storyId: 'story-local-only',
      mode: 'run',
      phase: 2,
      harnessActive: false,
    },
    crons: [],
    snapshotAt: nowIso,
  },
]

describe('agent-cards 工具函数', () => {
  it('按绑定形态推导卡片标题、短 ID 与中文类型标签', () => {
    expect(cardTitle(sampleCards[0]!)).toBe('直播间连麦弱网重连优化')
    expect(cardShortId(sampleCards[0]!)).toBe('#1098412')
    expect(cardKindLabel('full_story')).toBe('完整需求')
    expect(cardKindLabel('tapd_unbound')).toBe('未建工作区')
    expect(cardKindLabel('bound_no_story')).toBe('已绑无 Story')
    expect(cardKindLabel('workspace_only')).toBe('仅本地工作区')

    expect(cardTitle(sampleCards[1]!)).toBe('local-hotfix')
    expect(cardShortId(sampleCards[1]!)).toBe('local-hotfix')

    expect(cardTitle(sampleCards[2]!)).toBe('story-local-only')
    expect(cardShortId(sampleCards[2]!)).toBe('story-local-only')
  })

  it('将 Requirement 转为 /agent 路由参数并从实时卡片列表中解析目标 cardId', () => {
    const withTapd: Requirement = {
      storyId: 'story-1098412',
      tapdStoryId: '1138260062001098412',
      title: '直播间连麦弱网重连优化',
    }
    expect(requirementToAgentRouteQuery(withTapd)).toEqual({
      cardId: 'tapd:1138260062001098412',
      storyId: 'story-1098412',
    })

    const localOnly: Requirement = {
      storyId: 'story-local-only',
      title: '仅本地需求',
    }
    expect(requirementToAgentRouteQuery(localOnly)).toEqual({
      cardId: 'story:story-local-only',
      storyId: 'story-local-only',
    })

    // 即使只带 storyId，也能匹配已绑定到 tapd:* 的卡片
    expect(resolvePreattachedCardId(sampleCards, { storyId: 'story-1098412' })).toBe(
      'tapd:1138260062001098412',
    )
    expect(resolvePreattachedCardId(sampleCards, { cardId: 'ws:local-hotfix' })).toBe(
      'ws:local-hotfix',
    )
    expect(resolvePreattachedCardId(sampleCards, { workspaceName: 'local-hotfix' })).toBe(
      'ws:local-hotfix',
    )
    expect(resolvePreattachedCardId(sampleCards, { cardId: 'tapd:unknown' })).toBeUndefined()
  })

  it('跨分片边界解析 SSE 帧（支持 CRLF 与不完整尾部保留）并校验契约', () => {
    const frame1 =
      'event: text_delta\r\ndata: {"type":"text_delta","sessionId":"s1","messageId":"m1","delta":"你好"}\r\n\r\n'
    const frame2PartA =
      'event: text_delta\ndata: {"type":"text_delta","sessionId":"s1","messageId":"m1",'
    const frame2PartB = '"delta":"小熊"}\n\n'
    const invalidFrame = 'event: unknown\ndata: {"type":"bogus"}\n\n'

    const first = extractAgentSseEvents(frame1 + invalidFrame + frame2PartA)
    expect(first.events).toEqual([
      { type: 'text_delta', sessionId: 's1', messageId: 'm1', delta: '你好' },
    ])
    expect(first.rest).toBe(frame2PartA)

    const second = extractAgentSseEvents(first.rest + frame2PartB)
    expect(second.events).toEqual([
      { type: 'text_delta', sessionId: 's1', messageId: 'm1', delta: '小熊' },
    ])
    expect(second.rest).toBe('')
  })

  it('计算审批倒计时剩余秒数并在过期后归零', () => {
    const baseMs = Date.parse('2026-12-10T10:00:00.000Z')
    expect(computeApprovalRemainingSec('2026-12-10T10:05:00.000Z', baseMs)).toBe(300)
    expect(computeApprovalRemainingSec('2026-12-10T10:00:00.200Z', baseMs)).toBe(1)
    expect(computeApprovalRemainingSec('2026-12-10T09:59:59.000Z', baseMs)).toBe(0)
    expect(computeApprovalRemainingSec(undefined, baseMs)).toBeUndefined()
  })
})
