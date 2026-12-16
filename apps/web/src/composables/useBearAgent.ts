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
  type AgentContentBlock,
  type AgentMessage,
  type AgentModelCapability,
  type AgentPromptTemplate,
  type AgentSession,
  type AgentSseEvent,
  type AgentToolCall,
  type AgentToolCatalogItem,
  type StoryContextCard,
  type ToolCallStatus,
} from '@devtask/shared'
import { apiRequest, readConsoleToken } from '../api/client'
import {
  AGENT_MODEL_OPTIONS,
  extractAgentSseEvents,
  resolvePreattachedCardId,
  type AgentModelOption,
  type AgentPreattachQuery,
} from '../utils/agent-cards'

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

/**
 * 按 blockId 把流式内容块分片累积到消息的内容块数组中。
 * 同 blockId 的分片追加到既有文本的末尾；不同 blockId 追加为新块。
 *
 * @param blocks 当前消息已有的内容块（可能为空或未定义，兼容历史消息）
 * @param block 本次 SSE 事件携带的内容块分片
 * @returns 累积后的新内容块数组（不修改入参）
 */
function accumulateContentBlock(
  blocks: AgentContentBlock[] | undefined,
  block: AgentContentBlock,
): AgentContentBlock[] {
  const current = blocks ?? []
  const index = current.findIndex((item) => item.blockId === block.blockId)
  if (index < 0) return [...current, { ...block }]
  const next = [...current]
  const existing = next[index]!
  next[index] = { ...existing, text: existing.text + block.text }
  return next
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
          const raw: unknown = await apiRequest(
            `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
          )
          if (disposed || streamControllers.has(sessionId)) return
          const detail = agentSessionDetailSchema.parse(raw)
          const { messages, ...summary } = detail
          upsertSession(summary)
          setSessionMessages(sessionId, messages)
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
      for (const tc of msg.toolCalls) {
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

  /** 更新单条会话内的流式占位助手消息 */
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

  /** 在工具调用列表中按 id 原地更新或追加 */
  function upsertToolCall(list: AgentToolCall[], incoming: AgentToolCall): AgentToolCall[] {
    const index = list.findIndex((item) => item.id === incoming.id)
    if (index < 0) return [...list, incoming]
    const next = [...list]
    next[index] = incoming
    return next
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

  /** 将单条服务端 SSE 事件归并到目标会话消息与状态中 */
  function applySseEvent(
    sessionId: string,
    userIdRef: { current: string },
    assistantIdRef: { current: string },
    event: AgentSseEvent,
  ): void {
    if (event.type === 'text_delta') {
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
        ...msg,
        id: event.messageId || msg.id,
        content: msg.content + event.delta,
        status: 'streaming',
      }))
      patchLocalSession(sessionId, { status: 'streaming' })
      return
    }

    if (event.type === 'content_block') {
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
        ...msg,
        id: event.messageId || msg.id,
        contentBlocks: accumulateContentBlock(msg.contentBlocks, {
          blockId: event.blockId,
          kind: event.kind,
          text: event.text,
        }),
        status: 'streaming',
      }))
      patchLocalSession(sessionId, { status: 'streaming' })
      return
    }

    if (event.type === 'tool_start' || event.type === 'tool_result') {
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
        ...msg,
        id: event.messageId || msg.id,
        toolCalls: upsertToolCall(msg.toolCalls, event.toolCall),
      }))
      return
    }

    if (event.type === 'approval_required') {
      const enrichedToolCall: AgentToolCall = {
        ...event.toolCall,
        status: 'awaiting_approval',
        approvalId: event.approval.approvalId,
        approval: event.approval,
      }
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
        ...msg,
        id: event.messageId || msg.id,
        status: 'awaiting_approval',
        toolCalls: upsertToolCall(msg.toolCalls, enrichedToolCall),
      }))
      patchLocalSession(sessionId, { status: 'awaiting_approval' })
      return
    }

    if (event.type === 'approval_resolved') {
      let hasPending = false
      updateAssistantMessage(sessionId, assistantIdRef, (msg) => {
        const nextToolCalls = msg.toolCalls.map((tc) => {
          if (
            tc.id === event.toolCallId ||
            tc.approvalId === event.approval.approvalId ||
            tc.approval?.approvalId === event.approval.approvalId
          ) {
            return {
              ...tc,
              status: mapApprovalStatusToToolStatus(event.approval.status),
              approvalId: event.approval.approvalId,
              approval: event.approval,
            }
          }
          return tc
        })
        hasPending = nextToolCalls.some((tc) => tc.status === 'awaiting_approval')
        return {
          ...msg,
          id: event.messageId || msg.id,
          toolCalls: nextToolCalls,
          status: hasPending ? 'awaiting_approval' : 'streaming',
        }
      })
      patchLocalSession(sessionId, { status: hasPending ? 'awaiting_approval' : 'streaming' })
      return
    }

    if (event.type === 'usage_update') {
      patchLocalSession(sessionId, { usage: event.usage })
      return
    }

    if (event.type === 'turn_done') {
      const list = messagesBySession.value[sessionId] ?? []
      const next = list.map((msg) => {
        if (msg.id === userIdRef.current) return event.userMessage
        if (msg.id === assistantIdRef.current || msg.id === event.assistantMessage.id) {
          // 服务端持久化的消息不含 contentBlocks；保留本地流式累积的结构化块，
          // 避免 turn_done 替换消息时丢失本轮生成的 OpenUI Lang 内容块。
          return {
            ...event.assistantMessage,
            contentBlocks: msg.contentBlocks ?? event.assistantMessage.contentBlocks,
          }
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
      error.value = event.message
      if (event.assistantMessage) {
        updateAssistantMessage(sessionId, assistantIdRef, () => event.assistantMessage!)
      } else {
        updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
          ...msg,
          status: 'aborted',
        }))
      }
      if (event.session) upsertSession(event.session)
      else patchLocalSession(sessionId, { status: 'idle' })
      return
    }

    if (event.type === 'turn_aborted') {
      if (event.assistantMessage) {
        updateAssistantMessage(sessionId, assistantIdRef, () => event.assistantMessage!)
      } else {
        updateAssistantMessage(sessionId, assistantIdRef, (msg) => ({
          ...msg,
          status: 'aborted',
          toolCalls: msg.toolCalls.map((tc) =>
            tc.status === 'running' || tc.status === 'awaiting_approval'
              ? { ...tc, status: 'aborted' }
              : tc,
          ),
        }))
      }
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
   * 共享 SSE 流式轮次执行器：供 `sendMessage` 与 `compactContext` 复用，统一处理乐观占位、
   * 增量 SSE 帧消费、非 2xx 回滚与异常中止收尾。
   */
  async function runSseTurn(params: {
    targetSessionId: string
    endpoint: string
    payload: Record<string, unknown>
    optimisticUserContent: string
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
      citedSnapshots,
      pinnedCardIdsToMerge,
      previousDraft,
      previousCardIds,
      restoreDraftOnError,
      fallbackErrorMessage,
    } = params

    const previousSession = sessions.value.find((item) => item.id === targetSessionId)
    const previousMessages = [...(messagesBySession.value[targetSessionId] ?? [])]

    const nowIso = new Date().toISOString()
    const tempUserId = `temp-user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const tempAssistantId = `temp-assistant-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const userIdRef = { current: tempUserId }
    const assistantIdRef = { current: tempAssistantId }

    const optimisticUser: AgentMessage = {
      id: tempUserId,
      sessionId: targetSessionId,
      role: 'user',
      content: optimisticUserContent,
      citedCards: citedSnapshots,
      toolCalls: [],
      status: 'done',
      createdAt: nowIso,
    }
    const optimisticAssistant: AgentMessage = {
      id: tempAssistantId,
      sessionId: targetSessionId,
      role: 'assistant',
      content: '',
      citedCards: [],
      toolCalls: [],
      status: 'streaming',
      contentBlocks: [],
      createdAt: nowIso,
    }

    clearError()
    stopSessionPolling(targetSessionId)
    if (restoreDraftOnError) draftText.value = ''
    setSessionLocalBusy(targetSessionId, true)
    setSessionMessages(targetSessionId, [...previousMessages, optimisticUser, optimisticAssistant])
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
    let receivedTerminalEvent = false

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
            if (
              event.type === 'turn_done' ||
              event.type === 'turn_error' ||
              event.type === 'turn_aborted'
            ) {
              receivedTerminalEvent = true
            }
            applySseEvent(targetSessionId, userIdRef, assistantIdRef, event)
          }
        }
        const tail = decoder.decode()
        if (tail) buffer += tail
        if (buffer.trim()) {
          const { events } = extractAgentSseEvents(`${buffer}\n\n`)
          for (const event of events) {
            if (
              event.type === 'turn_done' ||
              event.type === 'turn_error' ||
              event.type === 'turn_aborted'
            ) {
              receivedTerminalEvent = true
            }
            applySseEvent(targetSessionId, userIdRef, assistantIdRef, event)
          }
        }
      } finally {
        reader.releaseLock()
      }

      if (!receivedTerminalEvent) {
        const current = sessions.value.find((item) => item.id === targetSessionId)
        if (current && (current.status === 'streaming' || current.status === 'awaiting_approval')) {
          patchLocalSession(targetSessionId, { status: 'idle' })
        }
        ensureSessionPolling(targetSessionId, 400)
      }
      return true
    } catch (cause) {
      if (controller.signal.aborted) {
        if (!disposed && !receivedTerminalEvent) {
          applySseEvent(targetSessionId, userIdRef, assistantIdRef, {
            type: 'turn_aborted',
            sessionId: targetSessionId,
          })
        }
        return false
      }
      rollbackOptimistic(cause instanceof Error ? cause.message : fallbackErrorMessage)
      return false
    } finally {
      if (streamControllers.get(targetSessionId) === controller) {
        streamControllers.delete(targetSessionId)
      }
      setSessionLocalBusy(targetSessionId, false)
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
        const nextStatus = mapApprovalStatusToToolStatus(resolved.status)
        let stillPending = false
        const updatedList = list.map((msg) => {
          let touched = false
          const nextToolCalls = msg.toolCalls.map((tc) => {
            if (tc.id === resolved.toolCallId || tc.approvalId === resolved.approvalId) {
              touched = true
              return {
                ...tc,
                status: nextStatus,
                approval: tc.approval
                  ? {
                      ...tc.approval,
                      status: resolved.status,
                      decision: resolved.decision,
                      decidedAt: resolved.decidedAt,
                      ...(resolved.reason ? { reason: resolved.reason } : {}),
                      ...(resolved.answers ? { answers: resolved.answers } : {}),
                    }
                  : tc.approval,
              }
            }
            return tc
          })
          if (nextToolCalls.some((tc) => tc.status === 'awaiting_approval')) {
            stillPending = true
          }
          if (!touched) return msg
          return {
            ...msg,
            toolCalls: nextToolCalls,
            status: stillPending ? ('awaiting_approval' as const) : ('streaming' as const),
          }
        })
        setSessionMessages(resolved.sessionId, updatedList)
        patchLocalSession(resolved.sessionId, {
          status: stillPending ? 'awaiting_approval' : 'streaming',
        })
      }
      if (!streamControllers.has(resolved.sessionId)) {
        ensureSessionPolling(resolved.sessionId, 1_000)
      }
      return true
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '提交审批决策失败。',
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
    toggleStageCard,
    applyRoutePreattach,
    sendMessage,
    clearActiveContext,
    compactContext,
    resolveApproval,
    abortCurrentTurn,
    dispose,
  }
}

export type BearAgentStore = ReturnType<typeof useBearAgent>
