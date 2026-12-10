<script setup lang="ts">
/**
 * 小熊 Agent（/agent）三栏工程工作台页面（Variant A 定稿）。
 * 结构：左栏多会话列表与通道状态 | 中栏顶栏 + 线性对话流 + 内联审批卡 + @ 引用输入框 | 右栏可折叠「当前引用上下文」5 维检视面板。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ChatDotRound,
  Close,
  Delete,
  EditPen,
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
import type {
  AgentPromptTemplate,
  AgentSession,
  AgentToolCall,
  AgentToolCatalogItem,
} from '@devtask/shared'
import AgentMcpPickerPopover from '../components/AgentMcpPickerPopover.vue'
import AgentPromptTemplateBar from '../components/AgentPromptTemplateBar.vue'
import { useBearAgent } from '../composables/useBearAgent'
import { CHANNELS_UPDATED_EVENT, useChannelStatus } from '../composables/useChannelStatus'
import { useConsoleContext } from '../composables/useConsoleContext'
import { formatAgentChannelSummary } from '../utils/channels'
import { renderMarkdown } from '../utils/markdown'
import {
  findFirstPlaceholderRange,
  formatMcpToolReference,
  insertTextAtCursor,
} from '../utils/agent-catalog'
import {
  cardKindLabel,
  cardShortId,
  cardTitle,
  cardToRequirement,
  computeApprovalRemainingSec,
  formatAgentTimestamp,
  resolveLiveContextCard,
  type AgentPreattachQuery,
  type DisplayableContextCard,
} from '../utils/agent-cards'

const route = useRoute()
const router = useRouter()
const consoleCtx = useConsoleContext()
const agent = useBearAgent()
const channelStatus = useChannelStatus()

const rightInspectorOpen = ref(true)
const pickerOpen = ref(false)
const pickerQuery = ref('')
const mcpPickerOpen = ref(false)
const templatePickerOpen = ref(false)
const mcpOpenedByHash = ref(false)
const templateOpenedBySlash = ref(false)
const expandedMessageCards = ref<Record<string, boolean>>({})
const selectedInspectorCardId = ref('')
const streamRef = ref<HTMLElement | null>(null)
const pickerInputRef = ref<HTMLInputElement | null>(null)
const composerTextareaRef = ref<HTMLTextAreaElement | null>(null)
let savedCursorStart = 0
let savedCursorEnd = 0

/** 行内重命名状态 */
const renamingSessionId = ref<string | null>(null)
const renameDraft = ref('')
const renameInputRef = ref<HTMLInputElement | null>(null)

/** 审批超时倒计时实时时钟（每秒刷新一次） */
const nowMs = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined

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

const filteredPickerCards = computed(() => {
  const query = pickerQuery.value.trim().toLowerCase()
  return agent.cards.value.filter((card) => {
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

const inspectorCardStaged = computed(() =>
  inspectorCard.value ? agent.stagedCardIds.value.includes(inspectorCard.value.cardId) : false,
)

function toggleMessageCard(key: string): void {
  expandedMessageCards.value = {
    ...expandedMessageCards.value,
    [key]: !expandedMessageCards.value[key],
  }
}

function syncComposerCursor(): void {
  const el = composerTextareaRef.value
  if (!el) return
  savedCursorStart = el.selectionStart ?? agent.draftText.value.length
  savedCursorEnd = el.selectionEnd ?? savedCursorStart
}

function closeAllComposerPopovers(): void {
  pickerOpen.value = false
  mcpPickerOpen.value = false
  templatePickerOpen.value = false
  mcpOpenedByHash.value = false
  templateOpenedBySlash.value = false
}

function handleComposerInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement
  const value = target.value
  agent.draftText.value = value
  savedCursorStart = target.selectionStart ?? value.length
  savedCursorEnd = target.selectionEnd ?? savedCursorStart
  const beforeCursor = value.slice(0, savedCursorStart)

  if (beforeCursor.endsWith('@')) {
    closeAllComposerPopovers()
    pickerOpen.value = true
    pickerQuery.value = ''
    void nextTick(() => pickerInputRef.value?.focus())
  } else if (beforeCursor.endsWith('#')) {
    closeAllComposerPopovers()
    mcpOpenedByHash.value = true
    mcpPickerOpen.value = true
  } else if (beforeCursor === '/' || beforeCursor.endsWith('\n/') || beforeCursor.endsWith(' /')) {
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
    void nextTick(() => pickerInputRef.value?.focus())
  }
}

function toggleMcpPicker(): void {
  syncComposerCursor()
  const next = !mcpPickerOpen.value
  closeAllComposerPopovers()
  mcpPickerOpen.value = next
}

function toggleTemplatePicker(): void {
  syncComposerCursor()
  const next = !templatePickerOpen.value
  closeAllComposerPopovers()
  templatePickerOpen.value = next
}

function pickCard(card: DisplayableContextCard): void {
  agent.stageCard(card.cardId)
  selectedInspectorCardId.value = card.cardId
  rightInspectorOpen.value = true
  if (agent.draftText.value.endsWith('@')) {
    agent.draftText.value = agent.draftText.value.slice(0, -1)
  }
  pickerOpen.value = false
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
    if (!el) return
    el.focus()
    el.setSelectionRange(nextCursor, nextCursor)
    savedCursorStart = nextCursor
    savedCursorEnd = nextCursor
  })
}

function applyPromptTemplate(template: AgentPromptTemplate): void {
  const trimmed = agent.draftText.value.trim()
  let nextText: string
  let offset = 0
  if (!trimmed || (templateOpenedBySlash.value && trimmed === '/')) {
    nextText = template.prompt
  } else {
    const cleaned =
      templateOpenedBySlash.value && agent.draftText.value.endsWith('/')
        ? agent.draftText.value.slice(0, -1).trimEnd()
        : agent.draftText.value.trimEnd()
    nextText = cleaned ? `${cleaned}\n${template.prompt}` : template.prompt
    offset = cleaned ? cleaned.length + 1 : 0
  }
  agent.draftText.value = nextText
  closeAllComposerPopovers()
  void nextTick(() => {
    const el = composerTextareaRef.value
    if (!el) return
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

function onComposerKeydown(event: KeyboardEvent): void {
  if (
    event.key === 'Escape' &&
    (pickerOpen.value || mcpPickerOpen.value || templatePickerOpen.value)
  ) {
    closeAllComposerPopovers()
    return
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    closeAllComposerPopovers()
    void agent.sendMessage()
  }
}

function startRename(session: AgentSession): void {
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
  rightInspectorOpen.value = true
}

function toolStatusLabel(tc: AgentToolCall): string {
  if (tc.status === 'awaiting_approval') {
    const remaining = computeApprovalRemainingSec(tc.approval?.expiresAt, nowMs.value)
    if (remaining === undefined) return '等待确认'
    return remaining > 0 ? `等待确认 (${remaining}s)` : '等待超时处理…'
  }
  if (tc.approval?.status === 'timed_out') return '已超时自动拒绝'
  if (tc.status === 'approved') return '已批准执行'
  if (tc.status === 'rejected') return '已拒绝'
  if (tc.status === 'aborted') return '已中断'
  if (tc.status === 'running') return '执行中…'
  return tc.risk === 'read_auto' || tc.risk === 'local_low' ? '自动放行完成' : '执行完成'
}

function sessionStatusLabel(status: AgentSession['status']): string {
  if (status === 'streaming') return '生成中'
  if (status === 'awaiting_approval') return '待审批'
  if (status === 'aborted') return '已中断'
  return ''
}

function scrollStreamToBottom(): void {
  void nextTick(() => {
    const el = streamRef.value
    if (!el) return
    el.scrollTop = el.scrollHeight
  })
}

function onChannelsUpdated(): void {
  void channelStatus.load()
}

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
      rightInspectorOpen.value = true
      consumePreattachQuery()
    }
  },
)

// 当引用卡片列表变化时同步默认选中的右侧检视标签
watch(
  () => agent.sessionPinnedCards.value,
  (pinned) => {
    if (pinned.length === 0) {
      selectedInspectorCardId.value = ''
      return
    }
    if (!pinned.some((card) => card.cardId === selectedInspectorCardId.value)) {
      selectedInspectorCardId.value = pinned[0]!.cardId
    }
  },
  { immediate: true },
)

// 流式增量或新消息到达时保持滚动到底部
watch(
  () => {
    const msgs = agent.activeMessages.value
    const last = msgs[msgs.length - 1]
    return `${agent.activeSessionId.value}:${msgs.length}:${last?.content.length ?? 0}:${last?.toolCalls.length ?? 0}`
  },
  () => {
    scrollStreamToBottom()
  },
)

onMounted(async () => {
  clockTimer = setInterval(() => {
    nowMs.value = Date.now()
  }, 1_000)
  window.addEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)

  const preattach = readRoutePreattach()
  await Promise.all([channelStatus.load(), agent.initialize(preattach)])
  if (preattach) {
    const stagedFirst = agent.stagedCardIds.value[agent.stagedCardIds.value.length - 1]
    if (stagedFirst) {
      selectedInspectorCardId.value = stagedFirst
      rightInspectorOpen.value = true
    }
    consumePreattachQuery()
  }
  scrollStreamToBottom()
})

onBeforeUnmount(() => {
  if (clockTimer) clearInterval(clockTimer)
  window.removeEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)
  agent.dispose()
})
</script>

<template>
  <div class="variant-a">
    <!-- 左栏：多会话列表 -->
    <aside class="va-sessions" aria-label="会话列表">
      <div class="va-rail-head">
        <span class="va-rail-title">会话列表</span>
        <button type="button" class="va-btn-mini" @click="agent.createSession()">
          <el-icon><Plus /></el-icon>新建
        </button>
      </div>

      <div class="va-session-list">
        <div v-if="agent.loading.value && agent.sessions.value.length === 0" class="va-empty-small">
          正在加载会话…
        </div>
        <div v-else-if="agent.sessions.value.length === 0" class="va-empty-small">
          暂无会话，点击上方「新建」开始对话。
        </div>

        <div
          v-for="sess in agent.sessions.value"
          :key="sess.id"
          class="va-session-item"
          :class="{ active: sess.id === agent.activeSessionId.value }"
          @click="agent.selectSession(sess.id)"
        >
          <div class="va-session-row">
            <span
              class="va-status-dot"
              :class="{
                'is-warn': sess.status === 'awaiting_approval',
                'is-live': sess.status === 'streaming',
                'is-err': sess.status === 'aborted',
              }"
              :title="sessionStatusLabel(sess.status) || '空闲'"
            />
            <input
              v-if="renamingSessionId === sess.id"
              ref="renameInputRef"
              v-model="renameDraft"
              type="text"
              class="va-rename-input"
              aria-label="重命名会话"
              @click.stop
              @keydown.enter.prevent="commitRename(sess)"
              @keydown.escape.prevent="cancelRename"
              @blur="commitRename(sess)"
            />
            <span
              v-else
              class="va-session-title"
              :title="sess.title"
              @dblclick.stop="startRename(sess)"
            >
              {{ sess.title }}
            </span>

            <div v-if="renamingSessionId !== sess.id" class="va-session-actions">
              <button
                type="button"
                class="va-icon-btn"
                title="重命名会话"
                aria-label="重命名会话"
                @click.stop="startRename(sess)"
              >
                <el-icon><EditPen /></el-icon>
              </button>
              <button
                type="button"
                class="va-icon-del"
                title="删除会话"
                aria-label="删除会话"
                @click.stop="agent.deleteSession(sess.id)"
              >
                <el-icon><Delete /></el-icon>
              </button>
            </div>
          </div>

          <div class="va-session-meta">
            <span class="mono va-session-model">{{ sess.model }}</span>
            <span>{{ formatAgentTimestamp(sess.updatedAt) }}</span>
          </div>
        </div>
      </div>

      <div class="va-channel-box">
        <div class="va-channel-row">
          <span
            class="va-status-dot"
            :class="!channelStatus.loaded.value ? '' : agentChannelReady ? 'is-live' : 'is-err'"
          />
          <span>
            {{
              !channelStatus.loaded.value
                ? '正在检查通道…'
                : agentChannelReady
                  ? 'API Key 已配置'
                  : '未配置 API Key'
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
    <section class="va-chat">
      <header class="va-chat-bar">
        <div class="va-chat-title-group">
          <el-icon class="va-brand-icon"><ChatDotRound /></el-icon>
          <strong class="va-chat-title">
            {{ agent.activeSession.value?.title ?? '小熊 Agent' }}
          </strong>
          <span v-if="agent.pendingApprovals.value.length > 0" class="va-pill va-pill-warn">
            {{ agent.pendingApprovals.value.length }} 项待审批
          </span>
          <span
            v-else-if="agent.activeSession.value?.status === 'streaming'"
            class="va-pill va-pill-live"
          >
            生成中…
          </span>
          <span
            v-else-if="agent.activeSession.value?.status === 'aborted'"
            class="va-pill va-pill-muted"
          >
            已中断
          </span>
        </div>
        <div class="va-chat-controls">
          <select
            v-if="agent.activeSession.value"
            class="va-select"
            :value="agent.activeSession.value.model"
            aria-label="切换模型"
            @change="agent.setModel(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="m in agent.availableModels.value" :key="m.id" :value="m.id">
              {{ m.label }}{{ m.badge ? ` (${m.badge})` : '' }}
            </option>
          </select>
          <button
            type="button"
            class="va-btn-ghost"
            @click="rightInspectorOpen = !rightInspectorOpen"
          >
            {{ rightInspectorOpen ? '收起上下文面板' : '展开上下文面板' }}
            ({{ agent.sessionPinnedCards.value.length }})
          </button>
        </div>
      </header>

      <div v-if="showMissingKeyBanner" class="va-banner-warn" role="status">
        <el-icon><WarningFilled /></el-icon>
        <span>
          尚未配置 <code>CODEBUDDY_API_KEY</code>，请前往
          <RouterLink to="/tools" class="va-banner-link">「连接与配置 (/tools)」</RouterLink>
          完成配置后再发送对话。
        </span>
      </div>

      <div v-if="agent.error.value" class="va-banner-err" role="alert">
        <span>{{ agent.error.value }}</span>
        <button
          type="button"
          class="va-icon-del"
          aria-label="关闭错误提示"
          @click="agent.error.value = ''"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <!-- 消息流 -->
      <div ref="streamRef" class="va-stream">
        <div v-if="agent.activeMessages.value.length === 0" class="va-empty">
          <p class="va-empty-title">开始与小熊 Agent 对话</p>
          <p class="va-empty-sub">
            在下方输入 <code>@</code> 或点击「+ 引用需求」附着 0..N
            张需求上下文卡，让小熊跨需求编排工作区、实例、定时巡检、GitLab 与
            DevOps。高风险写操作与原生 Shell 会暂停等待你审批确认。
          </p>
        </div>

        <article
          v-for="msg in agent.activeMessages.value"
          :key="msg.id"
          class="va-msg"
          :class="`is-${msg.role}`"
        >
          <div class="va-msg-head">
            <div class="va-msg-author">
              <strong>{{ msg.role === 'user' ? '你' : '小熊 Agent' }}</strong>
              <span v-if="msg.status === 'streaming'" class="va-tag is-brand">流式输出中</span>
              <span v-else-if="msg.status === 'awaiting_approval'" class="va-tag is-warn">
                等待审批
              </span>
              <span v-else-if="msg.status === 'aborted'" class="va-tag is-err">已中断</span>
            </div>
            <span class="mono va-time">{{ formatAgentTimestamp(msg.createdAt) }}</span>
          </div>

          <!-- 发送时固化的需求上下文卡摘要 -->
          <div v-if="msg.citedCards.length > 0" class="va-cited-stack">
            <div
              v-for="card in msg.citedCards"
              :key="`${msg.id}-${card.cardId}`"
              class="va-inline-card"
            >
              <div
                class="va-inline-card-head"
                role="button"
                tabindex="0"
                @click="toggleMessageCard(`${msg.id}-${card.cardId}`)"
                @keydown.enter.prevent="toggleMessageCard(`${msg.id}-${card.cardId}`)"
              >
                <span class="mono va-card-id">{{ cardShortId(card) }}</span>
                <span class="va-card-title">{{ cardTitle(card) }}</span>
                <span class="va-tag">{{ cardKindLabel(card.kind) }}</span>
                <span
                  v-if="card.instance"
                  class="va-tag"
                  :class="card.instance.status === 'running' ? 'is-ok' : ''"
                >
                  实例
                  {{
                    card.instance.status === 'running'
                      ? card.instance.port
                        ? `:${card.instance.port}`
                        : '运行中'
                      : card.instance.status === 'error'
                        ? '异常'
                        : '已停'
                  }}
                </span>
                <span class="va-snap-time">快照 {{ formatAgentTimestamp(card.snapshotAt) }}</span>
              </div>

              <div
                v-if="expandedMessageCards[`${msg.id}-${card.cardId}`]"
                class="va-inline-card-body"
              >
                <div class="va-kv">
                  <span>工作区</span>
                  <code v-if="card.workspace">{{ card.workspace.localPath }}</code>
                  <em v-else>未创建 / 未绑定</em>
                </div>
                <div class="va-kv">
                  <span>需求阶段</span>
                  <span>
                    {{
                      card.story
                        ? `${card.story.mode} · Phase ${card.story.phase}${card.story.harnessActive ? '（Harness 活跃）' : ''}`
                        : '无 story-info.json'
                    }}
                  </span>
                </div>
                <div class="va-kv">
                  <span>定时巡检</span>
                  <span>
                    {{ card.crons.length }} 条（启用
                    {{ card.crons.filter((c) => c.enabled).length }}）
                  </span>
                </div>
                <div class="va-inline-actions">
                  <button type="button" class="va-link-btn" @click="openCardDetailDrawer(card)">
                    打开实时详情抽屉 →
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div v-if="msg.role === 'user'" class="va-msg-text">{{ msg.content }}</div>
          <!-- eslint-disable vue/no-v-html -->
          <div
            v-else-if="msg.content"
            class="va-msg-markdown"
            v-html="renderMarkdown(msg.content)"
          />
          <!-- eslint-enable vue/no-v-html -->
          <p v-else-if="msg.status === 'streaming' && msg.toolCalls.length === 0" class="va-muted">
            小熊正在结合实时需求快照思考…
          </p>

          <!-- 工具调用与审批卡片 -->
          <div v-if="msg.toolCalls.length > 0" class="va-tools">
            <div
              v-for="tc in msg.toolCalls"
              :key="tc.id"
              class="va-tool-card"
              :class="`is-${tc.status}`"
            >
              <div class="va-tool-head">
                <span class="mono va-tool-name">{{ tc.toolName }}</span>
                <span class="va-tag" :class="tc.source === 'native' ? 'is-warn' : ''">
                  {{ tc.source === 'native' ? '原生工具' : '控制台 MCP' }}
                </span>
                <span v-if="tc.targetLabel" class="va-tool-target mono">
                  {{ tc.targetLabel }}
                </span>
                <span class="va-tool-status">{{ toolStatusLabel(tc) }}</span>
              </div>
              <p v-if="tc.summary" class="va-tool-summary">{{ tc.summary }}</p>
              <pre v-if="tc.paramsPreview" class="va-tool-pre">{{ tc.paramsPreview }}</pre>
              <p v-if="tc.resultPreview" class="va-tool-result">{{ tc.resultPreview }}</p>
              <p v-if="tc.error" class="va-tool-error">{{ tc.error }}</p>
              <p
                v-else-if="tc.approval?.reason && tc.status !== 'awaiting_approval'"
                class="va-muted"
              >
                {{ tc.approval.reason }}
              </p>

              <div
                v-if="
                  tc.status === 'awaiting_approval' && (tc.approvalId || tc.approval?.approvalId)
                "
                class="va-approval-bar"
              >
                <button
                  type="button"
                  class="va-btn-approve"
                  :disabled="
                    Boolean(
                      agent.approvingIds.value[tc.approvalId ?? tc.approval?.approvalId ?? ''],
                    )
                  "
                  @click="
                    agent.resolveApproval(tc.approvalId ?? tc.approval?.approvalId ?? '', 'approve')
                  "
                >
                  确认执行
                </button>
                <button
                  type="button"
                  class="va-btn-reject"
                  :disabled="
                    Boolean(
                      agent.approvingIds.value[tc.approvalId ?? tc.approval?.approvalId ?? ''],
                    )
                  "
                  @click="
                    agent.resolveApproval(tc.approvalId ?? tc.approval?.approvalId ?? '', 'reject')
                  "
                >
                  拒绝
                </button>
              </div>
            </div>
          </div>
        </article>
      </div>

      <!-- 底部输入区 -->
      <footer class="va-composer">
        <!-- @ 选择弹层 -->
        <div v-if="pickerOpen" class="va-picker-pop" role="dialog" aria-label="引用需求上下文卡">
          <div class="va-picker-head">
            <input
              ref="pickerInputRef"
              v-model="pickerQuery"
              type="text"
              class="va-picker-input"
              placeholder="检索 TAPD ID、需求标题、Story ID、工作区名…"
              @keydown.escape.prevent="pickerOpen = false"
            />
            <button
              type="button"
              class="va-icon-btn"
              title="刷新实时卡片"
              aria-label="刷新实时卡片"
              :disabled="agent.cardsLoading.value"
              @click="agent.refreshCards()"
            >
              <el-icon><Refresh /></el-icon>
            </button>
            <button
              type="button"
              class="va-icon-del"
              aria-label="关闭检索弹层"
              @click="pickerOpen = false"
            >
              <el-icon><Close /></el-icon>
            </button>
          </div>
          <div class="va-picker-list">
            <div
              v-if="agent.cardsLoading.value && filteredPickerCards.length === 0"
              class="va-empty-small"
            >
              正在实时聚合需求上下文卡…
            </div>
            <div v-else-if="filteredPickerCards.length === 0" class="va-empty-small">
              未找到匹配的需求上下文卡。
            </div>
            <button
              v-for="card in filteredPickerCards"
              :key="card.cardId"
              type="button"
              class="va-picker-item"
              :class="{ 'is-staged': agent.stagedCardIds.value.includes(card.cardId) }"
              @click="pickCard(card)"
            >
              <div class="va-picker-title-row">
                <span class="mono va-card-id">{{ cardShortId(card) }}</span>
                <strong>{{ cardTitle(card) }}</strong>
                <span
                  v-if="agent.stagedCardIds.value.includes(card.cardId)"
                  class="va-tag is-brand"
                >
                  已附着
                </span>
              </div>
              <div class="va-picker-sub">
                <span>{{ cardKindLabel(card.kind) }}</span>
                <span v-if="card.workspace">{{ card.workspace.name }}</span>
                <span v-if="card.story">Phase {{ card.story.phase }}</span>
                <span v-if="card.instance">实例 {{ card.instance.status }}</span>
              </div>
            </button>
          </div>
        </div>

        <!-- # MCP 工具快捷引用弹层 -->
        <AgentMcpPickerPopover
          :open="mcpPickerOpen"
          :tools="agent.catalogTools.value"
          :loading="agent.catalogLoading.value"
          @select="pickMcpTool"
          @close="mcpPickerOpen = false"
        />

        <!-- 预设提示词模板快捷栏 + / 全部模板弹层 -->
        <AgentPromptTemplateBar
          :templates="agent.catalogTemplates.value"
          :staged-cards="agent.stagedCards.value"
          :open="templatePickerOpen"
          :disabled="agent.isBusy.value"
          @apply="applyPromptTemplate"
          @toggle-open="toggleTemplatePicker"
          @close="templatePickerOpen = false"
        />

        <!-- 已附着卡片 Chips & MCP 工具触发按钮 -->
        <div class="va-chip-tray">
          <button type="button" class="va-btn-mini" @click="togglePicker">
            <el-icon><Plus /></el-icon>引用需求 (@)
          </button>
          <button
            type="button"
            class="va-btn-mini"
            :class="{ 'is-active': mcpPickerOpen }"
            :disabled="agent.isBusy.value"
            @click="toggleMcpPicker"
          >
            <el-icon><Operation /></el-icon>MCP 工具 (#)
          </button>
          <span
            v-for="card in agent.stagedCards.value"
            :key="card.cardId"
            class="va-staged-chip"
            @click="focusInspectorCard(card.cardId)"
          >
            <span class="mono">{{ cardShortId(card) }}</span>
            <span class="va-chip-text">{{ cardTitle(card) }}</span>
            <button
              type="button"
              class="va-chip-x"
              aria-label="移除引用"
              @click.stop="agent.unstageCard(card.cardId)"
            >
              <el-icon><Close /></el-icon>
            </button>
          </span>
        </div>

        <div class="va-input-row">
          <textarea
            ref="composerTextareaRef"
            :value="agent.draftText.value"
            rows="2"
            class="va-textarea"
            :disabled="agent.isBusy.value"
            :placeholder="
              agent.isBusy.value
                ? '当前会话执行中或等待审批，请等待完成或点击右侧「停止生成」…'
                : '输入指令：@ 引用需求卡，# 引用 MCP 工具，/ 选提示词模板（Enter 发送）…'
            "
            @input="handleComposerInput"
            @click="syncComposerCursor"
            @keyup="syncComposerCursor"
            @keydown="onComposerKeydown"
          />
          <button
            v-if="agent.isBusy.value"
            type="button"
            class="va-btn-stop"
            @click="agent.abortCurrentTurn()"
          >
            停止生成
          </button>
          <button
            v-else
            type="button"
            class="va-btn-send"
            :disabled="!agent.draftText.value.trim()"
            @click="agent.sendMessage()"
          >
            发送 <el-icon><Promotion /></el-icon>
          </button>
        </div>
      </footer>
    </section>

    <!-- 右栏：当前引用上下文 5 维检视面板 -->
    <aside v-if="rightInspectorOpen" class="va-inspector" aria-label="当前引用上下文">
      <div class="va-rail-head">
        <span class="va-rail-title">当前引用上下文</span>
        <div class="va-inspector-head-actions">
          <span class="mono va-count">{{ agent.sessionPinnedCards.value.length }}</span>
          <button
            type="button"
            class="va-icon-btn"
            title="刷新实时快照"
            aria-label="刷新实时快照"
            :disabled="agent.cardsLoading.value"
            @click="agent.refreshCards()"
          >
            <el-icon><Refresh /></el-icon>
          </button>
        </div>
      </div>

      <div v-if="agent.sessionPinnedCards.value.length === 0" class="va-empty-small">
        暂未引用任何需求上下文卡。点击输入框的「引用需求 (@)」或在需求详情抽屉点击「交给小熊」添加。
      </div>

      <template v-else>
        <div class="va-card-tabs">
          <button
            v-for="card in agent.sessionPinnedCards.value"
            :key="card.cardId"
            type="button"
            class="va-card-tab"
            :class="{ active: inspectorCard?.cardId === card.cardId }"
            @click="selectedInspectorCardId = card.cardId"
          >
            <span class="mono">{{ cardShortId(card) }}</span>
            <span class="va-tab-name">{{ cardTitle(card) }}</span>
          </button>
        </div>

        <div v-if="inspectorCard" class="va-facets">
          <div class="va-facet-head">
            <h3>{{ cardTitle(inspectorCard) }}</h3>
            <div class="va-facet-badges">
              <span class="va-tag">{{ cardKindLabel(inspectorCard.kind) }}</span>
              <span v-if="inspectorCard.tapd?.hierarchy === 'parent'" class="va-tag is-brand">
                父需求
              </span>
              <span v-if="inspectorCard.tapd?.hierarchy === 'child'" class="va-tag is-brand">
                子需求
              </span>
            </div>
          </div>

          <!-- 1. TAPD -->
          <section class="va-facet-block">
            <header>1. TAPD 需求源数据</header>
            <template v-if="inspectorCard.tapd">
              <div class="va-kv">
                <span>ID</span>
                <code class="mono">{{ inspectorCard.tapd.tapdStoryId }}</code>
              </div>
              <div class="va-kv">
                <span>状态 / 迭代</span>
                <span>
                  {{ inspectorCard.tapd.status || '未知' }}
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
              <div class="va-kv">
                <span>缺陷</span>
                <span>
                  新 {{ inspectorCard.tapd.bugNew }} / 重开 {{ inspectorCard.tapd.bugReopened }}
                </span>
              </div>
              <div v-if="inspectorCard.tapd.childrenSummary?.length" class="va-children">
                <span class="va-sub-label">
                  子需求 ({{ inspectorCard.tapd.childrenSummary.length }})
                </span>
                <div
                  v-for="ch in inspectorCard.tapd.childrenSummary"
                  :key="ch.tapdStoryId"
                  class="va-child-row"
                >
                  <span class="mono">#{{ ch.tapdStoryId.slice(-5) }}</span>
                  <span class="va-child-title">{{ ch.title }}</span>
                  <em>{{ ch.status || '未知' }}</em>
                </div>
              </div>
            </template>
            <p v-else class="va-muted">未绑定 TAPD 需求源数据</p>
          </section>

          <!-- 2. 工作区 -->
          <section class="va-facet-block">
            <header>
              <el-icon><FolderOpened /></el-icon> 2. 工作区（目录与分支）
            </header>
            <template v-if="inspectorCard.workspace">
              <code class="va-path">{{ inspectorCard.workspace.localPath }}</code>
              <div
                v-for="repo in inspectorCard.workspace.repos"
                :key="repo.name"
                class="va-repo-row"
              >
                <strong>{{ repo.name }}</strong>
                <span class="mono">{{ repo.branch || 'HEAD' }}</span>
                <span v-if="repo.dirty" class="va-tag is-warn">有改动</span>
              </div>
              <p v-if="inspectorCard.workspace.repos.length === 0" class="va-muted">
                工作区暂无已扫描项目
              </p>
              <p v-if="inspectorCard.workspace.missingProjects.length" class="va-warn-text">
                缺失项目：{{ inspectorCard.workspace.missingProjects.join(', ') }}
              </p>
            </template>
            <p v-else class="va-muted">尚未创建工作区，可让小熊预览并初始化。</p>
          </section>

          <!-- 3. 本地需求 -->
          <section class="va-facet-block">
            <header>3. 需求（Story）</header>
            <template v-if="inspectorCard.story">
              <div class="va-kv">
                <span>Story ID</span>
                <code class="mono">{{ inspectorCard.story.storyId }}</code>
              </div>
              <div class="va-kv">
                <span>模式 / 阶段</span>
                <span>{{ inspectorCard.story.mode }} · Phase {{ inspectorCard.story.phase }}</span>
              </div>
              <div v-if="inspectorCard.story.harnessActive" class="va-warn-text">
                Harness 活跃中（触发 DevOps 发布门控）
              </div>
            </template>
            <p v-else class="va-muted">尚无本地 story-info.json</p>
          </section>

          <!-- 4. 实例 -->
          <section class="va-facet-block">
            <header>
              <el-icon><Monitor /></el-icon> 4. 实例（Service Instance）
            </header>
            <template v-if="inspectorCard.instance">
              <div class="va-kv">
                <span>状态</span>
                <span>
                  {{
                    inspectorCard.instance.status === 'running'
                      ? inspectorCard.instance.port
                        ? `运行中 :${inspectorCard.instance.port}`
                        : '运行中'
                      : inspectorCard.instance.status === 'error'
                        ? '异常'
                        : '已停止'
                  }}
                </span>
              </div>
              <div class="va-kv">
                <span>活跃 Job 数</span>
                <span>{{ inspectorCard.instance.activeJobs }}</span>
              </div>
            </template>
            <p v-else class="va-muted">未启动本地实例</p>
          </section>

          <!-- 5. 定时巡检 -->
          <section class="va-facet-block">
            <header>
              <el-icon><Timer /></el-icon> 5. 定时巡检（Cron Task）
            </header>
            <template v-if="inspectorCard.crons.length">
              <div v-for="cron in inspectorCard.crons" :key="cron.taskId" class="va-cron-row">
                <span class="va-cron-name">{{ cron.name }}</span>
                <span class="mono">{{ cron.schedule }}</span>
                <span class="va-tag" :class="cron.enabled ? 'is-ok' : ''">
                  {{ cron.enabled ? '开启' : '暂停' }}
                </span>
              </div>
            </template>
            <p v-else class="va-muted">暂无定时巡检</p>
          </section>

          <div class="va-facet-footer">
            <button
              type="button"
              class="va-btn-ghost"
              @click="agent.toggleStageCard(inspectorCard.cardId)"
            >
              {{ inspectorCardStaged ? '移出本次引用' : '加入本次引用' }}
            </button>
            <button type="button" class="va-btn-ghost" @click="openCardDetailDrawer(inspectorCard)">
              详情抽屉 <el-icon><Right /></el-icon>
            </button>
          </div>
        </div>
      </template>
    </aside>
  </div>
</template>

<style scoped>
.variant-a {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr) 316px;
  gap: 12px;
  flex: 1;
  min-height: 0;
  height: 100%;
}

.variant-a:not(:has(.va-inspector)) {
  grid-template-columns: 232px minmax(0, 1fr);
}

@media (max-width: 1120px) {
  .variant-a {
    grid-template-columns: 204px minmax(0, 1fr);
  }
  .va-inspector {
    display: none;
  }
}

.va-sessions,
.va-chat,
.va-inspector {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
}

.va-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-rail-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-strong);
}

.va-inspector-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.va-session-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.va-session-item {
  padding: 8px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  cursor: pointer;
  transition: background 0.12s;
}

.va-session-item:hover {
  background: var(--bg-hover);
}

.va-session-item.active {
  background: var(--brand-soft);
  border-color: var(--brand);
}

.va-session-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.va-session-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
  font-size: 12.5px;
  font-weight: 500;
}

.va-rename-input {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--brand);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: 12px;
  outline: none;
}

.va-session-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  opacity: 0.72;
}
.va-session-item:hover .va-session-actions,
.va-session-item.active .va-session-actions {
  opacity: 1;
}

.va-session-meta {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-faint);
}

.va-session-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-channel-box {
  padding: 10px 12px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}

.va-channel-row {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-muted);
}

.va-channel-summary {
  margin: 0;
  font-size: 11px;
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
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
}

.va-brand-icon {
  color: var(--brand);
  flex-shrink: 0;
}

.va-chat-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.va-select {
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
}

.va-banner-warn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: var(--warning-soft);
  color: var(--warning);
  font-size: 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-banner-link {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
}

.va-banner-err {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.va-stream {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.va-empty {
  margin: auto;
  max-width: 520px;
  text-align: center;
}

.va-empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-strong);
  margin: 0 0 6px;
}

.va-empty-sub {
  color: var(--text-muted);
  margin: 0;
  line-height: 1.6;
}

.va-msg {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
}

.va-msg.is-user {
  background: var(--bg-inset);
  border-color: var(--line);
}

.va-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
}

.va-msg-author {
  display: flex;
  align-items: center;
  gap: 6px;
}

.va-time {
  color: var(--text-faint);
  font-size: 11px;
}

.va-msg-text {
  white-space: pre-wrap;
  line-height: 1.6;
  color: var(--text);
}

.va-msg-markdown {
  line-height: 1.65;
  color: var(--text);
  word-break: break-word;
}

.va-msg-markdown :deep(p) {
  margin: 0 0 8px;
}
.va-msg-markdown :deep(p:last-child) {
  margin-bottom: 0;
}
.va-msg-markdown :deep(ul),
.va-msg-markdown :deep(ol) {
  margin: 4px 0 8px;
  padding-left: 20px;
}
.va-msg-markdown :deep(pre) {
  margin: 6px 0;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  overflow-x: auto;
  font-size: 12px;
}
.va-msg-markdown :deep(code) {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--bg-inset);
  font-size: 12px;
}
.va-msg-markdown :deep(pre code) {
  padding: 0;
  background: transparent;
}

.va-cited-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.va-inline-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  overflow: hidden;
}

.va-inline-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  font-size: 12px;
}
.va-inline-card-head:hover {
  background: var(--bg-hover);
}

.va-card-id {
  color: var(--brand);
  font-size: 11px;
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
  font-size: 11px;
  flex-shrink: 0;
}

.va-inline-card-body {
  padding: 8px 10px;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.va-inline-actions {
  margin-top: 4px;
}

.va-tools {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.va-tool-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  padding: 10px 12px;
}

.va-tool-card.is-awaiting_approval {
  border-color: var(--warning);
  background: var(--warning-soft);
}

.va-tool-card.is-rejected,
.va-tool-card.is-aborted {
  border-color: var(--line-strong);
}

.va-tool-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.va-tool-name {
  font-weight: 600;
  color: var(--text-strong);
}
.va-tool-target {
  font-size: 11px;
  color: var(--text-muted);
}
.va-tool-status {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted);
}
.va-tool-summary {
  margin: 6px 0;
  font-size: 12.5px;
  color: var(--text);
}

.va-tool-pre {
  margin: 6px 0 0;
  padding: 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-size: 11.5px;
  overflow-x: auto;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}

.va-tool-result {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--success);
  white-space: pre-wrap;
  word-break: break-word;
}

.va-tool-error {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}

.va-approval-bar {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

.va-composer {
  position: relative;
  border-top: 1px solid var(--line-subtle);
  padding: 10px 12px;
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.va-picker-pop {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% + 6px);
  z-index: 20;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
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
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-strong);
  font-size: 12.5px;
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
.va-picker-item:hover {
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
.va-picker-sub {
  display: flex;
  gap: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

.va-chip-tray {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.va-staged-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 240px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--brand);
  background: var(--brand-soft);
  color: var(--text-strong);
  font-size: 11.5px;
  cursor: pointer;
}

.va-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-chip-x {
  border: 0;
  background: transparent;
  padding: 0;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  color: var(--text-muted);
}

.va-input-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
}

.va-textarea {
  flex: 1;
  resize: none;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  outline: none;
}
.va-textarea:focus {
  border-color: var(--brand);
}
.va-textarea:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.va-card-tabs {
  display: flex;
  gap: 4px;
  padding: 8px;
  border-bottom: 1px solid var(--line-subtle);
  overflow-x: auto;
}

.va-card-tab {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--bg-raised);
  cursor: pointer;
  max-width: 140px;
  font-size: 11px;
  flex-shrink: 0;
}
.va-card-tab.active {
  border-color: var(--brand);
  background: var(--brand-soft);
}
.va-tab-name {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
}

.va-facets {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.va-facet-head h3 {
  margin: 0 0 6px;
  font-size: 13.5px;
  line-height: 1.4;
}

.va-facet-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.va-facet-block {
  padding: 9px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
}

.va-facet-block header {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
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

.va-path {
  display: block;
  padding: 4px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  font-size: 11px;
  word-break: break-all;
}

.va-repo-row,
.va-cron-row,
.va-child-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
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
  font-size: 11px;
  color: var(--text-faint);
}
.va-muted {
  margin: 0;
  color: var(--text-faint);
  font-size: 11.5px;
}
.va-warn-text {
  margin: 0;
  color: var(--warning);
  font-size: 11.5px;
}
.va-empty-small {
  padding: 16px;
  color: var(--text-faint);
  font-size: 12px;
}

.va-facet-footer {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
}

.va-tag {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-hover);
  color: var(--text-muted);
  font-size: 10.5px;
  flex-shrink: 0;
}
.va-tag.is-ok {
  background: var(--success-soft);
  color: var(--success);
}
.va-tag.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
}
.va-tag.is-brand {
  background: var(--brand-soft);
  color: var(--brand);
}
.va-tag.is-err {
  background: var(--danger-soft);
  color: var(--danger);
}

.va-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
}
.va-pill-warn {
  background: var(--warning-soft);
  color: var(--warning);
}
.va-pill-live {
  background: var(--success-soft);
  color: var(--success);
}
.va-pill-muted {
  background: var(--bg-hover);
  color: var(--text-muted);
}

.va-btn-mini,
.va-btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.va-btn-mini:hover,
.va-btn-ghost:hover {
  border-color: var(--brand);
  color: var(--brand);
}

.va-btn-send {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--brand-strong);
  color: var(--brand-contrast);
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.va-btn-send:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.va-btn-stop {
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.va-btn-approve {
  padding: 5px 12px;
  border: 0;
  border-radius: var(--radius-xs);
  background: var(--success-strong);
  color: var(--brand-contrast);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.va-btn-approve:disabled,
.va-btn-reject:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.va-btn-reject {
  padding: 5px 12px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--danger);
  font-size: 12px;
  cursor: pointer;
}

.va-link-btn {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--brand);
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
  text-decoration: none;
}
.va-link-btn:hover {
  text-decoration: underline;
}

.va-icon-btn,
.va-icon-del {
  border: 0;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  padding: 2px;
  display: inline-grid;
  place-items: center;
}
.va-icon-btn:hover {
  color: var(--brand);
}
.va-icon-del:hover {
  color: var(--danger);
}

.mono {
  font-family: var(--font-mono);
}
.va-count {
  font-size: 11px;
  color: var(--text-faint);
}
</style>
