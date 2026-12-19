import { describe, expect, it } from 'vitest'
import type { AgentCitedCard, Requirement, StoryContextCard } from '@devtask/shared'
import {
  cardKindLabel,
  cardShortId,
  cardTitle,
  cardToRequirement,
  computeApprovalRemainingSec,
  extractAgentSseEvents,
  isReleasedTapdCard,
  isReleasedTapdStatus,
  requirementToAgentRouteQuery,
  resolveLiveContextCard,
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

  it('workspace_only 需求通过详情抽屉交给小熊时生成 ws:<workspaceName> 并准确匹配实时卡片', () => {
    const wsOnlyReq = cardToRequirement(sampleCards[1]!)
    const wsOnlyQuery = requirementToAgentRouteQuery(wsOnlyReq)
    expect(wsOnlyQuery).toEqual({
      cardId: 'ws:local-hotfix',
      storyId: 'local-hotfix',
      workspaceName: 'local-hotfix',
    })
    expect(resolvePreattachedCardId(sampleCards, wsOnlyQuery)).toBe('ws:local-hotfix')

    // 即使只传入未命中的 story:local-hotfix 与 storyId，也能回退匹配 ws:local-hotfix
    expect(
      resolvePreattachedCardId(sampleCards, {
        cardId: 'story:local-hotfix',
        storyId: 'local-hotfix',
      }),
    ).toBe('ws:local-hotfix')

    // 带工作区子目录路径的 TAPD 需求同时透传 workspaceName（取首段工作区名）
    const tapdWithWs: Requirement = {
      storyId: 'story-1098412',
      tapdStoryId: '1138260062001098412',
      title: '直播间连麦弱网重连优化',
      workspacePath: 'story-1098412-rtc/vzan-live-web',
    }
    expect(requirementToAgentRouteQuery(tapdWithWs)).toEqual({
      cardId: 'tapd:1138260062001098412',
      storyId: 'story-1098412',
      workspaceName: 'story-1098412-rtc',
    })
  })

  it('从历史消息固化卡片打开详情抽屉时优先解析实时卡片最新字段，缺失时降级回退快照', () => {
    const frozenSnapshot: AgentCitedCard = {
      ...sampleCards[0]!,
      tapd: {
        ...sampleCards[0]!.tapd!,
        owner: '旧处理人',
        bugNew: 0,
        bugReopened: 0,
      },
      story: {
        ...sampleCards[0]!.story!,
        phase: 1,
      },
      workspace: undefined,
      snapshotAt: '2026-12-09T08:00:00.000Z',
    }

    const resolved = resolveLiveContextCard(frozenSnapshot, sampleCards)
    const req = cardToRequirement(resolved)
    expect(req.phase).toBe(3)
    expect(req.owner).toBe('蔡杰鹏')
    expect(req.workspacePath).toBe('story-1098412-rtc')
    expect(req.bugNew).toBe(2)
    expect(req.bugReopened).toBe(1)

    // 当卡片已从实时列表中消失时，安全降级返回历史固化快照
    const deletedCard: AgentCitedCard = {
      cardId: 'ws:deleted-ws',
      kind: 'workspace_only',
      workspace: {
        name: 'deleted-ws',
        localPath: 'D:/workspaces/deleted-ws',
        repos: [],
        missingProjects: [],
      },
      crons: [],
      snapshotAt: '2026-12-09T08:00:00.000Z',
    }
    expect(resolveLiveContextCard(deletedCard, sampleCards)).toBe(deletedCard)
  })

  it('跨分片边界解析 SSE 帧（支持 CRLF 与不完整尾部保留）并按新契约校验', () => {
    const frame1 =
      'event: part_delta\r\ndata: {"type":"part_delta","sessionId":"s1","messageId":"m1","partId":"t:1","delta":"你好"}\r\n\r\n'
    const frame2PartA =
      'event: part_delta\ndata: {"type":"part_delta","sessionId":"s1","messageId":"m1","partId":"t:1",'
    const frame2PartB = '"delta":"小熊"}\n\n'
    const invalidFrame = 'event: unknown\ndata: {"type":"bogus"}\n\n'

    const first = extractAgentSseEvents(frame1 + invalidFrame + frame2PartA)
    expect(first.events).toEqual([
      { type: 'part_delta', sessionId: 's1', messageId: 'm1', partId: 't:1', delta: '你好' },
    ])
    expect(first.rest).toBe(frame2PartA)

    const second = extractAgentSseEvents(first.rest + frame2PartB)
    expect(second.events).toEqual([
      { type: 'part_delta', sessionId: 's1', messageId: 'm1', partId: 't:1', delta: '小熊' },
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

  it('识别已发布 TAPD 需求卡（含中文状态名、status_9 与全部子需求已发布），保留未发布与纯本地工作区', () => {
    expect(isReleasedTapdStatus('已发布')).toBe(true)
    expect(isReleasedTapdStatus('status_9')).toBe(true)
    expect(isReleasedTapdStatus('开发中')).toBe(false)
    expect(isReleasedTapdStatus(undefined)).toBe(false)

    // 未发布 TAPD 需求与纯本地工作区均不被过滤
    expect(isReleasedTapdCard(sampleCards[0]!)).toBe(false)
    expect(isReleasedTapdCard(sampleCards[1]!)).toBe(false)

    const releasedByLabel: StoryContextCard = {
      ...sampleCards[0]!,
      cardId: 'tapd:released-label',
      tapd: { ...sampleCards[0]!.tapd!, status: '已发布' },
    }
    expect(isReleasedTapdCard(releasedByLabel)).toBe(true)

    const releasedByCode: StoryContextCard = {
      ...sampleCards[0]!,
      cardId: 'tapd:released-code',
      tapd: { ...sampleCards[0]!.tapd!, status: 'status_9' },
    }
    expect(isReleasedTapdCard(releasedByCode)).toBe(true)

    const parentAllChildrenReleased: StoryContextCard = {
      ...sampleCards[0]!,
      cardId: 'tapd:parent-done',
      tapd: {
        ...sampleCards[0]!.tapd!,
        status: 'status_4',
        childrenSummary: [
          { tapdStoryId: '1', title: '子1', status: 'status_9' },
          { tapdStoryId: '2', title: '子2', status: '已发布' },
        ],
      },
    }
    expect(isReleasedTapdCard(parentAllChildrenReleased)).toBe(true)

    const parentWithActiveChild: StoryContextCard = {
      ...sampleCards[0]!,
      cardId: 'tapd:parent-active',
      tapd: {
        ...sampleCards[0]!.tapd!,
        status: 'status_4',
        childrenSummary: [
          { tapdStoryId: '1', title: '子1', status: 'status_9' },
          { tapdStoryId: '2', title: '子2', status: '开发中' },
        ],
      },
    }
    expect(isReleasedTapdCard(parentWithActiveChild)).toBe(false)
  })
})
