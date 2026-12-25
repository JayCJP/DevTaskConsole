<script setup lang="ts">
/**
 * 实例管理页（对话式工作台）。
 * 左栏：工作区 → Story 服务 → CodeBuddy 原生会话（Sessions API）；
 * 右栏：基于 ACP（Agent Client Protocol）的实时流式对话，支持新建/恢复会话、打断、
 * 切换模型/权限模式/Thinking、工具调用时间线、计划与权限审批。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { createInstanceRouteSync } from '../utils/instance-route'
import type { UploadFile } from 'element-plus'
import {
  Check,
  CopyDocument,
  Delete,
  EditPen,
  FolderOpened,
  MoreFilled,
  Plus,
  Promotion,
  Refresh,
  Star,
  StarFilled,
} from '@element-plus/icons-vue'
import {
  consoleSessionKey,
  type AgentAskAnswers,
  type CodeBuddySession,
  type Requirement,
} from '@devtask/shared'
import { apiRequest } from '../api/client'
import { useConsoleContext } from '../composables/useConsoleContext'
import { useStoryAgentSession } from '../composables/useStoryAgentSession'
import { useStoryUpload } from '../composables/useStoryUpload'
import { extractPastedFiles } from '../utils/paste-files'
import {
  isAskUserQuestionInterruption,
  isBooleanConfigValue,
  mapAcpToolCallsToThoughtItems,
  resolveAcpInterruptionQuestions,
  resolveLocalCancelBanner,
  type AcpAvailableCommand,
  type AcpChatMessage,
  type AcpInterruptionItem,
  type AcpThinkingStatus,
} from '../utils/acp-events'
import {
  formatElapsed,
  formatUsagePercent,
  isActiveAgentPhase,
  resolveAgentPhaseLabel,
  type AcpAgentPhaseLabel,
} from '../utils/acp-stream'
import { formatSessionTime, summarizeSessionCost } from '../utils/session-display'
import { isCronOwnerSessionId } from '../utils/cron-owner'
import { renderMarkdown } from '../utils/markdown'
import { buildChatBubbleItems, type ChatBubbleItem } from '../utils/chat-view-model'
import {
  applySlashCommandCompletion,
  filterAvailableCommands,
  resolveSlashCommandContext,
  type SlashCommandContext,
} from '../utils/slash-command'
import {
  applyFileMentionCompletion,
  resolveFileMentionContext,
  type FileMentionContext,
  type FileSearchHit,
} from '../utils/file-mention'
import ChatBubbleList from '../components/chat/ChatBubbleList.vue'
import SlashCommandMenu from '../components/chat/SlashCommandMenu.vue'
import FileMentionMenu from '../components/chat/FileMentionMenu.vue'
import SessionThoughtChain, {
  type AcpThoughtDotColors,
} from '../components/chat/SessionThoughtChain.vue'
import AgentAskQuestionPanel from '../components/AgentAskQuestionPanel.vue'
import InstanceStoryCard from '../components/InstanceStoryCard.vue'
import InstanceFilesDrawer from '../components/InstanceFilesDrawer.vue'

const ctx = useConsoleContext()
const {
  loadInstances,
  emptyWorkspaceGuides,
  storyServiceError,
  currentStory,
  currentServiceLabel,
  currentPortLabel,
  serviceErrorOf,
  activeServiceEvents,
  hasServiceFailure,
  dismissServiceEvent,
  jobStateFilter,
  instanceGroups,
  selectEmptyWorkspace,
  storyServices,
  snapshotLoaded,
  currentServiceDot,
  currentServiceClass,
  currentServiceUrl,
  currentService,
  startingStoryService,
  startStoryService,
  stopStoryService,
  removeStoryService,
  selectedStoryId,
  currentServiceRunning,
  selectedEmptyGroupKey,
  storyTargetWorkspace,
  storyDraft,
  storyTapdBinding,
  storyCreateError,
  cancelStoryCreate,
  storyCreating,
  submitStoryCreate,
  promptTemplateOf,
  crons,
} = ctx

/** 工作区名称/Story 标题的搜索关键词（本地视图状态，不污染共享筛选） */
const instanceKeyword = ref('')
/**
 * 可见分组：在共享状态已按服务状态筛选的基础上，再按名称/路径/项目/Story 标题过滤。
 * 运行中分组已由 buildInstanceGroups 排在最前，这里只做投影不改变顺序。
 * @returns 关键词命中的实例分组
 */
const visibleInstanceGroups = computed(() => {
  const keyword = instanceKeyword.value.trim().toLocaleLowerCase()
  if (!keyword) return instanceGroups.value
  return instanceGroups.value.filter((group) => {
    const haystack = [
      group.name,
      group.path,
      group.project?.name ?? '',
      group.project?.branch ?? '',
      ...group.stories.map((story) => `${story.title} ${story.storyId}`),
    ]
      .join(' ')
      .toLocaleLowerCase()
    return haystack.includes(keyword)
  })
})

const route = useRoute()
const router = useRouter()
const agent = useStoryAgentSession()
/** 附件上传：复用 Story 上传封装，统一点击选择与粘贴两条入口 */
const { uploading: attachmentUploading, uploadImage } = useStoryUpload()

/**
 * 路由查询参数 ↔ 当前选中 Story / 会话双向同步协调器。
 * - 状态 → URL 由下方 `[activeStoryId, activeSessionId]` 监听统一同步，不在异步 `openSession` 结束后延迟回写；
 * - 路由变化时通过 `openFromQuery` 恢复深链或浏览器前进/后退，并跳过过期编程式导航造成的中间态回跳。
 */
const routeSync = createInstanceRouteSync({
  getQuery: () => route.query,
  getActiveSelection: () => ({
    storyId: agent.activeStoryId.value ?? '',
    sessionId: agent.activeSessionId.value ?? '',
  }),
  replaceQuery: (nextQuery) => router.replace({ path: route.path, query: nextQuery }),
  openSession: (storyId, sessionId) => openSession(storyId, sessionId),
  selectStory: (storyId) => selectStory(storyId),
  schedulePostFlush: (fn) => {
    void nextTick(fn)
  },
})

function openFromQuery(): Promise<void> {
  return routeSync.openFromQuery()
}

watch(
  () => [agent.activeStoryId.value ?? '', agent.activeSessionId.value ?? ''] as const,
  ([storyId, sessionId]) => {
    if (!storyId) return
    routeSync.syncSelection(storyId, sessionId)
  },
)

watch(
  () => [route.query.storyId, route.query.sessionId],
  () => {
    void openFromQuery()
  },
)

/** 输入框草稿：存放在 composable 中按会话隔离（切换会话不丢草稿，历史刷新/用量/重连不清空） */
const composerText = computed<string>({
  get: () => agent.activeDraft.value,
  set: (value: string) => {
    agent.setDraft(agent.activeSessionId.value, value)
  },
})
/** `el-input` 组件实例（用于读取内部 textarea 的光标位置与聚焦） */
const composerInputRef = ref<{ textarea?: HTMLTextAreaElement } | null>(null)
/** 斜杠命令弹层组件实例（键盘事件转发） */
const slashMenuRef = ref<InstanceType<typeof SlashCommandMenu> | null>(null)
/** 当前光标处的 `/token` 上下文，null 表示不在命令输入中 */
const slashContext = ref<SlashCommandContext | null>(null)
/** 斜杠命令弹层是否打开 */
const slashMenuOpen = ref(false)
/** `@` 文件引用弹层组件实例（键盘事件转发） */
const fileMenuRef = ref<InstanceType<typeof FileMentionMenu> | null>(null)
/** 当前光标处的 `@token` 上下文，null 表示不在文件引用输入中 */
const fileMentionContext = ref<FileMentionContext | null>(null)
/** `@` 文件引用弹层是否打开 */
const fileMenuOpen = ref(false)
/** 文件搜索候选列表 */
const fileHits = ref<FileSearchHit[]>([])
/** 文件搜索进行中 */
const fileSearching = ref(false)
/** 文件搜索防抖计时器 */
let fileSearchTimer: ReturnType<typeof setTimeout> | undefined
/** 文件搜索请求序号：忽略过期响应，避免快速输入时旧结果覆盖新结果 */
let fileSearchSeq = 0
/** 正在重命名的会话 */
const renamingSessionId = ref<string | null>(null)
const renameDraft = ref('')
/** 待确认删除的会话 */
const confirmingDeleteId = ref<string | null>(null)
const copiedKey = ref('')
const bubbleListRef = ref<{ scrollToBottom: (smooth?: boolean) => void } | null>(null)

/**
 * 记录对话区当前滚动位置（是否在底部），按当前会话归属供 composable 判断后台新内容提示。
 * 不抢焦点、不改变滚动位置；会话切换时由 watcher 复位为底部。
 * @param state 滚动状态
 */
function onBubbleScrollState(state: { atBottom: boolean }): void {
  const storyId = agent.activeStoryId.value
  const sessionId = agent.activeSessionId.value
  if (!storyId || !sessionId) return
  agent.setScrollState(storyId, sessionId, state)
}

onMounted(() => {
  void loadInstances()
  void openFromQuery()
  // 页面级 SSE 持续接收所有会话的后台进度（会话列表执行标记、切换后可见最新内容）
  agent.startConsoleEventStream()
})

/** 正在运行的 Story ID 列表 */
const runningStoryIds = computed(() =>
  Object.values(storyServices.value)
    .filter((service) => service?.status === 'running')
    .map((service) => service!.storyId),
)

/** 离开运行态时清理连接与缓存；会话列表改为点击选中实例时按需加载 */
watch(
  runningStoryIds,
  (next, prev) => {
    const prevSet = new Set(prev ?? [])
    const nextSet = new Set(next)
    for (const id of prevSet) {
      if (!nextSet.has(id)) agent.clearStorySessions(id)
    }
  },
  { immediate: true },
)

/**
 * 读取指定需求的实例工作目录（cwd）。
 * @param storyId 需求 ID
 * @returns 工作目录；实例未启动时为空串
 */
function cwdOf(storyId: string): string {
  return storyServices.value[storyId]?.cwd ?? ''
}

/**
 * 读取指定需求已加载的会话列表。
 * @param storyId 需求 ID
 * @returns 会话列表；未加载时为空数组
 */
function sessionsOf(storyId: string): CodeBuddySession[] {
  return agent.sessionsByStory.value[storyId] ?? []
}

/** 选中 Story（进入草稿新对话态），并在首次选中时按需加载该实例的会话列表。
 *  仅当服务处于运行中时才加载会话，已停止/未启动实例不请求 sessions。 */
async function selectStory(storyId: string): Promise<void> {
  ctx.focusStory(storyId)
  agent.focusStoryWorkspace(storyId, cwdOf(storyId))
  confirmingDeleteId.value = null
  if (storyServices.value[storyId]?.status === 'running') {
    await agent.loadStorySessionsOnly(storyId)
  }
}

async function openSession(storyId: string, sessionId: string): Promise<void> {
  ctx.focusStory(storyId)
  confirmingDeleteId.value = null
  if (!agent.sessionsByStory.value[storyId] && storyServices.value[storyId]?.status !== 'stopped') {
    void agent.loadStorySessionsOnly(storyId)
  }
  await agent.openSession(storyId, sessionId, cwdOf(storyId))
  if (agent.activeStoryId.value !== storyId || agent.activeSessionId.value !== sessionId) return
  await scrollToBottom()
}

async function newSession(storyId: string): Promise<void> {
  ctx.focusStory(storyId)
  await agent.createNewSession(storyId, cwdOf(storyId))
}

/**
 * 找出把某会话作为专属会话的定时任务 ID 列表。
 * @param sessionId 会话 ID
 * @returns 受影响定时任务 ID 数组
 */
function cronTasksOfSession(sessionId: string): string[] {
  return (crons.value ?? [])
    .filter((cron) => (cron.ownerSessionId ?? cron.sessionId) === sessionId)
    .map((cron) => cron.id)
}
/**
 * 判断某会话是否为定时任务专属会话。
 * 专属会话会被重命名为 cron-{taskId}，但会话 ID 仍是 UUID，
 * 因此除 ID 前缀外还要按会话名识别，否则副标题承诺的「定时任务徽标」永不出现。
 * @param sessionId 会话 ID
 * @param sessionName 会话显示名
 * @returns 命中返回 true
 */
function isCronOwner(sessionId: string, sessionName?: string): boolean {
  return (
    isCronOwnerSessionId(sessionId) ||
    Boolean(sessionName?.startsWith('cron-')) ||
    cronTasksOfSession(sessionId).length > 0
  )
}

function isSessionActive(storyId: string, sessionId: string): boolean {
  return agent.activeStoryId.value === storyId && agent.activeSessionId.value === sessionId
}

function isInstanceActiveSession(storyId: string, sessionId: string): boolean {
  return agent.activeStoryId.value === storyId && agent.activeInstanceSessionId?.value === sessionId
}

const activatingSession = ref(false)
async function activatePreviewSession(): Promise<void> {
  const storyId = selectedStoryId.value
  const sessionId = agent.activeSessionId.value
  if (!storyId || !sessionId || !agent.activateSession) return
  activatingSession.value = true
  try {
    await agent.activateSession(storyId, sessionId)
  } finally {
    activatingSession.value = false
  }
}

/** 中栏是否展示对话工作台 */
const showChat = computed(() => Boolean(currentStory.value) && currentServiceRunning.value)

const chatTitle = computed(() => {
  if (agent.conversation.value.sessionTitle) return agent.conversation.value.sessionTitle
  if (agent.activeSessionMeta.value) return agent.activeSessionMeta.value.name
  if (agent.activeSessionId.value) return '新会话'
  return '新对话'
})

const messages = computed(() => agent.conversation.value.messages)

/** 当前会话视图上翻阅读期间累计的新内容条数（用于气泡列表「有新内容」提示） */
const unseenCountForCurrent = computed(() => agent.unseenUpdateCount.value)

/**
 * 当前会话视图是否因实例忙而阻止发送或修改设置（另一会话生成中或定时巡检占用）。
 */
const sendBlockedHint = computed(() => {
  if (!showChat.value) return ''
  if (agent.writerOccupiedByCron?.value)
    return '定时巡检正在占用当前实例执行任务，主会话暂不可发送或修改设置，请稍候再试'
  if (agent.sessionSendingBlocked.value)
    return '其他会话正在生成，当前会话暂不可发送或修改设置（同一时间只允许一个生成轮次）'
  const busy = agent.instanceBusy?.value
  if (busy) {
    if (busy.kind === 'cron') {
      const label = busy.taskId ?? (busy.sessionId ? busy.sessionId.slice(0, 8) : '专属会话')
      return `定时巡检任务（${label}）正在占用当前实例，暂不可发送或修改设置`
    }
    if (busy.sessionId && busy.sessionId !== agent.activeSessionId.value) {
      return `会话 ${busy.sessionId.slice(0, 8)} 正在执行轮次，当前会话暂不可发送或修改设置`
    }
  }
  return ''
})

const settingsDisabled = computed(
  () => agent.settingBusy.value || agent.isStreaming.value || Boolean(sendBlockedHint.value),
)

/**
 * 自有气泡列表的每一项：在通用气泡项基础上附加原始 ACP 对话消息，
 * 供 avatar/header/content 插槽读取思考过程、工具调用、审批等字段。
 */
interface AcpBubbleItem extends ChatBubbleItem {
  /** 当前泡泡对应的 ACP 对话消息 */
  message: AcpChatMessage
}

/** 把 ACP 消息映射为自有气泡列表条目，复用通用视图模型保持两页一致的角色/loading 口径 */
const bubbleItems = computed<AcpBubbleItem[]>(() =>
  buildChatBubbleItems(
    messages.value.map((msg) => ({
      id: msg.id,
      role: msg.role,
      kind: msg.kind,
      content: msg.content,
      status: msg.status,
      hasThought: Boolean(msg.thought),
      toolCallCount: msg.toolCalls.length,
    })),
  ).map((item, idx) => {
    const message = messages.value[idx]!
    const hasInteractiveBlocks =
      message.interruptions.length > 0 || message.plan.length > 0 || Boolean(message.errorMessage)
    return {
      ...item,
      loading: hasInteractiveBlocks ? false : item.loading,
      message,
    }
  }),
)

/**
 * 最近一条助手消息的 id：用于把「流式阶段条」挂到该助手气泡的 header 上，
 * 仅当 id 变化时才重新计算，不随 chunk 重算。
 * @returns 最近助手消息 id，无则空串
 */
const lastAssistantMessageId = computed(() => {
  for (let i = messages.value.length - 1; i >= 0; i -= 1) {
    const msg = messages.value[i]!
    if (msg.role === 'assistant' && msg.kind !== 'compact' && msg.kind !== 'teammate') {
      return msg.id
    }
  }
  return ''
})

/** Agent Team 状态栏：展开详情与否（默认收起，保持对话区紧凑） */
const teamBarExpanded = ref(false)
const teamState = computed(() => agent.conversation.value.teamState)
const showTeamBar = computed(() =>
  Boolean(
    teamState.value && (teamState.value.status !== 'deleted' || teamState.value.members.length > 0),
  ),
)

const TEAM_STATUS_LABELS: Record<string, string> = {
  created: '已创建',
  busy: '协作中',
  idle: '空闲',
  deleted: '已结束',
}

const TEAM_MEMBER_STATUS_LABELS: Record<string, string> = {
  pending: '待启动',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  killed: '已终止',
}

/** 超过阈值长度的 `<teammate-message>` 支持展开/折叠 */
const TEAMMATE_COLLAPSE_CHAR_THRESHOLD = 600
const TEAMMATE_COLLAPSE_LINE_THRESHOLD = 12
const expandedTeammateIds = ref<Record<string, boolean>>({})

function teammateAvatarText(teammateId?: string): string {
  if (!teammateId || teammateId === 'system') return 'TM'
  const clean = teammateId.replace(/^@/, '').trim()
  return clean ? clean.slice(0, 2).toUpperCase() : 'TM'
}

function isLongTeammateContent(content: string): boolean {
  if (!content) return false
  if (content.length > TEAMMATE_COLLAPSE_CHAR_THRESHOLD) return true
  return content.split('\n').length > TEAMMATE_COLLAPSE_LINE_THRESHOLD
}

function isTeammateCollapsed(msg: AcpChatMessage): boolean {
  return isLongTeammateContent(msg.content) && !expandedTeammateIds.value[msg.id]
}

function toggleTeammateExpand(messageId: string): void {
  expandedTeammateIds.value = {
    ...expandedTeammateIds.value,
    [messageId]: !expandedTeammateIds.value[messageId],
  }
}

function isAskInterruption(intr: AcpInterruptionItem, msg: AcpChatMessage): boolean {
  return (
    isAskUserQuestionInterruption(intr) ||
    intr.kind === 'user' ||
    resolveAcpInterruptionQuestions(intr, msg.toolCalls).length > 0
  )
}

function hasSubmittedAnswers(answers: Record<string, string> | undefined): boolean {
  if (!answers) return false
  return Object.entries(answers).some(([key, value]) => !key.startsWith('_') && Boolean(value))
}

function onSubmitAskAnswers(intr: AcpInterruptionItem, answers: AgentAskAnswers): void {
  const decision = intr.kind === 'user' ? undefined : 'allow'
  void agent.resolveInterruption(intr, decision, answers)
}

function onRejectAsk(intr: AcpInterruptionItem, reason?: string): void {
  void agent.resolveInterruption(intr, 'deny', reason)
}

/** ACP 思考链节点圆点颜色（session 页专用组件使用，对齐语义状态令牌） */
const thoughtDotColors: AcpThoughtDotColors = {
  loading: 'var(--brand)',
  success: 'var(--success)',
  error: 'var(--danger)',
}

/** 会话历史加载中的 ACP 思考过程状态 */
const loadingThinkingStatus: AcpThinkingStatus = 'thinking'

/** 流式等待首个 token 时的 ACP 思考过程状态 */
const thinkingPlaceholderStatus: AcpThinkingStatus = 'thinking'

/**
 * 把一条 ACP 消息的流式状态映射为 session 思考链状态。
 * @param msg ACP 对话消息
 * @returns ACP 思考过程状态（streaming 且无正文为 thinking，错误/取消对应 error/cancel，其余为 end）
 */
function thinkingStatusOf(msg: AcpChatMessage): AcpThinkingStatus {
  if (msg.status === 'streaming' && !msg.content) {
    // 服务端 agentPhase 已离开进行中阶段时按「思考结束」展示，避免思考中状态卡住
    const active = isActiveAgentPhase(
      agent.conversation.value.lastPhase?.phase ?? agent.conversation.value.agentPhase,
    )
    return active === false ? 'end' : 'thinking'
  }
  if (msg.status === 'error') return 'error'
  if (msg.status === 'cancelled') return 'cancel'
  return 'end'
}

/**
 * 思考过程触发器文案：流式中且尚未产出正文时为「思考中」，其余为「思考过程」。
 * @param msg ACP 对话消息
 * @returns 触发器标签
 */
function thoughtLabelOf(msg: AcpChatMessage): string {
  if (msg.status === 'streaming' && !msg.content && livePhaseLabel.value) {
    return `${livePhaseLabel.value.label}…`
  }
  return msg.status === 'streaming' && !msg.content ? '思考中' : '思考过程'
}

const costSummary = computed(() => summarizeSessionCost(agent.sessionCost.value))

/**
 * 当前流式回复的 Agent 阶段标签（来自 session_info_update._meta["codebuddy.ai/agentPhase"]）。
 * 仅在助手消息 streaming 时展示；空闲/未知阶段返回 null，不渲染状态条。
 * @returns 阶段标签或 null
 */
const livePhaseLabel = computed<AcpAgentPhaseLabel | null>(() => {
  // 优先使用 Node 跟踪的轮次执行事实（阶段 + 当前工具），避免只有对话状态时误展示过时阶段
  const tracked = agent.turnExecution.value
  if (tracked.active && tracked.phase && tracked.phase !== 'idle') {
    const trackedLabel = resolveAgentPhaseLabel(tracked.phase, tracked.toolName)
    if (trackedLabel) return trackedLabel
  }
  if (!agent.isStreaming.value) return null
  const lastPhase = agent.conversation.value.lastPhase
  const phase = lastPhase?.phase ?? agent.conversation.value.agentPhase
  if (!phase || phase === 'idle') return null
  return resolveAgentPhaseLabel(phase, lastPhase?.toolName)
})

/**
 * 需要展示流式阶段标签的助手消息 id：仅在存在阶段标签时指向最近一条助手消息，
 * 把模板中的多条件判断收敛为单一计算属性。
 * @returns 助手消息 id，无阶段或空会话时为空串
 */
const livePhaseTagMessageId = computed(() =>
  livePhaseLabel.value ? lastAssistantMessageId.value : '',
)

/** 会话列标记表（解包后的映射，供 sessionMarkOf 读取） */
const sessionExecutionMarksByKey = computed(() => agent.sessionExecutionMarks.value)

/**
 * 读取指定会话的后台执行标记（执行中 / 待审批 / 待回答 / 结果待确认）。
 * @param storyId 需求 ID
 * @param sessionId 会话 ID
 * @returns 执行标记；无标记返回 undefined
 */
function sessionMarkOf(storyId: string, sessionId: string) {
  return sessionExecutionMarksByKey.value[consoleSessionKey(storyId, sessionId)]
}

/**
 * 当前轮次「已用时间」：阶段开始时间（优先上游 startedAt）到当前时间，每秒刷新。
 * 长时间无新正文时持续展示计时，避免被误判为卡死或成功。
 */
const nowTick = ref(Date.now())
let elapsedTimer: ReturnType<typeof setInterval> | null = null
const elapsedLabel = computed<string | null>(() => {
  const tracked = agent.turnExecution.value
  if (!tracked.active) return null
  // 读取 nowTick，使已用时间随计时器每秒响应式刷新
  const current = nowTick.value
  return formatElapsed(tracked.phaseStartedAt ?? tracked.lastEventAt, current)
})

/**
 * 页面级 SSE 连接横幅（浏览器 ↔ 控制台）：恢复中 / 重新同步 / 缺口提示。
 * 只描述事件订阅连接，不推断上游轮次是否停止；重连由前端自动完成，无需手动刷新。
 */
const connectionBanner = computed(() => {
  const state = agent.consoleConnection.value
  if (state === 'reconnecting') {
    return {
      kind: 'reconnecting',
      tone: 'warn' as const,
      text: '正在恢复连接：事件订阅已断开，正在自动重连并补齐遗漏事件…',
    }
  }
  if (state === 'resyncing') {
    return {
      kind: 'resyncing',
      tone: 'warn' as const,
      text: '正在恢复连接：正在拉取权威历史并合并已知内容…',
    }
  }
  if (state === 'degraded' || agent.consoleConnectionNotice.value) {
    return {
      kind: 'gap',
      tone: 'err' as const,
      text: `事件缺口：${agent.consoleConnectionNotice.value || '未能补齐遗漏事件，当前显示可能不完整'}`,
    }
  }
  return null
})

/** 等待交互 / 结果待确认的横幅文案（来自轮次执行状态，不是网络连接状态） */
const executionBanner = computed(() => {
  const tracked = agent.turnExecution.value
  if (tracked.state === 'waiting_permission') {
    return { kind: 'waiting', tone: 'warn', text: '等待权限确认：请在对话中处理待审批的工具调用' }
  }
  if (tracked.state === 'waiting_answer') {
    return { kind: 'waiting', tone: 'warn', text: '等待你的回答：Agent 正在等待问题答复' }
  }
  if (tracked.state === 'unconfirmed') {
    const phase = tracked.phaseLabel
    const elapsed = formatElapsed(
      tracked.phaseStartedAt ?? tracked.lastEventAt,
      tracked.finishedAt ?? nowTick.value,
    )
    return {
      kind: 'unconfirmed',
      tone: 'err',
      text: `结果待确认：连接中断时未收到明确终态，最后已知阶段 ${phase ?? '未知'}${elapsed ? `（已持续 ${elapsed}）` : ''}，不会自动重发`,
    }
  }
  if (tracked.state === 'refusal') {
    return { kind: 'refusal', tone: 'err', text: '模型拒绝执行该请求' }
  }
  if (tracked.state === 'error') {
    return {
      kind: 'error',
      tone: 'err',
      text: tracked.errorMessage || '执行失败：未收到成功结果',
    }
  }
  if (tracked.state === 'locally_cancelled') {
    return localCancelBanner.value
  }
  return null
})

/**
 * 本地中断后的取消观察横幅（与远端事实分离，不谎报远端已停止）：
 * - 已请求取消：显示「已中断 · 等待远端确认」；
 * - 取消失败 / 远端未确认：显示「本地已中断，远端停止未确认」并保留重新核对入口；
 * - 远端已确认终态（取消 / 完成 / 失败）：收敛为与事实一致的文案，不再停留在等待确认。
 */
const localCancelBanner = computed(() => resolveLocalCancelBanner(agent.conversation.value))

/**
 * 重新打开当前会话（设置未加载时的可见恢复入口）：不改变当前选择，仅重新走打开流程拉取设置。
 */
function retryOpenActiveSession(): void {
  const storyId = agent.activeStoryId.value
  const sessionId = agent.activeSessionId.value
  if (!storyId || !sessionId) return
  void openSession(storyId, sessionId)
}

/**
 * 执行状态横幅的色调样式类：err 为红色警示，warn 为黄色提醒，info（已收敛的事实提示）为中性默认样式。
 */
const executionBannerToneClass = computed(() => {
  const tone = executionBanner.value?.tone
  if (tone === 'err') return 'is-err'
  if (tone === 'warn') return 'is-warn'
  return 'is-info'
})

/**
 * 重新核对当前轮次的远端状态（只读状态接口，不重复发送取消、不改写本地中断标记）。
 */
function recheckRemoteStop(): void {
  void agent.recheckRemoteStatus()
}

/**
 * 重试取消：仅在本地已中断、远端停止未确认时可用；用同一 turnId 再次提交取消（服务端按轮次幂等）。
 */
function retryRemoteStop(): void {
  void agent.retryCancelTurn()
}

/**
 * 本地中断横幅是否展示「重试取消」入口：当前视图会话的取消观察为未确认（unconfirmed）
 * 且本地仍为中断态（未收到明确终态）。已确认请求（requested）不展示，重复点击不重发。
 * 依赖响应式 `activeCancelObservation`：其他窗口重试成功或远端终态到达后按钮自动收起。
 */
const canRetryCancel = computed(
  () =>
    agent.conversation.value.executionState === 'locally_cancelled' &&
    agent.conversation.value.cancelStatus === 'unconfirmed' &&
    agent.activeCancelObservation.value?.status === 'unconfirmed',
)

/**
 * 上下文用量文案（来自 usage_update 事件的 used/size），展示在流式阶段标签旁。
 * @returns 形如「上下文 8%」的文案，无用量数据时为 null
 */
const usageLabel = computed(() => {
  const usage = agent.conversation.value.usage
  if (!usage) return null
  return formatUsagePercent(usage)
})

/**
 * 流式占位文案：优先使用服务端实时 agentPhase（等待模型响应 / 正在执行工具 / 等待权限确认…），
 * 无阶段信息时退回「CodeBuddy 正在思考…」，避免长时间只显示静态思考文案。
 * @returns 占位标签
 */
const placeholderLabel = computed(() => {
  if (livePhaseLabel.value) {
    return elapsedLabel.value
      ? `${livePhaseLabel.value.label} · ${elapsedLabel.value}`
      : `${livePhaseLabel.value.label}…`
  }
  return 'CodeBuddy 正在思考…'
})

/** 长消息生成中底部状态条文案：优先展示实时阶段标签，无明确阶段时兜底「正在等待响应」 */
const liveFooterLabel = computed(() => livePhaseLabel.value?.label ?? '正在等待响应')
/** 长消息生成中底部状态条色调（与阶段圆点一致） */
const liveFooterTone = computed(() => livePhaseLabel.value?.tone ?? 'brand')
/** 手动触发会话状态与回放同步的防重入标记 */
const syncingActiveSession = ref(false)

/**
 * 立即从服务端拉取 `/status` 与 `/replay` 校准当前会话状态与消息。
 */
async function onSyncActiveSession(): Promise<void> {
  if (syncingActiveSession.value) return
  syncingActiveSession.value = true
  try {
    await agent.syncActiveSession?.()
  } finally {
    syncingActiveSession.value = false
  }
}

const settings = computed(() => agent.conversation.value.settings)
/** 深度思考配置项的 id（CodeBuddy ACP 实际下发为 thought_level，兼容旧版 thinking） */
const THINKING_CONFIG_IDS = new Set(['thought_level', 'thinking'])
const thinkingOption = computed(() =>
  settings.value.configOptions.find((opt) => THINKING_CONFIG_IDS.has(opt.id)),
)
/** 其余配置项：排除已单独渲染的 Deep Thinking，以及已有专用下拉的 mode/model（避免出现两套不同步的下拉） */
const otherConfigOptions = computed(() =>
  settings.value.configOptions.filter((opt) => {
    if (THINKING_CONFIG_IDS.has(opt.id)) return false
    if (opt.category === 'mode' && settings.value.availableModes.length) return false
    if (opt.category === 'model' && settings.value.availableModels.length) return false
    return true
  }),
)
/** 深度思考项是否为布尔开关（布尔项用 el-switch 渲染，不依赖子选项） */
const thinkingIsBoolean = computed(() => isBooleanConfigValue(thinkingOption.value?.currentValue))
/**
 * 布尔配置开关当前值：布尔项直接取 currentValue，非布尔项不显示开关。
 * @param option 配置项
 * @returns 开关值（仅布尔 true）
 */
function booleanValueOf(option: { currentValue: unknown }): boolean {
  return option.currentValue === true
}
/**
 * 配置项下拉当前值：字符串/数值原样保留类型作为选中值（不强制转字符串）。
 * @param option 配置项
 * @returns 当前值
 */
function configSelectValue(option: { currentValue: unknown }): string | number {
  if (typeof option.currentValue === 'number') return option.currentValue
  return typeof option.currentValue === 'string' ? option.currentValue : ''
}

const canSend = computed(
  () =>
    showChat.value &&
    composerText.value.trim().length > 0 &&
    !agent.sending.value &&
    !agent.creatingSession?.value &&
    !sendBlockedHint.value &&
    !agent.historyLoading.value,
)

async function scrollToBottom(): Promise<void> {
  await nextTick()
  bubbleListRef.value?.scrollToBottom(false)
}

async function send(): Promise<void> {
  if (!canSend.value) return
  if (agent.writerOccupiedByCron?.value) return
  const originalSessionId = agent.activeSessionId.value
  const text = composerText.value
  const storyId = selectedStoryId.value
  if (!storyId) return
  if (agent.activeStoryId.value !== storyId) agent.focusStoryWorkspace(storyId, cwdOf(storyId))
  closeSlashMenu()
  composerText.value = ''
  void scrollToBottom()
  // 外部客户端占用写锁时走轻量投递，避免抢占 writer
  if (agent.writerOccupiedByExternal.value && agent.activeSessionId.value) {
    const ok = await agent.sendLightReply(storyId, agent.activeSessionId.value, text)
    if (!ok) composerText.value = text
    return
  }
  const ok = await agent.sendPrompt(text, cwdOf(storyId))
  if (!ok) {
    // 发送失败：草稿归还所属会话（未建会话时归还当前草稿态）
    if (originalSessionId) agent.setDraft(originalSessionId, text)
    else composerText.value = text
  }
}

/** 取得 `el-input` 内部的原生 textarea（Element Plus textarea 模式下通过 textarea 属性暴露） */
function composerTextarea(): HTMLTextAreaElement | null {
  return composerInputRef.value?.textarea ?? null
}

/** 读取输入框当前选区，优先原生 textarea，兜底用文本末尾（避免无 DOM 环境报错） */
function readComposerSelection(): { text: string; cursor: number } {
  const el = composerTextarea()
  const text = composerText.value
  const cursor = el ? (el.selectionStart ?? text.length) : text.length
  return { text, cursor }
}

/** 根据当前文本与光标重新解析 `/` 命令上下文，并同步弹层开关 */
function syncSlashContext(): void {
  if (!showChat.value) {
    closeSlashMenu()
    return
  }
  const { text, cursor } = readComposerSelection()
  const context = resolveSlashCommandContext(text, cursor)
  slashContext.value = context
  slashMenuOpen.value = context !== null
}

/** 关闭斜杠命令弹层并清空上下文 */
function closeSlashMenu(): void {
  slashMenuOpen.value = false
  slashContext.value = null
}

/** 过滤后的候选命令（随输入文本与命令清单响应式变化） */
const slashMatches = computed(() => {
  const context = slashContext.value
  if (!context) return []
  return filterAvailableCommands(agent.availableCommands.value, context.query)
})

/** 点击命令后补全到输入框并关闭弹层 */
function onSelectSlashCommand(command: AcpAvailableCommand): void {
  const context = slashContext.value
  if (!context) return
  const { text } = readComposerSelection()
  const next = applySlashCommandCompletion(text, context, command)
  composerText.value = next.text
  closeSlashMenu()
  void nextTick(() => {
    const el = composerTextarea()
    if (!el) return
    el.focus()
    el.setSelectionRange(next.cursor, next.cursor)
  })
}

/** 关闭 `@` 文件引用弹层，清空上下文与候选并取消在途搜索 */
function closeFileMenu(): void {
  fileMenuOpen.value = false
  fileMentionContext.value = null
  fileHits.value = []
  fileSearching.value = false
  fileSearchSeq += 1
  if (fileSearchTimer) {
    clearTimeout(fileSearchTimer)
    fileSearchTimer = undefined
  }
}

/**
 * 调用服务端 fs-search 代理搜索文件。
 * 用序号忽略过期响应，避免快速输入时旧结果覆盖新结果；无故事 ID 时不发请求。
 * @param storyId 实例故事 ID
 * @param query 文件名/路径查询词
 * @param seq 本次请求序号
 */
async function runFileSearch(storyId: string, query: string, seq: number): Promise<void> {
  if (!storyId) return
  fileSearching.value = true
  try {
    const result = await apiRequest<{ files: FileSearchHit[] }>(
      `/api/v1/stories/${encodeURIComponent(storyId)}/fs-search?query=${encodeURIComponent(query)}&limit=20`,
    )
    if (seq !== fileSearchSeq) return
    fileHits.value = result.files ?? []
  } catch {
    if (seq !== fileSearchSeq) return
    fileHits.value = []
  } finally {
    if (seq === fileSearchSeq) fileSearching.value = false
  }
}

/** 根据当前文本与光标重新解析 `@` 文件引用上下文，并触发防抖搜索 */
function syncFileMentionContext(): void {
  const { text, cursor } = readComposerSelection()
  const context = resolveFileMentionContext(text, cursor)
  if (!context) {
    closeFileMenu()
    return
  }
  fileMentionContext.value = context
  fileMenuOpen.value = true
  fileSearchSeq += 1
  const seq = fileSearchSeq
  if (fileSearchTimer) clearTimeout(fileSearchTimer)
  // 空查询只展开提示，不请求；有查询时防抖 180ms 再搜索，减轻服务端压力
  if (!context.query.trim()) {
    fileHits.value = []
    fileSearching.value = false
    return
  }
  fileSearchTimer = setTimeout(() => {
    void runFileSearch(selectedStoryId.value ?? '', context.query.trim(), seq)
  }, 180)
}

/** 根据输入内容决定展开斜杠命令还是 `@` 文件引用，两者互斥 */
function syncComposerMenus(): void {
  if (!showChat.value) {
    closeSlashMenu()
    closeFileMenu()
    return
  }
  const { text, cursor } = readComposerSelection()
  const fileContext = resolveFileMentionContext(text, cursor)
  if (fileContext) {
    closeSlashMenu()
    syncFileMentionContext()
    return
  }
  closeFileMenu()
  syncSlashContext()
}

/** 选中文件后把纯路径补全到输入框 */
function onSelectFile(file: FileSearchHit): void {
  const context = fileMentionContext.value
  if (!context) return
  const { text } = readComposerSelection()
  const next = applyFileMentionCompletion(text, context, file.displayPath)
  composerText.value = next.text
  closeFileMenu()
  void nextTick(() => {
    const el = composerTextarea()
    if (!el) return
    el.focus()
    el.setSelectionRange(next.cursor, next.cursor)
  })
}

/** 输入框文本变化（含键盘输入、粘贴、删除）：重新解析并同步弹层 */
function onComposerInput(): void {
  syncComposerMenus()
}

/** 光标位置变化（键盘方向键/Home/End）：重新解析弹层，不与 onComposerInput 重复 */
function onComposerCursorMove(): void {
  if (!slashMenuOpen.value && !fileMenuOpen.value) return
  syncComposerMenus()
}

/** 输入框 keydown：弹层打开时优先交给弹层处理 ↑/↓/Enter/Tab/Esc */
function onComposerKeydown(event: KeyboardEvent): void {
  if (fileMenuOpen.value && fileMenuRef.value?.handleKeydown(event)) return
  if (slashMenuOpen.value && slashMenuRef.value?.handleKeydown(event)) return
  if (event.key !== 'Enter' || event.isComposing) return
  if (event.shiftKey) return
  event.preventDefault()
  void send()
}

/** 快捷模板：沿用原「需求开发 / Bug 修复」提示词 */
function applyTemplate(story: Requirement, mode: 'run' | 'fixbugs'): void {
  composerText.value = promptTemplateOf(story, mode)
}

/**
 * 把一个文件上传到当前 Story，并把 Markdown 引用追加到输入框草稿。
 * 点击选择与粘贴两条入口共用此逻辑，避免上传行为分叉。
 *
 * @param file 待上传的文件
 * @returns 无返回值；失败时把错误写入 agent.actionError
 */
async function uploadAttachment(file: File): Promise<void> {
  const storyId = selectedStoryId.value
  if (!storyId) return
  try {
    const result = await uploadImage(storyId, file)
    const name = result.originalName || result.name
    const ref = result.mimeType?.startsWith('image/')
      ? `![${name}](${result.relativePath})`
      : `[${name}](${result.relativePath})`
    composerText.value = composerText.value ? `${composerText.value}\n${ref}` : ref
  } catch (cause) {
    agent.actionError.value = cause instanceof Error ? cause.message : '上传文件失败。'
  }
}

/** 点击「附件」选择文件后的回调（el-upload on-change） */
function onFileChange(file: UploadFile): void {
  if (file.raw) void uploadAttachment(file.raw)
}

/**
 * 输入框粘贴事件：剪贴板含文件时拦截默认文本粘贴并逐个上传附件；
 * 纯文本（含截图外的普通拷贝）不拦截，保持原有粘贴行为。
 *
 * @param event 粘贴事件
 */
function onComposerPaste(event: ClipboardEvent): void {
  const files = extractPastedFiles(event.clipboardData)
  if (files.length === 0) return
  event.preventDefault()
  for (const file of files) void uploadAttachment(file)
}

/** 会话操作菜单命令 */
type SessionActionCommand = 'pin' | 'rename' | 'delete'

/**
 * 处理会话操作菜单（更多）选择的命令。
 * @param command 菜单命令：pin / rename / delete
 * @param storyId 所属 Story
 * @param session 目标会话
 */
function handleSessionCommand(
  command: SessionActionCommand,
  storyId: string,
  session: CodeBuddySession,
): void {
  if (command === 'pin') {
    void agent.togglePinSession(storyId, session.id, !session.pinned)
  } else if (command === 'rename') {
    startRename(session)
  } else if (command === 'delete') {
    confirmingDeleteId.value = session.id
  }
}

function startRename(session: CodeBuddySession): void {
  renamingSessionId.value = session.id
  renameDraft.value = session.name
}

async function commitRename(storyId: string, session: CodeBuddySession): Promise<void> {
  if (renamingSessionId.value !== session.id) return
  const name = renameDraft.value.trim()
  renamingSessionId.value = null
  if (!name || name === session.name) return
  await agent.renameSession(storyId, session.id, name)
}

async function confirmDelete(storyId: string, sessionId: string): Promise<void> {
  const deleted = await agent.deleteSession(storyId, sessionId)
  if (deleted || agent.pendingDeleteConfirm.value?.sessionId !== sessionId) {
    confirmingDeleteId.value = null
  }
}

async function confirmPendingDelete(): Promise<void> {
  const deleted = await agent.confirmPendingDeleteSession()
  if (deleted || !agent.pendingDeleteConfirm.value) {
    confirmingDeleteId.value = null
  }
}

function cancelDeleteConfirm(): void {
  confirmingDeleteId.value = null
  agent.cancelPendingDeleteSession()
}

async function copyMessage(msg: AcpChatMessage): Promise<void> {
  try {
    await navigator.clipboard?.writeText(msg.content)
    copiedKey.value = msg.id
    setTimeout(() => {
      if (copiedKey.value === msg.id) copiedKey.value = ''
    }, 1600)
  } catch {
    // 剪贴板不可用时忽略
  }
}

async function refreshSessions(): Promise<void> {
  if (selectedStoryId.value) {
    await agent.loadStorySessions(selectedStoryId.value)
  }
}

async function stopService(storyId: string): Promise<void> {
  agent.clearStorySessions(storyId)
  await stopStoryService(storyId)
}

/**
 * 上下文压缩类型的中文提示（来自 compact 事件 _meta.codebuddy.ai/compactType）。
 * @param compactType 原始压缩类型
 * @returns 中文说明；未知/缺省返回空串
 */
function compactTypeLabel(compactType: string | undefined): string {
  if (compactType === 'pre-message-auto') return '自动压缩'
  if (compactType === 'manual' || compactType === 'user') return '手动压缩'
  return ''
}

function messageStatusLabel(msg: AcpChatMessage): string {
  if (msg.status === 'streaming') return '生成中'
  if (msg.status === 'cancelled') {
    // 本地已中断：区分「等待远端确认」与「远端未确认」，不把本地中断当成远端已停止
    const state = agent.conversation.value
    if (state.executionState === 'locally_cancelled') {
      return state.cancelStatus === 'unconfirmed' ? '已中断 · 远端未确认' : '已中断 · 等待远端确认'
    }
    return '已中断'
  }
  if (msg.status === 'error') return msg.errorMessage === '结果待确认' ? '结果待确认' : '异常'
  return ''
}

function planIcon(status: string): string {
  if (status === 'completed') return '✓'
  if (status === 'in_progress') return '◐'
  return '○'
}

const decisionLabels: Record<string, string> = {
  allow: '允许',
  allowAll: '总是允许',
  deny: '拒绝',
  rejectAndExitPlan: '拒绝并退出计划',
}

/** 实例文件树抽屉显隐 */
const filesDrawerOpen = ref(false)
/** 实例文件树抽屉引用，关闭时显式调用其 close 清空树缓存与预览 */
const filesDrawerRef = ref<InstanceType<typeof InstanceFilesDrawer> | null>(null)
/** 当前抽屉绑定的实例标识：优先 selectedStoryId，缺省回退到运行中的 currentStory */
const filesDrawerStoryId = computed(
  () => selectedStoryId.value || currentStory.value?.storyId || '',
)

/**
 * 关闭实例文件树抽屉并清空树缓存与预览，避免旧实例内容串台。
 */
function closeFilesDrawer(): void {
  if (!filesDrawerOpen.value) return
  filesDrawerOpen.value = false
  filesDrawerRef.value?.close()
}

/** 切换 Story 时复位局部编辑态并关闭实例文件树抽屉 */
watch(selectedStoryId, () => {
  renamingSessionId.value = null
  confirmingDeleteId.value = null
  agent.cancelPendingDeleteSession()
  closeFilesDrawer()
})

/** 服务离线时自动收起实例文件树抽屉 */
watch(currentServiceRunning, (running) => {
  if (!running) closeFilesDrawer()
})

/** 轮次执行中每秒刷新已用时间；空闲时停止计时器，避免无意义重渲染 */
watch(
  () => agent.turnExecution.value.active,
  (active) => {
    if (active && !elapsedTimer) {
      nowTick.value = Date.now()
      elapsedTimer = setInterval(() => {
        nowTick.value = Date.now()
      }, 1000)
    } else if (!active && elapsedTimer) {
      clearInterval(elapsedTimer)
      elapsedTimer = null
    }
  },
  { immediate: true },
)

onUnmounted(() => {
  if (elapsedTimer) {
    clearInterval(elapsedTimer)
    elapsedTimer = null
  }
})

/** 切换会话：首屏强制滚底；后台更新由气泡列表在「原本在底部」时跟随，不抢焦点 */
watch(
  () => agent.activeSessionId.value,
  () => void scrollToBottom(),
)
</script>

<template>
  <div v-if="activeServiceEvents.length" class="service-event-bar" role="status">
    <div
      v-for="event in activeServiceEvents"
      :key="event.id"
      class="service-event"
      :class="{ 'is-error': event.level === 'error', 'is-warning': event.level === 'warning' }"
    >
      <span class="status-dot" :class="hasServiceFailure ? 'is-error' : 'is-active'" />
      <span
        ><strong>{{ event.storyId }}</strong> · {{ event.message }}</span
      >
      <small class="muted">{{ new Date(event.createdAt).toLocaleTimeString() }}</small>
      <el-button link size="small" @click="dismissServiceEvent(event.id)">关闭</el-button>
    </div>
  </div>
  <div class="split-layout agent-console">
    <!-- 左栏：工作区 / Story 服务 / 会话 -->
    <section class="surface split-list" aria-label="Story 实例与会话">
      <div class="section-heading">
        <div>
          <h2>CodeBuddy 实例</h2>
          <p>每个 Story 一台服务；会话实时对话，定时任务专属会话带徽标</p>
        </div>
      </div>
      <div class="instance-filter">
        <el-input
          v-model="instanceKeyword"
          size="small"
          clearable
          placeholder="搜索工作区 / Story"
          aria-label="搜索工作区或 Story"
          class="instance-search"
        />
        <el-select v-model="jobStateFilter" size="small" aria-label="筛选 Story 服务状态">
          <el-option label="全部" value="all" />
          <el-option label="运行中" value="running" />
          <el-option label="非运行中" value="other" />
        </el-select>
      </div>
      <p v-if="instanceKeyword && !visibleInstanceGroups.length" class="instance-no-match">
        没有匹配「{{ instanceKeyword }}」的工作区或 Story。
      </p>
      <div v-for="group in visibleInstanceGroups" :key="group.key" class="workspace-block">
        <div class="workspace-block-head">
          <div class="workspace-main">
            <strong>{{ group.name }}</strong><small
              ><code>{{ group.path }}</code></small
            >
          </div>
          <el-button
            v-if="!group.stories.length"
            class="workspace-create-story"
            type="primary"
            size="small"
            plain
            @click="selectEmptyWorkspace(group)"
            >新建 Story</el-button
          >
        </div>
        <article class="project-block">
          <div class="project-head">
            <strong>{{ group.project?.name ?? '未声明项目' }}</strong>
            <code v-if="group.project?.branch">{{ group.project?.branch }}</code>
          </div>
          <div v-if="!group.stories.length" class="project-empty">
            <span>{{ emptyWorkspaceGuides[group.key] }}</span>
          </div>
          <template v-for="requirement in group.stories" :key="requirement.storyId">
            <div class="story-group">
              <InstanceStoryCard
                :story-id="requirement.storyId"
                :title="requirement.title"
                :workspace-name="group.name"
                :workspace-path="requirement.workspacePath"
                :service="storyServices[requirement.storyId]"
                :session-count="sessionsOf(requirement.storyId).length"
                :active="selectedStoryId === requirement.storyId && !agent.activeSessionId.value"
                :contains-active="
                  selectedStoryId === requirement.storyId && Boolean(agent.activeSessionId.value)
                "
                :error="serviceErrorOf(requirement.storyId)"
                @focus="selectStory(requirement.storyId)"
              />
              <div
                v-if="storyServices[requirement.storyId]?.status === 'running'"
                class="ac-session-list"
                :aria-label="`${requirement.title} 的会话`"
              >
                <button
                  type="button"
                  class="ac-session-new"
                  :disabled="agent.connecting.value"
                  @click="newSession(requirement.storyId)"
                >
                  <el-icon><Plus /></el-icon>新建会话
                </button>
                <p
                  v-if="agent.sessionsErrorByStory.value[requirement.storyId]"
                  class="mapping-error"
                  role="alert"
                >
                  {{ agent.sessionsErrorByStory.value[requirement.storyId] }}
                </p>
                <p
                  v-else-if="
                    agent.sessionsLoadingByStory.value[requirement.storyId] &&
                    !sessionsOf(requirement.storyId).length
                  "
                  class="ac-muted"
                >
                  正在读取会话…
                </p>
                <div
                  v-for="session in sessionsOf(requirement.storyId)"
                  :key="session.id"
                  class="ac-session-item"
                  :class="{ 'is-active': isSessionActive(requirement.storyId, session.id) }"
                >
                  <template v-if="renamingSessionId === session.id">
                    <input
                      v-model="renameDraft"
                      class="ac-rename-input"
                      aria-label="重命名会话"
                      @keydown.enter.prevent="commitRename(requirement.storyId, session)"
                      @keydown.esc.prevent="renamingSessionId = null"
                      @blur="commitRename(requirement.storyId, session)"
                    />
                  </template>
                  <template v-else>
                    <button
                      type="button"
                      class="ac-session-select"
                      :aria-current="
                        isSessionActive(requirement.storyId, session.id) ? 'true' : undefined
                      "
                      :title="session.name"
                      @click="openSession(requirement.storyId, session.id)"
                      @dblclick="startRename(session)"
                    >
                      <span
                        class="status-dot"
                        :class="{
                          'is-active':
                            isInstanceActiveSession(requirement.storyId, session.id) ||
                            agent.liveSessionByStory.value[requirement.storyId]?.sessionId ===
                              session.id,
                        }"
                      />
                      <span class="ac-session-title">
                        <span class="ac-session-name">{{ session.name }}</span>
                        <span
                          v-if="isInstanceActiveSession(requirement.storyId, session.id)"
                          class="ac-session-active-badge"
                          title="该实例当前唯一激活会话"
                          >激活会话</span
                        >
                        <span
                          v-if="sessionMarkOf(requirement.storyId, session.id)"
                          class="ac-session-exec-mark"
                          :class="`ac-session-exec-mark--${sessionMarkOf(requirement.storyId, session.id)!.kind}`"
                          role="status"
                          :title="sessionMarkOf(requirement.storyId, session.id)!.label"
                          >{{ sessionMarkOf(requirement.storyId, session.id)!.label }}</span
                        >
                      </span>
                      <small class="ac-session-meta tabular">
                        <span
                          v-if="isCronOwner(session.id, session.name)"
                          class="ac-cron-badge"
                          title="定时任务的专属会话"
                          >定时任务 · </span
                        >{{ session.messageCount }} 条 ·
                        {{ formatSessionTime(session.updatedAt) }}</small
                      >
                    </button>
                    <div class="ac-session-actions">
                      <el-dropdown
                        trigger="click"
                        placement="bottom-end"
                        @command="
                          (cmd: SessionActionCommand) =>
                            handleSessionCommand(cmd, requirement.storyId, session)
                        "
                      >
                        <button
                          type="button"
                          class="ac-icon-btn ac-session-more"
                          :aria-label="`会话操作：${session.name}`"
                          title="更多操作"
                        >
                          <el-icon><MoreFilled /></el-icon>
                        </button>
                        <template #dropdown>
                          <el-dropdown-menu>
                            <el-dropdown-item command="pin">
                              <el-icon><StarFilled v-if="session.pinned" /><Star v-else /></el-icon>
                              {{ session.pinned ? '取消置顶' : '置顶' }}
                            </el-dropdown-item>
                            <el-dropdown-item command="rename">
                              <el-icon><EditPen /></el-icon>重命名
                            </el-dropdown-item>
                            <el-dropdown-item command="delete" divided>
                              <span class="ac-dropdown-danger">
                                <el-icon><Delete /></el-icon>删除
                              </span>
                            </el-dropdown-item>
                          </el-dropdown-menu>
                        </template>
                      </el-dropdown>
                    </div>
                  </template>
                  <div
                    v-if="
                      confirmingDeleteId === session.id ||
                      (agent.pendingDeleteConfirm.value?.storyId === requirement.storyId &&
                        agent.pendingDeleteConfirm.value?.sessionId === session.id)
                    "
                    class="ac-delete-confirm"
                    role="alert"
                  >
                    <template
                      v-if="
                        agent.pendingDeleteConfirm.value?.storyId === requirement.storyId &&
                        agent.pendingDeleteConfirm.value?.sessionId === session.id
                      "
                    >
                      <span>
                        {{ agent.pendingDeleteConfirm.value.message }}
                        <template v-if="agent.pendingDeleteConfirm.value.affectedTasks.length">
                          （受影响任务：{{
                            agent.pendingDeleteConfirm.value.affectedTasks.join('、')
                          }}）
                        </template>
                      </span>
                      <el-button size="small" type="danger" @click="confirmPendingDelete"
                        >仍要删除</el-button
                      >
                      <el-button size="small" @click="cancelDeleteConfirm">取消</el-button>
                    </template>
                    <template v-else>
                      <span v-if="isCronOwner(session.id, session.name)"
                        >该会话是
                        {{ cronTasksOfSession(session.id).length || 1 }}
                        个定时任务的专属会话，删除后任务将在下次操作自动重建专属会话；仍删除？</span
                      >
                      <span v-else>删除该会话及其记录？</span>
                      <el-button
                        size="small"
                        type="danger"
                        @click="confirmDelete(requirement.storyId, session.id)"
                        >删除</el-button
                      >
                      <el-button size="small" @click="cancelDeleteConfirm">取消</el-button>
                    </template>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </article>
      </div>
      <div v-if="!instanceGroups.length && !snapshotLoaded" class="empty-compact">
        正在加载数据…
      </div>
      <div v-else-if="!instanceGroups.length" class="empty-state">
        <strong>还没有工作区</strong>
        <p>先在「工作区」页新建工作区，项目下的 Story 才能启动实例。</p>
      </div>
      <p v-if="storyServiceError" class="mapping-error" role="alert">{{ storyServiceError }}</p>
    </section>

    <!-- 右栏 -->
    <section class="surface instance-workspace ac-workspace" :class="{ 'is-chat': showChat }">
      <template v-if="currentStory">
        <!-- 顶栏：Story 上下文 + 服务操作 -->
        <header class="ac-head">
          <div class="ac-head-main">
            <span
              class="status-dot"
              :class="currentServiceDot"
              :aria-label="`服务状态：${currentServiceLabel}`"
            />
            <div class="ac-head-text">
              <h2 class="ac-title" :title="chatTitle">
                {{ showChat ? chatTitle : currentStory.title }}
              </h2>
              <small class="ac-subtitle">
                <code>{{ currentStory.storyId }}</code> · {{ currentStory.title }} ·
                <span class="tag" :class="currentServiceClass">{{ currentServiceLabel }}</span>
                <code class="service-port">{{ currentPortLabel }}</code>
                <a
                  v-if="currentServiceUrl"
                  class="instance-open"
                  :href="currentServiceUrl"
                  target="_blank"
                  rel="noreferrer"
                  >服务页 ↗</a
                >
              </small>
            </div>
          </div>
          <div class="ac-head-actions">
            <template v-if="!currentServiceRunning">
              <el-button
                type="primary"
                :loading="startingStoryService === currentStory.storyId"
                @click="startStoryService(currentStory)"
                >启动 / 接管</el-button
              >
              <el-button
                type="danger"
                plain
                :disabled="currentService?.status !== 'stopped'"
                @click="removeStoryService(currentStory.storyId)"
                >删除映射</el-button
              >
            </template>
            <template v-else>
              <span v-if="costSummary" class="ac-cost tabular" :title="costSummary.title">{{
                costSummary.label
              }}</span>
              <el-button
                size="small"
                :icon="Refresh"
                title="刷新会话列表"
                @click="refreshSessions"
              />
              <el-button
                size="small"
                :icon="FolderOpened"
                title="查看实例文件树"
                @click="filesDrawerOpen = true"
                >文件目录</el-button
              >
              <el-button
                size="small"
                plain
                :loading="startingStoryService === currentStory.storyId"
                @click="stopService(currentStory.storyId)"
                >停止服务</el-button
              >
            </template>
          </div>
        </header>
        <p v-if="serviceErrorOf(currentStory.storyId)" class="mapping-error" role="alert">
          {{ serviceErrorOf(currentStory.storyId) }}
        </p>

        <div v-if="!currentServiceRunning" class="ac-placeholder">
          <p class="eyebrow">SERVICE OFFLINE</p>
          <p class="muted">
            该 Story 的 CodeBuddy 服务未运行。点击「启动 / 接管」后即可在此直接对话。
          </p>
        </div>

        <template v-else>
          <!-- 会话设置条 -->
          <div class="ac-toolbar" aria-label="会话设置">
            <el-select
              v-if="settings.availableModels.length"
              :model-value="settings.currentModelId"
              size="small"
              class="ac-select"
              aria-label="模型"
              :disabled="settingsDisabled"
              @update:model-value="(v: string) => agent.setModel(v)"
            >
              <el-option
                v-for="m in settings.availableModels"
                :key="m.modelId"
                :label="m.name"
                :value="m.modelId"
              />
            </el-select>
            <el-select
              v-if="settings.availableModes.length"
              :model-value="settings.currentModeId"
              size="small"
              class="ac-select"
              aria-label="权限模式"
              :disabled="settingsDisabled"
              @update:model-value="(v: string) => agent.setMode(v)"
            >
              <el-option
                v-for="m in settings.availableModes"
                :key="m.id"
                :label="m.name"
                :value="m.id"
              />
            </el-select>
            <template v-if="thinkingOption">
              <span v-if="thinkingIsBoolean" class="ac-config-label">{{
                thinkingOption.name
              }}</span>
              <el-switch
                v-if="thinkingIsBoolean"
                :model-value="booleanValueOf(thinkingOption)"
                size="small"
                :aria-label="thinkingOption.name"
                :disabled="settingsDisabled"
                @update:model-value="
                  (v: string | number | boolean) =>
                    agent.setConfigOption(thinkingOption!.id, Boolean(v))
                "
              />
              <el-select
                v-else
                :model-value="configSelectValue(thinkingOption)"
                size="small"
                class="ac-select"
                :aria-label="thinkingOption.name"
                :disabled="settingsDisabled"
                @update:model-value="
                  (v: string | number) => agent.setConfigOption(thinkingOption!.id, v)
                "
              >
                <el-option
                  v-for="o in thinkingOption.options"
                  :key="o.value"
                  :label="`${thinkingOption.name}：${o.name}`"
                  :value="o.value"
                />
              </el-select>
            </template>
            <template v-for="opt in otherConfigOptions" :key="opt.id">
              <span v-if="isBooleanConfigValue(opt.currentValue)" class="ac-config-label">{{
                opt.name
              }}</span>
              <el-switch
                v-if="isBooleanConfigValue(opt.currentValue)"
                :model-value="booleanValueOf(opt)"
                size="small"
                :aria-label="opt.name"
                :disabled="settingsDisabled"
                @update:model-value="
                  (v: string | number | boolean) => agent.setConfigOption(opt.id, Boolean(v))
                "
              />
              <el-select
                v-else
                :model-value="configSelectValue(opt)"
                size="small"
                class="ac-select"
                :aria-label="opt.name"
                :disabled="settingsDisabled"
                @update:model-value="(v: string | number) => agent.setConfigOption(opt.id, v)"
              >
                <el-option
                  v-for="o in opt.options"
                  :key="o.value"
                  :label="`${opt.name}：${o.name}`"
                  :value="o.value"
                />
              </el-select>
            </template>
            <span v-if="!agent.activeSessionId.value" class="ac-muted">
              发送第一条消息将自动创建会话
            </span>
            <span v-else class="ac-session-id mono" :title="agent.activeSessionId.value">
              {{ agent.activeSessionId.value.slice(0, 8) }}
            </span>
            <span
              v-if="agent.isPreviewingSession?.value"
              class="ac-preview-tag"
              data-session-mode="readonly-preview"
            >
              只读预览
            </span>
            <span v-if="agent.connecting.value" class="ac-muted">正在连接 ACP…</span>
          </div>

          <div
            v-if="agent.isPreviewingSession?.value"
            class="ac-banner is-info ac-preview-banner"
            data-session-mode="readonly-preview"
            role="status"
          >
            <span>
              当前为只读回放预览<template v-if="agent.activeInstanceSessionId?.value"
                >（当前激活会话：<code>{{ agent.activeInstanceSessionId.value.slice(0, 8) }}</code
                >）</template
              >；发送消息、修改设置或点击右侧按钮将激活此会话。
            </span>
            <el-button
              size="small"
              type="primary"
              plain
              class="ac-activate-session-btn"
              :loading="activatingSession"
              :disabled="Boolean(sendBlockedHint)"
              @click="activatePreviewSession()"
              >激活此会话</el-button
            >
          </div>

          <div v-if="sendBlockedHint" class="ac-banner is-warn" role="status">
            {{ sendBlockedHint }}
          </div>
          <div v-if="agent.writerOccupiedByExternal.value" class="ac-banner is-warn" role="status">
            该会话正被其它客户端（如原生服务页）占用写入，此处发送将以「轻量投递」方式送达。
          </div>
          <div
            v-if="connectionBanner"
            class="ac-banner"
            :class="connectionBanner.tone === 'err' ? 'is-err' : 'is-warn'"
            :data-connection-state="connectionBanner.kind"
            role="status"
            aria-live="polite"
          >
            <span>{{ connectionBanner.text }}</span>
          </div>
          <div
            v-if="executionBanner"
            class="ac-banner"
            :class="executionBannerToneClass"
            :data-execution-state="executionBanner.kind"
            role="status"
            aria-live="polite"
          >
            <span>{{ executionBanner.text }}</span>
            <el-button
              v-if="executionBanner.kind === 'cancelled-unconfirmed'"
              link
              size="small"
              class="ac-banner-action"
              @click="recheckRemoteStop()"
              >重新核对</el-button
            >
            <el-button
              v-if="canRetryCancel"
              link
              size="small"
              class="ac-banner-action"
              @click="retryRemoteStop()"
              >重试取消</el-button
            >
          </div>
          <div v-if="agent.actionError.value" class="ac-banner is-err" role="alert">
            <span>{{ agent.actionError.value }}</span>
            <el-button link size="small" @click="agent.actionError.value = ''">关闭</el-button>
          </div>
          <!-- 会话设置未加载（上游未返回配置）：给出可见提示，不让设置区静默空白 -->
          <div
            v-if="agent.settingsUnavailable.value"
            class="ac-banner is-info"
            data-execution-state="settings-unavailable"
            role="status"
          >
            <span>会话设置暂未加载：上游未返回模型 / 权限模式等配置，对话不受影响。</span>
            <el-button link size="small" class="ac-banner-action" @click="retryOpenActiveSession()"
              >重新加载</el-button
            >
          </div>

          <!-- Agent Team 状态栏 -->
          <div
            v-if="showTeamBar && teamState"
            class="ac-team-bar"
            :class="`is-${teamState.status}`"
            role="region"
            aria-label="Agent Team 状态"
          >
            <button
              type="button"
              class="ac-team-bar-head"
              :aria-expanded="teamBarExpanded"
              @click="teamBarExpanded = !teamBarExpanded"
            >
              <span class="ac-team-dot" :class="`is-${teamState.status}`" aria-hidden="true" />
              <strong class="ac-team-name">{{ teamState.teamName || 'Agent Team' }}</strong>
              <span class="ac-team-status-tag">{{
                TEAM_STATUS_LABELS[teamState.status] ?? teamState.status
              }}</span>
              <span class="ac-team-member-count">成员 {{ teamState.members.length }}</span>
              <span v-if="!teamBarExpanded && teamState.members.length" class="ac-team-inline-dots">
                <span
                  v-for="m in teamState.members"
                  :key="m.name"
                  class="ac-team-inline-member"
                  :title="`${m.name}（${TEAM_MEMBER_STATUS_LABELS[m.status] ?? m.status}${m.toolCallCount !== undefined ? ` · ${m.toolCallCount} 工具` : ''}）`"
                >
                  <span class="ac-team-member-dot" :class="`is-${m.status}`" aria-hidden="true" />
                  <span>@{{ m.name }}</span>
                </span>
              </span>
              <span class="ac-team-toggle-label">{{ teamBarExpanded ? '收起' : '详情' }}</span>
            </button>
            <div v-if="teamBarExpanded && teamState.members.length" class="ac-team-members">
              <div v-for="m in teamState.members" :key="m.name" class="ac-team-member-chip">
                <span class="ac-team-member-dot" :class="`is-${m.status}`" aria-hidden="true" />
                <span class="ac-team-member-name">@{{ m.name }}</span>
                <span v-if="m.agentType" class="ac-team-member-type">{{ m.agentType }}</span>
                <span class="ac-team-member-state">{{
                  TEAM_MEMBER_STATUS_LABELS[m.status] ?? m.status
                }}</span>
                <span v-if="m.toolCallCount !== undefined" class="ac-team-member-tools tabular"
                  >{{ m.toolCallCount }} 工具</span
                >
              </div>
            </div>
          </div>

          <!-- 对话流 -->
          <div class="ac-stream" aria-label="对话">
            <div v-if="agent.historyLoading.value" class="ac-empty">
              <SessionThoughtChain
                :status="loadingThinkingStatus"
                :items="[]"
                :dot-colors="thoughtDotColors"
                :loading="true"
                variant-class="ac-thinking-summary"
              >
                <template #label><span>正在加载会话历史…</span></template>
              </SessionThoughtChain>
            </div>
            <div v-else-if="!messages.length" class="ac-empty">
              <p class="ac-empty-title">
                {{ agent.activeSessionId.value ? '会话暂无消息' : '开始一次新的对话' }}
              </p>
              <p class="ac-muted">
                消息通过 ACP
                实时流式返回：思考过程、工具调用、计划与结果都会逐步呈现，可随时停止生成。
              </p>
              <div class="ac-starters">
                <button
                  type="button"
                  class="ac-starter"
                  @click="applyTemplate(currentStory, 'run')"
                >
                  <strong>需求开发</strong><span>使用 start skill 按流程开发本 Story</span>
                </button>
                <button
                  type="button"
                  class="ac-starter"
                  @click="applyTemplate(currentStory, 'fixbugs')"
                >
                  <strong>Bug 修复</strong><span>查询并修复当前处理人的待解决缺陷</span>
                </button>
              </div>
            </div>
            <ChatBubbleList
              v-else
              ref="bubbleListRef"
              class="ac-bubble-list job-output-bubble-list"
              :items="bubbleItems"
              :auto-scroll="true"
              :show-back-button="true"
              :back-button-threshold="64"
              :unseen-count="unseenCountForCurrent"
              max-height="100%"
              @scroll-state="onBubbleScrollState"
            >
              <template #avatar="{ item }">
                <span
                  v-if="item.message.kind === 'teammate'"
                  class="job-output-avatar is-teammate"
                  aria-hidden="true"
                  >{{ teammateAvatarText(item.message.teammateId) }}</span
                >
                <span
                  v-else-if="item.message.role === 'assistant' && item.message.kind !== 'compact'"
                  class="job-output-avatar is-assistant"
                  aria-hidden="true"
                  >CB</span
                >
              </template>
              <template #header="{ item }">
                <div
                  v-if="item.message.kind === 'compact'"
                  class="ac-compact-head"
                  aria-hidden="true"
                />
                <div
                  v-else-if="item.message.kind === 'teammate'"
                  class="job-output-msg-head ac-teammate-head"
                >
                  <span class="ac-teammate-role">{{
                    !item.message.teammateId || item.message.teammateId === 'system'
                      ? 'Team 系统通知'
                      : `Team 成员 · @${item.message.teammateId}`
                  }}</span>
                  <span
                    v-if="item.message.teammateSummary"
                    class="ac-teammate-summary"
                    :title="item.message.teammateSummary"
                    >{{ item.message.teammateSummary }}</span
                  >
                  <span
                    v-if="messageStatusLabel(item.message)"
                    class="tag"
                    :class="{
                      'tag-success': item.message.status === 'streaming',
                      'tag-danger': item.message.status === 'error',
                    }"
                    >{{ messageStatusLabel(item.message) }}</span
                  >
                </div>
                <div v-else-if="item.message.role === 'user'" class="job-output-msg-head is-user">
                  <button
                    v-if="item.message.content"
                    type="button"
                    class="job-output-copy-btn is-user-copy"
                    :class="{ 'is-copied': copiedKey === item.message.id }"
                    :title="copiedKey === item.message.id ? '已复制指令内容' : '复制此条指令'"
                    :aria-label="copiedKey === item.message.id ? '已复制指令内容' : '复制此条指令'"
                    @click="copyMessage(item.message)"
                  >
                    <el-icon
                      ><Check v-if="copiedKey === item.message.id" /><CopyDocument v-else
                    /></el-icon>
                  </button>
                  <span class="vu-avatar" aria-hidden="true">你</span>
                </div>
                <div v-else class="job-output-msg-head">
                  <span class="job-output-role">CodeBuddy</span>
                  <span
                    v-if="item.message.memberEvent"
                    class="ac-member-tag"
                    :title="`Team 成员 ${item.message.memberEvent}`"
                    >@{{ item.message.memberEvent }}</span
                  >
                  <span
                    v-if="item.message.id === livePhaseTagMessageId"
                    class="ac-phase-tag"
                    :class="`ac-phase-tag--${livePhaseLabel?.tone}`"
                    role="status"
                    aria-live="polite"
                  >
                    <span class="ac-phase-tag-dot" aria-hidden="true" />
                    <span>{{ livePhaseLabel?.label }}</span>
                    <span
                      v-if="elapsedLabel"
                      class="ac-phase-tag-elapsed tabular"
                      :title="`当前阶段已持续 ${elapsedLabel}`"
                      >{{ elapsedLabel }}</span
                    >
                  </span>
                  <span
                    v-if="usageLabel && item.message.id === lastAssistantMessageId"
                    class="ac-usage-tag"
                    :title="`上下文已用 ${agent.conversation.value.usage?.used ?? 0} / ${agent.conversation.value.usage?.size ?? 0} tokens`"
                    >{{ usageLabel }}</span
                  >
                  <span
                    v-if="messageStatusLabel(item.message)"
                    class="tag"
                    :class="{
                      'tag-success': item.message.status === 'streaming',
                      'tag-danger': item.message.status === 'error',
                    }"
                    >{{ messageStatusLabel(item.message) }}</span
                  >
                  <button
                    v-if="item.message.content"
                    type="button"
                    class="job-output-copy-btn is-assistant-copy"
                    :class="{ 'is-copied': copiedKey === item.message.id }"
                    :title="copiedKey === item.message.id ? '已复制回复内容' : '复制整条回复'"
                    :aria-label="copiedKey === item.message.id ? '已复制回复内容' : '复制整条回复'"
                    @click="copyMessage(item.message)"
                  >
                    <el-icon
                      ><Check v-if="copiedKey === item.message.id" /><CopyDocument v-else
                    /></el-icon>
                  </button>
                </div>
              </template>
              <template #content="{ item }">
                <div v-if="item.message.kind === 'compact'" class="ac-compact" role="status">
                  <span class="ac-compact-line" aria-hidden="true" />
                  <span class="ac-compact-label">
                    <el-icon class="ac-compact-icon"><Refresh /></el-icon>
                    上下文已压缩
                    <small
                      v-if="compactTypeLabel(item.message.compactType)"
                      class="ac-compact-hint"
                    >
                      {{ compactTypeLabel(item.message.compactType) }}
                    </small>
                  </span>
                  <span class="ac-compact-line" aria-hidden="true" />
                </div>
                <div v-else-if="item.message.kind === 'teammate'" class="ac-teammate-card">
                  <!-- eslint-disable vue/no-v-html -->
                  <div
                    v-if="item.message.content"
                    class="ac-teammate-body job-output-text"
                    :class="{ 'is-collapsed': isTeammateCollapsed(item.message) }"
                    v-html="renderMarkdown(item.message.content)"
                  />
                  <!-- eslint-enable vue/no-v-html -->
                  <button
                    v-if="isLongTeammateContent(item.message.content)"
                    type="button"
                    class="ac-teammate-toggle"
                    @click="toggleTeammateExpand(item.message.id)"
                  >
                    {{ expandedTeammateIds[item.message.id] ? '收起内容' : '展开全部' }}
                  </button>
                  <p v-if="item.message.errorMessage" class="mapping-error">
                    {{ item.message.errorMessage }}
                  </p>
                </div>
                <div v-else class="ac-msg">
                  <SessionThoughtChain
                    v-if="item.message.thought"
                    :status="thinkingStatusOf(item.message)"
                    :content="item.message.thought"
                    :items="[]"
                    :dot-colors="thoughtDotColors"
                    class="ac-thought"
                  >
                    <template #label
                      ><span>{{ thoughtLabelOf(item.message) }}</span></template
                    >
                  </SessionThoughtChain>
                  <SessionThoughtChain
                    v-if="item.message.toolCalls.length"
                    :status="null"
                    :items="mapAcpToolCallsToThoughtItems(item.message.toolCalls)"
                    :dot-colors="thoughtDotColors"
                    :bare="true"
                    class="ac-tools"
                  />
                  <div v-if="item.message.plan.length" class="ac-plan" aria-label="执行计划">
                    <div
                      v-for="(entry, idx) in item.message.plan"
                      :key="idx"
                      class="ac-plan-row"
                      :class="`is-${entry.status}`"
                    >
                      <span class="ac-plan-icon">{{ planIcon(entry.status) }}</span>
                      <span>{{ entry.content }}</span>
                    </div>
                  </div>
                  <!-- eslint-disable vue/no-v-html -->
                  <div
                    v-if="item.message.content"
                    class="job-output-text"
                    v-html="renderMarkdown(item.message.content)"
                  />
                  <!-- eslint-enable vue/no-v-html -->
                  <div
                    v-for="intr in item.message.interruptions"
                    :key="intr.interruptionId"
                    class="ac-interrupt"
                    :class="{
                      'is-resolved': intr.resolved,
                      'is-ask': isAskInterruption(intr, item.message),
                    }"
                  >
                    <template v-if="isAskInterruption(intr, item.message)">
                      <strong>{{ intr.reason || '向你提问确认' }}</strong>
                      <AgentAskQuestionPanel
                        :approval-id="intr.interruptionId"
                        :questions="resolveAcpInterruptionQuestions(intr, item.message.toolCalls)"
                        :status="intr.resolved ? 'approved' : 'awaiting_approval'"
                        :submitted-answers="intr.answers"
                        :submitting="agent.isInterruptionSubmitting(intr.interruptionId)"
                        :submitting-decision="
                          agent.interruptionSubmittingDecision(intr.interruptionId)
                        "
                        @submit="(answers) => onSubmitAskAnswers(intr, answers)"
                        @reject="(reason) => onRejectAsk(intr, reason)"
                      />
                      <small
                        v-if="intr.resolved && !hasSubmittedAnswers(intr.answers)"
                        class="ac-muted"
                        >已处理{{
                          intr.decision ? `：${decisionLabels[intr.decision] ?? intr.decision}` : ''
                        }}</small
                      >
                    </template>
                    <template v-else>
                      <strong>{{
                        intr.toolName ? `${intr.toolName} 请求授权` : '需要确认'
                      }}</strong>
                      <p>{{ intr.reason }}</p>
                      <div v-if="!intr.resolved" class="ac-interrupt-actions">
                        <el-button
                          v-for="opt in intr.options"
                          :key="opt"
                          size="small"
                          :type="
                            opt === 'deny' || opt === 'rejectAndExitPlan' ? 'danger' : 'primary'
                          "
                          :plain="opt !== 'allow'"
                          :disabled="agent.isInterruptionSubmitting(intr.interruptionId)"
                          :loading="agent.isInterruptionSubmitting(intr.interruptionId)"
                          @click="agent.resolveInterruption(intr, opt)"
                          >{{ decisionLabels[opt] ?? opt }}</el-button
                        >
                      </div>
                      <small v-else class="ac-muted"
                        >已处理{{
                          intr.decision ? `：${decisionLabels[intr.decision] ?? intr.decision}` : ''
                        }}</small
                      >
                    </template>
                  </div>
                  <p v-if="item.message.errorMessage" class="mapping-error">
                    {{ item.message.errorMessage }}
                  </p>
                  <div
                    v-if="
                      agent.isStreaming.value &&
                      item.message.id === lastAssistantMessageId &&
                      !item.loading
                    "
                    class="ac-msg-live-footer"
                    :class="`is-${liveFooterTone}`"
                    role="status"
                    aria-live="polite"
                  >
                    <span class="ac-msg-live-main">
                      <span class="ac-phase-tag-dot" aria-hidden="true" />
                      <span class="ac-msg-live-label">{{ liveFooterLabel }}</span>
                      <span
                        v-if="elapsedLabel"
                        class="ac-msg-live-elapsed tabular"
                        :title="`当前阶段已持续 ${elapsedLabel}`"
                        >{{ elapsedLabel }}</span
                      >
                    </span>
                    <button
                      type="button"
                      class="ac-msg-sync-btn"
                      :disabled="syncingActiveSession"
                      @click="onSyncActiveSession"
                    >
                      {{ syncingActiveSession ? '同步中…' : '同步最新状态' }}
                    </button>
                  </div>
                </div>
              </template>
              <template #loading>
                <SessionThoughtChain
                  :status="thinkingPlaceholderStatus"
                  :items="[]"
                  :dot-colors="thoughtDotColors"
                  :loading="true"
                  variant-class="ac-thinking-summary"
                >
                  <template #label
                    ><span>{{ placeholderLabel }}</span></template
                  >
                </SessionThoughtChain>
              </template>
            </ChatBubbleList>
          </div>

          <!-- 输入台 -->
          <div class="ac-composer">
            <div class="ac-composer-input">
              <SlashCommandMenu
                ref="slashMenuRef"
                :matches="slashMatches"
                :query="slashContext?.query ?? ''"
                :open="slashMenuOpen"
                :disabled="!showChat || agent.sending.value"
                @select="onSelectSlashCommand"
                @close="closeSlashMenu"
              />
              <FileMentionMenu
                ref="fileMenuRef"
                :files="fileHits"
                :query="fileMentionContext?.query ?? ''"
                :open="fileMenuOpen"
                :loading="fileSearching"
                :disabled="!showChat || agent.sending.value"
                @select="onSelectFile"
                @close="closeFileMenu"
              />
              <el-input
                ref="composerInputRef"
                v-model="composerText"
                type="textarea"
                :autosize="{ minRows: 2, maxRows: 8 }"
                resize="none"
                placeholder="输入消息，Enter 发送，Shift+Enter 换行（输入 / 斜杠命令、@ 引用文件，可粘贴图片/文件）"
                aria-label="对话输入框"
                @keydown="onComposerKeydown"
                @paste="onComposerPaste"
                @input="onComposerInput"
                @click="onComposerCursorMove"
                @keyup="onComposerCursorMove"
              />
            </div>
            <div class="ac-composer-actions">
              <div class="ac-composer-left">
                <el-upload :auto-upload="false" :show-file-list="false" :on-change="onFileChange">
                  <el-button size="small" :loading="attachmentUploading">附件</el-button>
                </el-upload>
                <el-button size="small" text @click="applyTemplate(currentStory, 'run')"
                  >需求开发模板</el-button
                >
                <el-button size="small" text @click="applyTemplate(currentStory, 'fixbugs')"
                  >Bug 修复模板</el-button
                >
              </div>
              <div class="ac-composer-right">
                <el-button
                  v-if="agent.isStreaming.value"
                  type="danger"
                  plain
                  size="small"
                  :loading="agent.cancelling.value"
                  @click="agent.cancelTurn()"
                  >停止生成</el-button
                >
                <el-button
                  type="primary"
                  size="small"
                  :icon="Promotion"
                  :disabled="!canSend"
                  :loading="agent.sending.value && !agent.isStreaming.value"
                  @click="send"
                  >发送</el-button
                >
              </div>
            </div>
          </div>
        </template>
      </template>

      <template v-else-if="selectedEmptyGroupKey">
        <p class="eyebrow">NEW STORY</p>
        <h2>新建 Story 骨架</h2>
        <p class="muted">
          在「{{ storyTargetWorkspace.name }}」的第一个项目下创建最小 Story。创建后即可启动
          CodeBuddy 实例，在对话中执行 /start {{ storyDraft.storyId || '\u003cstoryId\u003e' }} 由
          Harness 补全需求。
        </p>
        <div class="instance-field story-tapd-binding">
          <span>已关联 TAPD 需求</span>
          <template v-if="storyTapdBinding.state === 'pending'">
            <span class="muted">正在查询工作区的 TAPD 关联…</span>
          </template>
          <template v-else-if="storyTapdBinding.state === 'bound'">
            <span class="tapd-bound-hint"
              >已关联需求 #{{ storyTapdBinding.storyIdInTapd }}（{{
                storyTapdBinding.title
              }}）</span
            >
          </template>
          <template v-else>
            <span class="muted">该工作区暂未关联 TAPD 需求，将创建不关联 TAPD 的骨架。</span>
          </template>
        </div>
        <div class="instance-form">
          <label class="instance-field">
            <span>Story ID</span>
            <el-input v-model="storyDraft.storyId" placeholder="如 customer-service-onboarding" />
          </label>
          <label class="instance-field">
            <span>Story 标题</span>
            <el-input v-model="storyDraft.title" placeholder="一句话描述这个 Story 要做什么" />
          </label>
        </div>
        <p v-if="storyCreateError" class="mapping-error" role="alert">{{ storyCreateError }}</p>
        <div class="instance-form-actions">
          <el-button @click="cancelStoryCreate()">取消</el-button>
          <el-button
            type="primary"
            :loading="storyCreating"
            :disabled="storyTapdBinding.state === 'pending'"
            @click="submitStoryCreate()"
            >创建 Story</el-button
          >
        </div>
      </template>

      <template v-else>
        <p class="eyebrow">AGENT CONSOLE</p>
        <h2>选择一个 Story 开始对话</h2>
        <p class="muted">
          从左侧选择 Story：服务运行后可新建会话或打开历史会话，与 CodeBuddy 实时对话；同一 Story
          共用一台服务与端口。
        </p>
        <div class="terminal-placeholder">等待选择<span>_</span></div>
      </template>
    </section>
  </div>

  <InstanceFilesDrawer
    v-if="currentServiceRunning"
    ref="filesDrawerRef"
    v-model="filesDrawerOpen"
    :story-id="filesDrawerStoryId"
    :cwd="cwdOf(filesDrawerStoryId)"
  />
</template>

<style scoped>
.ac-session-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px 8px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-surface);
}
.ac-session-new,
.ac-jobs-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px dashed var(--line);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease;
}
.ac-session-new:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
}
.ac-session-new:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ac-jobs-toggle {
  margin-top: 6px;
  border-style: solid;
  border-color: transparent;
  justify-content: space-between;
}
.ac-jobs-toggle .el-icon {
  transition: transform 0.15s ease;
}
.ac-jobs-toggle .el-icon.is-open {
  transform: rotate(180deg);
}
.ac-session-item {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  border-radius: var(--radius-sm);
}
.ac-session-item:hover,
.ac-session-item.is-active {
  background: var(--surface-hover);
}
.ac-session-item.is-active {
  box-shadow: inset 2px 0 0 var(--brand);
}
.ac-session-select {
  display: grid;
  flex: 1 1 auto;
  grid-template-columns: auto minmax(0, 1fr);
  grid-template-areas:
    'dot name'
    'dot meta';
  align-items: center;
  column-gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  border: 0;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.ac-session-select .status-dot {
  grid-area: dot;
}
.ac-session-title {
  display: flex;
  grid-area: name;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ac-session-name {
  min-width: 0;
  overflow: hidden;
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ac-session-meta {
  grid-area: meta;
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ac-job-row {
  width: 100%;
  border-radius: var(--radius-sm);
}
.ac-job-row:hover {
  background: var(--surface-hover);
}
/* 「更多」常驻可见（低透明度），不必等指针悬停才能发现会话有操作 */
.ac-session-actions {
  display: inline-flex;
  gap: 2px;
  padding-right: 4px;
  align-items: center;
}
.ac-session-more {
  color: var(--text-faint);
  opacity: 0.5;
  transition:
    opacity 0.15s ease,
    color 0.15s ease;
}
.ac-session-item:hover .ac-session-more,
.ac-session-item:focus-within .ac-session-more,
.ac-session-item.is-active .ac-session-more {
  color: var(--text-muted);
  opacity: 1;
}
/* 定时任务专属会话徽标：常驻可见的次级标签，兑现副标题「定时任务专属会话带徽标」的承诺 */
/* 定时任务标记：与会话元信息同行的纯文本，不额外占一行、不加边框 */
.ac-cron-badge {
  color: var(--brand);
  font-weight: 600;
}
.ac-dropdown-danger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--danger);
}
.ac-icon-btn {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}
.ac-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--brand);
}
.ac-icon-btn.is-danger:hover {
  color: var(--danger);
}
.ac-rename-input {
  flex: 1;
  height: 28px;
  margin: 4px 6px;
  padding: 0 8px;
  border: 1px solid var(--brand);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  color: var(--text);
  font-size: var(--text-sm);
}
.ac-delete-confirm {
  display: flex;
  flex: 1 1 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  color: var(--danger);
  font-size: var(--text-xs);
}
.ac-muted {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/* 右栏：对话工作台 */
.ac-workspace.is-chat {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ac-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line-subtle);
}
.ac-head-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 320px;
}
.ac-head-text {
  min-width: 0;
}
.ac-title {
  margin: 0;
  overflow: hidden;
  color: var(--text-strong);
  font-size: 15px;
  font-weight: 620;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ac-subtitle {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.ac-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ac-cost {
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.ac-placeholder {
  padding: 24px 0;
}
.ac-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 0;
}
.ac-select {
  width: 180px;
}
.ac-config-label {
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.ac-session-id {
  color: var(--text-faint);
  font-size: var(--text-2xs);
}
.ac-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}
.ac-banner.is-warn {
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
  background: var(--warning-soft);
  color: var(--warning);
}
.ac-banner.is-err {
  border-color: color-mix(in oklch, var(--danger) 42%, transparent);
  background: var(--danger-soft);
  color: var(--danger);
}
/* 已收敛的事实提示（如远端已确认中断）：中性样式，不再以警示色吸引注意 */
.ac-banner.is-info {
  color: var(--text-muted);
}
.ac-banner-action {
  margin-left: auto;
}
/* 实时阶段标签：挂在流式助手气泡头部的阶段状态（随 agentPhase 推送变化） */
.ac-phase-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 16px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  line-height: 1.5;
  white-space: nowrap;
}
.ac-phase-tag-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--text-faint);
  flex: 0 0 auto;
}
/* 已用时间：挂在阶段标签尾部，长工具执行无正文时持续计时 */
.ac-phase-tag-elapsed {
  color: var(--text-faint);
  font-feature-settings: 'tnum';
}
.ac-session-active-badge {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in oklch, var(--success) 42%, transparent);
  background: color-mix(in oklch, var(--success) 12%, transparent);
  color: var(--success);
  font-size: var(--text-2xs);
  line-height: 1.5;
  white-space: nowrap;
  flex: 0 0 auto;
}
.ac-preview-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid color-mix(in oklch, var(--brand) 38%, transparent);
  background: color-mix(in oklch, var(--brand) 10%, transparent);
  color: var(--brand);
  font-size: var(--text-2xs);
  line-height: 1.5;
  white-space: nowrap;
}
.ac-preview-banner {
  justify-content: space-between;
}
.ac-activate-session-btn {
  margin-left: auto;
  flex: 0 0 auto;
}
/* 会话列表执行标记：执行中 / 待审批 / 等待回答 / 结果待确认（与 live 圆点分离） */
.ac-session-exec-mark {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in oklch, var(--brand) 40%, transparent);
  background: transparent;
  color: var(--brand);
  font-size: var(--text-2xs);
  line-height: 1.5;
  white-space: nowrap;
  flex: 0 0 auto;
}
.ac-session-exec-mark--permission,
.ac-session-exec-mark--answer {
  border-color: color-mix(in oklch, var(--warning) 42%, transparent);
  background: var(--warning-soft);
  color: var(--warning);
}
.ac-session-exec-mark--unconfirmed {
  border-color: color-mix(in oklch, var(--danger) 42%, transparent);
  background: var(--danger-soft);
  color: var(--danger);
}
/* 上下文用量标签：与阶段标签同排，弱化样式避免抢戏 */
.ac-usage-tag {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 7px;
  border-radius: 999px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  line-height: 1.5;
  font-feature-settings: 'tnum';
  white-space: nowrap;
}
.ac-phase-tag--brand {
  color: var(--brand);
  border-color: color-mix(in oklch, var(--brand) 40%, transparent);
}
.ac-phase-tag--brand .ac-phase-tag-dot {
  background: var(--brand);
  animation: ac-phase-pulse 1.2s ease-in-out infinite;
}
.ac-phase-tag--warning {
  color: var(--warning);
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
  background: var(--warning-soft);
}
.ac-phase-tag--warning .ac-phase-tag-dot {
  background: var(--warning);
}
.ac-phase-tag--success {
  color: var(--success);
  border-color: color-mix(in oklch, var(--success) 40%, transparent);
}
.ac-phase-tag--success .ac-phase-tag-dot {
  background: var(--success);
}
@keyframes ac-phase-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}
@media (prefers-reduced-motion: reduce) {
  .ac-phase-tag--brand .ac-phase-tag-dot {
    animation: none;
  }
}
.ac-stream {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 160px;
  overflow: hidden;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
}
.ac-bubble-list {
  flex: 1 1 auto;
  min-height: 0;
}
.ac-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
}
.ac-empty-title {
  margin: 0;
  color: var(--text-strong);
  font-size: var(--text-base);
  font-weight: 600;
}
.ac-starters {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 220px));
  gap: 10px;
  margin-top: 8px;
}
.ac-starter {
  display: grid;
  gap: 4px;
  padding: 12px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease;
}
.ac-starter:hover {
  border-color: var(--brand);
}
.ac-starter span {
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.ac-msg {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
/* 长消息生成中底部实时状态条：克制紧凑，便于长输出时感知阶段与手动校准 */
.ac-msg-live-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  line-height: 1.4;
}
.ac-msg-live-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ac-msg-live-footer.is-brand .ac-phase-tag-dot {
  background: var(--brand);
  animation: ac-phase-pulse 1.2s ease-in-out infinite;
}
.ac-msg-live-footer.is-warning .ac-phase-tag-dot {
  background: var(--warning);
}
.ac-msg-live-footer.is-success .ac-phase-tag-dot {
  background: var(--success);
}
.ac-msg-live-label {
  color: var(--text);
  font-weight: 500;
}
.ac-msg-live-elapsed {
  color: var(--text-faint);
  font-feature-settings: 'tnum';
}
.ac-msg-sync-btn {
  flex-shrink: 0;
  padding: 2px 8px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-2xs);
  line-height: 1.4;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background 0.15s ease;
}
.ac-msg-sync-btn:hover:not(:disabled) {
  border-color: var(--brand);
  background: var(--bg-hover);
  color: var(--brand);
}
.ac-msg-sync-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
@media (prefers-reduced-motion: reduce) {
  .ac-msg-live-footer.is-brand .ac-phase-tag-dot {
    animation: none;
  }
}
/* 上下文压缩提示：对话流中的居中分隔线样式（非普通消息气泡） */
.ac-compact-head {
  display: none;
}
.ac-compact {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  margin: 4px 0;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  line-height: 1.5;
  user-select: none;
}
.ac-compact-line {
  flex: 1 1 auto;
  height: 1px;
  background: var(--line-subtle);
}
.ac-compact-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: 999px;
  background: var(--bg-raised);
  color: var(--text-muted);
  white-space: nowrap;
}
.ac-compact-icon {
  font-size: 11px;
  color: var(--text-faint);
}
.ac-compact-hint {
  color: var(--text-faint);
  font-size: var(--text-2xs);
}
.ac-plan {
  display: grid;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  font-size: var(--text-xs);
}
.ac-plan-row {
  display: flex;
  gap: 6px;
  color: var(--text-muted);
}
.ac-plan-row.is-in_progress {
  color: var(--brand);
}
.ac-plan-row.is-completed {
  color: var(--text-faint);
  text-decoration: line-through;
}
.ac-plan-icon {
  width: 12px;
  flex-shrink: 0;
}
.ac-interrupt {
  padding: 10px;
  border: 1px solid color-mix(in oklch, var(--warning) 40%, transparent);
  border-radius: var(--radius-sm);
  background: var(--warning-soft);
  font-size: var(--text-xs);
}
.ac-interrupt.is-ask {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-color: color-mix(in oklch, var(--brand) 38%, transparent);
  background: var(--bg-surface);
}
.ac-interrupt.is-resolved {
  border-color: var(--line-subtle);
  background: var(--bg-raised);
}
.ac-interrupt p {
  margin: 4px 0 8px;
  color: var(--text);
}
.ac-interrupt.is-ask p {
  margin: 0;
}
.ac-interrupt-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
/* Team 成员徽章、`<teammate-message>` 卡片与 Team 状态栏 */
.job-output-avatar.is-teammate {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--bg-raised);
  border: 1px solid var(--line-strong);
  color: var(--brand);
  font-size: var(--text-2xs);
  font-weight: 700;
}
.ac-member-tag {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in oklch, var(--brand) 35%, transparent);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-2xs);
  font-weight: 600;
  white-space: nowrap;
}
.ac-teammate-head {
  gap: 6px;
}
.ac-teammate-role {
  color: var(--text-strong);
  font-size: var(--text-xs);
  font-weight: 600;
}
.ac-teammate-summary {
  max-width: 420px;
  overflow: hidden;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ac-teammate-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--line-subtle);
  border-left: 3px solid var(--brand);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
}
.ac-teammate-body {
  position: relative;
  font-size: var(--text-xs);
}
.ac-teammate-body.is-collapsed {
  max-height: 220px;
  overflow: hidden;
  mask-image: linear-gradient(to bottom, #000 72%, transparent 100%);
}
.ac-teammate-toggle {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--brand);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
}
.ac-teammate-toggle:hover {
  text-decoration: underline;
}
.ac-team-bar {
  margin-bottom: 8px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  font-size: var(--text-xs);
}
.ac-team-bar-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  width: 100%;
  padding: 5px 10px;
  border: 0;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.ac-team-bar-head:hover {
  background: var(--bg-hover);
}
.ac-team-dot,
.ac-team-member-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}
.ac-team-dot.is-busy,
.ac-team-member-dot.is-running {
  background: var(--brand);
}
.ac-team-dot.is-idle,
.ac-team-member-dot.is-completed {
  background: var(--success);
}
.ac-team-member-dot.is-failed,
.ac-team-member-dot.is-killed {
  background: var(--danger);
}
.ac-team-name {
  color: var(--text-strong);
  font-weight: 600;
}
.ac-team-status-tag {
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-2xs);
}
.ac-team-member-count {
  color: var(--text-muted);
  font-size: var(--text-2xs);
}
.ac-team-inline-dots {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ac-team-inline-member {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-muted);
  font-size: var(--text-2xs);
}
.ac-team-toggle-label {
  margin-left: auto;
  color: var(--brand);
  font-size: var(--text-2xs);
}
.ac-team-members {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 10px 8px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-inset);
}
.ac-team-member-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  font-size: var(--text-2xs);
}
.ac-team-member-name {
  color: var(--text-strong);
  font-weight: 600;
}
.ac-team-member-type,
.ac-team-member-state,
.ac-team-member-tools {
  color: var(--text-muted);
}
.ac-composer {
  display: grid;
  gap: 8px;
  margin-top: 10px;
}
/* 定位上下文：斜杠命令弹层以输入框为锚点向上弹出 */
.ac-composer-input {
  position: relative;
}
.ac-composer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ac-composer-left,
.ac-composer-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
@media (max-width: 900px) {
  .ac-select {
    width: 140px;
  }
  .ac-starters {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
