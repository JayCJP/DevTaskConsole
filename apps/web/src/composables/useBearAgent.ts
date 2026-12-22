import { computed, ref } from 'vue'
import {
  agentApprovalDecisionResponseSchema,
  agentCatalogResponseSchema,
  agentSessionAbortResponseSchema,
  agentSessionClearResponseSchema,
  agentSessionDeleteResponseSchema,
  agentSessionDetailSchema,
  agentSessionListResponseSchema,
  agentSessionSchema,
  defaultAgentModel,
  storyContextCardListResponseSchema,
  type AgentApprovalDecision,
  type AgentAskAnswers,
  type AgentCitedCard,
  type AgentMessage,
  type AgentMessagePart,
  type AgentModelCapability,
  type AgentPromptTemplate,
  type AgentSession,
  type AgentSessionStatus,
  type AgentSseEvent,
  type AgentToolCall,
  type AgentToolCatalogItem,
  type StoryContextCard,
  type ToolCallStatus,
} from '@devtask/shared'
import { apiRequest, readConsoleToken } from '../api/client'
import { notifyWorkspacesUpdated } from './useWorkspaceEvents'
import {
  AGENT_MODEL_OPTIONS,
  extractAgentSseEvents,
  resolvePreattachedCardId,
  type AgentModelOption,
  type AgentPreattachQuery,
} from '../utils/agent-cards'
import {
  appendPartDelta,
  finalizeLocallyAbortedTurn,
  toolCallsOf,
  upsertPart,
} from '../utils/agent-parts'

/** 判断 SSE 事件是否为本轮终态事件（turn_done / turn_error / turn_aborted） */
function isTerminalSseEvent(event: AgentSseEvent): boolean {
  return event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted'
}

/**
 * 读取请求错误对象上的 HTTP 状态码（兼容 ApiError 与测试替身抛出的带 status 错误）。
 * @param cause 捕获的异常
 * @returns HTTP 状态码；非 HTTP 错误返回 undefined
 */
function errorStatusOf(cause: unknown): number | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined
  const status = (cause as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

/**
 * 会让本地工作区列表/绑定发生变化、需要通知前端强制刷新的 MCP 工具名集合。
 * 工具名可能带 `mcp__devtask__` 前缀，匹配时取末段。
 */
const WORKSPACE_MUTATION_TOOLS = new Set([
  'init_workspace',
  'get_workspace_init_job',
  'remove_workspace_project',
  'delete_workspace',
  'bind_workspace',
  'unbind_workspace',
  'refresh_workspaces',
])

/**
 * 从带前缀的工具名中取末段（如 `mcp__devtask__init_workspace` → `init_workspace`）。
 * @param toolName 工具全名
 * @returns 末段工具名
 */
function bareToolName(toolName: string): string {
  return toolName.split('__').pop() ?? toolName
}

/** 从非 2xx JSON 错误响应中提取可读文案 */
function extractHttpErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload !== 'object' || payload === null) return fallback
  const record = payload as Record<string, unknown>
  const nested = record.error
  if (typeof nested === 'object' && nested !== null) {
    const message = (nested as Record<string, unknown>).message
    if (typeof message === 'string' && message) return message
  }
  if (typeof record.message === 'string' && record.message) return record.message
  return fallback
}

/** 将审批状态映射为对应工具调用状态 */
function mapApprovalStatusToToolStatus(
  status: 'pending' | 'approved' | 'rejected' | 'timed_out' | 'aborted',
): ToolCallStatus {
  if (status === 'pending') return 'awaiting_approval'
  if (status === 'approved') return 'approved'
  if (status === 'aborted') return 'aborted'
  return 'rejected'
}

/**
 * 依据消息片段里的工具调用状态推导本轮消息/会话状态（`recomputeMessageTurnStatus` 的核心）：
 * - 存在 `awaiting_approval` 的工具 → `awaiting_approval`；
 * - 当前为 `awaiting_approval` 且已无待审批工具 → 回落 `streaming`（非终态）；
 * - 其它状态保持原样（终态由 `turn_*` 事件直接设置，不走此推导）。
 *
 * @param parts 消息片段列表
 * @param current 当前消息状态
 * @returns 推导后的消息状态
 */
export function recomputeMessageTurnStatus(
  parts: readonly AgentMessagePart[],
  current: AgentMessage['status'],
): AgentMessage['status'] {
  const toolCalls = toolCallsOf(parts)
  const hasAwaiting = toolCalls.some((tc) => tc.status === 'awaiting_approval')
  if (hasAwaiting) return 'awaiting_approval'
  if (current === 'awaiting_approval') return 'streaming'
  return current
}

/**
 * 将一次审批决策乐观回写到消息 `parts` 中匹配的 `tool` 片段（按 approvalId / toolCallId 匹配）：
 * 更新 `toolCall.status`、`toolCall.approval` 终态字段；未命中任何片段时返回原数组引用。
 *
 * @param parts 当前消息片段列表（不修改入参）
 * @param match 审批匹配条件
 * @param patch 审批决策结果（状态、决策、时间、原因、答复）
 * @returns 更新后的新片段列表
 */
function applyApprovalDecisionToParts(
  parts: readonly AgentMessagePart[],
  match: { toolCallId: string; approvalId: string },
  patch: {
    status: AgentApprovalDecisionResponseStatus
    decision: AgentApprovalDecision
    decidedAt: string
    reason?: string
  },
): AgentMessagePart[] {
  const nextToolStatus = mapApprovalStatusToToolStatus(patch.status)
  let changed = false
  const nextParts = parts.map((part): AgentMessagePart => {
    if (part.type !== 'tool') return part
    const tc = part.toolCall
    const matched =
      tc.id === match.toolCallId ||
      tc.approvalId === match.approvalId ||
      tc.approval?.approvalId === match.approvalId
    if (!matched) return part
    changed = true
    return {
      ...part,
      toolCall: {
        ...tc,
        status: nextToolStatus,
        approval: tc.approval
          ? {
              ...tc.approval,
              status: patch.status,
              decision: patch.decision,
              decidedAt: patch.decidedAt,
              ...(patch.reason ? { reason: patch.reason } : {}),
            }
          : tc.approval,
      },
    }
  })
  return changed ? nextParts : [...parts]
}

/**
 * 审批乐观回写后推导会话级状态：会话下任一消息仍存在待审批工具 → `awaiting_approval`，否则 `streaming`。
 * @param messages 目标会话的最新消息列表
 * @param _justResolvedApprovalId 刚处理的审批 id（保留参数便于调试与扩展）
 * @returns 推导后的会话状态
 */
function resolveSessionStatusAfterApproval(
  messages: readonly AgentMessage[],
  _justResolvedApprovalId: string,
): AgentSessionStatus {
  const hasAwaiting = messages.some((msg) =>
    toolCallsOf(msg.parts).some((tc) => tc.status === 'awaiting_approval'),
  )
  return hasAwaiting ? 'awaiting_approval' : 'streaming'
}

/** 审批决策响应中的状态枚举（与 `agentApprovalDecisionResponseSchema.status` 一致） */
type AgentApprovalDecisionResponseStatus =
  'pending' | 'approved' | 'rejected' | 'timed_out' | 'aborted'

/**
 * 判断指定状态是否仍属于"运行中"（用于流结束时兜底判断是否需要轮询 / 闭合）。
 * @param status 会话或消息状态
 * @returns 运行中（streaming / awaiting_approval）返回 true
 */
function isRunningStatus(status: AgentSessionStatus | AgentMessage['status'] | undefined): boolean {
  return status === 'streaming' || status === 'awaiting_approval'
}

/**
 * 小熊 Agent 前端状态与交互 composable。
 *
 * 负责会话 CRUD、实时需求上下文卡列表、路由预附着参数解析、
 * SSE 对话流消费、审批提交、中断控制与单会话串行保护。
 *
 * @returns 响应式状态与操作方法
 */
export function useBearAgent() {
  const cards = ref<StoryContextCard[]>([])
  const cardsSnapshotAt = ref('')
  const cardsLoading = ref(false)
  const cardsError = ref('')
  const catalogTools = ref<AgentToolCatalogItem[]>([])
  const catalogTemplates = ref<AgentPromptTemplate[]>([])
  const catalogModels = ref<AgentModelCapability[]>([])
  const catalogLoading = ref(false)
  const catalogError = ref('')

  /**
   * 实例级去重：一次工作区变更工具调用只广播一次。
   * key 为 toolCall.id；turn_done 兜底补广播后清理，避免跨轮误判。
   */
  const workspaceToolIds = new Set<string>()
  /** 本轮是否出现过白名单工具（用于 turn_done 兜底） */
  let workspaceToolSeen = false
  /** 本轮是否已通过任一路径广播过（done 或 turn_done 兜底） */
  let workspaceNotified = false

  const sessions = ref<AgentSession[]>([])
  const activeSessionId = ref('')
  const messagesBySession = ref<Record<string, AgentMessage[]>>({})

  /** 按会话 ID 隔离未发草稿、暂存引用卡与忙态预约模型，切换会话不丢失也不串台 */
  const draftBySession = ref<Record<string, string>>({})
  const stagedCardIdsBySession = ref<Record<string, string[]>>({})
  const pendingModelBySession = ref<Record<string, string>>({})
  const newSessionModel = ref<string>(defaultAgentModel)
  const modelSwitching = ref(false)
  const modelError = ref('')
  const loading = ref(false)
  const detailLoading = ref(false)
  const error = ref('')
  const errorRetryLabel = ref('')
  const errorRetryAction = ref<(() => Promise<unknown>) | null>(null)
  const approvingIds = ref<Record<string, boolean>>({})
  const deletingSessionIds = ref<Record<string, boolean>>({})

  function clearError(): void {
    error.value = ''
    errorRetryLabel.value = ''
    errorRetryAction.value = null
  }

  function setError(
    message: string,
    retryAction?: () => Promise<unknown>,
    retryLabel?: string,
  ): void {
    error.value = message
    errorRetryAction.value = retryAction ?? null
    errorRetryLabel.value = retryAction ? (retryLabel ?? '重试') : ''
  }

  async function retryLastError(): Promise<void> {
    const action = errorRetryAction.value
    clearError()
    if (action) await action()
  }

  const draftText = computed<string>({
    get: () => {
      const key = activeSessionId.value || '__default__'
      return draftBySession.value[key] ?? ''
    },
    set: (value: string) => {
      const key = activeSessionId.value || '__default__'
      draftBySession.value = { ...draftBySession.value, [key]: value }
    },
  })

  const stagedCardIds = computed<string[]>({
    get: () => {
      const key = activeSessionId.value || '__default__'
      return stagedCardIdsBySession.value[key] ?? []
    },
    set: (value: string[]) => {
      const key = activeSessionId.value || '__default__'
      stagedCardIdsBySession.value = { ...stagedCardIdsBySession.value, [key]: value }
    },
  })

  /** 按会话维度隔离的本地流式控制器（保证不同会话并行互不阻塞） */
  const streamControllers = new Map<string, AbortController>()
  /** 切页或刷新后无本地 SSE 连接的活跃会话自动轮询定时器（避免界面卡死在生成中） */
  const pollingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 正在本地执行发送/消费 SSE 的会话 ID 集合（响应式驱动 isBusy） */
  const busySessionIds = ref<Record<string, boolean>>({})

  function stopSessionPolling(sessionId: string): void {
    const timer = pollingTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      pollingTimers.delete(sessionId)
    }
  }

  /**
   * 拉取指定会话的权威详情并回写本地会话摘要与消息列表。
   * @param sessionId 目标会话 ID
   * @param options.skipIfStreamActive 为 true 时，本地存在在途 SSE 流则跳过应用（避免旧快照覆盖实时增量）
   * @returns 更新成功返回会话摘要；本地已销毁或按需跳过时返回 undefined
   */
  async function refreshSessionDetailSnapshot(
    sessionId: string,
    options: { skipIfStreamActive?: boolean } = {},
  ): Promise<AgentSession | undefined> {
    if (options.skipIfStreamActive && streamControllers.has(sessionId)) return undefined
    const raw: unknown = await apiRequest(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`)
    if (disposed) return undefined
    if (options.skipIfStreamActive && streamControllers.has(sessionId)) return undefined
    const detail = agentSessionDetailSchema.parse(raw)
    const { messages, ...summary } = detail
    upsertSession(summary)
    setSessionMessages(sessionId, messages)
    return summary
  }

  /**
   * 在已加载的会话消息中按审批 ID 定位所属会话（供审批失效时刷新对应会话状态）。
   * @param approvalId 审批 ID
   * @returns 命中的会话 ID；未命中返回 undefined
   */
  function findSessionIdByApprovalId(approvalId: string): string | undefined {
    for (const [sessionId, list] of Object.entries(messagesBySession.value)) {
      for (const msg of list) {
        if (
          toolCallsOf(msg.parts).some(
            (tc) => tc.approvalId === approvalId || tc.approval?.approvalId === approvalId,
          )
        ) {
          return sessionId
        }
      }
    }
    return undefined
  }

  function ensureSessionPolling(sessionId: string, delayMs = 1_500): void {
    if (
      disposed ||
      !sessionId ||
      streamControllers.has(sessionId) ||
      pollingTimers.has(sessionId)
    ) {
      return
    }
    const timer = setTimeout(() => {
      pollingTimers.delete(sessionId)
      if (disposed || streamControllers.has(sessionId)) return
      void (async () => {
        try {
          const summary = await refreshSessionDetailSnapshot(sessionId, {
            skipIfStreamActive: true,
          })
          if (!summary) return
          if (summary.status === 'streaming' || summary.status === 'awaiting_approval') {
            ensureSessionPolling(sessionId, delayMs)
          } else {
            void flushPendingModel(sessionId)
          }
        } catch {
          // 轮询瞬断时静默退避重试，不打断用户当前操作
          const current = sessions.value.find((item) => item.id === sessionId)
          if (
            !disposed &&
            !streamControllers.has(sessionId) &&
            (current?.status === 'streaming' || current?.status === 'awaiting_approval')
          ) {
            ensureSessionPolling(sessionId, Math.min(delayMs * 2, 5_000))
          }
        }
      })()
    }, delayMs)
    pollingTimers.set(sessionId, timer)
  }

  /** 判断指定卡片是否存在于当前实时卡片列表中（区分实时快照与历史固化快照） */
  function isCardLive(cardId: string): boolean {
    return cards.value.some((card) => card.cardId === cardId)
  }

  /** 卡片加载前收到的路由预填参数，卡片就绪后自动补做匹配 */
  let pendingPreattachQuery: AgentPreattachQuery | undefined
  /** 页面卸载后置为 true，避免断开本地 SSE 时误将服务端存活会话标为 aborted */
  let disposed = false

  const activeSession = computed<AgentSession | undefined>(() =>
    sessions.value.find((item) => item.id === activeSessionId.value),
  )

  const activeMessages = computed<AgentMessage[]>(() =>
    activeSessionId.value ? (messagesBySession.value[activeSessionId.value] ?? []) : [],
  )

  const stagedCards = computed<StoryContextCard[]>(() =>
    stagedCardIds.value
      .map((id) => cards.value.find((card) => card.cardId === id))
      .filter((card): card is StoryContextCard => Boolean(card)),
  )

  const sessionPinnedCards = computed<Array<StoryContextCard | AgentCitedCard>>(() => {
    const pinnedIds = activeSession.value?.pinnedCardIds ?? []
    const ids = new Set<string>([...pinnedIds, ...stagedCardIds.value])
    const fallbackById = new Map<string, AgentCitedCard>()
    for (const msg of activeMessages.value) {
      for (const cited of msg.citedCards) {
        fallbackById.set(cited.cardId, cited)
      }
    }
    const result: Array<StoryContextCard | AgentCitedCard> = []
    for (const id of ids) {
      const live = cards.value.find((card) => card.cardId === id)
      if (live) {
        result.push(live)
        continue
      }
      const fallback = fallbackById.get(id)
      if (fallback) result.push(fallback)
    }
    return result
  })

  const pendingApprovals = computed<Array<{ messageId: string; toolCall: AgentToolCall }>>(() => {
    const list: Array<{ messageId: string; toolCall: AgentToolCall }> = []
    for (const msg of activeMessages.value) {
      for (const tc of toolCallsOf(msg.parts)) {
        if (tc.status === 'awaiting_approval') {
          list.push({ messageId: msg.id, toolCall: tc })
        }
      }
    }
    return list
  })

  const availableModels = computed<AgentModelOption[]>(() => {
    const current = activeSession.value?.model?.trim()
    const pending = activeSessionId.value ? pendingModelBySession.value[activeSessionId.value] : ''
    const customIds = [current, pending, newSessionModel.value].filter((id): id is string =>
      Boolean(id && id.trim() && !AGENT_MODEL_OPTIONS.some((option) => option.id === id.trim())),
    )
    const uniqueCustom: AgentModelOption[] = [...new Set(customIds)].map((id) => ({
      id,
      label: id,
      badge: '自定义',
      description: '手动指定的模型 ID',
      group: 'custom',
    }))
    return [...AGENT_MODEL_OPTIONS, ...uniqueCustom]
  })

  /** 当前会话生效的模型 ID（无会话时回退至新建会话预选模型） */
  const activeModel = computed<string>(() => activeSession.value?.model ?? newSessionModel.value)

  /** 当前会话在忙态/待审批期间预约的下一轮模型 ID（空串表示未预约） */
  const pendingModel = computed<string>(() =>
    activeSessionId.value ? (pendingModelBySession.value[activeSessionId.value] ?? '') : '',
  )

  /** 判断指定会话当前是否处于生成中或待审批状态（单会话串行锁判定） */
  function isSessionBusy(sessionId: string): boolean {
    if (!sessionId) return false
    if (busySessionIds.value[sessionId]) return true
    const target = sessions.value.find((item) => item.id === sessionId)
    return target?.status === 'streaming' || target?.status === 'awaiting_approval'
  }

  /** 当前活跃会话是否忙（禁用重复发送，切换为「停止生成」） */
  const isBusy = computed(() => isSessionBusy(activeSessionId.value))

  /** 将服务端返回的最新会话对象合并回列表（不存在时插入头部） */
  function upsertSession(updated: AgentSession): void {
    const index = sessions.value.findIndex((item) => item.id === updated.id)
    if (index >= 0) {
      const next = [...sessions.value]
      next[index] = updated
      sessions.value = next
    } else {
      sessions.value = [updated, ...sessions.value]
    }
  }

  /** 更新本地会话状态字段 */
  function patchLocalSession(sessionId: string, patch: Partial<AgentSession>): void {
    const existing = sessions.value.find((item) => item.id === sessionId)
    if (!existing) return
    upsertSession({ ...existing, ...patch })
  }

  /** 将一条消息列表写入指定会话 */
  function setSessionMessages(sessionId: string, messages: AgentMessage[]): void {
    messagesBySession.value = {
      ...messagesBySession.value,
      [sessionId]: messages,
    }
  }

  /**
   * 更新单条会话内的流式占位助手消息（按 `assistantIdRef.current` 定位；updater 可返回新消息 id）。
   * @param sessionId 目标会话 ID
   * @param assistantIdRef 当前占位助手消息 id 的引用（事件 `messageId` 变化时会被改写）
   * @param updater 纯函数：接收当前消息返回新消息
   */
  function updateAssistantMessage(
    sessionId: string,
    assistantIdRef: { current: string },
    updater: (message: AgentMessage) => AgentMessage,
  ): void {
    const list = messagesBySession.value[sessionId] ?? []
    const index = list.findIndex((item) => item.id === assistantIdRef.current)
    if (index < 0) return
    const next = [...list]
    const updated = updater(next[index]!)
    assistantIdRef.current = updated.id
    next[index] = updated
    setSessionMessages(sessionId, next)
  }

  /** 标记/清除会话本地忙态 */
  function setSessionLocalBusy(sessionId: string, busy: boolean): void {
    if (busy) {
      busySessionIds.value = { ...busySessionIds.value, [sessionId]: true }
    } else {
      const next = { ...busySessionIds.value }
      delete next[sessionId]
      busySessionIds.value = next
    }
  }

  /**
   * 将单条服务端 SSE 事件（6 类新协议）归并到目标会话消息与状态中：
   * - `part`：按 `part.id` upsert；tool 片段更新后按 `awaiting_approval` 推导消息/session 状态；
   * - `part_delta`：按 `partId` 追加文本（含占位兜底）；
   * - `usage_update`：更新会话 usage；
   * - `session_title`：同步 SDK 首次生成的会话标题到当前会话；
   * - `turn_done` / `turn_error` / `turn_aborted`：以服务端 `assistantMessage.parts` 权威覆盖本地消息，并置终态标记。
   * 本轮已处理终态事件后，迟到的 `part` / `part_delta` / `usage_update` 一律忽略。
   *
   * @param sessionId 目标会话 ID
   * @param userIdRef 优化占位用户消息 id 的引用
   * @param assistantIdRef 优化占位助手消息 id 的引用
   * @param event 已通过 schema 校验的 SSE 事件
   * @param stateRef 本轮终态标记（原地读写，跨事件共享）
   */
  function applySseEvent(
    sessionId: string,
    userIdRef: { current: string },
    assistantIdRef: { current: string },
    event: AgentSseEvent,
    stateRef: { terminalProcessed: boolean } = { terminalProcessed: false },
  ): void {
    if (stateRef.terminalProcessed && !isTerminalSseEvent(event)) return

    if (event.type === 'part') {
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => {
        const parts = upsertPart(msg.parts, event.index, event.part)
        // 非 tool 片段不改变消息状态；tool 片段按待审批语义统一推导（recomputeMessageTurnStatus）
        const nextStatus =
          event.part.type === 'tool' ? recomputeMessageTurnStatus(parts, msg.status) : msg.status
        return { ...msg, id: event.messageId || msg.id, parts, status: nextStatus }
      })
      // 状态同步：仅 tool 片段影响会话级 awaiting_approval / streaming 状态
      if (event.part.type === 'tool') {
        const toolCall = event.part.toolCall
        // 工具调用进入 done 后服务端已落库（get_workspace_init_job succeeded 即真正落盘时刻），
        // 此时广播让前端 force 刷新拿到新工作区。
        if (toolCall.status === 'done') {
          if (WORKSPACE_MUTATION_TOOLS.has(bareToolName(toolCall.toolName))) {
            workspaceToolSeen = true
            if (!workspaceToolIds.has(toolCall.id)) {
              workspaceToolIds.add(toolCall.id)
              workspaceNotified = true
              notifyWorkspacesUpdated()
            }
          }
        }
        const message = (messagesBySession.value[sessionId] ?? []).find(
          (item) => item.id === assistantIdRef.current,
        )
        if (message?.status === 'awaiting_approval') {
          patchLocalSession(sessionId, { status: 'awaiting_approval' })
        } else {
          patchLocalSession(sessionId, { status: 'streaming' })
        }
      }
      return
    }

    if (event.type === 'part_delta') {
      const nowIso = new Date().toISOString()
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
        ...msg,
        id: event.messageId || msg.id,
        parts: appendPartDelta(msg.parts, event.partId, event.delta, nowIso),
        status: msg.status === 'awaiting_approval' ? 'awaiting_approval' : 'streaming',
      }))
      patchLocalSession(sessionId, { status: 'streaming' })
      return
    }

    if (event.type === 'usage_update') {
      patchLocalSession(sessionId, { usage: event.usage })
      return
    }

    if (event.type === 'session_title') {
      patchLocalSession(sessionId, { title: event.title })
      return
    }

    if (event.type === 'turn_done') {
      stateRef.terminalProcessed = true
      // 本轮出现过白名单工具但尚未广播时补广播一次（例如未收到 done 快照），然后清理本轮记录。
      if (workspaceToolSeen && !workspaceNotified) {
        workspaceNotified = true
        notifyWorkspacesUpdated()
      }
      workspaceToolIds.clear()
      workspaceToolSeen = false
      workspaceNotified = false
      const list = messagesBySession.value[sessionId] ?? []
      const next = list.map((msg) => {
        if (msg.id === userIdRef.current) return event.userMessage
        if (msg.id === assistantIdRef.current || msg.id === event.assistantMessage.id) {
          // 终态以服务端落盘的 assistantMessage.parts 为权威，不再保留本地 contentBlocks
          return event.assistantMessage
        }
        return msg
      })
      userIdRef.current = event.userMessage.id
      assistantIdRef.current = event.assistantMessage.id
      setSessionMessages(sessionId, next)
      upsertSession(event.session)
      void flushPendingModel(sessionId)
      return
    }

    if (event.type === 'turn_error') {
      stateRef.terminalProcessed = true
      error.value = event.message
      updateAssistantMessage(sessionId, assistantIdRef, () => event.assistantMessage)
      if (event.session) upsertSession(event.session)
      else patchLocalSession(sessionId, { status: 'idle' })
      return
    }

    if (event.type === 'turn_aborted') {
      stateRef.terminalProcessed = true
      updateAssistantMessage(sessionId, assistantIdRef, () => event.assistantMessage)
      if (event.session) upsertSession(event.session)
      else patchLocalSession(sessionId, { status: 'aborted' })
      void flushPendingModel(sessionId)
    }
  }

  /**
   * 拉取服务端单一真源的 MCP 工具目录与内置提示词模板列表。
   * 目录加载失败不阻塞主对话流程（静默保留当前列表）。
   * @returns Promise<void>
   */
  async function refreshCatalog(): Promise<void> {
    catalogLoading.value = true
    catalogError.value = ''
    try {
      const raw: unknown = await apiRequest('/api/v1/agent/catalog')
      const parsed = agentCatalogResponseSchema.safeParse(raw)
      if (parsed.success) {
        catalogTools.value = parsed.data.tools
        catalogTemplates.value = parsed.data.templates
        catalogModels.value = parsed.data.models ?? []
      } else {
        catalogError.value = 'MCP 工具目录响应格式异常。'
      }
    } catch (cause) {
      // 目录加载失败记录局部错误供弹层提示与重试，不阻断主对话流程
      catalogError.value = cause instanceof Error ? cause.message : '加载 MCP 工具目录失败。'
    } finally {
      catalogLoading.value = false
    }
  }

  /**
   * 实时拉取全量需求上下文卡列表。
   * @returns Promise<void>
   */
  async function refreshCards(): Promise<void> {
    cardsLoading.value = true
    cardsError.value = ''
    try {
      const raw: unknown = await apiRequest('/api/v1/agent/cards')
      const parsed = storyContextCardListResponseSchema.parse(raw)
      cards.value = parsed.cards
      cardsSnapshotAt.value = parsed.snapshotAt
      if (pendingPreattachQuery) {
        const matched = resolvePreattachedCardId(parsed.cards, pendingPreattachQuery)
        if (matched) {
          stageCard(matched)
          pendingPreattachQuery = undefined
        }
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '加载需求上下文卡失败。'
      cardsError.value = msg
      setError(msg, () => refreshCards(), '重试加载卡片')
    } finally {
      cardsLoading.value = false
    }
  }

  /**
   * 拉取全部会话摘要列表。
   * @returns Promise<void>
   */
  async function refreshSessions(): Promise<void> {
    const raw: unknown = await apiRequest('/api/v1/agent/sessions')
    const parsed = agentSessionListResponseSchema.parse(raw)
    sessions.value = parsed.sessions
  }

  /**
   * 切换到指定会话并从服务端加载完整消息历史。
   * 若目标会话正在本地消费 SSE 流，保留内存中的实时增量，避免覆盖在途输出。
   * @param sessionId 目标会话 ID
   * @returns Promise<void>
   */
  async function selectSession(sessionId: string): Promise<void> {
    activeSessionId.value = sessionId
    if (busySessionIds.value[sessionId]) return
    const hasLoaded = Object.prototype.hasOwnProperty.call(messagesBySession.value, sessionId)
    if (!hasLoaded) detailLoading.value = true
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
      )
      const detail = agentSessionDetailSchema.parse(raw)
      const { messages, ...summary } = detail
      upsertSession(summary)
      setSessionMessages(sessionId, messages)
      if (summary.status === 'streaming' || summary.status === 'awaiting_approval') {
        ensureSessionPolling(sessionId)
      } else {
        stopSessionPolling(sessionId)
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '加载会话详情失败。',
        () => selectSession(sessionId),
        '重试加载会话',
      )
    } finally {
      detailLoading.value = false
    }
  }

  /**
   * 新建小熊 Agent 会话并切换为当前活跃会话。
   * @param options 可选标题、模型与初始钉住卡片
   * @returns 创建后的会话摘要；失败时返回 undefined
   */
  async function createSession(options?: {
    title?: string
    model?: string
    pinnedCardIds?: string[]
  }): Promise<AgentSession | undefined> {
    error.value = ''
    try {
      const payload: Record<string, unknown> = {}
      if (options?.title?.trim()) payload.title = options.title.trim()
      if (options?.model?.trim()) payload.model = options.model.trim()
      if (options?.pinnedCardIds?.length) payload.pinnedCardIds = options.pinnedCardIds
      const raw: unknown = await apiRequest('/api/v1/agent/sessions', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      const created = agentSessionSchema.parse(raw)
      sessions.value = [created, ...sessions.value.filter((item) => item.id !== created.id)]
      activeSessionId.value = created.id
      draftBySession.value = { ...draftBySession.value, [created.id]: '' }
      stagedCardIdsBySession.value = { ...stagedCardIdsBySession.value, [created.id]: [] }
      setSessionMessages(created.id, [])
      return created
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '新建会话失败。'
      return undefined
    }
  }

  /**
   * 重命名指定会话。
   * @param sessionId 目标会话 ID
   * @param title 新标题
   * @returns 更新后的会话摘要；输入为空或失败时返回 undefined
   */
  async function renameSession(
    sessionId: string,
    title: string,
  ): Promise<AgentSession | undefined> {
    const trimmed = title.trim()
    if (!trimmed) return undefined
    error.value = ''
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ title: trimmed }),
        },
      )
      const updated = agentSessionSchema.parse(raw)
      upsertSession(updated)
      return updated
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '重命名会话失败。'
      return undefined
    }
  }

  /**
   * 切换指定会话（默认当前活跃会话）的模型。
   * @param model 目标模型名称
   * @param sessionId 可选目标会话 ID
   * @returns 更新后的会话摘要
   */
  async function setModel(model: string, sessionId?: string): Promise<AgentSession | undefined> {
    const targetId = sessionId ?? activeSessionId.value
    const trimmed = model.trim()
    if (!targetId || !trimmed) return undefined
    modelSwitching.value = true
    modelError.value = ''
    clearError()
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(targetId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ model: trimmed }),
        },
      )
      const updated = agentSessionSchema.parse(raw)
      upsertSession(updated)
      if (pendingModelBySession.value[targetId] === trimmed) {
        const nextPending = { ...pendingModelBySession.value }
        delete nextPending[targetId]
        pendingModelBySession.value = nextPending
      }
      return updated
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '切换模型失败。'
      modelError.value = msg
      setError(msg, () => setModel(trimmed, targetId), '重试切换模型')
      return undefined
    } finally {
      modelSwitching.value = false
    }
  }

  /** 将忙态期间预约的模型在轮次结束或下轮发送前自动提交到服务端 */
  async function flushPendingModel(sessionId: string): Promise<void> {
    const queued = pendingModelBySession.value[sessionId]?.trim()
    if (!queued) return
    const current = sessions.value.find((item) => item.id === sessionId)?.model
    if (queued === current) {
      const next = { ...pendingModelBySession.value }
      delete next[sessionId]
      pendingModelBySession.value = next
      return
    }
    await setModel(queued, sessionId)
  }

  /**
   * 面向中间输入台模型选择器的统一入口：
   * - 无活跃会话时记录到 `newSessionModel`，首次发送创建会话时带入；
   * - 当前会话忙态/待审批时写入 `pendingModelBySession`，本轮结束后或下轮发送前自动生效；
   * - 空闲态直接调用 `setModel()` 立即持久化。
   * @param model 目标模型 ID
   * @returns `{ applied: 'immediate' | 'queued' | 'new_session' | 'failed'; model: string }`
   */
  async function selectModel(
    model: string,
  ): Promise<{ applied: 'immediate' | 'queued' | 'new_session' | 'failed'; model: string }> {
    const trimmed = model.trim()
    if (!trimmed) return { applied: 'failed', model: '' }
    modelError.value = ''
    const targetId = activeSessionId.value
    if (!targetId) {
      newSessionModel.value = trimmed
      return { applied: 'new_session', model: trimmed }
    }
    if (isSessionBusy(targetId)) {
      const current = activeSession.value?.model
      const nextPending = { ...pendingModelBySession.value }
      if (trimmed === current) delete nextPending[targetId]
      else nextPending[targetId] = trimmed
      pendingModelBySession.value = nextPending
      return { applied: 'queued', model: trimmed }
    }
    const updated = await setModel(trimmed, targetId)
    return { applied: updated ? 'immediate' : 'failed', model: trimmed }
  }

  /**
   * 删除指定会话，并在删除当前活跃会话后自动切换到下一会话。
   * @param sessionId 目标会话 ID
   * @returns 删除成功返回 true
   */
  async function deleteSession(sessionId: string): Promise<boolean> {
    if (deletingSessionIds.value[sessionId]) return false
    clearError()
    deletingSessionIds.value = { ...deletingSessionIds.value, [sessionId]: true }
    stopSessionPolling(sessionId)
    streamControllers.get(sessionId)?.abort()
    streamControllers.delete(sessionId)
    setSessionLocalBusy(sessionId, false)
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      )
      agentSessionDeleteResponseSchema.parse(raw)
      sessions.value = sessions.value.filter((item) => item.id !== sessionId)
      const nextMap = { ...messagesBySession.value }
      delete nextMap[sessionId]
      messagesBySession.value = nextMap
      const nextDrafts = { ...draftBySession.value }
      delete nextDrafts[sessionId]
      draftBySession.value = nextDrafts
      const nextStaged = { ...stagedCardIdsBySession.value }
      delete nextStaged[sessionId]
      stagedCardIdsBySession.value = nextStaged
      const nextPendingModels = { ...pendingModelBySession.value }
      delete nextPendingModels[sessionId]
      pendingModelBySession.value = nextPendingModels
      if (activeSessionId.value === sessionId) {
        const nextSession = sessions.value[0]
        if (nextSession) {
          await selectSession(nextSession.id)
        } else {
          activeSessionId.value = ''
        }
      }
      return true
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '删除会话失败。',
        () => deleteSession(sessionId),
        '重试删除',
      )
      return false
    } finally {
      const nextDeleting = { ...deletingSessionIds.value }
      delete nextDeleting[sessionId]
      deletingSessionIds.value = nextDeleting
    }
  }

  /**
   * 共享 SSE 流式轮次执行器：供 `sendMessage`、`editAndResendMessage` 与 `compactContext` 复用，
   * 统一处理乐观占位、增量 SSE 帧消费、非 2xx 回滚与异常中止收尾。
   */
  async function runSseTurn(params: {
    targetSessionId: string
    endpoint: string
    payload: Record<string, unknown>
    optimisticUserContent: string
    /** 乐观展示本轮时保留的前置消息（编辑重发用于截断目标消息及其后内容）；缺省保留全部历史 */
    optimisticBaseMessages?: AgentMessage[]
    citedSnapshots: AgentCitedCard[]
    pinnedCardIdsToMerge: string[]
    previousDraft?: string
    previousCardIds?: string[]
    restoreDraftOnError?: boolean
    fallbackErrorMessage: string
  }): Promise<boolean> {
    const {
      targetSessionId,
      endpoint,
      payload,
      optimisticUserContent,
      optimisticBaseMessages,
      citedSnapshots,
      pinnedCardIdsToMerge,
      previousDraft,
      previousCardIds,
      restoreDraftOnError,
      fallbackErrorMessage,
    } = params

    const previousSession = sessions.value.find((item) => item.id === targetSessionId)
    const previousMessages = [...(messagesBySession.value[targetSessionId] ?? [])]
    const optimisticBase = optimisticBaseMessages ?? previousMessages

    const nowIso = new Date().toISOString()
    const tempUserId = `temp-user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const tempAssistantId = `temp-assistant-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const userIdRef = { current: tempUserId }
    const assistantIdRef = { current: tempAssistantId }

    const optimisticUser: AgentMessage = {
      id: tempUserId,
      sessionId: targetSessionId,
      role: 'user',
      parts: [{ type: 'text', id: `u:${tempUserId}`, text: optimisticUserContent }],
      citedCards: citedSnapshots,
      status: 'done',
      createdAt: nowIso,
    }
    const optimisticAssistant: AgentMessage = {
      id: tempAssistantId,
      sessionId: targetSessionId,
      role: 'assistant',
      parts: [],
      citedCards: [],
      status: 'streaming',
      createdAt: nowIso,
    }

    clearError()
    stopSessionPolling(targetSessionId)
    if (restoreDraftOnError) draftText.value = ''
    setSessionLocalBusy(targetSessionId, true)
    setSessionMessages(targetSessionId, [...optimisticBase, optimisticUser, optimisticAssistant])
    if (previousSession) {
      const mergedPinned = [...new Set([...previousSession.pinnedCardIds, ...pinnedCardIdsToMerge])]
      patchLocalSession(targetSessionId, {
        status: 'streaming',
        pinnedCardIds: mergedPinned,
        updatedAt: nowIso,
      })
    }

    const controller = new AbortController()
    streamControllers.set(targetSessionId, controller)
    /** 本轮终态标记：收到任一 turn_* 终态事件后置 true，后续迟到 part/part_delta 由 applySseEvent 忽略 */
    const turnState = { terminalProcessed: false }
    let receivedTerminalEvent = false
    /** 是否已收到 2xx SSE 响应（用于区分请求被拒与流建立后连接中断） */
    let streamOpened = false
    /** 本轮结束后是否应启动会话轮询兜底（放到 finally 释放控制器后再登记） */
    let shouldStartPolling = false

    /** 无终态事件时本地闭合助手消息（将 streaming 片段与运行中工具置为中断态并写回本地消息） */
    const finalizeLocally = (): void => {
      const nowIsoFinal = new Date().toISOString()
      updateAssistantMessage(targetSessionId, assistantIdRef, (msg) => ({
        ...msg,
        parts: finalizeLocallyAbortedTurn(msg.parts, nowIsoFinal),
        status: 'aborted',
      }))
    }

    const rollbackOptimistic = (message: string): void => {
      setSessionMessages(targetSessionId, previousMessages)
      if (previousSession) upsertSession(previousSession)
      if (restoreDraftOnError && previousDraft !== undefined) {
        draftBySession.value = { ...draftBySession.value, [targetSessionId]: previousDraft }
      }
      if (previousCardIds && previousCardIds.length > 0) {
        stagedCardIdsBySession.value = {
          ...stagedCardIdsBySession.value,
          [targetSessionId]: previousCardIds,
        }
      }
      setError(message)
    }

    try {
      const token = readConsoleToken()
      const headers = new Headers({
        'content-type': 'application/json',
        accept: 'text/event-stream',
      })
      if (token) headers.set('x-devtask-token', token)

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      if (!response.ok) {
        const resPayload: unknown = await response.json().catch(() => undefined)
        const message = extractHttpErrorMessage(
          resPayload,
          response.statusText || `${fallbackErrorMessage}（HTTP ${response.status}）。`,
        )
        rollbackOptimistic(message)
        return false
      }
      streamOpened = true

      if (pinnedCardIdsToMerge.length > 0) {
        stagedCardIdsBySession.value = { ...stagedCardIdsBySession.value, [targetSessionId]: [] }
      }

      if (!response.body) {
        error.value = '对话流响应体为空。'
        patchLocalSession(targetSessionId, { status: 'idle' })
        return false
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const { events, rest } = extractAgentSseEvents(buffer)
          buffer = rest
          for (const event of events) {
            if (isTerminalSseEvent(event)) receivedTerminalEvent = true
            applySseEvent(targetSessionId, userIdRef, assistantIdRef, event, turnState)
          }
        }
        const tail = decoder.decode()
        if (tail) buffer += tail
        if (buffer.trim()) {
          const { events } = extractAgentSseEvents(`${buffer}\n\n`)
          for (const event of events) {
            if (isTerminalSseEvent(event)) receivedTerminalEvent = true
            applySseEvent(targetSessionId, userIdRef, assistantIdRef, event, turnState)
          }
        }
      } finally {
        reader.releaseLock()
      }

      if (!receivedTerminalEvent) {
        // 流正常结束但未收到终态事件：本地闭合 streaming 片段 / 运行中工具，会话置 idle 并由 finally 启动轮询兜底
        finalizeLocally()
        const current = sessions.value.find((item) => item.id === targetSessionId)
        if (current && isRunningStatus(current.status)) {
          patchLocalSession(targetSessionId, { status: 'idle' })
        }
        shouldStartPolling = true
      }
      return true
    } catch (cause) {
      if (controller.signal.aborted) {
        // 主动停止 / 连接被取消且未收到服务端终态：本地闭合片段与状态（不再合成 SSE 事件）
        if (!disposed && !receivedTerminalEvent) {
          finalizeLocally()
          patchLocalSession(targetSessionId, { status: 'aborted' })
        }
        return false
      }
      const failureMessage = cause instanceof Error ? cause.message : fallbackErrorMessage
      if (streamOpened) {
        // 流已建立后连接中断（典型如服务重启）：以服务端持久化状态为准刷新，避免回滚到发送前丢失已落盘内容
        try {
          const summary = await refreshSessionDetailSnapshot(targetSessionId)
          if (summary) {
            shouldStartPolling =
              summary.status === 'streaming' || summary.status === 'awaiting_approval'
            setError(failureMessage)
            return false
          }
        } catch {
          // 服务暂不可达时退回本地回滚，保留草稿与错误提示
        }
      }
      rollbackOptimistic(failureMessage)
      return false
    } finally {
      if (streamControllers.get(targetSessionId) === controller) {
        streamControllers.delete(targetSessionId)
      }
      setSessionLocalBusy(targetSessionId, false)
      if (shouldStartPolling) {
        ensureSessionPolling(targetSessionId, 400)
      }
    }
  }

  /**
   * 向当前活跃会话发送消息并消费服务端 SSE 流（`fetch` + `ReadableStream` + `x-devtask-token`）。
   * 单会话忙态时直接忽略重复发送；服务端返回 4xx/5xx 时回滚乐观占位消息并恢复草稿。
   * @param customText 可选自定义消息正文，缺省使用 `draftText`
   * @returns Promise<void>
   */
  async function sendMessage(customText?: string): Promise<void> {
    const usingDraft = customText === undefined
    const content = (customText ?? draftText.value).trim()
    if (!content) return

    const cardIds = [...stagedCardIds.value]
    const citedSnapshots = stagedCards.value as AgentCitedCard[]

    let targetSessionId = activeSessionId.value
    if (!targetSessionId) {
      const created = await createSession({
        ...(newSessionModel.value.trim() ? { model: newSessionModel.value.trim() } : {}),
      })
      if (!created) return
      targetSessionId = created.id
    }
    if (isSessionBusy(targetSessionId)) return
    if (pendingModelBySession.value[targetSessionId]) {
      await flushPendingModel(targetSessionId)
    }

    await runSseTurn({
      targetSessionId,
      endpoint: `/api/v1/agent/sessions/${encodeURIComponent(targetSessionId)}/messages`,
      payload: { content, cardIds },
      optimisticUserContent: content,
      citedSnapshots,
      pinnedCardIdsToMerge: cardIds,
      previousDraft: draftText.value,
      previousCardIds: cardIds,
      restoreDraftOnError: usingDraft,
      fallbackErrorMessage: '发送消息失败。',
    })
  }

  /**
   * 编辑指定用户消息并重新发送：服务端截断该消息及其之后的对话、重置底层上下文后，
   * 以编辑后的内容开启新轮次。本地先按截断后的前置消息做乐观展示，HTTP 失败时回滚完整原列表。
   * @param messageId 目标用户消息 ID
   * @param customText 编辑后的消息正文
   * @returns 发送成功返回 true；前置校验拦截或失败返回 false
   */
  async function editAndResendMessage(messageId: string, customText: string): Promise<boolean> {
    const content = customText.trim()
    if (!content) return false

    const targetSessionId = activeSessionId.value
    if (!targetSessionId) return false
    if (isSessionBusy(targetSessionId)) return false

    const list = messagesBySession.value[targetSessionId] ?? []
    const targetIndex = list.findIndex((item) => item.id === messageId)
    const targetMessage = targetIndex >= 0 ? list[targetIndex] : undefined
    if (!targetMessage || targetMessage.role !== 'user') return false

    if (pendingModelBySession.value[targetSessionId]) {
      await flushPendingModel(targetSessionId)
    }

    const citedSnapshots = targetMessage.citedCards
    const cardIds = citedSnapshots.map((card) => card.cardId)
    return runSseTurn({
      targetSessionId,
      endpoint: `/api/v1/agent/sessions/${encodeURIComponent(targetSessionId)}/messages/${encodeURIComponent(messageId)}/edit`,
      payload: { content, cardIds },
      optimisticUserContent: content,
      optimisticBaseMessages: list.slice(0, targetIndex),
      citedSnapshots,
      pinnedCardIdsToMerge: cardIds,
      fallbackErrorMessage: '重新发送消息失败。',
    })
  }

  /**
   * 清空指定会话（默认当前活跃会话）的对话历史与底层 SDK 上下文绑定（`/clear`）。
   * 保留会话标题、模型与已钉住卡片配置。
   * @param sessionId 可选目标会话 ID
   * @returns 清空成功返回 true
   */
  async function clearActiveContext(sessionId?: string): Promise<boolean> {
    const targetId = sessionId ?? activeSessionId.value
    if (!targetId) {
      draftText.value = ''
      return true
    }
    if (isSessionBusy(targetId)) {
      setError('当前会话正在生成或等待审批，请等待本轮结束或先「停止生成」后再执行 /clear。')
      return false
    }
    clearError()
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(targetId)}/clear`,
        { method: 'POST' },
      )
      const parsed = agentSessionClearResponseSchema.parse(raw)
      stopSessionPolling(targetId)
      upsertSession(parsed.session)
      setSessionMessages(targetId, [])
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '清空会话上下文失败。')
      return false
    }
  }

  /**
   * 对指定会话（默认当前活跃会话）执行手动上下文压缩（`/compact`）。
   * 需要会话已建立底层 SDK 上下文且当前处于空闲状态。
   * @param instructions 可选压缩保留焦点要求
   * @param sessionId 可选目标会话 ID
   * @returns 执行完成返回 true，前置校验拦截或失败返回 false
   */
  async function compactContext(instructions?: string, sessionId?: string): Promise<boolean> {
    const targetId = sessionId ?? activeSessionId.value
    if (!targetId) {
      setError('当前会话尚无已建立的对话上下文，无需压缩。')
      return false
    }
    if (isSessionBusy(targetId)) {
      setError('当前会话正在生成或等待审批，请等待本轮结束或先「停止生成」后再执行 /compact。')
      return false
    }
    const currentSession = sessions.value.find((item) => item.id === targetId)
    if (currentSession && !currentSession.sdkSessionId) {
      setError('当前会话尚无已建立的对话上下文，无需压缩。')
      return false
    }
    if (pendingModelBySession.value[targetId]) {
      await flushPendingModel(targetId)
    }

    const trimmedInstructions = instructions?.trim()
    const commandText = trimmedInstructions ? `/compact ${trimmedInstructions}` : '/compact'
    return runSseTurn({
      targetSessionId: targetId,
      endpoint: `/api/v1/agent/sessions/${encodeURIComponent(targetId)}/compact`,
      payload: trimmedInstructions ? { instructions: trimmedInstructions } : {},
      optimisticUserContent: commandText,
      citedSnapshots: [],
      pinnedCardIdsToMerge: [],
      fallbackErrorMessage: '压缩会话上下文失败。',
    })
  }

  /**
   * 提交人工审批决策（确认执行或拒绝），唤醒服务端挂起的 `canUseTool` 回调。
   * @param approvalId 审批 ID
   * @param decision `approve` 或 `reject`
   * @param reason 可选原因说明
   * @param answers `AskUserQuestion` 的用户答复映射
   * @returns 提交成功返回 true
   */
  async function resolveApproval(
    approvalId: string,
    decision: AgentApprovalDecision,
    reason?: string,
    answers?: AgentAskAnswers,
  ): Promise<boolean> {
    if (!approvalId || approvingIds.value[approvalId]) return false
    approvingIds.value = { ...approvingIds.value, [approvalId]: true }
    clearError()
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            decision,
            ...(reason?.trim() ? { reason: reason.trim() } : {}),
            ...(answers && Object.keys(answers).length > 0 ? { answers } : {}),
          }),
        },
      )
      const resolved = agentApprovalDecisionResponseSchema.parse(raw)
      const list = messagesBySession.value[resolved.sessionId]
      if (list) {
        const updatedList = list.map((msg) => {
          const nextParts = applyApprovalDecisionToParts(
            msg.parts,
            { toolCallId: resolved.toolCallId, approvalId: resolved.approvalId },
            {
              status: resolved.status,
              decision: resolved.decision,
              decidedAt: resolved.decidedAt,
              ...(resolved.reason ? { reason: resolved.reason } : {}),
            },
          )
          if (nextParts === msg.parts) return msg
          // 乐观回写后统一按 parts 推导消息状态（后续服务端 part 快照到达时以服务端为准覆盖）
          return {
            ...msg,
            parts: nextParts,
            status: recomputeMessageTurnStatus(nextParts, msg.status),
          }
        })
        setSessionMessages(resolved.sessionId, updatedList)
        patchLocalSession(resolved.sessionId, {
          status: resolveSessionStatusAfterApproval(updatedList, resolved.approvalId),
        })
      }
      if (!streamControllers.has(resolved.sessionId)) {
        ensureSessionPolling(resolved.sessionId, 1_000)
      }
      return true
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error('提交审批决策失败。')
      const status = errorStatusOf(cause)
      // 404（审批请求不存在）与 409（已处理或已失效）都说明本地审批卡已过期：
      // 典型场景是服务重启恢复把进行中的轮次标为 aborted，此时需中止可能僵持的本地 SSE 并刷新权威状态。
      if (status === 404 || status === 409) {
        const sessionId = findSessionIdByApprovalId(approvalId)
        if (sessionId) {
          if (status === 404) {
            const controller = streamControllers.get(sessionId)
            if (controller) {
              controller.abort()
              // 等待 runSseTurn 收尾释放本地控制器与忙态，避免随后刷新的服务端状态被旧流收尾覆盖
              for (
                let attempt = 0;
                attempt < 40 && streamControllers.has(sessionId);
                attempt += 1
              ) {
                await new Promise((resolve) => setTimeout(resolve, 25))
              }
            }
            try {
              await refreshSessionDetailSnapshot(sessionId)
            } catch {
              // 服务暂不可达时仍展示审批失效提示，等待用户稍后重试
            }
            setError(
              `${failure.message}（审批已失效，可能因服务重启或本轮已中断，已刷新会话状态。）`,
            )
            return false
          }
          if (!streamControllers.has(sessionId)) {
            try {
              await refreshSessionDetailSnapshot(sessionId)
            } catch {
              // 刷新失败不阻断已处理提示展示
            }
          }
          setError(failure.message)
          return false
        }
      }
      setError(
        failure.message,
        () => resolveApproval(approvalId, decision, reason, answers),
        '重试提交审批',
      )
      return false
    } finally {
      const next = { ...approvingIds.value }
      delete next[approvalId]
      approvingIds.value = next
    }
  }

  /**
   * 主动停止指定会话（默认当前活跃会话）的流式生成并取消挂起审批。
   * 正常情况下服务端在返回前已写出 `turn_aborted` 并关闭 SSE 响应，此处保留短超时兜底以防网络挂死。
   * @param sessionId 可选目标会话 ID
   * @returns 中断请求成功返回 true
   */
  async function abortCurrentTurn(sessionId?: string): Promise<boolean> {
    const targetId = sessionId ?? activeSessionId.value
    if (!targetId) return false
    error.value = ''
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(targetId)}/abort`,
        { method: 'POST' },
      )
      const result = agentSessionAbortResponseSchema.parse(raw)
      patchLocalSession(targetId, { status: result.status })
      const controller = streamControllers.get(targetId)
      if (controller) {
        if (!result.aborted) {
          controller.abort()
        } else {
          setTimeout(() => {
            if (streamControllers.get(targetId) === controller) {
              controller.abort()
            }
          }, 1_500)
        }
      }
      return true
    } catch (cause) {
      streamControllers.get(targetId)?.abort()
      error.value = cause instanceof Error ? cause.message : '停止生成失败。'
      return false
    }
  }

  /** 卸载页面时仅断开本地 SSE 读流与轮询定时器，不触发服务端中断（后台轮次与待审批继续保持存活） */
  function dispose(): void {
    disposed = true
    for (const timer of pollingTimers.values()) {
      clearTimeout(timer)
    }
    pollingTimers.clear()
    for (const controller of streamControllers.values()) {
      controller.abort()
    }
    streamControllers.clear()
    busySessionIds.value = {}
  }

  /** 将实时存在的卡片加入本次待发送引用区（去重；拒绝已下线的历史固化快照避免静默失效） */
  function stageCard(cardId: string): boolean {
    if (!cardId || stagedCardIds.value.includes(cardId) || !isCardLive(cardId)) return false
    stagedCardIds.value = [...stagedCardIds.value, cardId]
    return true
  }

  /** 从本次待发送引用区移除卡片 */
  function unstageCard(cardId: string): void {
    stagedCardIds.value = stagedCardIds.value.filter((id) => id !== cardId)
  }

  /**
   * 从当前会话的「当前引用上下文」中移除一张卡片：
   * 同时清理会话已钉住列表（pinnedCardIds）与本次待发送引用区（stagedCardIds），
   * 乐观更新本地状态后以全量 pinnedCardIds 回写服务端；仅存在于本次引用区、
   * 尚未钉住的卡片只做本地 unstage，不发起 PATCH。失败时回滚两处状态并登记可重试错误。
   *
   * @param cardId 目标卡片 ID
   * @returns 移除结果；`removed` 表示实际发生移除，`pinned` 表示是否涉及服务端钉住列表
   */
  async function unpinCard(
    cardId: string,
  ): Promise<{ removed: boolean; pinned: boolean; wasStaged: boolean }> {
    const sessionId = activeSessionId.value
    const previousPinned = activeSession.value?.pinnedCardIds ?? []
    const wasStaged = stagedCardIds.value.includes(cardId)
    const wasPinned = previousPinned.includes(cardId)
    if (!sessionId || (!wasPinned && !wasStaged)) {
      return { removed: false, pinned: false, wasStaged }
    }

    const nextPinned = wasPinned ? previousPinned.filter((id) => id !== cardId) : previousPinned
    patchLocalSession(sessionId, { pinnedCardIds: nextPinned })
    if (wasStaged) unstageCard(cardId)
    if (!wasPinned) return { removed: true, pinned: false, wasStaged }

    clearError()
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ pinnedCardIds: nextPinned }),
        },
      )
      const updated = agentSessionSchema.parse(raw)
      upsertSession(updated)
      return { removed: true, pinned: true, wasStaged }
    } catch (cause) {
      patchLocalSession(sessionId, { pinnedCardIds: previousPinned })
      if (wasStaged) {
        const current = stagedCardIdsBySession.value[sessionId] ?? []
        stagedCardIdsBySession.value = {
          ...stagedCardIdsBySession.value,
          [sessionId]: [...current.filter((id) => id !== cardId), cardId],
        }
      }
      setError(
        cause instanceof Error ? cause.message : '移出会话引用失败。',
        () => unpinCard(cardId),
        '重试移出引用',
      )
      return { removed: false, pinned: false, wasStaged }
    }
  }

  /**
   * 撤销「移出引用」：将指定会话的钉住列表恢复为旧值，并按需恢复本次待发送引用区。
   * 用于 toast 的撤销动作；服务端以全量 pinnedCardIds 回写。
   *
   * @param sessionId 目标会话 ID
   * @param pinnedIds 移除前的完整 pinnedCardIds
   * @param stagedIds 移除前的完整 stagedCardIds（传入时恢复）
   * @returns 恢复后的会话摘要；失败时返回 undefined
   */
  async function restorePinned(
    sessionId: string,
    pinnedIds: string[],
    stagedIds?: string[],
  ): Promise<AgentSession | undefined> {
    if (!sessionId) return undefined
    clearError()
    try {
      const raw: unknown = await apiRequest(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ pinnedCardIds: pinnedIds }),
        },
      )
      const updated = agentSessionSchema.parse(raw)
      upsertSession(updated)
      if (stagedIds) {
        stagedCardIdsBySession.value = {
          ...stagedCardIdsBySession.value,
          [sessionId]: [...stagedIds],
        }
      }
      return updated
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '恢复会话引用失败。',
        () => restorePinned(sessionId, pinnedIds, stagedIds),
        '重试恢复引用',
      )
      return undefined
    }
  }

  /** 切换某张卡片在待发送引用区中的附着状态 */
  function toggleStageCard(cardId: string): boolean {
    if (stagedCardIds.value.includes(cardId)) {
      unstageCard(cardId)
      return false
    }
    return stageCard(cardId)
  }

  /**
   * 按路由查询参数将目标卡片预附着到输入框引用区。
   * 若卡片列表尚未拉取完成，会暂存参数并在卡片到达后自动补匹配。
   * @param query 路由预填参数
   * @returns 立即命中时返回 cardId，否则返回 undefined
   */
  function applyRoutePreattach(query: AgentPreattachQuery | undefined): string | undefined {
    if (!query) return undefined
    const hasSignal = Boolean(
      query.cardId?.trim() ||
      query.storyId?.trim() ||
      query.tapdStoryId?.trim() ||
      query.workspaceName?.trim(),
    )
    if (!hasSignal) return undefined
    const matched = resolvePreattachedCardId(cards.value, query)
    if (matched) {
      stageCard(matched)
      pendingPreattachQuery = undefined
      return matched
    }
    pendingPreattachQuery = query
    return undefined
  }

  /**
   * 页面挂载初始化：并行加载实时卡片与会话列表，选中首个会话（若无会话则自动新建），并处理路由预附着。
   * @param preattachQuery 可选路由预填参数
   * @returns Promise<void>
   */
  async function initialize(preattachQuery?: AgentPreattachQuery): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      await Promise.all([refreshCards(), refreshSessions(), refreshCatalog()])
      if (sessions.value.length > 0) {
        const targetId =
          activeSessionId.value && sessions.value.some((s) => s.id === activeSessionId.value)
            ? activeSessionId.value
            : sessions.value[0]!.id
        await selectSession(targetId)
      } else {
        await createSession()
      }
      if (preattachQuery) applyRoutePreattach(preattachQuery)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '初始化小熊 Agent 失败。',
        () => initialize(preattachQuery),
        '重试初始化',
      )
    } finally {
      loading.value = false
    }
  }

  return {
    cards,
    cardsSnapshotAt,
    cardsLoading,
    cardsError,
    catalogTools,
    catalogTemplates,
    catalogModels,
    catalogLoading,
    catalogError,
    sessions,
    activeSessionId,
    activeSession,
    activeMessages,
    activeModel,
    pendingModel,
    modelSwitching,
    modelError,
    draftText,
    stagedCardIds,
    stagedCards,
    sessionPinnedCards,
    pendingApprovals,
    availableModels,
    isBusy,
    isSessionBusy,
    approvingIds,
    deletingSessionIds,
    loading,
    detailLoading,
    error,
    errorRetryLabel,
    errorRetryAction,
    clearError,
    retryLastError,
    isCardLive,
    initialize,
    refreshCards,
    refreshCatalog,
    refreshSessions,
    selectSession,
    createSession,
    renameSession,
    setModel,
    selectModel,
    deleteSession,
    stageCard,
    unstageCard,
    unpinCard,
    restorePinned,
    toggleStageCard,
    applyRoutePreattach,
    sendMessage,
    editAndResendMessage,
    clearActiveContext,
    compactContext,
    resolveApproval,
    abortCurrentTurn,
    dispose,
  }
}

export type BearAgentStore = ReturnType<typeof useBearAgent>
