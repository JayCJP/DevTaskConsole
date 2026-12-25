import { computed, ref } from 'vue'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createEmptyConversationState, type AcpConversationState } from '../utils/acp-events'

const resolveInterruptionMock = vi.fn(async () => undefined)
const syncActiveSessionMock = vi.fn(async () => true)
const openSessionMock = vi.fn(async () => undefined)
const refreshLiveSessionMock = vi.fn(async () => undefined)
const activateSessionMock = vi.fn(async () => true)
const instanceGroupsRef = ref<Array<Record<string, unknown>>>([])
const sessionsByStoryRef = ref<Record<string, Array<Record<string, unknown>>>>({})
const conversationRef = ref<AcpConversationState>(createEmptyConversationState())
const isStreamingRef = ref(false)
const activeInstanceSessionIdRef = ref<string | null>('session-1')
const isPreviewingSessionRef = ref(false)
const instanceBusyRef = ref<{
  kind?: 'turn' | 'cron'
  storyId?: string
  sessionId?: string
  taskId?: string
  turnId?: string
} | null>(null)
const sessionSendingBlockedRef = ref(false)
const availableCommandsRef = ref<Array<{ name: string; description: string; inputHint?: string }>>(
  [],
)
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
const writerOccupiedByExternalRef = ref(false)
const writerOccupiedByCronRef = ref(false)
const actionErrorRef = ref('')
const activeDraftRef = ref('')
const sendPromptMock = vi.fn(async () => true)
const sendLightReplyMock = vi.fn(async () => true)
const currentServiceRunningRef = ref(true)
const selectedStoryIdRef = ref('story-1')
const instanceFilesOpenMock = vi.fn(async () => undefined)
const instanceFilesCloseMock = vi.fn()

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
    selectedStoryId: selectedStoryIdRef,
    currentServiceRunning: currentServiceRunningRef,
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

vi.mock('../composables/useInstanceFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../composables/useInstanceFiles')>()),
  useInstanceFiles: () => ({
    treeNodes: ref([]),
    rootCache: ref([]),
    isOpen: ref(false),
    loading: ref(false),
    error: ref(''),
    expandedPaths: ref([]),
    selectedFile: ref(null),
    previewLoading: ref(false),
    previewType: ref('empty'),
    previewText: ref(''),
    previewBlobUrl: ref(''),
    previewError: ref(''),
    previewMimeType: ref(''),
    maxPreviewSize: 2 * 1024 * 1024,
    formatSize: (bytes: number) => `${bytes} B`,
    currentStoryId: selectedStoryIdRef,
    open: instanceFilesOpenMock,
    close: instanceFilesCloseMock,
    loadChildren: vi.fn(),
    selectNode: vi.fn(),
    markNodeExpanded: vi.fn(),
    markNodeCollapsed: vi.fn(),
    refresh: vi.fn(),
    downloadSelected: vi.fn(),
    searchQuery: ref(''),
    searchResults: ref([]),
    searchLoading: ref(false),
    searchError: ref(''),
    searchActive: ref(false),
    searchFiles: vi.fn(),
    clearSearch: vi.fn(),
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
    activeInstanceSessionId: activeInstanceSessionIdRef,
    isPreviewingSession: isPreviewingSessionRef,
    instanceBusy: instanceBusyRef,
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
    writerOccupiedByExternal: writerOccupiedByExternalRef,
    writerOccupiedByCron: writerOccupiedByCronRef,
    availableCommands: availableCommandsRef,
    sessionExecutionMarks: computed(() => ({})),
    turnExecution: turnExecutionRef,
    actionError: actionErrorRef,
    settingBusy: ref(false),
    loadStorySessions: vi.fn(),
    loadStorySessionsOnly: vi.fn(),
    refreshLiveSession: refreshLiveSessionMock,
    clearStorySessions: vi.fn(),
    focusStoryWorkspace: vi.fn(),
    createNewSession: vi.fn(),
    openSession: openSessionMock,
    activateSession: activateSessionMock,
    settingsUnavailable: ref(false),
    sendPrompt: sendPromptMock,
    cancelTurn: vi.fn(),
    retryCancelTurn: vi.fn(),
    recheckRemoteStatus: vi.fn(),
    activeCancelObservation: ref(undefined),
    sendLightReply: sendLightReplyMock,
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
    activeDraft: activeDraftRef,
    setDraft: vi.fn((_sessionId: string | null, value: string) => {
      activeDraftRef.value = value
    }),
    sessionSendingBlocked: sessionSendingBlockedRef,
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
    activateSessionMock.mockClear()
    activeInstanceSessionIdRef.value = 'session-1'
    isPreviewingSessionRef.value = false
    instanceBusyRef.value = null
    sessionSendingBlockedRef.value = false
    availableCommandsRef.value = []
    instanceGroupsRef.value = []
    sessionsByStoryRef.value = {}
    sendPromptMock.mockClear()
    sendLightReplyMock.mockClear()
    writerOccupiedByExternalRef.value = false
    writerOccupiedByCronRef.value = false
    actionErrorRef.value = ''
    activeDraftRef.value = ''
    isStreamingRef.value = false
    turnExecutionRef.value = { active: false, phaseLabel: null, tone: null }
    submittingStateRef.value = {}
    conversationRef.value = createEmptyConversationState()
    currentServiceRunningRef.value = true
    selectedStoryIdRef.value = 'story-1'
    instanceFilesOpenMock.mockClear()
    instanceFilesCloseMock.mockClear()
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

  it('根据写入归属路由发送与提示：仅外部占用走轻量投递，自身占用走托管发送，定时巡检占用禁发并提示', async () => {
    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    const findSendButton = () =>
      wrapper.findAll('button').find((btn) => btn.text().trim() === '发送')!

    // 1) writerOwner !== external（如 self / none）：不显示外部占用横幅，发送走 sendPrompt
    expect(wrapper.text()).not.toContain('轻量投递')
    const textarea = wrapper.find('textarea')
    await textarea.setValue('正常托管提问')
    await findSendButton().trigger('click')
    expect(sendPromptMock).toHaveBeenCalledWith('正常托管提问', '/tmp/ws')
    expect(sendLightReplyMock).not.toHaveBeenCalled()

    // 2) writerOccupiedByExternal = true：显示外部占用横幅，发送走 sendLightReply
    sendPromptMock.mockClear()
    writerOccupiedByExternalRef.value = true
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('轻量投递')
    await textarea.setValue('外部追加消息')
    await findSendButton().trigger('click')
    expect(sendLightReplyMock).toHaveBeenCalledWith('story-1', 'session-1', '外部追加消息')
    expect(sendPromptMock).not.toHaveBeenCalled()

    // 3) writerOccupiedByCron = true：显示定时巡检占用提示，发送按钮禁用且不调用 sendPrompt/sendLightReply
    sendLightReplyMock.mockClear()
    writerOccupiedByExternalRef.value = false
    writerOccupiedByCronRef.value = true
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('定时巡检')
    await textarea.setValue('巡检期间尝试发送')
    const sendBtn = findSendButton()
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true)
    await sendBtn.trigger('click')
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(sendLightReplyMock).not.toHaveBeenCalled()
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

  it('发送遭遇 409 忙态冲突时展示错误横幅并保留草稿', async () => {
    sendPromptMock.mockImplementationOnce(async () => {
      actionErrorRef.value = '定时巡检任务（task-daily）正在占用当前实例，请等待其结束后再试'
      return false
    })
    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    try {
      const textarea = wrapper.find('textarea')
      await textarea.setValue('待发送草稿')
      const sendBtn = wrapper.findAll('button').find((btn) => btn.text().trim() === '发送')!
      await sendBtn.trigger('click')
      await wrapper.vm.$nextTick()

      const alert = wrapper.find('[role="alert"]')
      expect(alert.exists()).toBe(true)
      expect(alert.text()).toContain('定时巡检任务（task-daily）正在占用当前实例')
      expect(activeDraftRef.value).toBe('待发送草稿')
    } finally {
      await wrapper.vm.$nextTick()
      wrapper.unmount()
    }
  })

  it('区分唯一激活会话与只读预览态：展示「激活此会话」入口、保持设置栏与斜杠菜单非空可用，在途忙态阻止冲突发送与改设置', async () => {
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
        { id: 'session-1', name: '预览会话 1', createdAt: 1, updatedAt: 1 },
        { id: 'session-2', name: '激活会话 2', createdAt: 2, updatedAt: 2 },
      ],
    }
    activeInstanceSessionIdRef.value = 'session-2'
    isPreviewingSessionRef.value = true
    conversationRef.value.settings = {
      availableModels: [{ modelId: 'model-a', name: 'Model A' }],
      currentModelId: 'model-a',
      availableModes: [{ id: 'default', name: '默认' }],
      currentModeId: 'default',
      configOptions: [],
    }
    availableCommandsRef.value = [{ name: 'plan', description: '规划方案' }]

    const wrapper = mount(InstancesView, { global: { plugins: [ElementPlus] } })
    try {
      await wrapper.vm.$nextTick()

      // 侧边栏明确标识 session-2 为当前实例唯一激活会话，session-1 不标
      const sessionItems = wrapper.findAll('.ac-session-item')
      expect(sessionItems).toHaveLength(2)
      expect(sessionItems[0]!.find('.ac-session-active-badge').exists()).toBe(false)
      expect(sessionItems[1]!.find('.ac-session-active-badge').text()).toBe('激活会话')

      // 预览态标签 + 横幅 + 显式「激活此会话」按钮
      expect(wrapper.find('.ac-preview-tag').text()).toBe('只读预览')
      const previewBanner = wrapper.find('.ac-preview-banner')
      expect(previewBanner.exists()).toBe(true)
      expect(previewBanner.text()).toContain('只读回放预览')
      const activateBtn = previewBanner.find('.ac-activate-session-btn')
      expect(activateBtn.exists()).toBe(true)
      await activateBtn.trigger('click')
      expect(activateSessionMock).toHaveBeenCalledWith('story-1', 'session-1')

      // 顶部设置栏与 `/` 斜杠命令菜单在只读预览下非空可用
      expect(wrapper.find('[aria-label="模型"]').exists()).toBe(true)
      expect(wrapper.find('[aria-label="权限模式"]').exists()).toBe(true)
      const textarea = wrapper.find('textarea')
      await textarea.setValue('/p')
      await textarea.trigger('input')
      await wrapper.vm.$nextTick()
      expect(wrapper.text()).toContain('/plan')

      // 在途期间（如另一会话正在运行）：阻止冲突发送、激活与改设置
      sessionSendingBlockedRef.value = true
      instanceBusyRef.value = { kind: 'turn', storyId: 'story-1', sessionId: 'session-2' }
      await wrapper.vm.$nextTick()
      expect(wrapper.text()).toContain('不可发送')
      const sendBtn = wrapper.findAll('button').find((btn) => btn.text().trim() === '发送')!
      expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true)
      expect((activateBtn.element as HTMLButtonElement).disabled).toBe(true)

      // cron 占用且 sessionId 为空字符串（创建/重建专属会话前）：同样展示定时巡检占用提示并禁用发送
      sessionSendingBlockedRef.value = false
      instanceBusyRef.value = {
        kind: 'cron',
        storyId: 'story-1',
        sessionId: '',
        taskId: 'cron-task-9',
      }
      await wrapper.vm.$nextTick()
      expect(wrapper.text()).toContain('定时巡检任务')
      expect(wrapper.text()).toContain('cron-task-9')
      expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true)

      // BUG-02：后台轮次完结清理 instanceBusy 后，停留在当前预览视图自动解除横幅与激活/设置禁用态
      instanceBusyRef.value = null
      await wrapper.vm.$nextTick()
      expect(wrapper.text()).not.toContain('正在执行轮次')
      expect(wrapper.text()).not.toContain('定时巡检任务')
      expect((activateBtn.element as HTMLButtonElement).disabled).toBe(false)
    } finally {
      await wrapper.vm.$nextTick()
      wrapper.unmount()
    }
  }, 15_000)

  it('「实例文件树」按钮（文案为「文件目录」）仅在运行态展示，点击打开抽屉并在关闭时调用 close', async () => {
    const wrapper = mount(InstancesView, {
      global: { plugins: [ElementPlus] },
      attachTo: document.body,
    })
    try {
      const findFilesButton = () =>
        wrapper.findAll('.ac-head-actions button').find((btn) => btn.text().trim() === '文件目录')

      // 运行态显示入口，点击后抽屉出现并调用 open 加载根层
      expect(findFilesButton()).toBeTruthy()
      await findFilesButton()!.trigger('click')
      await wrapper.vm.$nextTick()
      expect(instanceFilesOpenMock).toHaveBeenCalled()
      expect(document.querySelector('.instance-files-drawer')).toBeTruthy()
      expect(document.querySelector('.ifd-cwd')?.textContent).toContain('/tmp/ws')

      // 服务离线时隐藏入口并收起抽屉，同时调用 close 清空树与预览
      currentServiceRunningRef.value = false
      await wrapper.vm.$nextTick()
      expect(findFilesButton()).toBeUndefined()
      expect(instanceFilesCloseMock).toHaveBeenCalled()
    } finally {
      await wrapper.vm.$nextTick()
      wrapper.unmount()
    }
  })
})
