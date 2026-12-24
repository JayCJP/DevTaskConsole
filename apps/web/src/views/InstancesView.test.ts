import { computed, ref } from 'vue'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createEmptyConversationState, type AcpConversationState } from '../utils/acp-events'

const resolveInterruptionMock = vi.fn(async () => undefined)
const syncActiveSessionMock = vi.fn(async () => true)
const openSessionMock = vi.fn(async () => undefined)
const refreshLiveSessionMock = vi.fn(async () => undefined)
const instanceGroupsRef = ref<Array<Record<string, unknown>>>([])
const sessionsByStoryRef = ref<Record<string, Array<Record<string, unknown>>>>({})
const conversationRef = ref<AcpConversationState>(createEmptyConversationState())
const isStreamingRef = ref(false)
const turnExecutionRef = ref<{
  active: boolean
  state?: string
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  lastEventAt?: number
  finishedAt?: number
  phaseLabel: string | null
  tone: 'neutral' | 'brand' | 'warning' | 'success' | null
}>({ active: false, phaseLabel: null, tone: null })
const submittingStateRef = ref<Record<string, 'approve' | 'reject'>>({})

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/instances', query: {} }),
  useRouter: () => ({ replace: vi.fn() }),
}))

vi.mock('../composables/useConsoleContext', () => ({
  useConsoleContext: () => ({
    loadInstances: vi.fn(async () => undefined),
    emptyWorkspaceGuides: ref({}),
    storyServiceError: ref(''),
    currentStory: ref({
      storyId: 'story-1',
      title: '测试 Story',
      workspacePath: '/tmp/ws',
    }),
    currentServiceLabel: ref('运行中'),
    currentPortLabel: ref(':3100'),
    serviceErrorOf: () => '',
    activeServiceEvents: ref([]),
    hasServiceFailure: ref(false),
    dismissServiceEvent: vi.fn(),
    jobStateFilter: ref('all'),
    instanceGroups: instanceGroupsRef,
    selectEmptyWorkspace: vi.fn(),
    storyServices: ref({
      'story-1': { storyId: 'story-1', status: 'running', port: 3100, cwd: '/tmp/ws' },
    }),
    snapshotLoaded: ref(true),
    currentServiceDot: ref('is-active'),
    currentServiceClass: ref('tag-success'),
    currentServiceUrl: ref(''),
    currentService: ref({ storyId: 'story-1', status: 'running', port: 3100, cwd: '/tmp/ws' }),
    startingStoryService: ref(''),
    startStoryService: vi.fn(),
    stopStoryService: vi.fn(),
    removeStoryService: vi.fn(),
    selectedStoryId: ref('story-1'),
    currentServiceRunning: ref(true),
    selectedEmptyGroupKey: ref(''),
    storyTargetWorkspace: ref({ name: '' }),
    storyDraft: ref({ storyId: '', title: '' }),
    storyTapdBinding: ref({ state: 'none' }),
    storyCreateError: ref(''),
    cancelStoryCreate: vi.fn(),
    storyCreating: ref(false),
    submitStoryCreate: vi.fn(),
    promptTemplateOf: () => '',
    crons: ref([]),
    focusStory: vi.fn(),
  }),
}))

vi.mock('../composables/useStoryAgentSession', () => ({
  useStoryAgentSession: () => ({
    sessionsByStory: sessionsByStoryRef,
    sessionsLoadingByStory: ref({}),
    sessionsErrorByStory: ref({}),
    liveSessionByStory: ref({}),
    activeStoryId: ref('story-1'),
    activeSessionId: ref('session-1'),
    activeSessions: ref([]),
    activeSessionMeta: ref({
      id: 'session-1',
      name: '测试会话',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 1,
    }),
    activeLiveSession: ref(undefined),
    conversation: conversationRef,
    sessionCost: ref(null),
    historyLoading: ref(false),
    connecting: ref(false),
    sending: ref(false),
    cancelling: ref(false),
    isStreaming: isStreamingRef,
    consoleConnection: ref('open'),
    consoleConnectionNotice: ref(''),
    startConsoleEventStream: vi.fn(),
    stopConsoleEventStream: vi.fn(),
    syncActiveSession: syncActiveSessionMock,
    writerOccupiedByExternal: ref(false),
    availableCommands: ref([]),
    sessionExecutionMarks: computed(() => ({})),
    turnExecution: turnExecutionRef,
    actionError: ref(''),
    settingBusy: ref(false),
    loadStorySessions: vi.fn(),
    loadStorySessionsOnly: vi.fn(),
    refreshLiveSession: refreshLiveSessionMock,
    clearStorySessions: vi.fn(),
    focusStoryWorkspace: vi.fn(),
    createNewSession: vi.fn(),
    openSession: openSessionMock,
    settingsUnavailable: ref(false),
    sendPrompt: vi.fn(),
    cancelTurn: vi.fn(),
    retryCancelTurn: vi.fn(),
    recheckRemoteStatus: vi.fn(),
    activeCancelObservation: ref(undefined),
    sendLightReply: vi.fn(),
    setModel: vi.fn(),
    setMode: vi.fn(),
    setConfigOption: vi.fn(),
    resolveInterruption: resolveInterruptionMock,
    submittingInterruptionState: submittingStateRef,
    isInterruptionSubmitting: (id: string) => id in submittingStateRef.value,
    interruptionSubmittingDecision: (id: string) => submittingStateRef.value[id],
    renameSession: vi.fn(),
    togglePinSession: vi.fn(),
    deleteSession: vi.fn(),
    pendingDeleteConfirm: ref(null),
    confirmPendingDeleteSession: vi.fn(),
    cancelPendingDeleteSession: vi.fn(),
    activeDraft: ref(''),
    setDraft: vi.fn(),
    sessionSendingBlocked: ref(false),
    unseenUpdateCount: ref(0),
    setScrollState: vi.fn(),
  }),
}))

import InstancesView from './InstancesView.vue'

describe('InstancesView AskUserQuestion、Teammate 与 Team 状态栏集成', () => {
  beforeEach(() => {
    resolveInterruptionMock.mockReset()
    syncActiveSessionMock.mockClear()
    openSessionMock.mockClear()
    refreshLiveSessionMock.mockClear()
    instanceGroupsRef.value = []
    sessionsByStoryRef.value = {}
    isStreamingRef.value = false
    turnExecutionRef.value = { active: false, phaseLabel: null, tone: null }
    submittingStateRef.value = {}
    conversationRef.value = createEmptyConversationState()
    Element.prototype.scrollTo = vi.fn()
  })

  it('AskUserQuestion 交互渲染 AgentAskQuestionPanel 并正确触发 submit / reject 与已提交摘要回显', async () => {
    conversationRef.value.messages = [
      {
        id: 'm-ask',
        role: 'assistant',
        content: '',
        thought: '',
        toolCalls: [],
        plan: [],
        status: 'streaming',
        createdAt: 1000,
        interruptions: [
          {
            interruptionId: 'intr-user-ask',
            kind: 'user',
            toolCallId: 'call-1',
            toolName: 'AskUserQuestion',
            reason: '请确认部署环境',
            options: ['allow', 'deny'],
            toolInput: {
              questions: [
                {
                  question: '目标环境',
                  header: '环境',
                  options: [{ label: 'staging', description: '预发' }],
                  multiSelect: false,
                },
              ],
            },
          },
          {
            interruptionId: 'intr-perm-ask',
            kind: 'permission',
            toolCallId: 'call-2',
            toolName: 'AskUserQuestion',
            reason: '请确认分支',
            options: ['allow', 'deny'],
            toolInput: {
              questions: [
                {
                  question: '目标分支',
                  header: '分支',
                  options: [{ label: 'main', description: '' }],
                  multiSelect: false,
                },
              ],
            },
          },
        ],
      },
    ]

    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    expect(wrapper.text()).not.toContain('AskUserQuestion 请求授权')
    expect(wrapper.text()).toContain('请确认部署环境')

    const panels = wrapper.findAll('.ask-panel')
    expect(panels).toHaveLength(2)

    // 第一面板（kind='user'）：选择 staging 后提交 -> decision 传 undefined
    await panels[0]!.find('.ask-option-btn').trigger('click')
    await panels[0]!.find('.ask-btn-submit').trigger('click')
    expect(resolveInterruptionMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ interruptionId: 'intr-user-ask' }),
      undefined,
      { 目标环境: 'staging' },
    )

    // 第二面板（kind='permission'）：选择 main 后提交 -> decision 传 'allow'；拒绝时传 'deny'
    await panels[1]!.find('.ask-option-btn').trigger('click')
    await panels[1]!.find('.ask-btn-submit').trigger('click')
    expect(resolveInterruptionMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ interruptionId: 'intr-perm-ask' }),
      'allow',
      { 目标分支: 'main' },
    )

    await panels[1]!.find('.ask-reject-input').setValue('暂不发布')
    await panels[1]!.find('.ask-btn-reject').trigger('click')
    expect(resolveInterruptionMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ interruptionId: 'intr-perm-ask' }),
      'deny',
      '暂不发布',
    )

    // 已解决并带 answers 时展示「已提交答复」摘要而不重复展示「已处理」
    conversationRef.value.messages[0]!.interruptions[0]!.resolved = true
    conversationRef.value.messages[0]!.interruptions[0]!.answers = { 目标环境: 'staging' }
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.ask-summary').text()).toContain('已提交答复')
    expect(wrapper.find('.ask-summary').text()).toContain('staging')
  })

  it('渲染 <teammate-message> 专属样式、memberEvent 归属标签与可折叠 Team 状态栏', async () => {
    conversationRef.value.teamState = {
      teamName: 'alpha-team',
      status: 'busy',
      members: [
        { name: 'researcher', status: 'running', agentType: 'Explore', toolCallCount: 3 },
        { name: 'coder', status: 'completed', toolCallCount: 5 },
      ],
    }
    conversationRef.value.messages = [
      {
        id: 'tm-1',
        role: 'assistant',
        kind: 'teammate',
        teammateId: 'researcher',
        teammateSummary: '检索结果汇总',
        content: '已完成 **核心文件** 分析',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        createdAt: 1000,
      },
      {
        id: 'tm-sys',
        role: 'assistant',
        kind: 'teammate',
        teammateId: 'system',
        content: '成员已就绪',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        createdAt: 1001,
      },
      {
        id: 'ast-member',
        role: 'assistant',
        memberEvent: 'coder',
        content: '补丁已应用。',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'done',
        createdAt: 1002,
      },
    ]

    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })

    // Team 状态栏默认紧凑展示，点击后展开成员详情
    const teamBar = wrapper.find('.ac-team-bar')
    expect(teamBar.exists()).toBe(true)
    expect(teamBar.text()).toContain('alpha-team')
    expect(teamBar.text()).toContain('协作中')
    expect(wrapper.find('.ac-team-members').exists()).toBe(false)
    await wrapper.find('.ac-team-bar-head').trigger('click')
    expect(wrapper.find('.ac-team-members').text()).toContain('@researcher')
    expect(wrapper.find('.ac-team-members').text()).toContain('3 工具')

    // teammate 消息靠左且不渲染「你」头像与「复制此条指令」
    const bubbles = wrapper.findAll('.elx-bubble')
    expect(bubbles[0]!.classes()).toContain('elx-bubble--start')
    expect(bubbles[0]!.find('.vu-avatar').exists()).toBe(false)
    expect(bubbles[0]!.find('.is-user-copy').exists()).toBe(false)
    expect(bubbles[0]!.find('.is-teammate').text()).toBe('RE')
    expect(bubbles[0]!.find('.ac-teammate-role').text()).toBe('Team 成员 · @researcher')
    expect(bubbles[0]!.find('.ac-teammate-summary').text()).toBe('检索结果汇总')
    expect(bubbles[0]!.find('.ac-teammate-card').text()).toContain('核心文件')

    expect(bubbles[1]!.find('.ac-teammate-role').text()).toBe('Team 系统通知')

    // 普通助手消息的 memberEvent 徽标
    expect(bubbles[2]!.find('.ac-member-tag').text()).toBe('@coder')
  })

  it('长消息生成中在 .ac-msg 底部渲染阶段状态条与「同步最新状态」按钮并可触发同步', async () => {
    isStreamingRef.value = true
    turnExecutionRef.value = {
      active: true,
      state: 'running',
      phase: 'model_streaming',
      phaseStartedAt: Date.now() - 5000,
      phaseLabel: '正在生成回复',
      tone: 'brand',
    }
    conversationRef.value.agentPhase = 'model_streaming'
    conversationRef.value.lastPhase = { phase: 'model_streaming', startedAt: Date.now() - 5000 }
    conversationRef.value.messages = [
      {
        id: 'm-stream-footer',
        role: 'assistant',
        content: '已经生成的前半段正文…',
        thought: '',
        toolCalls: [],
        plan: [],
        interruptions: [],
        status: 'streaming',
        createdAt: 1000,
      },
    ]

    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    const footer = wrapper.find('.ac-msg-live-footer')
    expect(footer.exists()).toBe(true)
    expect(footer.text()).toContain('模型输出中')
    expect(footer.text()).toContain('5 秒')

    const syncBtn = footer.find('.ac-msg-sync-btn')
    expect(syncBtn.exists()).toBe(true)
    expect(syncBtn.text()).toBe('同步最新状态')
    await syncBtn.trigger('click')
    expect(syncActiveSessionMock).toHaveBeenCalledTimes(1)

    // 无明确阶段时兜底显示「正在等待响应」
    turnExecutionRef.value = { active: false, phaseLabel: null, tone: null }
    conversationRef.value.agentPhase = undefined
    conversationRef.value.lastPhase = undefined
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.ac-msg-live-label').text()).toBe('正在等待响应')
  })

  it('点击会话列表打开会话时不并发调用 refreshLiveSession', async () => {
    instanceGroupsRef.value = [
      {
        key: 'ws-1',
        name: '工作区 1',
        missingProjects: [],
        project: { name: 'demo', branch: 'main' },
        stories: [{ storyId: 'story-1', title: '测试 Story', workspacePath: '/tmp/ws' }],
      },
    ]
    sessionsByStoryRef.value = {
      'story-1': [
        { id: 'session-1', name: '会话 1', createdAt: 1, updatedAt: 1 },
        { id: 'session-2', name: '会话 2', createdAt: 2, updatedAt: 2 },
      ],
    }

    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    try {
      await wrapper.vm.$nextTick()
      const buttons = wrapper.findAll('.ac-session-select')
      expect(buttons).toHaveLength(2)
      await buttons[1]!.trigger('click')
      await wrapper.vm.$nextTick()

      expect(openSessionMock).toHaveBeenCalledTimes(1)
      expect(openSessionMock).toHaveBeenCalledWith('story-1', 'session-2', '/tmp/ws')
      expect(refreshLiveSessionMock).not.toHaveBeenCalled()
    } finally {
      await wrapper.vm.$nextTick()
      wrapper.unmount()
    }
  }, 15_000)
})
