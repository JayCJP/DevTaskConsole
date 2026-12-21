<script setup lang="ts">
/**
 * 小熊 Agent（/agent）工程驾驶舱工作台（Variant A 精修版）。
 * 结构：可折叠左栏会话轨 | 中栏顶栏 + 置顶审批条 + 可读定宽对话流 + 折叠工具时间线 + 底部输入台 | 右栏 5 维上下文检视面板（<=1360px 自动转为模态滑出抽屉）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ArrowDown,
  ArrowRight,
  Check,
  Close,
  CopyDocument,
  Cpu,
  Delete,
  EditPen,
  Expand,
  Fold,
  FolderOpened,
  Monitor,
  Operation,
  Plus,
  Promotion,
  Refresh,
  Right,
  Timer,
  WarningFilled,
} from '@element-plus/icons-vue'
import type { ActionEvent } from '@openuidev/vue-lang'
import {
  collectMessageText,
  defaultAgentModel,
  type AgentAskAnswers,
  type AgentAskQuestion,
  type AgentMessage,
  type AgentPromptTemplate,
  type AgentSession,
  type AgentToolCall,
  type AgentToolCatalogItem,
} from '@devtask/shared'
import AgentApprovalCard from '../components/agent/AgentApprovalCard.vue'
import AgentMessageParts from '../components/agent/AgentMessageParts.vue'
import AgentStoryCard from '../components/agent/AgentStoryCard.vue'
import ReasoningBlock from '../components/chat/ReasoningBlock.vue'
import TapdStatusPill from '../components/TapdStatusPill.vue'
import AgentMcpPickerPopover from '../components/AgentMcpPickerPopover.vue'
import AgentModelPickerPopover from '../components/AgentModelPickerPopover.vue'
import AgentPromptTemplateBar from '../components/AgentPromptTemplateBar.vue'
import AgentUsageIndicator from '../components/AgentUsageIndicator.vue'
import { useBearAgent } from '../composables/useBearAgent'
import { CHANNELS_UPDATED_EVENT, useChannelStatus } from '../composables/useChannelStatus'
import { WORKSPACES_UPDATED_EVENT } from '../composables/useWorkspaceEvents'
import { useConsoleContext } from '../composables/useConsoleContext'
import { formatAgentChannelSummary } from '../utils/channels'
import { resolveOpenUiApprovalDecision } from '../utils/openui-actions'
import {
  findFirstPlaceholderRange,
  formatMcpToolReference,
  formatToolResultDisplay,
  insertTextAtCursor,
  parseAgentSlashCommand,
  rankPromptTemplates,
  resolveAskQuestions,
  resolveToolDisplayName,
  type AgentSlashCommandItem,
} from '../utils/agent-catalog'
import { partitionToolCalls, toolCallsOf } from '../utils/agent-parts'
import {
  cardKindLabel,
  cardShortId,
  cardTitle,
  cardToRequirement,
  computeApprovalRemainingSec,
  formatAgentTimestamp,
  formatModelDisplayName,
  isReleasedTapdCard,
  resolveLiveContextCard,
  type AgentPreattachQuery,
  type DisplayableContextCard,
} from '../utils/agent-cards'
import { mapMessagesToBubbleItems, mapStagedCardsToAttachmentItems } from '../utils/agent-elx'

const route = useRoute()
const router = useRouter()
const consoleCtx = useConsoleContext()
const agent = useBearAgent()
const channelStatus = useChannelStatus()

/** 左/右栏默认宽度与拖拽边界（px），并持久化至 localStorage */
const DEFAULT_LEFT_WIDTH = 260
const MIN_LEFT_WIDTH = 180
const MAX_LEFT_WIDTH = 460
const DEFAULT_RIGHT_WIDTH = 400
const MIN_RIGHT_WIDTH = 280
const MAX_RIGHT_WIDTH = 680
const MIN_CENTER_WIDTH = 340
const PANEL_GAP_PX = 12
const LEFT_WIDTH_STORAGE_KEY = 'devtask:agent:leftWidth'
const RIGHT_WIDTH_STORAGE_KEY = 'devtask:agent:rightWidth'
const DEFAULT_COMPOSER_HEIGHT = 64
const MIN_COMPOSER_HEIGHT = 56
const MAX_COMPOSER_HEIGHT = 420
const COMPOSER_HEIGHT_STORAGE_KEY = 'devtask:agent:composerHeight'

function clampWidth(value: number, min: number, max: number): number {
  return Math.round(Math.min(Math.max(value, min), Math.max(min, max)))
}

function loadStoredPanelWidth(key: string, fallback: number, min: number, max: number): number {
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return clampWidth(parsed, min, max)
  } catch {
    return fallback
  }
}

function saveStoredPanelWidth(key: string, width: number): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, String(Math.round(width)))
  } catch {
    // 忽略隐私模式或配额异常
  }
}

/** 响应式视口断点：含 216px 全局侧栏，<=1360px 右栏转抽屉，<=768px 左栏同步转抽屉 */
const isNarrowViewport = ref(false)
const isCompactViewport = ref(false)
const leftRailOpen = ref(true)
const rightInspectorOpen = ref(true)
const userToggledInspector = ref(false)
const leftRailWidth = ref(
  loadStoredPanelWidth(LEFT_WIDTH_STORAGE_KEY, DEFAULT_LEFT_WIDTH, MIN_LEFT_WIDTH, MAX_LEFT_WIDTH),
)
const rightRailWidth = ref(
  loadStoredPanelWidth(
    RIGHT_WIDTH_STORAGE_KEY,
    DEFAULT_RIGHT_WIDTH,
    MIN_RIGHT_WIDTH,
    MAX_RIGHT_WIDTH,
  ),
)
const resizingSide = ref<'left' | 'right' | null>(null)
const rootRef = ref<HTMLElement | null>(null)
const composerHeight = ref(
  loadStoredPanelWidth(
    COMPOSER_HEIGHT_STORAGE_KEY,
    DEFAULT_COMPOSER_HEIGHT,
    MIN_COMPOSER_HEIGHT,
    MAX_COMPOSER_HEIGHT,
  ),
)
const resizingComposer = ref(false)
let composerResizeStartY = 0
let composerResizeStartHeight = DEFAULT_COMPOSER_HEIGHT

function computeMaxComposerHeight(): number {
  const vhCap =
    typeof window !== 'undefined' ? Math.round(window.innerHeight * 0.48) : MAX_COMPOSER_HEIGHT
  return Math.max(MIN_COMPOSER_HEIGHT, Math.min(MAX_COMPOSER_HEIGHT, vhCap))
}

function onComposerResizeMove(event: MouseEvent): void {
  if (!resizingComposer.value) return
  // 输入框位于底部：向上拖拽（clientY 减小）增加高度，向下拖拽减小高度
  const deltaY = composerResizeStartY - event.clientY
  composerHeight.value = clampWidth(
    composerResizeStartHeight + deltaY,
    MIN_COMPOSER_HEIGHT,
    computeMaxComposerHeight(),
  )
}

function stopComposerResize(): void {
  if (!resizingComposer.value) return
  resizingComposer.value = false
  window.removeEventListener('mousemove', onComposerResizeMove)
  window.removeEventListener('mouseup', stopComposerResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  saveStoredPanelWidth(COMPOSER_HEIGHT_STORAGE_KEY, composerHeight.value)
}

function startComposerResize(event: MouseEvent): void {
  if (event.button !== 0) return
  resizingComposer.value = true
  composerResizeStartY = event.clientY
  composerResizeStartHeight =
    composerTextareaRef.value?.getBoundingClientRect().height || composerHeight.value
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onComposerResizeMove)
  window.addEventListener('mouseup', stopComposerResize)
}

function resetComposerHeight(): void {
  composerHeight.value = DEFAULT_COMPOSER_HEIGHT
  saveStoredPanelWidth(COMPOSER_HEIGHT_STORAGE_KEY, DEFAULT_COMPOSER_HEIGHT)
}

function onComposerResizerKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 40 : 16
  if (event.key === 'Home') {
    event.preventDefault()
    resetComposerHeight()
    return
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  event.preventDefault()
  const delta = event.key === 'ArrowUp' ? step : -step
  composerHeight.value = clampWidth(
    composerHeight.value + delta,
    MIN_COMPOSER_HEIGHT,
    computeMaxComposerHeight(),
  )
  saveStoredPanelWidth(COMPOSER_HEIGHT_STORAGE_KEY, composerHeight.value)
}

function syncNativeTextareaHeight(): void {
  const el = composerTextareaRef.value
  if (!el) return
  const measured = Math.round(el.getBoundingClientRect().height)
  if (measured >= MIN_COMPOSER_HEIGHT && Math.abs(measured - composerHeight.value) >= 2) {
    composerHeight.value = clampWidth(measured, MIN_COMPOSER_HEIGHT, computeMaxComposerHeight())
    saveStoredPanelWidth(COMPOSER_HEIGHT_STORAGE_KEY, composerHeight.value)
  }
}

const variantLayoutStyle = computed(() => ({
  '--va-left-w': `${leftRailWidth.value}px`,
  '--va-right-w': `${rightRailWidth.value}px`,
}))

let resizeStartX = 0
let resizeStartWidth = 0

function computeDynamicMaxWidth(side: 'left' | 'right'): number {
  const containerWidth = rootRef.value?.getBoundingClientRect().width ?? 0
  if (containerWidth <= 0) return side === 'left' ? MAX_LEFT_WIDTH : MAX_RIGHT_WIDTH
  const leftVisible = leftRailOpen.value && !isCompactViewport.value
  const rightVisible = rightInspectorOpen.value && !isNarrowViewport.value
  const gaps = (leftVisible ? PANEL_GAP_PX : 0) + (rightVisible ? PANEL_GAP_PX : 0)
  if (side === 'left') {
    const other = rightVisible ? rightRailWidth.value : 0
    return Math.min(MAX_LEFT_WIDTH, containerWidth - other - gaps - MIN_CENTER_WIDTH)
  }
  const other = leftVisible ? leftRailWidth.value : 0
  return Math.min(MAX_RIGHT_WIDTH, containerWidth - other - gaps - MIN_CENTER_WIDTH)
}

function onPanelResizeMove(event: MouseEvent): void {
  const side = resizingSide.value
  if (!side) return
  const deltaX = event.clientX - resizeStartX
  if (side === 'left') {
    const maxW = computeDynamicMaxWidth('left')
    leftRailWidth.value = clampWidth(resizeStartWidth + deltaX, MIN_LEFT_WIDTH, maxW)
  } else {
    const maxW = computeDynamicMaxWidth('right')
    rightRailWidth.value = clampWidth(resizeStartWidth - deltaX, MIN_RIGHT_WIDTH, maxW)
  }
}

function stopPanelResize(): void {
  const side = resizingSide.value
  if (!side) return
  resizingSide.value = null
  window.removeEventListener('mousemove', onPanelResizeMove)
  window.removeEventListener('mouseup', stopPanelResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  if (side === 'left') saveStoredPanelWidth(LEFT_WIDTH_STORAGE_KEY, leftRailWidth.value)
  else saveStoredPanelWidth(RIGHT_WIDTH_STORAGE_KEY, rightRailWidth.value)
}

function startPanelResize(side: 'left' | 'right', event: MouseEvent): void {
  if (event.button !== 0) return
  resizingSide.value = side
  resizeStartX = event.clientX
  resizeStartWidth = side === 'left' ? leftRailWidth.value : rightRailWidth.value
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onPanelResizeMove)
  window.addEventListener('mouseup', stopPanelResize)
}

function resetPanelWidth(side: 'left' | 'right'): void {
  if (side === 'left') {
    leftRailWidth.value = DEFAULT_LEFT_WIDTH
    saveStoredPanelWidth(LEFT_WIDTH_STORAGE_KEY, DEFAULT_LEFT_WIDTH)
  } else {
    rightRailWidth.value = DEFAULT_RIGHT_WIDTH
    saveStoredPanelWidth(RIGHT_WIDTH_STORAGE_KEY, DEFAULT_RIGHT_WIDTH)
  }
}

function onResizerKeydown(side: 'left' | 'right', event: KeyboardEvent): void {
  const step = event.shiftKey ? 40 : 16
  if (event.key === 'Home') {
    event.preventDefault()
    resetPanelWidth(side)
    return
  }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  const delta = event.key === 'ArrowRight' ? step : -step
  if (side === 'left') {
    const maxW = computeDynamicMaxWidth('left')
    leftRailWidth.value = clampWidth(leftRailWidth.value + delta, MIN_LEFT_WIDTH, maxW)
    saveStoredPanelWidth(LEFT_WIDTH_STORAGE_KEY, leftRailWidth.value)
  } else {
    const maxW = computeDynamicMaxWidth('right')
    rightRailWidth.value = clampWidth(rightRailWidth.value - delta, MIN_RIGHT_WIDTH, maxW)
    saveStoredPanelWidth(RIGHT_WIDTH_STORAGE_KEY, rightRailWidth.value)
  }
}

const pickerOpen = ref(false)
const pickerQuery = ref('')
const pickerHighlightedIndex = ref(0)
const pickerOpenedByAt = ref(false)
const mcpPickerOpen = ref(false)
const templatePickerOpen = ref(false)
const modelPickerOpen = ref(false)
const mcpOpenedByHash = ref(false)
const templateOpenedBySlash = ref(false)

const expandedMessageCards = ref<Record<string, boolean>>({})
const expandedToolCalls = ref<Record<string, boolean>>({})
const rejectReasonByApproval = ref<Record<string, string>>({})
const approvalSubmittingDecision = ref<Record<string, 'approve' | 'reject'>>({})
const confirmingDeleteSessionId = ref<string | null>(null)
const selectedInspectorCardId = ref('')
/** 离线历史卡移出前的二次确认目标卡片 ID（与会话删除确认气泡互不干扰） */
const confirmingUnpinCardId = ref<string | null>(null)
const isNearBottom = ref(true)
const copiedKey = ref('')
const liveAnnouncement = ref('')
/** 用户消息内联编辑重发状态：正在编辑的消息 ID、草稿、提交中标记 */
const editingMessageId = ref('')
const editingMessageDraft = ref('')
const editingMessageSubmitting = ref(false)
const editingMessageTextareaRef = ref<HTMLTextAreaElement | null>(null)

/** 对话流滚动容器（原生 BubbleList 替代实现） */
const bubbleListRef = ref<HTMLElement | null>(null)
/** 对话流可滚动列表元素 */
const bubbleListScrollerRef = ref<HTMLElement | null>(null)
const streamRef = ref<HTMLElement | null>(null)
const pickerPopRef = ref<HTMLElement | null>(null)
const pickerListRef = ref<HTMLElement | null>(null)
const pickerInputRef = ref<HTMLInputElement | null>(null)
const composerTextareaRef = ref<HTMLTextAreaElement | null>(null)
const leftToggleBtnRef = ref<HTMLButtonElement | null>(null)
const rightToggleBtnRef = ref<HTMLButtonElement | null>(null)
const leftDrawerCloseRef = ref<HTMLButtonElement | null>(null)
const rightDrawerCloseRef = ref<HTMLButtonElement | null>(null)
let savedCursorStart = 0
let savedCursorEnd = 0
let copyResetTimer: ReturnType<typeof setTimeout> | undefined
let streamResizeObserver: ResizeObserver | null = null
let lastDrawerTrigger: 'left' | 'right' | null = null

/** 行内重命名状态 */
const renamingSessionId = ref<string | null>(null)
const renameDraft = ref('')
const renameInputRef = ref<HTMLInputElement | null>(null)

/** 审批超时倒计时实时时钟（每秒刷新一次） */
const nowMs = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined
let narrowMql: MediaQueryList | null = null
let compactMql: MediaQueryList | null = null

/** 提取当前路由的卡片预附着查询参数 */
function readRoutePreattach(): AgentPreattachQuery | undefined {
  const cardId = typeof route.query.cardId === 'string' ? route.query.cardId : undefined
  const storyId = typeof route.query.storyId === 'string' ? route.query.storyId : undefined
  const tapdStoryId =
    typeof route.query.tapdStoryId === 'string' ? route.query.tapdStoryId : undefined
  const workspaceName =
    typeof route.query.workspaceName === 'string' ? route.query.workspaceName : undefined
  if (!cardId && !storyId && !tapdStoryId && !workspaceName) return undefined
  return { cardId, storyId, tapdStoryId, workspaceName }
}

/** 清理一次性的路由预附着查询参数，避免用户移除引用后刷新页面又被重新附着 */
function consumePreattachQuery(): void {
  if (!readRoutePreattach()) return
  const nextQuery = { ...route.query }
  delete nextQuery.cardId
  delete nextQuery.storyId
  delete nextQuery.tapdStoryId
  delete nextQuery.workspaceName
  void router.replace({ path: route.path, query: nextQuery })
}

const agentChannel = computed(() => channelStatus.channels.value.agent)
const agentChannelReady = computed(() => Boolean(agentChannel.value?.ok))
const showMissingKeyBanner = computed(() => channelStatus.loaded.value && !agentChannelReady.value)
const agentChannelSummary = computed(() =>
  agentChannel.value ? formatAgentChannelSummary(agentChannel.value) : '',
)

/** 仅未配置 API Key 时锁定整个输入区；忙态/待审批期间允许用户继续起草下一轮指令 */
const composerInputDisabled = computed(() => showMissingKeyBanner.value)
const canSendMessage = computed(
  () => !showMissingKeyBanner.value && !agent.isBusy.value && Boolean(agent.draftText.value.trim()),
)
const isAwaitingApproval = computed(
  () =>
    agent.pendingApprovals.value.length > 0 ||
    agent.activeSession.value?.status === 'awaiting_approval',
)
const isStreamLoading = computed(
  () =>
    (agent.loading.value || agent.detailLoading.value) && agent.activeMessages.value.length === 0,
)

const showDrawerBackdrop = computed(
  () =>
    (isNarrowViewport.value && rightInspectorOpen.value) ||
    (isCompactViewport.value && leftRailOpen.value),
)

const canCompactContext = computed(() => Boolean(agent.activeSession.value?.sdkSessionId))
const canClearContext = computed(
  () =>
    agent.activeMessages.value.length > 0 ||
    Boolean(agent.activeSession.value?.sdkSessionId) ||
    Boolean(agent.draftText.value.trim()),
)

const starterTemplates = computed(() =>
  rankPromptTemplates(agent.catalogTemplates.value, agent.stagedCards.value).slice(0, 4),
)

const filteredPickerCards = computed(() => {
  const query = pickerQuery.value.trim().toLowerCase()
  return agent.cards.value.filter((card) => {
    if (isReleasedTapdCard(card)) return false
    if (!query) return true
    return (
      cardTitle(card).toLowerCase().includes(query) ||
      cardShortId(card).toLowerCase().includes(query) ||
      card.cardId.toLowerCase().includes(query) ||
      (card.tapd?.tapdStoryId.toLowerCase().includes(query) ?? false) ||
      (card.story?.storyId.toLowerCase().includes(query) ?? false) ||
      (card.workspace?.name.toLowerCase().includes(query) ?? false)
    )
  })
})

const inspectorCard = computed<DisplayableContextCard | undefined>(() => {
  const pinned = agent.sessionPinnedCards.value
  return pinned.find((card) => card.cardId === selectedInspectorCardId.value) ?? pinned[0]
})

const inspectorCardIsLive = computed(() =>
  inspectorCard.value ? agent.isCardLive(inspectorCard.value.cardId) : true,
)

const inspectorCardStaged = computed(() =>
  inspectorCard.value ? agent.stagedCardIds.value.includes(inspectorCard.value.cardId) : false,
)

/** 当前会话是否处于生成/待审批忙态：忙态下禁止移出引用，避免与在途请求竞态 */
const isInspectorBusy = computed(() =>
  agent.activeSessionId.value ? agent.isSessionBusy(agent.activeSessionId.value) : false,
)

/** 是否禁用用户消息的编辑重发入口：会话忙态或未配置 Key 时禁止 */
const isEditResendDisabled = computed(() => isInspectorBusy.value || showMissingKeyBanner.value)

/** 编辑态是否允许提交：内容非空、未在提交且当前可编辑 */
const canSubmitEditMessage = computed(
  () =>
    !isEditResendDisabled.value &&
    !editingMessageSubmitting.value &&
    Boolean(editingMessageDraft.value.trim()),
)

/** 当前卡片是否已钉住在会话中（区别于仅本次 staged） */
const inspectorCardPinned = computed(() =>
  inspectorCard.value
    ? (agent.activeSession.value?.pinnedCardIds ?? []).includes(inspectorCard.value.cardId)
    : false,
)

/** 移出按钮文案：仅本次引用显示「移出本次引用」，否则显示「移出会话引用」 */
const inspectorUnpinLabel = computed(() =>
  inspectorCardPinned.value ? '移出会话引用' : '移出本次引用',
)

/** 移出入口禁用原因（非空时同时作为 tooltip 文案）；null 表示可用 */
const inspectorUnpinDisabledReason = computed<string | null>(() => {
  if (!inspectorCard.value) return '当前没有可移除的引用卡片'
  if (isInspectorBusy.value) return '会话生成中或待审批，暂不能移出引用'
  return null
})

const firstPendingApproval = computed(() => agent.pendingApprovals.value[0])

function formatInstanceStatus(status: 'running' | 'stopped' | 'error' | string): string {
  if (status === 'running') return '运行中'
  if (status === 'error') return '异常'
  return '已停止'
}

function formatSessionModelLabel(modelId: string): string {
  return formatModelDisplayName(modelId, agent.availableModels.value)
}

const activeModelLabel = computed(() =>
  formatModelDisplayName(agent.activeModel.value, agent.availableModels.value),
)

const pendingModelLabel = computed(() =>
  agent.pendingModel.value
    ? formatModelDisplayName(agent.pendingModel.value, agent.availableModels.value)
    : '',
)

const isCustomOrExplicitModel = computed(
  () => (agent.pendingModel.value || agent.activeModel.value) !== defaultAgentModel,
)

function cardHasRiskSignal(card: DisplayableContextCard): boolean {
  if (card.workspace?.repos.some((r) => r.dirty)) return true
  if (card.story?.harnessActive) return true
  if ((card.tapd?.bugReopened ?? 0) > 0) return true
  if (card.instance?.status === 'error') return true
  return false
}

const anyPinnedCardHasRisk = computed(() =>
  agent.sessionPinnedCards.value.some((card) => cardHasRiskSignal(card)),
)

const inspectorDirtyRepoCount = computed(
  () => inspectorCard.value?.workspace?.repos.filter((r) => r.dirty).length ?? 0,
)

function openCardPickerFromInspector(): void {
  if (isNarrowViewport.value && rightInspectorOpen.value) {
    rightInspectorOpen.value = false
  }
  closeAllComposerPopovers()
  pickerOpen.value = true
  pickerQuery.value = ''
  pickerHighlightedIndex.value = 0
  void nextTick(() => pickerInputRef.value?.focus())
}

function syncViewportBreakpoints(): void {
  const nextNarrow = narrowMql?.matches ?? false
  const nextCompact = compactMql?.matches ?? false
  if (nextNarrow && !isNarrowViewport.value) {
    rightInspectorOpen.value = false
  }
  if (nextCompact && !isCompactViewport.value) {
    leftRailOpen.value = false
  }
  isNarrowViewport.value = nextNarrow
  isCompactViewport.value = nextCompact
}

function toggleLeftRail(): void {
  const next = !leftRailOpen.value
  leftRailOpen.value = next
  if (isCompactViewport.value) {
    if (next) {
      lastDrawerTrigger = 'left'
      void nextTick(() => leftDrawerCloseRef.value?.focus())
    } else {
      void nextTick(() => leftToggleBtnRef.value?.focus())
    }
  }
}

function toggleRightInspector(): void {
  userToggledInspector.value = true
  const next = !rightInspectorOpen.value
  rightInspectorOpen.value = next
  if (isNarrowViewport.value) {
    if (next) {
      lastDrawerTrigger = 'right'
      void nextTick(() => rightDrawerCloseRef.value?.focus())
    } else {
      void nextTick(() => rightToggleBtnRef.value?.focus())
    }
  }
}

function closeActiveDrawers(): void {
  const closedRight = isNarrowViewport.value && rightInspectorOpen.value
  const closedLeft = isCompactViewport.value && leftRailOpen.value
  if (closedRight) rightInspectorOpen.value = false
  if (closedLeft) leftRailOpen.value = false
  void nextTick(() => {
    if (lastDrawerTrigger === 'right' || closedRight) {
      rightToggleBtnRef.value?.focus()
    } else if (lastDrawerTrigger === 'left' || closedLeft) {
      leftToggleBtnRef.value?.focus()
    }
    lastDrawerTrigger = null
  })
}

async function copyText(key: string, text: string): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = key
    if (copyResetTimer) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = ''
    }, 1_500)
  } catch {
    // 忽略非安全上下文剪贴板权限拒绝
  }
}

/**
 * 记录内联编辑 textarea 的 DOM 引用，便于进入编辑态后自动聚焦。
 * @param el 模板 ref 回调传入的元素或组件实例
 */
function setEditingMessageTextareaRef(el: unknown): void {
  editingMessageTextareaRef.value = el instanceof HTMLTextAreaElement ? el : null
}

/**
 * 进入某条用户消息的内联编辑态；忙态或未配置 Key 时不允许。
 * @param message 目标用户消息
 */
function startEditMessage(message: AgentMessage): void {
  if (isEditResendDisabled.value) return
  if (message.role !== 'user') return
  editingMessageId.value = message.id
  editingMessageDraft.value = messageTextOf(message)
  void nextTick(() => {
    const el = editingMessageTextareaRef.value
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  })
}

/** 退出内联编辑态并清空草稿 */
function cancelEditMessage(): void {
  editingMessageId.value = ''
  editingMessageDraft.value = ''
}

/**
 * 提交编辑后的消息并重新发送；成功后退出编辑态并滚动到底部，失败保留草稿供重试。
 * @param messageId 被编辑的用户消息 ID
 * @returns Promise<void>
 */
async function submitEditMessage(messageId: string): Promise<void> {
  if (!canSubmitEditMessage.value) return
  editingMessageSubmitting.value = true
  try {
    isNearBottom.value = true
    const ok = await agent.editAndResendMessage(messageId, editingMessageDraft.value)
    if (ok) {
      cancelEditMessage()
      scrollStreamToBottom(true)
    }
  } finally {
    editingMessageSubmitting.value = false
  }
}

/**
 * 编辑框键盘交互：Enter 提交、Shift+Enter 换行、Esc 取消。
 * @param event 键盘事件
 * @param messageId 被编辑的用户消息 ID
 */
function onEditMessageKeydown(event: KeyboardEvent, messageId: string): void {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    cancelEditMessage()
    return
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void submitEditMessage(messageId)
  }
}

function toggleMessageCard(key: string): void {
  expandedMessageCards.value = {
    ...expandedMessageCards.value,
    [key]: !expandedMessageCards.value[key],
  }
  void nextTick(onStreamScroll)
}

function isToolExpanded(tc: AgentToolCall): boolean {
  if (tc.status === 'awaiting_approval') return true
  return Boolean(expandedToolCalls.value[tc.id])
}

function toggleToolCard(tc: AgentToolCall): void {
  if (tc.status === 'awaiting_approval') return
  expandedToolCalls.value = {
    ...expandedToolCalls.value,
    [tc.id]: !expandedToolCalls.value[tc.id],
  }
  void nextTick(onStreamScroll)
}

function getToolDisplay(tc: AgentToolCall): { labelZh: string; shortName: string } {
  return resolveToolDisplayName(tc.toolName, agent.catalogTools.value)
}

function getToolResultView(tc: AgentToolCall): { summary: string; formatted: string } {
  return formatToolResultDisplay(tc.resultPreview)
}

function getApprovalId(tc: AgentToolCall): string {
  return tc.approvalId ?? tc.approval?.approvalId ?? ''
}

function getApprovalRemaining(tc: AgentToolCall): number | undefined {
  return computeApprovalRemainingSec(tc.approval?.expiresAt, nowMs.value)
}

function isApprovalExpired(tc: AgentToolCall): boolean {
  const remaining = getApprovalRemaining(tc)
  return remaining !== undefined && remaining <= 0
}

function isApprovalUrgent(tc: AgentToolCall): boolean {
  const remaining = getApprovalRemaining(tc)
  return remaining !== undefined && remaining <= 60
}

function approveButtonLabel(tc: AgentToolCall): string {
  const approvalId = getApprovalId(tc)
  if (approvalId && agent.approvingIds.value[approvalId]) {
    return approvalSubmittingDecision.value[approvalId] === 'approve' ? '批准中…' : '处理中…'
  }
  const { shortName } = getToolDisplay(tc)
  return tc.source === 'native' ? `批准执行 ${shortName}` : '批准执行'
}

function rejectButtonLabel(tc: AgentToolCall): string {
  const approvalId = getApprovalId(tc)
  if (approvalId && agent.approvingIds.value[approvalId]) {
    return approvalSubmittingDecision.value[approvalId] === 'reject' ? '拒绝中…' : '处理中…'
  }
  return '拒绝执行'
}

function approvalRiskNotice(tc: AgentToolCall): string {
  if (tc.source === 'native') {
    return '原生工具风险：将在本地工作区执行命令或读写文件，请核对目标路径与参数后再批准（超时未确认将自动拒绝）。'
  }
  return '外部写操作风险：将调用控制台 MCP 变更工作区、GitLab 或 DevOps 状态，请核对参数后再批准（超时未确认将自动拒绝）。'
}

function isAskUserQuestionTool(tc: AgentToolCall): boolean {
  return tc.toolName === 'AskUserQuestion'
}

function getAskQuestions(tc: AgentToolCall): AgentAskQuestion[] {
  return resolveAskQuestions(tc)
}

async function submitApprovalDecision(
  tc: AgentToolCall,
  decision: 'approve' | 'reject',
  answers?: AgentAskAnswers,
  explicitReason?: string,
): Promise<void> {
  const approvalId = getApprovalId(tc)
  if (!approvalId || isApprovalExpired(tc)) return
  const reason =
    decision === 'reject' ? (explicitReason ?? rejectReasonByApproval.value[approvalId]) : undefined
  approvalSubmittingDecision.value = { ...approvalSubmittingDecision.value, [approvalId]: decision }
  try {
    const ok = await agent.resolveApproval(approvalId, decision, reason, answers)
    if (ok && decision === 'reject') {
      const next = { ...rejectReasonByApproval.value }
      delete next[approvalId]
      rejectReasonByApproval.value = next
    }
  } finally {
    const nextDec = { ...approvalSubmittingDecision.value }
    delete nextDec[approvalId]
    approvalSubmittingDecision.value = nextDec
  }
}

/**
 * 处理 OpenUI Renderer 抛出的组件动作。
 * 审批类动作按 approvalId 在消息 `parts` 的工具片段中找到对应工具调用后，复用既有 `submitApprovalDecision` 链路，
 * 后端审批逻辑零改动。
 *
 * @param event Renderer 动作事件
 * @param message 触发动作的消息（用于定位其工具调用审批）
 * @returns 无返回值
 */
function handleOpenUiAction(event: ActionEvent, message: AgentMessage): void {
  const params = event.params ?? {}
  const approvalId = typeof params.approvalId === 'string' ? params.approvalId : undefined
  // 显式 params.decision 优先，事件类型正则仅作后备（见 utils/openui-actions）
  const decision = resolveOpenUiApprovalDecision(event.type, params)
  if (!decision) return

  const toolCalls = toolCallsOf(message.parts)
  const target =
    (approvalId && toolCalls.find((tc) => getApprovalId(tc) === approvalId)) ||
    toolCalls.find((tc) => tc.status === 'awaiting_approval')
  if (!target) return
  void submitApprovalDecision(target, decision)
}

const bubbleListItems = computed(() => mapMessagesToBubbleItems(agent.activeMessages.value))
const stagedAttachmentItems = computed(() =>
  mapStagedCardsToAttachmentItems(agent.stagedCards.value),
)

/**
 * 判定消息是否处于流式输出态（用于 OpenUI 片段禁用交互）。
 * @param msg 小熊 Agent 消息
 * @returns 流式中返回 true
 */
function isEntryStreaming(msg: AgentMessage): boolean {
  return msg.status === 'streaming'
}

/**
 * 取消息中需要以 `AgentApprovalCard` 渲染的交互工具（awaiting_approval / AskUserQuestion / 超时审批）。
 * 时间线工具由 `AgentMessageParts` 内部渲染；审批卡保持在本页消息底部。
 * @param msg 小熊 Agent 消息
 * @returns 交互工具数组
 */
function interactiveToolsOf(msg: AgentMessage): AgentToolCall[] {
  return partitionToolCalls(toolCallsOf(msg.parts)).interactiveTools
}

/**
 * 消息体内是否存在工具片段（用于气泡 `has-tools` 装饰类与滚动锚定）。
 * @param msg 小熊 Agent 消息
 * @returns 存在任意工具片段返回 true
 */
function hasMessageTools(msg: AgentMessage): boolean {
  return toolCallsOf(msg.parts).length > 0
}

/**
 * 消息纯文本（由 `collectMessageText` 从 text 片段拼接，用于复制按钮与用户气泡文本）。
 * @param msg 小熊 Agent 消息
 * @returns 纯文本内容；无文本片段返回空串
 */
function messageTextOf(msg: AgentMessage): string {
  return collectMessageText(msg)
}

/**
 * 消息是否需要渲染加载占位：流式中且尚无任何片段（首帧「深度思考中…」占位）。
 * @param msg 小熊 Agent 消息
 * @returns 需要占位返回 true
 */
function isMessageAwaitingFirstPart(msg: AgentMessage): boolean {
  return msg.status === 'streaming' && msg.parts.length === 0
}

/**
 * 在消息引用卡片展开状态之外，`has-tools` / `has-cards` 等装饰类收敛为计算属性，避免模板多条件。
 * @param msg 小熊 Agent 消息
 * @returns 气泡 body 类名对象
 */
function bubbleBodyDecorClass(msg: AgentMessage): Record<string, boolean> {
  return {
    'has-tools': hasMessageTools(msg),
    'has-cards': msg.citedCards.length > 0,
  }
}

/**
 * 为审批卡组件装配全部展示 props，集中复用 AgentView 既有 helper。
 * @param tc 工具调用
 * @returns AgentApprovalCard 的 props 集合
 */
function buildApprovalCardView(tc: AgentToolCall) {
  const approvalId = getApprovalId(tc)
  return {
    toolCall: tc,
    expanded: isToolExpanded(tc),
    urgent: isApprovalUrgent(tc),
    display: getToolDisplay(tc),
    resultView: getToolResultView(tc),
    statusLabel: toolStatusLabel(tc),
    statusPillClass: toolStatusPillClass(tc),
    approvalId,
    expired: isApprovalExpired(tc),
    submitting: Boolean(agent.approvingIds.value[approvalId]),
    submittingDecision: approvalSubmittingDecision.value[approvalId],
    approveLabel: approveButtonLabel(tc),
    rejectLabel: rejectButtonLabel(tc),
    riskNotice: approvalRiskNotice(tc),
    rejectReason: rejectReasonByApproval.value[approvalId] ?? '',
    askQuestions: getAskQuestions(tc),
    copiedKey: copiedKey.value,
  }
}

/** 回到/定位底部按钮的定位样式（复刻 BubbleList 的 back-button-position） */
const backButtonStyle = { right: '18px', bottom: '14px' }

/** 原生滚动列表滚动时更新"是否贴近底部"状态 */
function onBubbleNativeScroll(): void {
  onStreamScroll()
}

function getBubbleMaxWidth(role: 'user' | 'assistant'): string {
  if (isCompactViewport.value) return role === 'user' ? '88%' : '94%'
  return role === 'user' ? '78%' : '90%'
}

function resolveStreamContainerElement(): HTMLElement | null {
  return bubbleListRef.value ?? streamRef.value
}

function scrollToPendingApproval(): void {
  const first = firstPendingApproval.value
  if (!first) return
  const key = getApprovalId(first.toolCall) || first.toolCall.id
  const target = resolveStreamContainerElement()?.querySelector<HTMLElement>(
    `[data-approval-card="${CSS.escape(key)}"]`,
  )
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function syncComposerCursor(): void {
  const el = composerTextareaRef.value
  if (!el) return
  savedCursorStart = el.selectionStart ?? agent.draftText.value.length
  savedCursorEnd = el.selectionEnd ?? savedCursorStart
}

function focusComposer(): void {
  void nextTick(() => {
    const el = composerTextareaRef.value
    if (!el || el.disabled) return
    el.focus()
  })
}

function closeAllComposerPopovers(): void {
  pickerOpen.value = false
  pickerOpenedByAt.value = false
  mcpPickerOpen.value = false
  templatePickerOpen.value = false
  modelPickerOpen.value = false
  mcpOpenedByHash.value = false
  templateOpenedBySlash.value = false
}

function closePopoversAndRestoreFocus(): void {
  closeAllComposerPopovers()
  focusComposer()
}

function handleComposerInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement
  const value = target.value
  agent.draftText.value = value
  savedCursorStart = target.selectionStart ?? value.length
  savedCursorEnd = target.selectionEnd ?? savedCursorStart
  const beforeCursor = value.slice(0, savedCursorStart)

  // 仅在行首或空白字符后触发 @ / # / /，避免输入 #1098412、## 标题或邮箱时误劫持焦点
  if (/(^|[\s\n])@$/.test(beforeCursor)) {
    closeAllComposerPopovers()
    pickerOpenedByAt.value = true
    pickerOpen.value = true
    pickerQuery.value = ''
    pickerHighlightedIndex.value = 0
    void nextTick(() => pickerInputRef.value?.focus())
  } else if (/(^|[\s\n])#$/.test(beforeCursor)) {
    closeAllComposerPopovers()
    mcpOpenedByHash.value = true
    mcpPickerOpen.value = true
  } else if (/(^|[\s\n])\/$/.test(beforeCursor)) {
    closeAllComposerPopovers()
    templateOpenedBySlash.value = true
    templatePickerOpen.value = true
  }
}

function togglePicker(): void {
  const next = !pickerOpen.value
  closeAllComposerPopovers()
  pickerOpen.value = next
  if (pickerOpen.value) {
    pickerQuery.value = ''
    pickerHighlightedIndex.value = 0
    void nextTick(() => pickerInputRef.value?.focus())
  } else {
    focusComposer()
  }
}

function toggleMcpPicker(): void {
  syncComposerCursor()
  const next = !mcpPickerOpen.value
  closeAllComposerPopovers()
  mcpPickerOpen.value = next
  if (!next) focusComposer()
}

function toggleTemplatePicker(): void {
  syncComposerCursor()
  const next = !templatePickerOpen.value
  closeAllComposerPopovers()
  templatePickerOpen.value = next
  if (!next) focusComposer()
}

function toggleModelPicker(): void {
  const next = !modelPickerOpen.value
  closeAllComposerPopovers()
  modelPickerOpen.value = next
  if (!next) focusComposer()
}

async function handleSelectModel(modelId: string): Promise<void> {
  const result = await agent.selectModel(modelId)
  if (result.applied === 'failed') return
  const label = formatModelDisplayName(result.model, agent.availableModels.value)
  if (result.applied === 'queued') {
    liveAnnouncement.value = `已预约下一轮切换为 ${label}`
  } else {
    liveAnnouncement.value = `已切换会话模型为 ${label}`
  }
  closePopoversAndRestoreFocus()
}

function scrollHighlightedPickerIntoView(): void {
  void nextTick(() => {
    const el = pickerListRef.value?.querySelector<HTMLElement>('.va-picker-item.is-highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onPickerKeydown(event: KeyboardEvent): void {
  const list = filteredPickerCards.value
  if (event.key === 'Escape') {
    event.preventDefault()
    closePopoversAndRestoreFocus()
    return
  }
  if (list.length === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    pickerHighlightedIndex.value = (pickerHighlightedIndex.value + 1) % list.length
    scrollHighlightedPickerIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    pickerHighlightedIndex.value = (pickerHighlightedIndex.value - 1 + list.length) % list.length
    scrollHighlightedPickerIntoView()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const picked = list[pickerHighlightedIndex.value] ?? list[0]
    if (picked) pickCard(picked)
  }
}

function onDocumentPointerDownForPicker(event: MouseEvent): void {
  if (!pickerOpen.value) return
  const target = event.target as Node | null
  if (target && pickerPopRef.value && !pickerPopRef.value.contains(target)) {
    pickerOpen.value = false
    pickerOpenedByAt.value = false
  }
}

function onDocumentKeydownGlobal(event: KeyboardEvent): void {
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'm') {
    event.preventDefault()
    toggleModelPicker()
    return
  }
  if (event.key !== 'Escape') return
  if (confirmingDeleteSessionId.value) {
    event.preventDefault()
    confirmingDeleteSessionId.value = null
    return
  }
  if (confirmingUnpinCardId.value) {
    event.preventDefault()
    confirmingUnpinCardId.value = null
    return
  }
  if (pickerOpen.value || modelPickerOpen.value) {
    event.preventDefault()
    closePopoversAndRestoreFocus()
    return
  }
  if (showDrawerBackdrop.value) {
    event.preventDefault()
    closeActiveDrawers()
  }
}

function onInspectorTablistKeydown(event: KeyboardEvent): void {
  const list = agent.sessionPinnedCards.value
  if (list.length === 0) return
  if (event.key === 'Delete' || event.key === 'Backspace') {
    const target = inspectorCard.value
    if (!target) return
    event.preventDefault()
    void requestUnpinInspectorCard(target)
    return
  }
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
  event.preventDefault()
  const idx = list.findIndex((c) => c.cardId === inspectorCard.value?.cardId)
  const delta = event.key === 'ArrowRight' ? 1 : -1
  const next = list[(idx + delta + list.length) % list.length]
  if (next) selectedInspectorCardId.value = next.cardId
}

/**
 * 请求移出一张引用卡片：离线历史卡先弹二次确认，其余直接进入移除流程。
 * @param card 目标展示卡片
 */
function requestUnpinInspectorCard(card: DisplayableContextCard): void {
  if (inspectorUnpinDisabledReason.value) return
  if (!agent.isCardLive(card.cardId)) {
    confirmingUnpinCardId.value = confirmingUnpinCardId.value === card.cardId ? null : card.cardId
    return
  }
  confirmingUnpinCardId.value = null
  void unpinInspectorCard(card.cardId)
}

/**
 * 执行移出引用：记录旧状态用于撤销，乐观调用 composable 移除，
 * 成功后前移选中项并在空态保持右栏打开，同时弹出可撤销提示。
 * @param cardId 目标卡片 ID
 */
async function unpinInspectorCard(cardId: string): Promise<void> {
  const sessionId = agent.activeSessionId.value
  if (!sessionId || isInspectorBusy.value) return
  const previousPinned = [...(agent.activeSession.value?.pinnedCardIds ?? [])]
  const previousStaged = [...agent.stagedCardIds.value]
  const currentIndex = agent.sessionPinnedCards.value.findIndex((c) => c.cardId === cardId)
  const remaining = agent.sessionPinnedCards.value.filter((c) => c.cardId !== cardId)

  try {
    const result = await agent.unpinCard(cardId)
    if (!result.removed) return

    // 选中项前移：优先原索引下一张，否则回退到上一张（列表已移除目标）
    const nextCard = remaining[Math.min(currentIndex, remaining.length - 1)]
    if (nextCard) {
      selectedInspectorCardId.value = nextCard.cardId
    } else {
      // 移除最后一张：保持右栏打开，复用现有空态与「引用需求上下文卡」CTA
      selectedInspectorCardId.value = ''
      userToggledInspector.value = true
    }
    confirmingUnpinCardId.value = null

    consoleCtx.actionToasts.notify(result.pinned ? '已移出会话引用' : '已移出本次引用', 'success', {
      actionLabel: '撤销',
      onAction: () => {
        void agent.restorePinned(sessionId, previousPinned, previousStaged)
      },
    })
  } catch {
    // unpinCard 内部已回滚并通过 setError 登记重试入口，这里避免未捕获异常
  }
}

/**
 * 离线历史卡二次确认后执行移出。
 * @param cardId 目标卡片 ID
 */
async function confirmUnpinInspectorCard(cardId: string): Promise<void> {
  confirmingUnpinCardId.value = null
  await unpinInspectorCard(cardId)
}

function pickCard(card: DisplayableContextCard): void {
  agent.stageCard(card.cardId)
  selectedInspectorCardId.value = card.cardId
  if (!isNarrowViewport.value) {
    rightInspectorOpen.value = true
  }
  if (pickerOpenedByAt.value) {
    const draft = agent.draftText.value
    const start = Math.max(0, Math.min(savedCursorStart, draft.length))
    if (start > 0 && draft[start - 1] === '@') {
      agent.draftText.value = `${draft.slice(0, start - 1)}${draft.slice(start)}`
      savedCursorStart = start - 1
      savedCursorEnd = start - 1
    }
  }
  closePopoversAndRestoreFocus()
}

function pickMcpTool(tool: AgentToolCatalogItem): void {
  const snippet = formatMcpToolReference(tool)
  const draft = agent.draftText.value
  const start = savedCursorStart > draft.length ? draft.length : savedCursorStart
  const end = savedCursorEnd > draft.length ? draft.length : savedCursorEnd
  const { text, nextCursor } = insertTextAtCursor(
    draft,
    snippet,
    start,
    end,
    mcpOpenedByHash.value ? '#' : undefined,
  )
  agent.draftText.value = text
  closeAllComposerPopovers()
  void nextTick(() => {
    const el = composerTextareaRef.value
    if (!el || el.disabled) return
    el.focus()
    el.setSelectionRange(nextCursor, nextCursor)
    savedCursorStart = nextCursor
    savedCursorEnd = nextCursor
  })
}

function applyPromptTemplate(template: AgentPromptTemplate): void {
  const draft = agent.draftText.value
  let nextText: string
  let offset = 0
  if (!draft.trim() || (templateOpenedBySlash.value && draft.trim() === '/')) {
    nextText = template.prompt
  } else if (templateOpenedBySlash.value) {
    const start = Math.max(0, Math.min(savedCursorStart, draft.length))
    const end = Math.max(start, Math.min(savedCursorEnd, draft.length))
    const { text, nextCursor } = insertTextAtCursor(draft, template.prompt, start, end, '/')
    nextText = text
    offset = nextCursor - template.prompt.length
  } else {
    const cleaned = draft.trimEnd()
    nextText = cleaned ? `${cleaned}\n${template.prompt}` : template.prompt
    offset = cleaned ? cleaned.length + 1 : 0
  }
  agent.draftText.value = nextText
  closeAllComposerPopovers()
  void nextTick(() => {
    const el = composerTextareaRef.value
    if (!el || el.disabled) return
    el.focus()
    const placeholder = findFirstPlaceholderRange(template.prompt)
    if (placeholder) {
      el.setSelectionRange(offset + placeholder.start, offset + placeholder.end)
      savedCursorStart = offset + placeholder.start
      savedCursorEnd = offset + placeholder.end
    } else {
      el.setSelectionRange(nextText.length, nextText.length)
      savedCursorStart = nextText.length
      savedCursorEnd = nextText.length
    }
  })
}

async function runSlashCommand(
  commandId: AgentSlashCommandItem['id'],
  options: { instructions?: string; fromDraft?: boolean; stripSlashTrigger?: boolean } = {},
): Promise<void> {
  const previousDraft = agent.draftText.value
  if (options.stripSlashTrigger) {
    const start = Math.max(0, Math.min(savedCursorStart, previousDraft.length))
    if (start > 0 && previousDraft[start - 1] === '/') {
      agent.draftText.value = `${previousDraft.slice(0, start - 1)}${previousDraft.slice(start)}`
    }
  } else if (options.fromDraft) {
    agent.draftText.value = ''
  }

  closeAllComposerPopovers()

  if (commandId === 'clear') {
    const ok = await agent.clearActiveContext()
    if (ok) {
      agent.draftText.value = ''
      liveAnnouncement.value = '已清空当前会话上下文'
      focusComposer()
    } else if (options.fromDraft) {
      agent.draftText.value = previousDraft
    }
    return
  }

  isNearBottom.value = true
  const ok = await agent.compactContext(options.instructions)
  if (!ok && options.fromDraft) {
    agent.draftText.value = previousDraft
  }
  if (ok) {
    liveAnnouncement.value = '已完成当前会话上下文压缩'
    scrollStreamToBottom(true)
  }
}

async function handleSendMessage(): Promise<void> {
  if (!canSendMessage.value) return
  const parsedCommand = parseAgentSlashCommand(agent.draftText.value)
  if (parsedCommand) {
    await runSlashCommand(parsedCommand.type, {
      instructions: parsedCommand.type === 'compact' ? parsedCommand.instructions : undefined,
      fromDraft: true,
    })
    return
  }
  closeAllComposerPopovers()
  isNearBottom.value = true
  await agent.sendMessage()
  scrollStreamToBottom(true)
}

function onComposerKeydown(event: KeyboardEvent): void {
  if (
    event.key === 'Escape' &&
    (pickerOpen.value || mcpPickerOpen.value || templatePickerOpen.value || modelPickerOpen.value)
  ) {
    closePopoversAndRestoreFocus()
    return
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void handleSendMessage()
  }
}

function selectSessionAndCloseDrawer(sessionId: string): void {
  confirmingDeleteSessionId.value = null
  isNearBottom.value = true
  void agent.selectSession(sessionId).then(() => scrollStreamToBottom(true))
  if (isCompactViewport.value) {
    leftRailOpen.value = false
  }
}

function startRename(session: AgentSession): void {
  confirmingDeleteSessionId.value = null
  renamingSessionId.value = session.id
  renameDraft.value = session.title
  void nextTick(() => {
    const input = renameInputRef.value
    if (Array.isArray(input)) {
      input[0]?.focus()
      input[0]?.select()
    } else {
      input?.focus()
      input?.select()
    }
  })
}

function cancelRename(): void {
  renamingSessionId.value = null
  renameDraft.value = ''
}

async function commitRename(session: AgentSession): Promise<void> {
  if (renamingSessionId.value !== session.id) return
  const nextTitle = renameDraft.value.trim()
  renamingSessionId.value = null
  renameDraft.value = ''
  if (!nextTitle || nextTitle === session.title) return
  await agent.renameSession(session.id, nextTitle)
}

function requestDeleteSession(session: AgentSession): void {
  renamingSessionId.value = null
  confirmingDeleteSessionId.value =
    confirmingDeleteSessionId.value === session.id ? null : session.id
}

async function confirmDeleteSession(sessionId: string): Promise<void> {
  const ok = await agent.deleteSession(sessionId)
  if (ok || confirmingDeleteSessionId.value === sessionId) {
    confirmingDeleteSessionId.value = null
  }
}

async function openCardDetailDrawer(card: DisplayableContextCard): Promise<void> {
  const initialLive = resolveLiveContextCard(card, agent.cards.value)
  const initialReq = cardToRequirement(initialLive)
  const openPromise = consoleCtx.openRequirement(initialReq)
  await agent.refreshCards()
  const latestLive = resolveLiveContextCard(card, agent.cards.value)
  if (
    consoleCtx.selectedRequirement.value &&
    consoleCtx.selectedRequirement.value.storyId === initialReq.storyId &&
    latestLive !== initialLive
  ) {
    consoleCtx.selectedRequirement.value = cardToRequirement(latestLive)
  }
  await openPromise
}

function focusInspectorCard(cardId: string): void {
  selectedInspectorCardId.value = cardId
  userToggledInspector.value = true
  rightInspectorOpen.value = true
  if (isNarrowViewport.value) {
    lastDrawerTrigger = 'right'
    void nextTick(() => rightDrawerCloseRef.value?.focus())
  }
}

function toolStatusLabel(tc: AgentToolCall): string {
  const isAsk = isAskUserQuestionTool(tc)
  if (tc.status === 'awaiting_approval') {
    const remaining = getApprovalRemaining(tc)
    if (remaining === undefined) return isAsk ? '等待答复' : '等待确认'
    const prefix = isAsk ? '等待答复' : '等待确认'
    return remaining > 0 ? `${prefix} ${remaining}s` : '已超时处理中…'
  }
  if (tc.approval?.status === 'timed_out') return '已超时拒绝'
  if (tc.status === 'approved') return isAsk ? '已提交答复' : '已批准执行'
  if (tc.status === 'rejected') return isAsk ? '已跳过' : '已拒绝'
  if (tc.status === 'aborted') return '已中断'
  if (tc.status === 'running') return '执行中…'
  return tc.risk === 'read_auto' || tc.risk === 'local_low' ? '自动完成' : '已完成'
}

function toolStatusPillClass(tc: AgentToolCall): string {
  if (tc.status === 'awaiting_approval') {
    return isApprovalUrgent(tc) ? 'is-err' : 'is-warn'
  }
  if (tc.status === 'running') return 'is-brand'
  if (tc.status === 'rejected' || tc.status === 'aborted' || tc.error) return 'is-err'
  return 'is-ok'
}

function sessionStatusLabel(status: AgentSession['status']): string {
  if (status === 'streaming') return '生成中'
  if (status === 'awaiting_approval') return '待审批'
  if (status === 'aborted') return '已中断'
  return ''
}

function onStreamScroll(): void {
  const el = bubbleListScrollerRef.value ?? streamRef.value
  if (!el) return
  isNearBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 64
}

function scrollStreamToBottom(force = false): void {
  if (!force && !isNearBottom.value) return
  void nextTick(() => {
    const el = bubbleListScrollerRef.value ?? streamRef.value
    if (!el) return
    el.scrollTop = el.scrollHeight
    isNearBottom.value = true
  })
}

function onChannelsUpdated(): void {
  void channelStatus.load()
}

/**
 * 工作区变更事件：刷新共享工作区列表、看板下拉与需求卡片。
 * consoleCtx 来自 ConsoleShell provide，其它页面注入同一实例，列表会自动更新。
 */
function onWorkspacesUpdated(): void {
  void consoleCtx.refreshWorkspacesAndBoard(true)
  void consoleCtx.board.load(true)
  void agent.refreshCards()
}

watch(pickerQuery, () => {
  pickerHighlightedIndex.value = 0
})

/** 切换会话时退出编辑态，避免草稿串到其它会话 */
watch(
  () => agent.activeSessionId.value,
  () => cancelEditMessage(),
)

watch(pickerOpen, (isOpen) => {
  if (isOpen) {
    void nextTick(() => {
      document.addEventListener('mousedown', onDocumentPointerDownForPicker)
    })
  } else {
    document.removeEventListener('mousedown', onDocumentPointerDownForPicker)
  }
})

// 仅在关键状态跃迁时更新独立读屏播报区，避免流式逐字或每秒倒计时刷屏
watch(
  () => agent.activeSession.value?.status,
  (status, prev) => {
    if (!status || status === prev) return
    if (status === 'streaming') liveAnnouncement.value = '小熊 Agent 开始生成回复'
    else if (status === 'awaiting_approval') {
      liveAnnouncement.value = `收到 ${agent.pendingApprovals.value.length || 1} 项高风险操作待审批`
      void nextTick(scrollToPendingApproval)
    } else if (status === 'aborted') liveAnnouncement.value = '本轮对话已中止'
    else if (status === 'idle' && (prev === 'streaming' || prev === 'awaiting_approval')) {
      liveAnnouncement.value = '小熊 Agent 回复已完成'
    }
  },
)

// 监听路由查询参数变化（例如在当前页打开需求详情抽屉后点击「交给小熊」）
watch(
  () => [
    route.query.cardId,
    route.query.storyId,
    route.query.tapdStoryId,
    route.query.workspaceName,
  ],
  () => {
    const preattach = readRoutePreattach()
    if (!preattach) return
    const matched = agent.applyRoutePreattach(preattach)
    if (matched) {
      selectedInspectorCardId.value = matched
      if (!isNarrowViewport.value) rightInspectorOpen.value = true
      consumePreattachQuery()
    }
  },
)

// 当引用卡片列表变化时同步默认选中的右侧检视标签，并在大屏无卡片时默认收起以释放中栏宽度
watch(
  () => agent.sessionPinnedCards.value,
  (pinned) => {
    if (pinned.length === 0) {
      selectedInspectorCardId.value = ''
      if (!userToggledInspector.value && !isNarrowViewport.value) {
        rightInspectorOpen.value = false
      }
      return
    }
    if (!userToggledInspector.value && !isNarrowViewport.value) {
      rightInspectorOpen.value = true
    }
    if (!pinned.some((card) => card.cardId === selectedInspectorCardId.value)) {
      selectedInspectorCardId.value = pinned[0]!.cardId
    }
  },
  { immediate: true },
)

// 流式增量或新消息到达时，仅在用户停留在底部附近时自动贴底
// 滚动信号由 parts 决定：总文本长度 + 片段数 + 工具数（等价于原 content.length / toolCalls.length）
const streamScrollSignal = computed(() => {
  const msgs = agent.activeMessages.value
  const last = msgs[msgs.length - 1]
  const textLength = last ? collectMessageText(last).length : 0
  return {
    key: `${agent.activeSessionId.value}:${msgs.length}`,
    textLength,
    partCount: last?.parts.length ?? 0,
    toolCount: last ? toolCallsOf(last.parts).length : 0,
  }
})
watch(streamScrollSignal, () => {
  scrollStreamToBottom(false)
})

onMounted(async () => {
  narrowMql = window.matchMedia('(max-width: 1360px)')
  compactMql = window.matchMedia('(max-width: 768px)')
  syncViewportBreakpoints()
  if (isNarrowViewport.value) rightInspectorOpen.value = false
  if (isCompactViewport.value) leftRailOpen.value = false
  narrowMql.addEventListener('change', syncViewportBreakpoints)
  compactMql.addEventListener('change', syncViewportBreakpoints)

  if (typeof ResizeObserver !== 'undefined' && streamRef.value) {
    streamResizeObserver = new ResizeObserver(() => {
      onStreamScroll()
    })
    streamResizeObserver.observe(streamRef.value)
  }

  clockTimer = setInterval(() => {
    nowMs.value = Date.now()
  }, 1_000)
  window.addEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)
  window.addEventListener(WORKSPACES_UPDATED_EVENT, onWorkspacesUpdated)
  document.addEventListener('keydown', onDocumentKeydownGlobal)

  const preattach = readRoutePreattach()
  await Promise.all([channelStatus.load(), agent.initialize(preattach)])
  if (preattach) {
    const stagedFirst = agent.stagedCardIds.value[agent.stagedCardIds.value.length - 1]
    if (stagedFirst) {
      selectedInspectorCardId.value = stagedFirst
      if (!isNarrowViewport.value) rightInspectorOpen.value = true
    }
    consumePreattachQuery()
  }
  scrollStreamToBottom(true)
})

onBeforeUnmount(() => {
  stopPanelResize()
  stopComposerResize()
  if (clockTimer) clearInterval(clockTimer)
  if (copyResetTimer) clearTimeout(copyResetTimer)
  streamResizeObserver?.disconnect()
  narrowMql?.removeEventListener('change', syncViewportBreakpoints)
  compactMql?.removeEventListener('change', syncViewportBreakpoints)
  window.removeEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)
  window.removeEventListener(WORKSPACES_UPDATED_EVENT, onWorkspacesUpdated)
  document.removeEventListener('keydown', onDocumentKeydownGlobal)
  document.removeEventListener('mousedown', onDocumentPointerDownForPicker)
  agent.dispose()
})
</script>

<template>
  <div
    ref="rootRef"
    class="variant-a"
    :class="{
      'no-left': !leftRailOpen,
      'no-right': !rightInspectorOpen,
      'is-resizing': resizingSide !== null,
    }"
    :style="variantLayoutStyle"
  >
    <!-- 左/中栏间隔拖拽条：精确覆盖 12px 间距，支持鼠标拖拽、键盘微调与双击复位 -->
    <div
      v-if="leftRailOpen && !isCompactViewport"
      class="va-resizer is-left"
      :class="{ 'is-dragging': resizingSide === 'left' }"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-label="调整左侧会话列表宽度"
      :aria-valuemin="MIN_LEFT_WIDTH"
      :aria-valuemax="MAX_LEFT_WIDTH"
      :aria-valuenow="leftRailWidth"
      title="拖拽调整左栏宽度，双击恢复默认 260px"
      @mousedown.prevent="startPanelResize('left', $event)"
      @dblclick="resetPanelWidth('left')"
      @keydown="onResizerKeydown('left', $event)"
    />

    <!-- 中/右栏间隔拖拽条：精确覆盖 12px 间距，支持鼠标拖拽、键盘微调与双击复位 -->
    <div
      v-if="rightInspectorOpen && !isNarrowViewport"
      class="va-resizer is-right"
      :class="{ 'is-dragging': resizingSide === 'right' }"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-label="调整右侧上下文面板宽度"
      :aria-valuemin="MIN_RIGHT_WIDTH"
      :aria-valuemax="MAX_RIGHT_WIDTH"
      :aria-valuenow="rightRailWidth"
      title="拖拽调整右栏宽度，双击恢复默认 400px"
      @mousedown.prevent="startPanelResize('right', $event)"
      @dblclick="resetPanelWidth('right')"
      @keydown="onResizerKeydown('right', $event)"
    />
    <!-- 独立关键节点读屏播报区：不随流式 token 或倒计时刷屏 -->
    <div class="sr-only" aria-live="polite" aria-atomic="true">{{ liveAnnouncement }}</div>

    <!-- 窄屏抽屉遮罩 -->
    <div
      v-if="showDrawerBackdrop"
      class="va-drawer-backdrop"
      aria-hidden="true"
      @click="closeActiveDrawers"
    />

    <!-- 左栏：多会话列表（桌面可折叠，<=768px 为左侧模态抽屉） -->
    <aside
      v-if="leftRailOpen"
      class="va-sessions"
      :inert="isNarrowViewport && rightInspectorOpen"
      :role="isCompactViewport ? 'dialog' : undefined"
      :aria-modal="isCompactViewport ? 'true' : undefined"
      aria-label="会话列表"
    >
      <div class="va-rail-head">
        <span class="va-rail-title">会话列表</span>
        <div class="va-rail-head-actions">
          <button type="button" class="va-btn-mini" @click="agent.createSession()">
            <el-icon><Plus /></el-icon>新建
          </button>
          <button
            v-if="isCompactViewport"
            ref="leftDrawerCloseRef"
            type="button"
            class="va-icon-btn"
            aria-label="收起会话列表"
            @click="closeActiveDrawers"
          >
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>

      <div class="va-session-list">
        <div
          v-if="agent.loading.value && agent.sessions.value.length === 0"
          class="va-rail-skeleton"
          aria-busy="true"
        >
          <div v-for="n in 4" :key="n" class="va-skeleton-bar" />
        </div>
        <div v-else-if="agent.sessions.value.length === 0" class="va-empty-small">
          暂无会话，点击上方「新建」开始对话。
        </div>

        <div
          v-for="sess in agent.sessions.value"
          :key="sess.id"
          class="va-session-item"
          :class="{
            active: sess.id === agent.activeSessionId.value,
            'is-confirming': confirmingDeleteSessionId === sess.id,
            'is-deleting': Boolean(agent.deletingSessionIds.value[sess.id]),
          }"
        >
          <div class="va-session-row">
            <template v-if="renamingSessionId === sess.id">
              <span
                class="va-status-dot"
                :class="{
                  'is-warn': sess.status === 'awaiting_approval',
                  'is-brand': sess.status === 'streaming',
                  'is-err': sess.status === 'aborted',
                }"
                aria-hidden="true"
              />
              <input
                ref="renameInputRef"
                v-model="renameDraft"
                type="text"
                class="va-rename-input"
                aria-label="重命名会话"
                @keydown.enter.prevent="commitRename(sess)"
                @keydown.escape.prevent="cancelRename"
                @blur="commitRename(sess)"
              />
            </template>
            <template v-else>
              <button
                type="button"
                class="va-session-select"
                :disabled="Boolean(agent.deletingSessionIds.value[sess.id])"
                :aria-current="sess.id === agent.activeSessionId.value ? 'true' : undefined"
                @click="selectSessionAndCloseDrawer(sess.id)"
                @dblclick="startRename(sess)"
              >
                <span
                  class="va-status-dot"
                  :class="{
                    'is-warn': sess.status === 'awaiting_approval',
                    'is-brand': sess.status === 'streaming',
                    'is-err': sess.status === 'aborted',
                  }"
                  aria-hidden="true"
                />
                <span class="va-session-title" :title="sess.title">{{ sess.title }}</span>
              </button>

              <div class="va-session-actions">
                <button
                  type="button"
                  class="va-icon-btn"
                  title="重命名会话"
                  aria-label="重命名会话"
                  :disabled="Boolean(agent.deletingSessionIds.value[sess.id])"
                  @click="startRename(sess)"
                >
                  <el-icon><EditPen /></el-icon>
                </button>
                <button
                  type="button"
                  class="va-icon-del"
                  title="删除会话"
                  aria-label="删除会话"
                  :disabled="Boolean(agent.deletingSessionIds.value[sess.id])"
                  @click="requestDeleteSession(sess)"
                >
                  <el-icon><Delete /></el-icon>
                </button>
              </div>
            </template>
          </div>

          <div class="va-session-meta">
            <span class="va-session-model" :title="sess.model">
              {{ formatSessionModelLabel(sess.model) }}
            </span>
            <span
              v-if="agent.deletingSessionIds.value[sess.id]"
              class="va-session-state-text is-err"
            >
              删除中…
            </span>
            <span v-else-if="sessionStatusLabel(sess.status)" class="va-session-state-text">
              {{ sessionStatusLabel(sess.status) }}
            </span>
            <span class="tabular">{{ formatAgentTimestamp(sess.updatedAt) }}</span>
          </div>

          <!-- P0 行内安全删除确认条：支持 Esc 取消，暗色高对比 -->
          <div v-if="confirmingDeleteSessionId === sess.id" class="va-delete-confirm" role="alert">
            <span class="va-delete-confirm-text">
              {{
                agent.isSessionBusy(sess.id)
                  ? '该会话正在运行，确定中止并删除？'
                  : '确认删除此会话及记录？'
              }}
            </span>
            <div class="va-delete-confirm-actions">
              <button
                type="button"
                class="va-btn-danger-mini"
                :disabled="Boolean(agent.deletingSessionIds.value[sess.id])"
                @click="confirmDeleteSession(sess.id)"
              >
                {{
                  agent.deletingSessionIds.value[sess.id]
                    ? '删除中…'
                    : agent.isSessionBusy(sess.id)
                      ? '中止并删除'
                      : '确认删除'
                }}
              </button>
              <button
                type="button"
                class="va-btn-cancel-mini"
                :disabled="Boolean(agent.deletingSessionIds.value[sess.id])"
                @click="confirmingDeleteSessionId = null"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="va-channel-box">
        <div class="va-channel-row">
          <span
            class="va-status-dot"
            :class="!channelStatus.loaded.value ? '' : agentChannelReady ? 'is-live' : 'is-err'"
            aria-hidden="true"
          />
          <span>
            {{
              !channelStatus.loaded.value
                ? '正在检查小熊通道…'
                : agentChannelReady
                  ? '小熊 Agent 通道已就绪'
                  : '小熊 Agent 未配置 Key'
            }}
          </span>
        </div>
        <p v-if="agentChannelSummary" class="va-channel-summary" :title="agentChannelSummary">
          {{ agentChannelSummary }}
        </p>
        <RouterLink to="/tools" class="va-link-btn">配置凭证与模型 →</RouterLink>
      </div>
    </aside>

    <!-- 中栏：对话主流 -->
    <section class="va-chat" :inert="showDrawerBackdrop">
      <header class="va-chat-bar">
        <div class="va-chat-title-group">
          <button
            ref="leftToggleBtnRef"
            type="button"
            class="va-icon-btn va-rail-toggle"
            :title="leftRailOpen ? '收起会话列表' : '展开会话列表'"
            :aria-label="leftRailOpen ? '收起会话列表' : '展开会话列表'"
            :aria-expanded="leftRailOpen"
            @click="toggleLeftRail"
          >
            <el-icon><Fold v-if="leftRailOpen" /><Expand v-else /></el-icon>
          </button>
          <h1 class="va-chat-title">
            {{ agent.activeSession.value?.title ?? '小熊 Agent' }}
          </h1>
          <!-- 置顶审批横幅已展示时不重复在顶栏再叠一个待审批胶囊 -->
          <span
            v-if="agent.activeSession.value?.status === 'streaming' && !firstPendingApproval"
            class="va-pill va-pill-brand"
          >
            生成中…
          </span>
          <span
            v-else-if="agent.activeSession.value?.status === 'aborted' && !firstPendingApproval"
            class="va-pill va-pill-muted"
          >
            已中断
          </span>
        </div>
        <div class="va-chat-controls">
          <AgentUsageIndicator
            :usage="agent.activeSession.value?.usage"
            :active-model="agent.activeModel.value"
            :model-capabilities="agent.catalogModels.value"
            :model-options="agent.availableModels.value"
            :busy="agent.isBusy.value"
            :can-compact="canCompactContext"
            :can-clear="canClearContext"
            @compact="runSlashCommand('compact')"
            @clear="runSlashCommand('clear')"
          />
          <button
            ref="rightToggleBtnRef"
            type="button"
            class="va-btn-ghost"
            :aria-expanded="rightInspectorOpen"
            :title="
              !rightInspectorOpen && anyPinnedCardHasRisk
                ? '已引用需求存在未提交改动、重开缺陷或发布门控，建议展开核对'
                : '展开或收起右侧 5 维上下文检视面板'
            "
            @click="toggleRightInspector"
          >
            <span
              v-if="!rightInspectorOpen && anyPinnedCardHasRisk"
              class="va-status-dot is-warn"
              aria-hidden="true"
            />
            <span>{{ rightInspectorOpen ? '收起上下文' : '上下文面板' }}</span>
            <span class="mono tabular va-btn-count">{{
              agent.sessionPinnedCards.value.length
            }}</span>
          </button>
        </div>
      </header>

      <!-- 置顶待审批提醒条：防止审批卡片滑出视口后被遗漏超时 -->
      <div
        v-if="firstPendingApproval"
        class="va-banner-approval"
        :class="{ 'is-urgent': isApprovalUrgent(firstPendingApproval.toolCall) }"
        role="alert"
      >
        <el-icon aria-hidden="true"><WarningFilled /></el-icon>
        <span class="va-banner-approval-text">
          <strong>
            {{
              isAskUserQuestionTool(firstPendingApproval.toolCall)
                ? `${agent.pendingApprovals.value.length} 项提问待你答复：`
                : `${agent.pendingApprovals.value.length} 项高风险操作待审批：`
            }}
          </strong>
          {{ getToolDisplay(firstPendingApproval.toolCall).labelZh }}
          <span class="mono tabular" aria-live="off">
            ({{ toolStatusLabel(firstPendingApproval.toolCall) }})
          </span>
        </span>
        <button type="button" class="va-btn-mini" @click="scrollToPendingApproval">
          {{
            isAskUserQuestionTool(firstPendingApproval.toolCall) ? '定位到提问卡' : '定位到审批卡'
          }}
        </button>
      </div>

      <div v-if="showMissingKeyBanner" class="va-banner-warn" role="status">
        <el-icon aria-hidden="true"><WarningFilled /></el-icon>
        <span>
          尚未配置 <code class="va-inline-code">CODEBUDDY_API_KEY</code>，请前往
          <RouterLink to="/tools" class="va-banner-link">「连接与配置 (/tools)」</RouterLink>
          完成配置后再发送对话。
        </span>
      </div>

      <div v-if="agent.error.value" class="va-banner-err" role="alert">
        <span class="va-banner-err-text">{{ agent.error.value }}</span>
        <div class="va-banner-err-actions">
          <button
            v-if="agent.errorRetryAction.value"
            type="button"
            class="va-btn-mini"
            @click="agent.retryLastError()"
          >
            <el-icon><Refresh /></el-icon>{{ agent.errorRetryLabel.value || '重试' }}
          </button>
          <button
            type="button"
            class="va-icon-del"
            aria-label="关闭错误提示"
            @click="agent.clearError()"
          >
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>

      <!-- 消息流外层容器：承载贴底悬浮按钮，避免被底部多行输入区遮挡 -->
      <div class="va-stream-wrap">
        <!-- 切换会话骨架屏或空会话引导 -->
        <div
          v-if="isStreamLoading || agent.activeMessages.value.length === 0"
          ref="streamRef"
          class="va-stream"
          @scroll="onStreamScroll"
        >
          <div class="va-stream-inner">
            <div v-if="isStreamLoading" class="va-stream-skeleton" aria-busy="true">
              <div class="va-skel-msg is-short">
                <div class="va-skel-line" />
                <div class="va-skel-line is-tail" />
              </div>
              <div class="va-skel-msg">
                <div class="va-skel-line" />
                <div class="va-skel-line is-mid" />
                <div class="va-skel-line is-tail" />
              </div>
              <div class="va-skel-msg is-medium">
                <div class="va-skel-line" />
                <div class="va-skel-line is-mid" />
              </div>
            </div>

            <div v-else class="va-empty">
              <p class="va-empty-title">开始与小熊 Agent 对话</p>
              <p class="va-empty-sub">
                输入 <code class="va-inline-code">@</code> 附着需求上下文卡，
                <code class="va-inline-code">#</code> 引用控制台 MCP
                工具，或从下方选择提示词模板快速开始。高风险写操作与原生 Shell 会暂停等待你确认。
              </p>
              <div v-if="starterTemplates.length > 0" class="va-starter-grid">
                <button
                  v-for="tpl in starterTemplates"
                  :key="tpl.id"
                  type="button"
                  class="va-starter-card"
                  :disabled="composerInputDisabled"
                  @click="applyPromptTemplate(tpl)"
                >
                  <div class="va-starter-head">
                    <strong>{{ tpl.title }}</strong>
                    <span
                      class="va-pill"
                      :class="tpl.requiresApproval ? 'va-pill-warn' : 'va-pill-live'"
                    >
                      {{ tpl.requiresApproval ? '含审批' : '只读' }}
                    </span>
                  </div>
                  <p class="va-starter-desc">{{ tpl.summary }}</p>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 对话流：自有 BubbleList / Bubble / 思考链 / 需求卡 / 审批卡渲染（已移除 vue-element-plus-x） -->
        <div v-else ref="bubbleListRef" class="va-bubble-list">
          <div
            ref="bubbleListScrollerRef"
            class="elx-bubble-list__list"
            @scroll.passive="onBubbleNativeScroll"
          >
            <div
              v-for="entry in bubbleListItems"
              :key="entry.key"
              class="elx-bubble"
              :class="`elx-bubble--${entry.placement}`"
              :style="{ '--elx-bubble-content-max-width': getBubbleMaxWidth(entry.message.role) }"
            >
              <div v-if="entry.message.role === 'assistant'" class="elx-bubble__avatar">
                <span class="va-role-avatar is-assistant" aria-hidden="true">
                  {{ '熊' }}
                </span>
              </div>

              <div class="elx-bubble__content-wrapper">
                <div
                  v-if="entry.message.role === 'assistant'"
                  class="elx-bubble__header is-assistant"
                >
                  <div class="va-msg-head is-assistant">
                    <div class="va-msg-author">
                      <span class="va-role-badge is-assistant">小熊 Agent</span>
                      <span
                        v-if="entry.message.status === 'streaming'"
                        class="va-msg-status is-brand"
                      >
                        流式输出中
                      </span>
                      <span
                        v-else-if="entry.message.status === 'awaiting_approval'"
                        class="va-msg-status is-warn"
                      >
                        等待审批
                      </span>
                      <span
                        v-else-if="entry.message.status === 'aborted'"
                        class="va-msg-status is-err"
                      >
                        已中断
                      </span>
                    </div>
                    <div class="va-msg-meta-actions">
                      <button
                        v-if="messageTextOf(entry.message)"
                        type="button"
                        class="va-msg-action-btn"
                        :title="
                          copiedKey === `msg-${entry.message.id}`
                            ? '已复制回复内容'
                            : '复制整条回复'
                        "
                        @click="copyText(`msg-${entry.message.id}`, messageTextOf(entry.message))"
                      >
                        <el-icon>
                          <Check v-if="copiedKey === `msg-${entry.message.id}`" />
                          <CopyDocument v-else />
                        </el-icon>
                        <span>{{
                          copiedKey === `msg-${entry.message.id}` ? '已复制' : '复制'
                        }}</span>
                      </button>
                      <span class="mono tabular va-time">{{
                        formatAgentTimestamp(entry.message.createdAt)
                      }}</span>
                    </div>
                  </div>
                </div>

                <div v-else class="elx-bubble__header is-user">
                  <div class="va-msg-head is-user">
                    <div class="va-msg-meta-actions">
                      <button
                        v-if="messageTextOf(entry.message) && editingMessageId !== entry.message.id"
                        type="button"
                        class="va-msg-action-btn is-user-edit"
                        :disabled="isEditResendDisabled"
                        :title="
                          isEditResendDisabled
                            ? '会话生成中或待审批，暂不能编辑重发'
                            : '编辑后重新发送'
                        "
                        aria-label="编辑后重新发送"
                        @click="startEditMessage(entry.message)"
                      >
                        <el-icon><EditPen /></el-icon>
                      </button>
                      <button
                        v-if="messageTextOf(entry.message)"
                        type="button"
                        class="va-msg-action-btn is-user-copy"
                        :class="{ 'is-copied': copiedKey === `msg-${entry.message.id}` }"
                        :aria-label="
                          copiedKey === `msg-${entry.message.id}`
                            ? '已复制指令内容'
                            : '复制此条指令'
                        "
                        @click="copyText(`msg-${entry.message.id}`, messageTextOf(entry.message))"
                      >
                        <el-icon>
                          <Check v-if="copiedKey === `msg-${entry.message.id}`" />
                          <CopyDocument v-else />
                        </el-icon>
                      </button>
                      <span class="vu-avatar" aria-hidden="true">你</span>
                    </div>
                  </div>
                </div>

                <div
                  class="elx-bubble__content elx-bubble__content--corner"
                  :class="[
                    entry.message.role === 'user'
                      ? 'elx-bubble__content--filled'
                      : 'elx-bubble__content--borderless',
                    { 'elx-bubble__content--loading': entry.loading },
                    { 'va-bubble-body-loading': entry.loading },
                  ]"
                >
                  <div
                    v-if="isMessageAwaitingFirstPart(entry.message)"
                    class="elx-bubble__loading-wrap"
                  >
                    <ReasoningBlock
                      status="streaming"
                      content=""
                      :auto-collapse="false"
                      :default-expanded="false"
                    />
                  </div>

                  <div
                    v-else
                    class="va-bubble-body"
                    :class="[`is-${entry.message.role}`, bubbleBodyDecorClass(entry.message)]"
                  >
                    <!-- 发送时固化的需求上下文卡摘要 -->
                    <div v-if="entry.message.citedCards.length > 0" class="va-cited-stack">
                      <div
                        v-for="card in entry.message.citedCards"
                        :key="`${entry.message.id}-${card.cardId}`"
                        class="elx-files-card va-cited-files-card"
                      >
                        <div class="elx-files-card-icon">
                          <button
                            type="button"
                            class="va-cited-icon-btn"
                            :aria-label="`展开或折叠 ${cardTitle(card)}`"
                            :aria-expanded="
                              Boolean(expandedMessageCards[`${entry.message.id}-${card.cardId}`])
                            "
                            @click="toggleMessageCard(`${entry.message.id}-${card.cardId}`)"
                          >
                            <el-icon class="va-chevron" aria-hidden="true">
                              <ArrowDown
                                v-if="expandedMessageCards[`${entry.message.id}-${card.cardId}`]"
                              />
                              <ArrowRight v-else />
                            </el-icon>
                          </button>
                        </div>
                        <div class="elx-files-card-content">
                          <AgentStoryCard
                            variant="inline"
                            :card="card"
                            :card-key="`${entry.message.id}-${card.cardId}`"
                            :expanded="
                              Boolean(expandedMessageCards[`${entry.message.id}-${card.cardId}`])
                            "
                            @toggle="toggleMessageCard"
                            @open-detail="openCardDetailDrawer"
                          />
                        </div>
                      </div>
                    </div>

                    <div
                      v-if="entry.message.role === 'user' && editingMessageId === entry.message.id"
                      class="va-msg-edit"
                    >
                      <textarea
                        :ref="setEditingMessageTextareaRef"
                        v-model="editingMessageDraft"
                        class="va-msg-edit-input"
                        rows="3"
                        aria-label="编辑消息内容"
                        :disabled="editingMessageSubmitting"
                        @keydown="onEditMessageKeydown($event, entry.message.id)"
                      />
                      <div class="va-msg-edit-actions">
                        <span class="va-msg-edit-hint"> 重新发送将替换此消息及之后的对话 </span>
                        <button
                          type="button"
                          class="va-btn-mini"
                          :disabled="editingMessageSubmitting"
                          @click="cancelEditMessage()"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          class="va-btn-send va-msg-edit-send"
                          :disabled="!canSubmitEditMessage"
                          @click="submitEditMessage(entry.message.id)"
                        >
                          {{ editingMessageSubmitting ? '发送中…' : '重新发送' }}
                        </button>
                      </div>
                    </div>
                    <div v-else-if="entry.message.role === 'user'" class="va-msg-text">
                      {{ messageTextOf(entry.message) }}
                    </div>
                    <!-- 助手消息体：按 parts 顺序渲染深度思考 / 工具轨迹 / 正文 / OpenUI / 图片 / 任务 / 提示 -->
                    <AgentMessageParts
                      v-else
                      :message="entry.message"
                      :is-streaming="isEntryStreaming(entry.message)"
                      :catalog-tools="agent.catalogTools.value"
                      @openui-action="handleOpenUiAction($event, entry.message)"
                    />

                    <!-- 高风险交互审批卡片（保留在消息底部；时间线工具已在 AgentMessageParts 内渲染） -->
                    <div v-if="interactiveToolsOf(entry.message).length > 0" class="va-tools">
                      <AgentApprovalCard
                        v-for="tc in interactiveToolsOf(entry.message)"
                        :key="tc.id"
                        v-bind="buildApprovalCardView(tc)"
                        @toggle="toggleToolCard(tc)"
                        @copy="copyText"
                        @submit-decision="
                          (decision, answers, reason) =>
                            submitApprovalDecision(tc, decision, answers, reason)
                        "
                        @update:reject-reason="
                          (value) => (rejectReasonByApproval[getApprovalId(tc)] = value)
                        "
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="!isNearBottom"
            class="elx-bubble-list__back-button elx-bubble-list__back-button--slot"
            :style="backButtonStyle"
          >
            <button
              type="button"
              class="va-scroll-bottom-btn"
              :class="{ 'is-approval': Boolean(firstPendingApproval) }"
              @click="firstPendingApproval ? scrollToPendingApproval() : scrollStreamToBottom(true)"
            >
              <el-icon><ArrowDown /></el-icon>
              <span>{{ firstPendingApproval ? '定位到待审批' : '回到底部' }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- 底部输入区 -->
      <footer class="va-composer">
        <!-- 顶部拖拽条：支持向上/向下拖动调整输入框高度，双击恢复默认 -->
        <div
          class="va-composer-resizer"
          :class="{ 'is-dragging': resizingComposer }"
          role="separator"
          tabindex="0"
          aria-orientation="horizontal"
          aria-label="调整输入框高度"
          :aria-valuemin="MIN_COMPOSER_HEIGHT"
          :aria-valuemax="MAX_COMPOSER_HEIGHT"
          :aria-valuenow="composerHeight"
          title="上下拖拽调整输入框高度，双击恢复默认高度"
          @mousedown.prevent="startComposerResize"
          @dblclick="resetComposerHeight"
          @keydown="onComposerResizerKeydown"
        />
        <!-- @ 选择弹层 -->
        <div
          v-if="pickerOpen"
          ref="pickerPopRef"
          class="va-picker-pop"
          role="dialog"
          aria-label="引用需求上下文卡"
        >
          <div class="va-picker-head">
            <input
              ref="pickerInputRef"
              v-model="pickerQuery"
              type="text"
              class="va-picker-input"
              aria-label="检索需求上下文卡"
              placeholder="检索 TAPD ID、需求标题、Story ID、工作区名（↑↓ 选择，Enter 引用）…"
              @keydown="onPickerKeydown"
            />
            <button
              type="button"
              class="va-icon-btn"
              title="刷新实时卡片"
              aria-label="刷新实时卡片"
              :disabled="agent.cardsLoading.value"
              @click="agent.refreshCards()"
            >
              <el-icon :class="{ 'is-spinning': agent.cardsLoading.value }"><Refresh /></el-icon>
            </button>
            <button
              type="button"
              class="va-icon-del"
              aria-label="关闭检索弹层"
              @click="closePopoversAndRestoreFocus"
            >
              <el-icon><Close /></el-icon>
            </button>
          </div>
          <div ref="pickerListRef" class="va-picker-list">
            <div
              v-if="agent.cardsLoading.value && filteredPickerCards.length === 0"
              class="va-empty-small"
            >
              正在实时聚合需求上下文卡…
            </div>
            <div v-else-if="filteredPickerCards.length === 0" class="va-empty-small">
              未找到匹配的需求上下文卡。
            </div>
            <AgentStoryCard
              v-for="(card, idx) in filteredPickerCards"
              :key="card.cardId"
              variant="picker"
              :card="card"
              :staged="agent.stagedCardIds.value.includes(card.cardId)"
              :highlighted="idx === pickerHighlightedIndex"
              @hover="pickerHighlightedIndex = idx"
              @pick="pickCard"
            />
          </div>
        </div>

        <!-- # MCP 工具快捷引用弹层 -->
        <AgentMcpPickerPopover
          :open="mcpPickerOpen"
          :tools="agent.catalogTools.value"
          :loading="agent.catalogLoading.value"
          :error="agent.catalogError.value"
          @select="pickMcpTool"
          @close="closePopoversAndRestoreFocus"
          @retry="agent.refreshCatalog()"
        />

        <!-- 中间会话模型选择向上弹层 -->
        <AgentModelPickerPopover
          :open="modelPickerOpen"
          :models="agent.availableModels.value"
          :active-model="agent.activeModel.value"
          :pending-model="agent.pendingModel.value"
          :busy="agent.isBusy.value"
          :switching="agent.modelSwitching.value"
          :error="agent.modelError.value"
          :channel-source-hint="agentChannelSummary"
          @select="handleSelectModel"
          @close="closePopoversAndRestoreFocus"
        />

        <!-- 预设提示词模板与控制指令快捷栏：空会话时隐藏重复胶囊，仅留「指令 / 模板 (/)」 -->
        <AgentPromptTemplateBar
          :templates="agent.catalogTemplates.value"
          :staged-cards="agent.stagedCards.value"
          :open="templatePickerOpen"
          :disabled="composerInputDisabled"
          :busy="agent.isBusy.value"
          :can-compact="canCompactContext"
          :can-clear="canClearContext"
          :hide-quick-strip="agent.activeMessages.value.length === 0"
          @apply="applyPromptTemplate"
          @run-command="
            (cmdId) =>
              runSlashCommand(cmdId, {
                stripSlashTrigger: templateOpenedBySlash,
              })
          "
          @toggle-open="toggleTemplatePicker"
          @close="closePopoversAndRestoreFocus"
        />

        <!-- 已附着的需求上下文卡（自有 FilesCard 样式 + 公共需求卡组件） -->
        <div v-if="agent.stagedCards.value.length > 0" class="va-attachments-tray">
          <div class="va-chip-tray">
            <div
              v-for="entry in stagedAttachmentItems"
              :key="entry.uid"
              class="elx-files-card va-staged-files-card"
            >
              <div class="elx-files-card-icon">
                <el-icon class="va-staged-card-icon" aria-hidden="true"><FolderOpened /></el-icon>
              </div>
              <div class="elx-files-card-content">
                <AgentStoryCard
                  variant="staged"
                  :card="entry.card"
                  :card-key="entry.uid"
                  @focus="focusInspectorCard"
                  @remove="agent.unstageCard"
                />
              </div>
            </div>
          </div>
        </div>

        <div class="va-input-row">
          <textarea
            ref="composerTextareaRef"
            :value="agent.draftText.value"
            rows="2"
            class="va-textarea"
            :style="{ height: `${composerHeight}px` }"
            aria-label="向小熊 Agent 输入指令"
            :disabled="composerInputDisabled"
            :placeholder="
              showMissingKeyBanner
                ? '请先前往「连接与配置 (/tools)」完成 CODEBUDDY_API_KEY 配置后再发送对话…'
                : isAwaitingApproval
                  ? '当前有待审批操作：你可先起草下一条指令，审批完成后即可发送…'
                  : agent.isBusy.value
                    ? '当前会话生成中：你可先起草下一条指令，待本轮结束后发送…'
                    : '输入指令：@ 引用需求卡，# 引用 MCP 工具，/ 选模板或 /clear · /compact（Enter 发送，Shift+Enter 换行）…'
            "
            @input="handleComposerInput"
            @click="syncComposerCursor"
            @keyup="syncComposerCursor"
            @keydown="onComposerKeydown"
            @mouseup="syncNativeTextareaHeight"
          />
        </div>

        <!-- 输入框底部单行操作栏：引用需求 (@) + MCP 工具 (#) + 模型选择 + 发送按钮 -->
        <div class="va-composer-toolbar">
          <div class="va-composer-tools">
            <button
              type="button"
              class="va-btn-mini"
              :class="{ 'is-active': pickerOpen }"
              :disabled="composerInputDisabled"
              @mousedown.stop
              @click="togglePicker"
            >
              <el-icon><Plus /></el-icon
              ><span>引用需求<span class="va-btn-shortcut"> (@)</span></span>
            </button>
            <button
              type="button"
              class="va-btn-mini"
              :class="{ 'is-active': mcpPickerOpen }"
              :disabled="composerInputDisabled"
              @mousedown.stop
              @click="toggleMcpPicker"
            >
              <el-icon><Operation /></el-icon
              ><span>MCP 工具<span class="va-btn-shortcut"> (#)</span></span>
            </button>
          </div>

          <div class="va-composer-submit">
            <button
              type="button"
              class="va-model-trigger"
              :class="{
                'is-active': modelPickerOpen,
                'is-explicit': isCustomOrExplicitModel,
                'is-queued': Boolean(agent.pendingModel.value),
              }"
              :aria-expanded="modelPickerOpen"
              aria-haspopup="dialog"
              :title="
                agent.pendingModel.value
                  ? `当前轮次使用 ${activeModelLabel}，已预约下轮切换为 ${pendingModelLabel}`
                  : `当前会话模型：${activeModelLabel}（点击切换预设或输入自定义模型 ID）`
              "
              @mousedown.stop
              @click="toggleModelPicker"
            >
              <el-icon class="va-model-icon" aria-hidden="true"><Cpu /></el-icon>
              <span class="va-model-label">
                {{
                  agent.pendingModel.value
                    ? `${activeModelLabel} → ${pendingModelLabel}`
                    : activeModelLabel
                }}
              </span>
              <span v-if="agent.pendingModel.value" class="va-model-queued-badge">下轮</span>
              <el-icon class="va-model-caret" aria-hidden="true"><ArrowDown /></el-icon>
            </button>

            <button
              v-if="agent.isBusy.value"
              type="button"
              class="va-btn-stop"
              :title="
                isAwaitingApproval ? '中止本轮对话并自动取消当前待审批操作' : '停止当前流式生成'
              "
              @click="agent.abortCurrentTurn()"
            >
              {{ isAwaitingApproval ? '中止本轮' : '停止生成' }}
            </button>
            <button
              v-else
              type="button"
              class="va-btn-send"
              :disabled="!canSendMessage"
              @click="handleSendMessage"
            >
              发送 <el-icon><Promotion /></el-icon>
            </button>
          </div>
        </div>
      </footer>
    </section>

    <!-- 右栏：当前引用上下文 5 维检视面板（<=1360px 自动成为右侧模态抽屉） -->
    <aside
      v-if="rightInspectorOpen"
      class="va-inspector"
      :role="isNarrowViewport ? 'dialog' : undefined"
      :aria-modal="isNarrowViewport ? 'true' : undefined"
      aria-label="当前引用上下文"
    >
      <div class="va-rail-head">
        <div class="va-inspector-head-title">
          <span class="va-rail-title">当前引用上下文</span>
          <span v-if="inspectorCard" class="va-snap-meta tabular">
            {{ inspectorCardIsLive ? '实时快照' : '历史固化' }}
            {{ formatAgentTimestamp(inspectorCard.snapshotAt) }}
          </span>
        </div>
        <div class="va-inspector-head-actions">
          <button
            type="button"
            class="va-icon-btn"
            title="刷新实时快照"
            aria-label="刷新实时快照"
            :disabled="agent.cardsLoading.value"
            @click="agent.refreshCards()"
          >
            <el-icon :class="{ 'is-spinning': agent.cardsLoading.value }"><Refresh /></el-icon>
          </button>
          <button
            v-if="isNarrowViewport"
            ref="rightDrawerCloseRef"
            type="button"
            class="va-icon-btn"
            aria-label="关闭上下文面板"
            @click="closeActiveDrawers"
          >
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>

      <!-- 局部刷新错误提示：确保在 1280px 模态抽屉下也不被遮罩掩盖 -->
      <div v-if="agent.cardsError.value" class="va-inspector-err" role="alert">
        <span class="va-inspector-err-text">{{ agent.cardsError.value }}</span>
        <button type="button" class="va-btn-mini" @click="agent.refreshCards()">重试</button>
      </div>

      <div v-if="agent.sessionPinnedCards.value.length === 0" class="va-inspector-empty">
        <p class="va-empty-small">
          暂未引用任何需求上下文卡。引用后可在此实时核对 TAPD 缺陷、工作区改动、Harness
          门控、实例端口与定时巡检。
        </p>
        <button
          type="button"
          class="va-btn-mini va-empty-add-btn"
          :disabled="composerInputDisabled"
          @click="openCardPickerFromInspector"
        >
          <el-icon><Plus /></el-icon>引用需求上下文卡
        </button>
      </div>

      <template v-else>
        <div class="va-card-tabs-bar">
          <div
            class="va-card-tabs"
            role="tablist"
            aria-label="已引用需求上下文卡"
            @keydown="onInspectorTablistKeydown"
          >
            <div
              v-for="card in agent.sessionPinnedCards.value"
              :key="card.cardId"
              class="va-card-tab-wrap"
            >
              <button
                type="button"
                role="tab"
                class="va-card-tab"
                :class="{
                  active: inspectorCard?.cardId === card.cardId,
                  'is-offline': !agent.isCardLive(card.cardId),
                }"
                :aria-selected="inspectorCard?.cardId === card.cardId"
                @click="selectedInspectorCardId = card.cardId"
              >
                <div class="va-tab-top">
                  <span class="mono va-tab-id">{{ cardShortId(card) }}</span>
                  <span
                    v-if="agent.stagedCardIds.value.includes(card.cardId)"
                    class="va-tab-dot is-brand"
                    title="已加入本次待发送引用"
                  />
                  <span
                    v-else-if="cardHasRiskSignal(card)"
                    class="va-tab-dot is-warn"
                    title="存在未提交改动、重开缺陷或门控"
                  />
                  <span
                    v-else-if="!agent.isCardLive(card.cardId)"
                    class="va-tab-dot is-muted"
                    title="历史固化快照"
                  />
                </div>
                <span class="va-tab-name">{{ cardTitle(card) }}</span>
              </button>
              <button
                type="button"
                class="va-tab-remove"
                :aria-label="`移出引用：${cardTitle(card)}`"
                :title="inspectorUnpinDisabledReason ?? '移出引用（也可按 Delete 键）'"
                :disabled="Boolean(inspectorUnpinDisabledReason)"
                @click.stop="requestUnpinInspectorCard(card)"
              >
                <el-icon><Close /></el-icon>
              </button>
              <div
                v-if="confirmingUnpinCardId === card.cardId"
                class="va-unpin-confirm"
                role="alert"
              >
                <span>该卡片已不在实时列表，移出后快照不可恢复</span>
                <button
                  type="button"
                  class="va-btn-mini"
                  @click.stop="confirmUnpinInspectorCard(card.cardId)"
                >
                  确认移出
                </button>
                <button
                  type="button"
                  class="va-btn-mini"
                  @click.stop="confirmingUnpinCardId = null"
                >
                  取消
                </button>
              </div>
            </div>
          </div>
          <span
            v-if="agent.sessionPinnedCards.value.length > 2"
            class="va-tabs-count mono tabular"
            :title="`共 ${agent.sessionPinnedCards.value.length} 张已引用需求卡，可横向滚动或使用左右方向键切换`"
          >
            {{
              agent.sessionPinnedCards.value.findIndex((c) => c.cardId === inspectorCard?.cardId) +
              1
            }}/{{ agent.sessionPinnedCards.value.length }}
          </span>
        </div>

        <div v-if="inspectorCard" class="va-facets">
          <div class="va-facet-head">
            <h2>{{ cardTitle(inspectorCard) }}</h2>
            <div class="va-facet-badges">
              <span class="va-meta-chip">{{ cardKindLabel(inspectorCard.kind) }}</span>
              <span v-if="inspectorCard.tapd?.hierarchy === 'parent'" class="va-meta-chip">
                父需求
              </span>
              <span v-if="inspectorCard.tapd?.hierarchy === 'child'" class="va-meta-chip">
                子需求
              </span>
              <span
                v-if="!inspectorCardIsLive"
                class="va-pill va-pill-muted"
                title="该卡片已不在当前实时聚合列表中，以下展示消息发送时的历史固化快照"
              >
                历史快照
              </span>
            </div>

            <!-- 4 信号状态速览带：1 秒内扫出缺陷、工作区改动、Harness 门控与实例状态 -->
            <div class="va-status-strip" aria-label="关键风险与运行状态速览">
              <div class="va-signal-cell">
                <span class="va-signal-k">缺陷</span>
                <span
                  class="va-signal-v tabular"
                  :class="
                    !inspectorCard.tapd
                      ? 'is-muted'
                      : inspectorCard.tapd.bugReopened > 0
                        ? 'is-err'
                        : inspectorCard.tapd.bugNew > 0
                          ? 'is-warn'
                          : 'is-ok'
                  "
                >
                  {{
                    inspectorCard.tapd
                      ? `新 ${inspectorCard.tapd.bugNew} / 重开 ${inspectorCard.tapd.bugReopened}`
                      : '未绑定'
                  }}
                </span>
              </div>
              <div class="va-signal-cell">
                <span class="va-signal-k">工作区</span>
                <span
                  class="va-signal-v tabular"
                  :class="
                    !inspectorCard.workspace
                      ? 'is-muted'
                      : inspectorDirtyRepoCount > 0
                        ? 'is-warn'
                        : 'is-ok'
                  "
                >
                  {{
                    !inspectorCard.workspace
                      ? '未创建'
                      : inspectorDirtyRepoCount > 0
                        ? `${inspectorDirtyRepoCount} 仓有改动`
                        : '工作区干净'
                  }}
                </span>
              </div>
              <div class="va-signal-cell">
                <span class="va-signal-k">发布门控</span>
                <span
                  class="va-signal-v tabular"
                  :class="
                    inspectorCard.story?.harnessActive
                      ? 'is-warn'
                      : inspectorCard.story
                        ? 'is-ok'
                        : 'is-muted'
                  "
                >
                  {{
                    inspectorCard.story?.harnessActive
                      ? 'Harness 拦截'
                      : inspectorCard.story
                        ? `Phase ${inspectorCard.story.phase}`
                        : '无 Story'
                  }}
                </span>
              </div>
              <div class="va-signal-cell">
                <span class="va-signal-k">实例</span>
                <span
                  class="va-signal-v tabular"
                  :class="
                    !inspectorCard.instance
                      ? 'is-muted'
                      : inspectorCard.instance.status === 'running'
                        ? 'is-ok'
                        : inspectorCard.instance.status === 'error'
                          ? 'is-err'
                          : 'is-muted'
                  "
                >
                  {{
                    !inspectorCard.instance
                      ? '未启动'
                      : inspectorCard.instance.status === 'running'
                        ? inspectorCard.instance.port
                          ? `:${inspectorCard.instance.port}`
                          : '运行中'
                        : formatInstanceStatus(inspectorCard.instance.status)
                  }}
                </span>
              </div>
            </div>
          </div>

          <!-- 1. TAPD -->
          <section v-if="inspectorCard.tapd" class="va-facet-section">
            <header>1. TAPD 需求源数据</header>
            <div class="va-kv">
              <span>ID</span>
              <span class="va-kv-copyable">
                <code class="mono" :title="inspectorCard.tapd.tapdStoryId">
                  #{{ inspectorCard.tapd.tapdStoryId.slice(-7) }}
                </code>
                <button
                  type="button"
                  class="va-inline-copy-btn"
                  :title="
                    copiedKey === `tapd-${inspectorCard.tapd.tapdStoryId}`
                      ? '已复制完整 TAPD ID'
                      : `复制完整 ID: ${inspectorCard.tapd.tapdStoryId}`
                  "
                  aria-label="复制完整 TAPD ID"
                  @click="
                    copyText(
                      `tapd-${inspectorCard.tapd.tapdStoryId}`,
                      inspectorCard.tapd.tapdStoryId,
                    )
                  "
                >
                  <el-icon>
                    <Check v-if="copiedKey === `tapd-${inspectorCard.tapd.tapdStoryId}`" />
                    <CopyDocument v-else />
                  </el-icon>
                </button>
              </span>
            </div>
            <div class="va-kv">
              <span>状态 / 迭代</span>
              <span>
                <TapdStatusPill
                  v-if="inspectorCard.tapd.status"
                  :code="inspectorCard.tapd.status"
                />
                <span v-else>未知</span>
                <template v-if="inspectorCard.tapd.iterationName">
                  · {{ inspectorCard.tapd.iterationName }}
                </template>
              </span>
            </div>
            <div v-if="inspectorCard.tapd.owner || inspectorCard.tapd.priority" class="va-kv">
              <span>处理人 / 优先级</span>
              <span>
                {{ inspectorCard.tapd.owner || '未分配' }}
                <template v-if="inspectorCard.tapd.priority">
                  · {{ inspectorCard.tapd.priority }}
                </template>
              </span>
            </div>
            <div v-if="inspectorCard.tapd.childrenSummary?.length" class="va-children">
              <span class="va-sub-label tabular">
                子需求 ({{ inspectorCard.tapd.childrenSummary.length }})
              </span>
              <div
                v-for="ch in inspectorCard.tapd.childrenSummary"
                :key="ch.tapdStoryId"
                class="va-child-row"
              >
                <span class="mono" :title="ch.tapdStoryId">#{{ ch.tapdStoryId.slice(-7) }}</span>
                <span class="va-child-title">{{ ch.title }}</span>
                <TapdStatusPill v-if="ch.status" :code="ch.status" />
                <em v-else>未知</em>
              </div>
            </div>
          </section>
          <div v-else class="va-facet-empty-row">
            <span>1. TAPD 需求源数据</span>
            <span class="va-muted">未绑定</span>
          </div>

          <!-- 2. 工作区 -->
          <section v-if="inspectorCard.workspace" class="va-facet-section">
            <header>
              <el-icon aria-hidden="true"><FolderOpened /></el-icon> 2. 工作区（路径与分支）
            </header>
            <div class="va-path-row">
              <code class="va-path mono" :title="inspectorCard.workspace.localPath">{{
                inspectorCard.workspace.localPath
              }}</code>
              <button
                type="button"
                class="va-icon-btn va-path-copy"
                :title="
                  copiedKey === `path-${inspectorCard.cardId}`
                    ? '已复制工作区路径'
                    : '复制工作区路径'
                "
                aria-label="复制工作区路径"
                @click="copyText(`path-${inspectorCard.cardId}`, inspectorCard.workspace.localPath)"
              >
                <el-icon>
                  <Check v-if="copiedKey === `path-${inspectorCard.cardId}`" />
                  <CopyDocument v-else />
                </el-icon>
              </button>
            </div>
            <div
              v-for="repo in inspectorCard.workspace.repos"
              :key="repo.name"
              class="va-repo-item"
            >
              <div class="va-repo-top">
                <strong class="va-repo-name">{{ repo.name }}</strong>
                <span v-if="repo.dirty" class="va-pill va-pill-warn">有改动</span>
                <span v-else class="va-meta-chip">干净</span>
              </div>
              <div class="va-repo-branch-row">
                <code class="mono va-repo-branch-pill" :title="repo.branch || 'HEAD'">
                  {{ repo.branch || 'HEAD' }}
                </code>
                <button
                  type="button"
                  class="va-inline-copy-btn"
                  :title="
                    copiedKey === `branch-${inspectorCard.cardId}-${repo.name}`
                      ? '已复制分支名'
                      : `复制分支名: ${repo.branch || 'HEAD'}`
                  "
                  :aria-label="`复制 ${repo.name} 分支名`"
                  @click="
                    copyText(`branch-${inspectorCard.cardId}-${repo.name}`, repo.branch || 'HEAD')
                  "
                >
                  <el-icon>
                    <Check v-if="copiedKey === `branch-${inspectorCard.cardId}-${repo.name}`" />
                    <CopyDocument v-else />
                  </el-icon>
                </button>
              </div>
            </div>
            <p v-if="inspectorCard.workspace.repos.length === 0" class="va-muted">
              工作区暂无已扫描项目
            </p>
            <p v-if="inspectorCard.workspace.missingProjects.length" class="va-warn-text">
              缺失项目：{{ inspectorCard.workspace.missingProjects.join(', ') }}
            </p>
          </section>
          <div v-else class="va-facet-empty-row">
            <span>2. 工作区</span>
            <span class="va-muted">尚未创建</span>
          </div>

          <!-- 3. 本地需求 -->
          <section v-if="inspectorCard.story" class="va-facet-section">
            <header>3. 需求（Story）</header>
            <div class="va-kv">
              <span>Story ID</span>
              <span class="va-kv-copyable">
                <code class="mono">{{ inspectorCard.story.storyId }}</code>
                <button
                  type="button"
                  class="va-inline-copy-btn"
                  :title="
                    copiedKey === `story-${inspectorCard.story.storyId}`
                      ? '已复制 Story ID'
                      : '复制 Story ID'
                  "
                  aria-label="复制 Story ID"
                  @click="
                    copyText(`story-${inspectorCard.story.storyId}`, inspectorCard.story.storyId)
                  "
                >
                  <el-icon>
                    <Check v-if="copiedKey === `story-${inspectorCard.story.storyId}`" />
                    <CopyDocument v-else />
                  </el-icon>
                </button>
              </span>
            </div>
            <div class="va-kv">
              <span>模式 / 阶段</span>
              <span class="tabular">
                {{ inspectorCard.story.mode }} · Phase {{ inspectorCard.story.phase }}
              </span>
            </div>
            <div v-if="inspectorCard.story.harnessActive" class="va-warn-text">
              Harness 活跃中（触发 DevOps 发布门控）
            </div>
          </section>
          <div v-else class="va-facet-empty-row">
            <span>3. 需求（Story）</span>
            <span class="va-muted">无 story-info.json</span>
          </div>

          <!-- 4. 实例 -->
          <section v-if="inspectorCard.instance" class="va-facet-section">
            <header>
              <el-icon aria-hidden="true"><Monitor /></el-icon> 4. 实例（运行状态）
            </header>
            <div class="va-kv">
              <span>状态</span>
              <span
                class="va-pill tabular"
                :class="
                  inspectorCard.instance.status === 'running'
                    ? 'va-pill-live'
                    : inspectorCard.instance.status === 'error'
                      ? 'va-pill-err'
                      : 'va-pill-muted'
                "
              >
                {{
                  inspectorCard.instance.status === 'running'
                    ? inspectorCard.instance.port
                      ? `运行中 :${inspectorCard.instance.port}`
                      : '运行中'
                    : formatInstanceStatus(inspectorCard.instance.status)
                }}
              </span>
            </div>
          </section>
          <div v-else class="va-facet-empty-row">
            <span>4. 实例</span>
            <span class="va-muted">未启动</span>
          </div>

          <!-- 5. 定时巡检 -->
          <section v-if="inspectorCard.crons.length" class="va-facet-section">
            <header>
              <el-icon aria-hidden="true"><Timer /></el-icon> 5. 定时巡检（Cron）
            </header>
            <div v-for="cron in inspectorCard.crons" :key="cron.taskId" class="va-cron-row">
              <span class="va-cron-name">{{ cron.name }}</span>
              <span class="mono tabular">{{ cron.schedule }}</span>
              <span class="va-pill" :class="cron.enabled ? 'va-pill-live' : 'va-pill-muted'">
                {{ cron.enabled ? '开启' : '暂停' }}
              </span>
            </div>
          </section>
          <div v-else class="va-facet-empty-row">
            <span>5. 定时巡检</span>
            <span class="va-muted">暂无巡检</span>
          </div>
        </div>

        <!-- 固定吸底操作条：移出滚动区，在 1280/1024/1440 全视口下始终可见；离线历史卡防误附着 -->
        <div v-if="inspectorCard" class="va-facet-footer">
          <button
            v-if="inspectorCardIsLive"
            type="button"
            class="va-btn-ghost"
            :class="{ 'is-staged-btn': inspectorCardStaged }"
            @click="agent.toggleStageCard(inspectorCard.cardId)"
          >
            <el-icon v-if="inspectorCardStaged"><Check /></el-icon>
            <span>{{ inspectorCardStaged ? '已加入本次引用' : '加入本次引用' }}</span>
          </button>
          <button
            v-else
            type="button"
            class="va-btn-ghost"
            disabled
            title="该卡片已不在当前实时聚合列表中，仅作历史只读查阅"
          >
            历史只读快照
          </button>
          <button
            type="button"
            class="va-btn-ghost va-btn-unpin"
            :title="inspectorUnpinDisabledReason ?? '移出该卡片的会话引用'"
            :disabled="Boolean(inspectorUnpinDisabledReason)"
            @click="requestUnpinInspectorCard(inspectorCard)"
          >
            <el-icon><Delete /></el-icon>
            <span>{{ inspectorUnpinLabel }}</span>
          </button>
          <button type="button" class="va-btn-ghost" @click="openCardDetailDrawer(inspectorCard)">
            详情抽屉 <el-icon><Right /></el-icon>
          </button>
        </div>
        <div
          v-if="inspectorCard && confirmingUnpinCardId === inspectorCard.cardId"
          class="va-footer-unpin-confirm"
          role="alert"
        >
          <span>该卡片已不在实时列表，移出后快照不可恢复</span>
          <button
            type="button"
            class="va-btn-mini"
            @click="confirmUnpinInspectorCard(inspectorCard.cardId)"
          >
            确认移出
          </button>
          <button type="button" class="va-btn-mini" @click="confirmingUnpinCardId = null">
            取消
          </button>
        </div>
      </template>
    </aside>
  </div>
</template>

<style scoped>
.variant-a {
  --va-left-w: 260px;
  --va-right-w: 400px;
  position: relative;
  display: grid;
  grid-template-columns: var(--va-left-w, 260px) minmax(0, 1fr) var(--va-right-w, 400px);
  gap: 12px;
  flex: 1;
  min-height: 0;
  height: 100%;
  caret-color: var(--brand);
}

.variant-a ::selection {
  background: var(--brand-soft);
  color: var(--text-strong);
}

.variant-a.no-left {
  grid-template-columns: minmax(0, 1fr) var(--va-right-w, 400px);
}

.variant-a.no-right {
  grid-template-columns: var(--va-left-w, 260px) minmax(0, 1fr);
}

.variant-a.no-left.no-right {
  grid-template-columns: minmax(0, 1fr);
}

/* 左/中/右间隔拖拽手柄：零占位覆盖在 12px 栅格间距中 */
.va-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 12px;
  z-index: 20;
  cursor: col-resize;
  display: flex;
  align-items: center;
  justify-content: center;
  outline: none;
}
.va-resizer.is-left {
  left: var(--va-left-w, 260px);
}
.va-resizer.is-right {
  right: var(--va-right-w, 400px);
}
.va-resizer::before {
  content: '';
  position: absolute;
  top: 10px;
  bottom: 10px;
  width: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.12s;
}
.va-resizer::after {
  content: '';
  position: relative;
  width: 3px;
  height: 32px;
  border-radius: 2px;
  background: var(--line-strong);
  opacity: 0.45;
  transition:
    background 0.12s,
    opacity 0.12s,
    height 0.12s;
}
.va-resizer:hover::before,
.va-resizer:focus-visible::before,
.va-resizer.is-dragging::before {
  background: color-mix(in oklch, var(--brand) 38%, transparent);
}
.va-resizer:hover::after,
.va-resizer:focus-visible::after,
.va-resizer.is-dragging::after {
  background: var(--brand);
  opacity: 1;
  height: 48px;
}

.va-drawer-backdrop {
  position: absolute;
  inset: 0;
  z-index: 35;
  background: var(--el-mask-color);
  border-radius: var(--radius-lg);
}

.va-sessions,
.va-chat,
.va-inspector {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.va-chat {
  position: relative;
}

.va-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-rail-head-actions,
.va-inspector-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.va-inspector-head-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.va-rail-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
}

.va-snap-meta {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.va-session-list,
.va-stream,
.va-facets,
.va-picker-list {
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}

.va-session-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.va-rail-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px;
}

.va-skeleton-bar {
  height: 44px;
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
}

.va-session-item {
  padding: 7px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  transition:
    background 0.12s,
    border-color 0.12s;
}

.va-session-item:hover {
  background: var(--bg-hover);
}

.va-session-item.active {
  background: var(--brand-soft);
  border-color: var(--brand);
}

.va-session-item.is-confirming {
  border-color: var(--danger);
  background: var(--danger-soft);
}

.va-session-item.is-deleting {
  opacity: 0.6;
}

.va-session-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.va-session-select {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: inherit;
}

.va-session-select:focus-visible {
  outline: none;
  border-radius: var(--radius-xs);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.va-session-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
  font-size: var(--text-sm);
  font-weight: 500;
}

.va-rename-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--brand);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-sm);
}
.va-rename-input:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.va-session-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  opacity: 0.72;
  flex-shrink: 0;
}
.va-session-item:hover .va-session-actions,
.va-session-item.active .va-session-actions,
.va-session-item:focus-within .va-session-actions {
  opacity: 1;
}

.va-session-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 4px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.va-session-item.active .va-session-meta {
  color: var(--text);
}

.va-session-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-session-state-text {
  font-weight: 600;
  color: var(--text-muted);
  flex-shrink: 0;
}
.va-session-state-text.is-err {
  color: var(--danger);
}

.va-delete-confirm {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in oklch, var(--danger) 35%, transparent);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.va-delete-confirm-text {
  font-size: var(--text-xs);
  color: var(--danger);
  font-weight: 500;
}

.va-delete-confirm-actions {
  display: flex;
  gap: 6px;
}

/* 使用 --danger + --text-inverse，实测暗色 ~6.8:1 / 亮色 ~5.1:1，双主题均稳过 WCAG AA */
.va-btn-danger-mini {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--danger);
  color: var(--text-inverse);
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
}
.va-btn-danger-mini:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.va-btn-cancel-mini {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text);
  font-size: var(--text-xs);
  cursor: pointer;
}

.va-channel-box {
  padding: 10px 12px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--text-xs);
}

.va-channel-row {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-muted);
}

.va-channel-summary {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}
.va-status-dot.is-brand {
  background: var(--brand);
}
.va-status-dot.is-live {
  background: var(--success);
}
.va-status-dot.is-warn {
  background: var(--warning);
}
.va-status-dot.is-err {
  background: var(--danger);
}

.va-chat-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-chat-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.va-chat-title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
}

.va-chat-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.va-btn-count {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.va-banner-approval {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: var(--warning-soft);
  color: var(--warning);
  font-size: var(--text-sm);
  border-bottom: 1px solid color-mix(in oklch, var(--warning) 40%, transparent);
}
.va-banner-approval.is-urgent {
  background: var(--danger-soft);
  color: var(--danger);
  border-bottom-color: color-mix(in oklch, var(--danger) 42%, transparent);
}
.va-banner-approval-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-banner-warn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: var(--warning-soft);
  color: var(--warning);
  font-size: var(--text-sm);
  border-bottom: 1px solid var(--line-subtle);
}

.va-banner-link {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.va-banner-err {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-sm);
  border-bottom: 1px solid var(--line-subtle);
}

.va-banner-err-text {
  flex: 1;
  min-width: 0;
}

.va-banner-err-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.va-inline-code {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-strong);
}

.va-stream-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.va-stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 20px 44px;
}

.va-stream-inner {
  width: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.va-stream-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.va-skel-msg {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 7px;
  min-height: 76px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  align-self: flex-start;
  width: 82%;
}
.va-skel-msg.is-short {
  min-height: 48px;
  width: 48%;
  align-self: flex-end;
  background: var(--brand-soft);
  border-color: color-mix(in oklch, var(--brand) 28%, transparent);
}
.va-skel-msg.is-medium {
  min-height: 64px;
  width: 80%;
  align-self: flex-start;
}
/* 占位条：与正文同构的浅色条，不使用扫光动画；用户气泡内用品牌浅色 */
.va-skel-line {
  height: 7px;
  border-radius: var(--radius-xs);
  background: var(--bg-hover);
  width: 92%;
}
.va-skel-line.is-mid {
  width: 74%;
}
.va-skel-line.is-tail {
  width: 46%;
}
.is-short .va-skel-line {
  background: color-mix(in oklch, var(--brand) 26%, var(--bg-raised));
}

.va-empty {
  margin: auto;
  max-width: 580px;
  width: 100%;
  text-align: center;
  padding: 12px 0;
}

.va-empty-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-strong);
  margin: 0 0 8px;
}

.va-empty-sub {
  font-size: var(--text-base);
  color: var(--text-muted);
  margin: 0 0 20px;
  line-height: 1.65;
}

.va-starter-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  text-align: left;
}

.va-starter-card {
  padding: 11px 13px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  text-align: left;
  transition:
    border-color 0.12s,
    background 0.12s;
}
.va-starter-card:hover:not(:disabled) {
  border-color: var(--brand);
  background: var(--bg-hover);
}
.va-starter-card:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.va-starter-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: var(--text-sm);
  color: var(--text-strong);
}

.va-starter-desc {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.5;
}

.va-scroll-bottom-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 11px;
  white-space: nowrap;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
  font-weight: 500;
  box-shadow: var(--shadow-md);
  cursor: pointer;
}
.va-scroll-bottom-btn:hover {
  border-color: var(--brand);
  color: var(--brand);
}
.va-scroll-bottom-btn.is-approval {
  background: var(--warning-soft);
  border-color: var(--warning);
  color: var(--warning);
  font-weight: 600;
}

/* 对话双侧排布（Element-Plus-X BubbleList + Bubble）：小熊 Agent 固定靠左，我的消息固定靠右 */
.va-bubble-list {
  position: relative;
  height: 100%;
  width: 100%;
}

/* 原生 BubbleList 基础布局（复刻 elx-bubble-list / elx-bubble 基础样式） */
.va-bubble-list :deep(.elx-bubble-list__list) {
  display: flex;
  flex-direction: column;
  overflow: auto;
  position: relative;
  overscroll-behavior: contain;
}
.va-bubble-list :deep(.elx-bubble-list__list::-webkit-scrollbar) {
  width: 6px;
  height: 8px;
}
.va-bubble-list :deep(.elx-bubble-list__list::-webkit-scrollbar-thumb) {
  background-color: #0003;
  border-radius: 10px;
}
.va-bubble-list :deep(.elx-bubble) {
  display: flex;
}
.va-bubble-list :deep(.elx-bubble--end) {
  justify-content: end;
  flex-direction: row-reverse;
}
.va-bubble-list :deep(.elx-bubble__content-wrapper) {
  flex: auto;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  max-width: 100%;
}
.va-bubble-list :deep(.elx-bubble__content) {
  background: var(--elx-bubble-bg, var(--bg-raised));
  box-sizing: border-box;
  position: relative;
  color: var(--elx-bubble-text-color, var(--text));
  font-size: var(--el-font-size-base, 14px);
  line-height: var(--el-font-line-height-primary, 1.5);
  word-break: break-word;
  /* 气泡宽度受父级列宽约束：wrapper align-items:flex-start 时子项按 max-content 撑开，
     必须用 width:100% + max-width 把表格/长文本压回列宽内，消除窄屏横向滚动条 */
  width: 100%;
  max-width: var(--elx-bubble-content-max-width, 90%);
}
.va-bubble-list :deep(.elx-bubble__header) {
  font-size: var(--el-font-size-base, 14px);
  color: var(--text);
  line-height: var(--el-font-line-height-primary, 1.5);
}
/* 首帧「深度思考中…」占位左对齐，与正文起点保持一致 */
.va-bubble-list :deep(.elx-bubble__loading-wrap) {
  display: flex;
  justify-content: flex-start;
  align-items: center;
  gap: 5px;
}

.va-bubble-list :deep(.elx-bubble-list__list) {
  height: 100%;
  padding: 18px 20px 44px;
  gap: 16px;
}

.va-bubble-list :deep(.elx-bubble) {
  gap: 8px;
  max-width: 100%;
  align-items: flex-start;
}

.va-bubble-list :deep(.elx-bubble__avatar) {
  padding-top: 2px;
}

.va-bubble-list :deep(.elx-bubble__header) {
  margin-bottom: 5px;
  max-width: var(--elx-bubble-content-max-width, 90%);
}

/* 助手气泡去装饰：不要背景、边框、圆角与内边距，仅保留排版与文字色 */
.va-bubble-list :deep(.elx-bubble--start .elx-bubble__content) {
  --elx-bubble-text-color: var(--text);
  background: transparent;
  border: 0;
  border-radius: 0;
  padding: 0;
  min-width: min(320px, 100%);
  text-align: left;
}

.va-bubble-list :deep(.elx-bubble--end .elx-bubble__content-wrapper) {
  align-items: flex-end;
}
/* 用户消息：气泡贴右侧对齐（靠右单列），中性表面底（参考深色圆角气泡），头部「复制 + 你头像」贴气泡右上角（与气泡右缘对齐） */
.va-bubble-list :deep(.elx-bubble--end .elx-bubble__content) {
  --elx-bubble-bg: #3a3a3e;
  --elx-bubble-border-color: transparent;
  --elx-bubble-text-color: #f2f2f4;
  --elx-bubble-radius: var(--radius-md);
  margin-inline: 0;
  width: fit-content;
  max-width: 68%;
  min-width: 0;
  padding: 6px 10px 8px;
  border: 0;
  border-radius: var(--radius-md);
  text-align: left;
}
/* 头部不占用户气泡宽度：宽度随气泡内容，靠右贴齐气泡右缘 */
.va-bubble-list :deep(.elx-bubble--end .elx-bubble__header) {
  align-self: auto;
  width: fit-content;
  max-width: 100%;
  display: flex;
  justify-content: flex-end;
  margin-bottom: 2px;
}
.va-bubble-list :deep(.elx-bubble--end .va-msg-head) {
  align-self: auto;
  justify-content: flex-end;
  gap: 0;
}
.va-msg-action-btn.is-user-copy {
  padding: 0 5px;
  height: 22px;
  position: relative;
  color: var(--text-muted);
}
.va-msg-action-btn.is-user-copy .el-icon {
  font-size: 15px;
}
.va-msg-action-btn.is-user-copy:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: transparent;
  color: var(--text-strong);
}
.va-msg-action-btn.is-user-edit {
  padding: 0 5px;
  height: 22px;
  color: var(--text-muted);
}
.va-msg-action-btn.is-user-edit .el-icon {
  font-size: 15px;
}
.va-msg-action-btn.is-user-edit:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  border-color: transparent;
  color: var(--text-strong);
}
.va-msg-action-btn.is-user-edit:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
/* 参考图「你」头像：靠右的小号方块圆角字牌 */
.vu-avatar {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  background: var(--bg-hover);
  color: var(--text-strong);
  font-size: var(--text-2xs);
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}

.va-bubble-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.va-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: var(--text-sm);
}

.va-msg-head.is-user {
  flex-direction: row-reverse;
}

.va-msg-author {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.va-msg-head.is-user .va-msg-author {
  flex-direction: row-reverse;
}

.va-role-avatar {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}
.va-role-avatar.is-assistant {
  background: var(--bg-surface);
  border: 1px solid var(--line-strong);
  color: var(--text-strong);
}

.va-role-badge {
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 20px;
  color: var(--text-strong);
}

/* 消息头状态文字：纯文本语义色，不使用胶囊，避免撑高头部破坏行高一致 */
.va-msg-status {
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
  flex-shrink: 0;
}
.va-msg-status.is-brand {
  color: var(--brand);
}
.va-msg-status.is-warn {
  color: var(--warning);
}
.va-msg-status.is-err {
  color: var(--danger);
}

.va-msg-meta-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.va-msg-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  cursor: pointer;
  transition:
    background 0.12s,
    border-color 0.12s,
    color 0.12s;
}
.va-msg-action-btn:hover {
  background: var(--bg-hover);
  border-color: var(--line);
  color: var(--text-strong);
}
.va-time {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.va-msg-text {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
  font-size: var(--text-base);
  color: var(--text-strong);
}

.va-msg-edit {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.va-msg-edit-input {
  width: 100%;
  min-width: 0;
  min-height: 76px;
  max-height: 260px;
  padding: 8px 10px;
  border: 1px solid var(--brand);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--text-strong);
  font: inherit;
  font-size: var(--text-base);
  line-height: 1.6;
  resize: vertical;
}
.va-msg-edit-input:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}
.va-msg-edit-input:disabled {
  opacity: 0.6;
}
.va-msg-edit-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.va-msg-edit-hint {
  margin-right: auto;
  color: var(--text-faint);
  font-size: var(--text-xs);
}
.va-msg-edit-send {
  height: 28px;
  padding: 0 12px;
  font-size: var(--text-xs);
}

.va-msg-markdown {
  line-height: 1.7;
  font-size: var(--text-base);
  color: var(--text);
  word-break: break-word;
  text-align: left;
}

.va-msg-markdown :deep(p) {
  margin: 0 0 10px;
}
.va-msg-markdown :deep(p:last-child) {
  margin-bottom: 0;
}
.va-msg-markdown :deep(h1),
.va-msg-markdown :deep(h2),
.va-msg-markdown :deep(h3),
.va-msg-markdown :deep(h4) {
  margin: 14px 0 6px;
  font-size: var(--text-md);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-strong);
}
.va-msg-markdown :deep(h3),
.va-msg-markdown :deep(h4) {
  font-size: var(--text-base);
}
.va-msg-markdown :deep(ul),
.va-msg-markdown :deep(ol) {
  margin: 6px 0 10px;
  padding-left: 20px;
}
.va-msg-markdown :deep(li) {
  margin: 3px 0;
}
.va-msg-markdown :deep(blockquote) {
  margin: 8px 0;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-surface);
  color: var(--text-muted);
}
.va-msg-markdown :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
}
.va-msg-markdown :deep(th),
.va-msg-markdown :deep(td) {
  padding: 6px 8px;
  border: 1px solid var(--line-subtle);
  text-align: left;
}
.va-msg-markdown :deep(th) {
  background: var(--bg-surface);
  color: var(--text-strong);
  font-weight: 600;
}
.va-msg-markdown :deep(a) {
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.va-msg-markdown :deep(pre) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  overflow-x: auto;
  font-size: var(--text-sm);
  line-height: 1.55;
}
.va-msg-markdown :deep(code) {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  font-size: var(--text-xs);
}
.va-msg-markdown :deep(pre code) {
  padding: 0;
  border: 0;
  background: transparent;
}

.va-thinking-loading,
.va-thinking-summary {
  margin: 0;
  font-family: var(--font-sans);
}

.va-thinking-loading :deep(.elx-thinking__trigger),
.va-thinking-summary :deep(.elx-thinking__trigger) {
  padding: 5px 10px;
  font-size: var(--text-xs);
  border-radius: var(--radius-sm);
  max-width: 100%;
}

.va-thinking-loading :deep(.elx-thinking__trigger) {
  margin-bottom: 0;
  opacity: 1;
}

.va-thinking-summary :deep(.elx-thinking__trigger) {
  margin-bottom: 6px;
}

.va-thinking-summary :deep(.elx-thinking__label) {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.va-thinking-summary :deep(.elx-thinking__content) {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
}

.va-cited-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 原生 FilesCard 基础布局（复刻 elx-files-card 基础样式） */
.va-cited-files-card,
.va-staged-files-card {
  display: flex;
  flex-wrap: nowrap;
  position: relative;
}
.elx-files-card-icon {
  flex: none;
}
.elx-files-card-content {
  flex: auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
}

.va-cited-files-card {
  width: 100%;
  max-width: 100%;
  padding: 0;
  gap: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  overflow: hidden;
  align-items: stretch;
}

/* 折叠箭头与标题首行垂直对齐：图标容器顶部对齐，箭头按钮与标题行等高（padding 7+7 + line-height 24 = 38px），
   避免 inline-grid 基线让箭头比标题文字偏高 */
.va-cited-files-card > .elx-files-card-icon {
  display: flex;
  align-items: flex-start;
}
.va-cited-icon-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 38px;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--text-faint);
  cursor: pointer;
  flex-shrink: 0;
}
.va-cited-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-strong);
}

.va-inline-card {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  overflow: hidden;
}

.va-inline-card-head {
  width: 100%;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px 7px 2px;
  cursor: pointer;
  font-size: var(--text-sm);
  text-align: left;
  color: inherit;
}
.va-inline-card-head:hover {
  background: var(--bg-hover);
}

.va-chevron {
  color: var(--text-faint);
  flex-shrink: 0;
  font-size: var(--text-xs);
}

.va-card-id {
  color: var(--text-muted);
  font-size: var(--text-xs);
  flex-shrink: 0;
}
.va-card-title {
  font-weight: 500;
  color: var(--text-strong);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-snap-time {
  color: var(--text-faint);
  font-size: var(--text-xs);
  flex-shrink: 0;
}

.va-inline-card-body {
  padding: 8px 10px;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--text-sm);
}

.va-inline-actions {
  margin-top: 4px;
}

.va-tools {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.va-thought-chain :deep(.elx-thought-chain__content) {
  margin-top: 4px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text);
  max-height: 220px;
  overflow: auto;
}

.va-tool-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  overflow: hidden;
}

.va-tool-card.is-awaiting_approval {
  border-color: var(--warning);
  background: var(--warning-soft);
}

.va-tool-card.is-awaiting_approval.is-urgent {
  border-color: var(--danger);
  background: var(--danger-soft);
}

.va-tool-card.is-rejected,
.va-tool-card.is-aborted {
  border-color: var(--line-strong);
}

.va-tool-head {
  width: 100%;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: nowrap;
  min-width: 0;
  padding: 8px 10px;
  font-size: var(--text-sm);
  text-align: left;
  color: inherit;
}

.va-tool-head.is-clickable {
  cursor: pointer;
}
.va-tool-head.is-clickable:hover {
  background: var(--bg-hover);
}

.va-approval-warn-icon {
  color: var(--warning);
  flex-shrink: 0;
}
.va-tool-card.is-urgent .va-approval-warn-icon {
  color: var(--danger);
}

.va-tool-zh {
  font-weight: 600;
  color: var(--text-strong);
  white-space: nowrap;
  flex-shrink: 0;
}

.va-tool-short {
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  white-space: nowrap;
  flex-shrink: 0;
}

.va-tool-inline-summary,
.va-tool-target {
  flex: 1;
  min-width: 60px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.va-tool-status-pill {
  margin-left: auto;
  flex-shrink: 0;
}

.va-tool-body {
  padding: 0 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.va-approval-risk-note {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-strong);
}

.va-tool-summary {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text);
}

.va-tool-inset-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.va-inset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

/* 使用 --text-muted 保证在紧急审批 --danger-soft 底色上也达标 WCAG AA (>=4.5:1) */
.va-inset-label {
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.va-copy-mini {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  cursor: pointer;
}
.va-copy-mini:hover {
  border-color: var(--line);
  background: var(--bg-hover);
  color: var(--text-strong);
}

.va-tool-pre,
.va-tool-result-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text);
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.va-tool-error {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}

.va-approval-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--line-subtle);
}

.va-reject-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
}
.va-reject-input::placeholder {
  color: var(--text-faint);
  opacity: 1;
}
.va-reject-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.va-approval-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.va-composer {
  position: relative;
  container-type: inline-size;
  border-top: 1px solid var(--line-subtle);
  padding: 10px 14px;
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 输入区顶边拖拽手柄：兼顾底部固定输入区向上拉高操作与键盘微调 */
.va-composer-resizer {
  position: absolute;
  top: -5px;
  left: 0;
  right: 0;
  height: 10px;
  z-index: 16;
  cursor: ns-resize;
  display: flex;
  align-items: center;
  justify-content: center;
  outline: none;
}
.va-composer-resizer::before {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  height: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.12s;
}
.va-composer-resizer::after {
  content: '';
  position: relative;
  width: 36px;
  height: 3px;
  border-radius: 2px;
  background: var(--line-strong);
  opacity: 0.45;
  transition:
    background 0.12s,
    opacity 0.12s,
    width 0.12s;
}
.va-composer-resizer:hover::before,
.va-composer-resizer:focus-visible::before,
.va-composer-resizer.is-dragging::before {
  background: color-mix(in oklch, var(--brand) 38%, transparent);
}
.va-composer-resizer:hover::after,
.va-composer-resizer:focus-visible::after,
.va-composer-resizer.is-dragging::after {
  background: var(--brand);
  opacity: 1;
  width: 56px;
}

.va-picker-pop {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% + 6px);
  z-index: 25;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}

.va-picker-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-picker-input {
  flex: 1;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-strong);
  font-size: var(--text-sm);
}
.va-picker-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.va-picker-list {
  max-height: 240px;
  overflow-y: auto;
}

.va-picker-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  padding: 8px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.va-picker-item:last-child {
  border-bottom: 0;
}
.va-picker-item:hover,
.va-picker-item.is-highlighted {
  background: var(--bg-hover);
}
.va-picker-item.is-staged {
  background: var(--brand-soft);
}
.va-picker-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.va-picker-card-title {
  color: var(--text-strong);
  font-size: var(--text-sm);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-picker-sub {
  display: flex;
  gap: 10px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.va-attachments-tray {
  width: 100%;
}

.va-chip-tray {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.va-staged-files-card {
  padding: 2px 4px 2px 8px;
  gap: 5px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--brand);
  background: var(--brand-soft);
  color: var(--text-strong);
  font-size: var(--text-xs);
  max-width: 280px;
}

.va-staged-card-icon {
  font-size: 13px;
  color: var(--brand);
  flex-shrink: 0;
}

.va-staged-card-inner {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.va-chip-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: inherit;
  cursor: pointer;
}

.va-chip-id {
  color: var(--text-muted);
  flex-shrink: 0;
}

.va-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-chip-x {
  width: 24px;
  height: 24px;
  border: 0;
  background: transparent;
  padding: 0;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  color: var(--text-muted);
  flex-shrink: 0;
}
.va-chip-x:hover {
  color: var(--danger);
}

.va-input-row {
  display: flex;
}

.va-composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
}

.va-composer-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.va-composer-tools .va-btn-mini {
  white-space: nowrap;
  flex-shrink: 0;
}

.va-composer-submit {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-left: auto;
  min-width: 0;
  flex: 1 1 auto;
}

@container (max-width: 460px) {
  .va-btn-shortcut {
    display: none;
  }
}

.va-textarea {
  flex: 1;
  min-height: 56px;
  max-height: 48vh;
  resize: vertical;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-base);
  line-height: 1.5;
}
.va-textarea::placeholder {
  color: var(--text-faint);
  opacity: 1;
}
.va-textarea:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}
.va-textarea:disabled {
  background: var(--bg-raised);
  color: var(--text-faint);
  cursor: not-allowed;
}

/* 输入框底部操作栏右侧的模型选择器触发器 */
.va-model-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  min-width: 0;
  max-width: 240px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text);
  font-size: var(--text-xs);
  cursor: pointer;
  flex: 0 1 auto;
  transition:
    border-color 0.12s,
    background 0.12s,
    color 0.12s;
}
.va-model-trigger:hover,
.va-model-trigger.is-active {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--brand-soft);
}
.va-model-trigger.is-explicit {
  border-color: color-mix(in oklch, var(--brand) 48%, transparent);
  background: var(--brand-soft);
  color: var(--text-strong);
}
.va-model-trigger.is-queued {
  border-color: var(--brand);
}
.va-model-icon {
  color: var(--brand);
  flex-shrink: 0;
}
.va-model-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.va-model-queued-badge {
  padding: 0 5px;
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--brand);
  font-size: var(--text-2xs);
  font-weight: 600;
  flex-shrink: 0;
}
.va-model-caret {
  color: var(--text-faint);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.va-inspector-err {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-xs);
}
.va-inspector-err-text {
  flex: 1;
  min-width: 0;
}

.va-inspector-empty {
  padding: 16px 14px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.va-inspector-empty .va-empty-small {
  padding: 0;
  margin: 0;
  line-height: 1.55;
}
.va-empty-add-btn {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--brand-soft);
}

.va-card-tabs-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-card-tabs {
  flex: 1;
  min-width: 0;
  display: flex;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}

.va-tabs-count {
  font-size: var(--text-xs);
  color: var(--text-faint);
  flex-shrink: 0;
  padding: 0 4px;
}

.va-card-tab {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  cursor: pointer;
  max-width: 136px;
  font-size: var(--text-xs);
  flex-shrink: 0;
}
.va-card-tab.active {
  border-color: var(--brand);
  background: var(--brand-soft);
}
.va-card-tab.is-offline {
  border-style: dashed;
}
.va-tab-top {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.va-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.va-tab-dot.is-brand {
  background: var(--brand);
}
.va-tab-dot.is-warn {
  background: var(--warning);
}
.va-tab-dot.is-muted {
  background: var(--text-faint);
}
.va-tab-id {
  color: var(--text-muted);
}
.va-card-tab.active .va-tab-id {
  color: var(--text);
}
.va-tab-name {
  max-width: 118px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
}

/* 引用标签包装：承载标签本体与常驻/悬浮删除入口 */
.va-card-tab-wrap {
  position: relative;
  flex-shrink: 0;
}
.va-tab-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  cursor: pointer;
  opacity: 1; /* 触屏常驻；桌面 hover 强化 */
}
.va-tab-remove:hover:not(:disabled),
.va-card-tab-wrap:hover .va-tab-remove,
.va-card-tab-wrap:focus-within .va-tab-remove {
  border-color: var(--danger);
  color: var(--danger);
  background: var(--danger-soft);
}
.va-tab-remove:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
@media (hover: hover) {
  .va-tab-remove {
    opacity: 0;
  }
  .va-card-tab-wrap:hover .va-tab-remove,
  .va-card-tab-wrap:focus-within .va-tab-remove {
    opacity: 1;
  }
}
.va-unpin-confirm,
.va-footer-unpin-confirm {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  box-shadow: var(--shadow);
  color: var(--danger);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.va-footer-unpin-confirm {
  position: static;
  border: 0;
  border-top: 1px solid var(--line-subtle);
  border-radius: 0;
  box-shadow: none;
  justify-content: flex-end;
  padding: 6px 12px;
}
.va-btn-unpin {
  border-color: color-mix(in oklch, var(--danger) 38%, transparent);
  color: var(--danger);
}

.va-facets {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
}

.va-facet-head {
  padding-bottom: 10px;
}

.va-facet-head h2 {
  margin: 0 0 6px;
  font-size: var(--text-base);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-strong);
  text-wrap: balance;
}

.va-facet-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

/* 4 信号状态速览带：把缺陷/工作区/门控/实例核心读数置于首屏顶部 */
.va-status-strip {
  margin-top: 10px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.va-signal-cell {
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.va-signal-k {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.va-signal-v {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-signal-v.is-ok {
  color: var(--success);
}
.va-signal-v.is-warn {
  color: var(--warning);
}
.va-signal-v.is-err {
  color: var(--danger);
}
.va-signal-v.is-muted {
  color: var(--text-muted);
  font-weight: 400;
}

.va-kv-copyable {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.va-inline-copy-btn {
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
}
.va-inline-copy-btn:hover {
  background: var(--bg-hover);
  color: var(--brand);
}

.va-facet-section {
  padding: 10px 0;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--text-sm);
}

.va-facet-section header {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.va-facet-empty-row {
  padding: 8px 0;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.va-kv {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
}
.va-kv > span:first-child {
  color: var(--text-faint);
  flex-shrink: 0;
}

.va-path-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.va-path {
  flex: 1;
  min-width: 0;
  display: block;
  padding: 4px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-path-copy {
  width: 24px;
  height: 24px;
}

.va-repo-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 0;
}

.va-repo-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: var(--text-xs);
}

.va-repo-name {
  color: var(--text-strong);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-repo-branch-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.va-repo-branch-pill {
  flex: 1;
  min-width: 0;
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  color: var(--text-muted);
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-cron-row,
.va-child-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: var(--text-xs);
  min-width: 0;
}

.va-child-title,
.va-cron-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-children {
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.va-sub-label {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.va-muted {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-xs);
}
.va-warn-text {
  margin: 0;
  color: var(--warning);
  font-size: var(--text-xs);
}
.va-empty-small {
  padding: 16px;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

/* 固定吸底操作条：位于 .va-facets 滚动区之外，永不被内容顶出视口 */
.va-facet-footer {
  flex-shrink: 0;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: var(--bg-raised);
  border-top: 1px solid var(--line-subtle);
}

.va-btn-ghost.is-staged-btn {
  border-color: var(--brand);
  background: var(--brand-soft);
  color: var(--text-strong);
  font-weight: 500;
}

/* 非状态元数据标签：中性小圆角，不滥用 Pill 999px 与蓝色 */
.va-meta-chip {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
  flex-shrink: 0;
}
.va-meta-chip.is-native {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
}

/* DESIGN.md Pill Exception：仅用于状态标签（999px + 5px 前置色点 + 1px 语义边框） */
.va-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.va-pill::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.va-pill-warn,
.va-pill.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
}
.va-pill-live,
.va-pill.is-ok {
  background: var(--success-soft);
  color: var(--success);
  border-color: color-mix(in oklch, var(--success) 38%, transparent);
}
.va-pill-brand,
.va-pill.is-brand {
  background: var(--brand-soft);
  color: var(--brand);
  border-color: color-mix(in oklch, var(--brand) 38%, transparent);
}
.va-pill-err,
.va-pill.is-err {
  background: var(--danger-soft);
  color: var(--danger);
  border-color: color-mix(in oklch, var(--danger) 42%, transparent);
}
.va-pill-muted {
  background: var(--bg-hover);
  color: var(--text-muted);
  border-color: var(--line);
}

.va-btn-mini,
.va-btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text);
  font-size: var(--text-xs);
  cursor: pointer;
}
.va-btn-mini:hover:not(:disabled),
.va-btn-ghost:hover:not(:disabled),
.va-btn-mini.is-active {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--brand-soft);
}
.va-btn-mini:disabled,
.va-btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* AA 对比度达标的主操作发送按钮（明/暗双主题均 >= 5.4:1） */
.va-btn-send {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--brand);
  color: var(--text-inverse);
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}
.va-btn-send:hover:not(:disabled) {
  background: var(--brand-hover);
}
.va-btn-send:disabled {
  background: var(--bg-raised);
  color: var(--text-faint);
  border-color: var(--line-subtle);
  opacity: 1;
  cursor: not-allowed;
}

.va-btn-stop {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}

/* 审批主按钮按风险使用警告琥珀（原生工具）或品牌蓝（MCP 写操作），不使用成功绿 */
.va-btn-approve {
  height: 30px;
  min-width: 96px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--brand);
  color: var(--text-inverse);
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
}
.va-btn-approve.is-native {
  background: var(--warning-strong);
  color: var(--text-inverse);
}
.va-btn-approve:disabled,
.va-btn-reject:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.va-btn-reject {
  height: 30px;
  min-width: 78px;
  padding: 0 12px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--danger);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
}

.va-link-btn {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--brand);
  font-size: var(--text-xs);
  cursor: pointer;
  text-align: left;
  text-decoration: none;
}
.va-link-btn:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.va-icon-btn,
.va-icon-del {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
}
.va-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--brand);
}
.va-icon-del:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--danger);
}
.va-icon-btn:disabled,
.va-icon-del:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.is-spinning {
  animation: va-spin 0.9s linear infinite;
}

@keyframes va-spin {
  to {
    transform: rotate(360deg);
  }
}

.mono {
  font-family: var(--font-mono);
}

.tabular {
  font-variant-numeric: tabular-nums;
}

.va-count {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* ============================================================================
 * 响应式布局规则置底：计入全局 216px 导航栏，<=1360px（含 1280px 常见桌面）
 * 将右栏转为右侧模态抽屉，把主对话宽度释放至 ~780px+
 * ============================================================================ */
@media (max-width: 1360px) {
  .variant-a {
    grid-template-columns: var(--va-left-w, 260px) minmax(0, 1fr);
  }
  .variant-a.no-left,
  .variant-a.no-left.no-right {
    grid-template-columns: minmax(0, 1fr);
  }
  .va-inspector {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(var(--va-right-w, 400px), 88%);
    z-index: 40;
    box-shadow: var(--shadow-md);
  }
}

@media (max-width: 768px) {
  .variant-a,
  .variant-a.no-right {
    grid-template-columns: minmax(0, 1fr);
  }
  .va-sessions {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    width: min(264px, 82%);
    z-index: 40;
    box-shadow: var(--shadow-md);
  }
  .va-starter-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .va-bubble-list :deep(.elx-bubble--start .elx-bubble__content) {
    min-width: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-spinning {
    animation: none;
  }
}
</style>
