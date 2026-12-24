import { computed, onUnmounted, ref, watch } from 'vue'
import {
  codeBuddyLiveSessionSchema,
  codeBuddySessionCostSchema,
  codeBuddySessionListResponseSchema,
  codeBuddySessionReplaySchema,
  consoleScopedKey,
  consoleSessionKey,
  consoleStoryKeyPrefix,
  isConfigValue,
  parseConsoleSessionKey,
  type AcpSessionMetadataSnapshot,
  type AgentAskAnswers,
  type CodeBuddyLiveSession,
  type CodeBuddySession,
  type CodeBuddySessionCost,
} from '@devtask/shared'
import { apiRequest, readConsoleToken } from '../api/client'
import { createFrameCoalescer, resolveTurnPhaseLabel } from '../utils/acp-stream'
import {
  applyCancelObservation,
  applyExecutionUnconfirmed,
  applyLocalCancel,
  applySessionInitResult,
  applySessionUpdate,
  buildConversationFromReplay,
  consumeAcpSseStream,
  createEmptyConversationState,
  deriveSessionExecutionMark,
  ensureAssistantMessage,
  findLastNonStreamingAssistantIndex,
  isExecutionTerminal,
  isLightSyntheticMessageId,
  isLocalUserMessageId,
  parseConfigOptions,
  resolveManagedAssistant,
  type AcpChatMessage,
  type AcpConfigValue,
  type AcpConversationState,
  type AcpExecutionState,
  type AcpInterruptionItem,
} from '../utils/acp-events'
import {
  AcpRpcCallError,
  CONSOLE_SILENT_RECONCILE_MS,
  applyIdleSnapshotCompletion,
  buildUnconfirmedExecution,
  describePromptConflict,
  finalizeBucketStreamingMessages,
  findVisibleInterruption,
  hasAnySessionConfig,
  hasAnySessionConfigSettings,
  hasQuestionsInput,
  isExecutionActive,
  isExecutionStateValue,
  isInterruptionDecision,
  isMethodNotFoundError,
  isPendingTerminalExecution,
  isRemoteTerminalState,
  managedSendKey,
  preserveLocalConversationFacts,
  reorderInflightUserMessagesInConversation,
  resolvePendingToolInput,
  toStringAnswersRecord,
  type AcpRpcResult,
  type ConsoleConnectionState,
  type ConsoleEventPayload,
  type ConsolePendingInteraction,
  type ConsoleSessionsStatusPayload,
  type InterruptionDecision,
  type ManagedSettingReply,
  type SessionNodeInstanceBusy,
  type SessionNodeStatusPayload,
  type TrackedSessionExecution,
  type TurnExecutionView,
} from './story-agent-session.support'
import { useConsoleEventStream } from './useConsoleEventStream'

export type { ConsoleConnectionState, TrackedSessionExecution, TurnExecutionView }

/** 删除定时任务专属会话需要二次确认时暴露给视图层的待确认信息 */
export interface PendingDeleteSessionConfirm {
  storyId: string
  sessionId: string
  affectedTasks: string[]
  message: string
}

/** 删除会话的可选参数 */
export interface DeleteSessionOptions {
  /** 是否显式确认删除定时任务专属会话（携带 `?confirm=true`） */
  confirm?: boolean
}

/** `resolveInterruption` 对象参数形式（兼容单传 options） */
export interface ResolveInterruptionOptions {
  decision?: InterruptionDecision
  feedback?: string
  answers?: AgentAskAnswers
}
/** `useStoryAgentSession` 可选配置（主要用于单测注入短超时） */
export interface UseStoryAgentSessionOptions {
  /** 页面级 SSE 心跳超时看门狗阈值（毫秒），默认 45_000 */
  sseHeartbeatTimeoutMs?: number
  /** 活跃轮次静默期兜底对账阈值（毫秒），默认 25_000 */
  silentReconcileMs?: number
}

/**
 * Story 实例的「Sessions 会话管理 + ACP 实时对话」组合式状态管理。
 * 替代过去基于 `AgentJobs`（1 秒轮询 JSONL + 退出后需 respawn）的非实时交互。
 */
export function useStoryAgentSession(options: UseStoryAgentSessionOptions = {}) {
  const sessionsByStory = ref<Record<string, CodeBuddySession[]>>({})
  const sessionsLoadingByStory = ref<Record<string, boolean>>({})
  const sessionsErrorByStory = ref<Record<string, string>>({})
  const liveSessionByStory = ref<Record<string, CodeBuddyLiveSession | undefined>>({})

  const activeStoryId = ref<string | null>(null)
  const activeSessionId = ref<string | null>(null)
  const activeCwd = ref<string>('')

  /**
   * 按需求 + 会话分桶的独立状态（消息、阶段、配置、用量、命令、审批都在 conversation 内）。
   * `activeSessionId` 只决定当前展示哪一桶；切换只改视图，不销毁原桶。
   */
  const conversationsBySession = ref<Record<string, AcpConversationState>>({})
  const costsBySession = ref<Record<string, CodeBuddySessionCost | null>>({})
  /** 按会话隔离的输入草稿（键同会话执行键）；历史刷新、用量读取、重连均不清空 */
  const draftBySession = ref<Record<string, string>>({})
  /** 当前会话视图的滚动位置：是否在底部；用户上翻时保持 false 并累计新内容提示 */
  const scrollAtBottom = ref(true)
  /** 用户停留在非底部时，当前会话新到达的内容分片计数（提示「有新内容」） */
  const unseenUpdateCount = ref(0)

  /**
   * 页面级 SSE 连接控制器（useConsoleEventStream）：连接状态、游标续传、指数退避重连、
   * `resync.required` 重新同步与断开核对触发。事件归属过滤与会话桶写入通过下方回调注入。
   */
  const stageLifecycle = useConsoleEventStream(
    {
      activeStoryId,
      activeSessionId,
      scrollAtBottom,
      unseenUpdateCount,
      getConversation,
      ensureConversation,
      setConversation,
      isActiveSession,
      handleCancelRequestedEvent,
      handleSettingEvent,
      handleInteractionResolvedEvent,
      handleTurnInteractionEvent,
      handleExecutionEvent,
      handleLegacyTurnFinished,
      syncSessionResetId,
      rememberTurnId,
      bufferInflightTurnUpdate,
      resolvePendingInflightRestore,
      restoreInflightTurn,
      reorderInflightUserMessages: reorderInflightUserMessagesInConversation,
      lifecycle: {
        forgetManagedTurn,
        clearSessionSendRecords,
        clearStorySendRecords,
      },
      refreshConsoleSessionStatus,
      reconcileAfterStreamDisconnect,
      onSessionActivity: recordTurnActivity,
      onSessionTitle: handleSessionTitleUpdate,
    },
    {
      ...(options.sseHeartbeatTimeoutMs !== undefined
        ? { heartbeatTimeoutMs: options.sseHeartbeatTimeoutMs }
        : {}),
    },
  )
  const {
    consoleConnection,
    consoleConnectionNotice,
    startConsoleEventStream,
    stopConsoleEventStream,
  } = stageLifecycle

  const activeSessionKey = computed(() => {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    return storyId && sessionId ? sessionExecKey(storyId, sessionId) : null
  })

  /** 当前展示的对话状态（等价于当前会话桶；无会话时为一份独立的空态） */
  const conversation = computed<AcpConversationState>(
    () =>
      (activeSessionKey.value ? conversationsBySession.value[activeSessionKey.value] : null) ??
      emptyConversation,
  )
  const sessionCost = computed<CodeBuddySessionCost | null>(() =>
    activeSessionKey.value ? (costsBySession.value[activeSessionKey.value] ?? null) : null,
  )

  /** 没有选中会话时使用的空状态（不写入任何桶） */
  const emptyConversation = createEmptyConversationState()
  /** 正在生成中的托管轮次所属会话键（同一页面全局唯一）：用于禁止并发发送与误停 */
  const streamingSessionKey = ref<string | null>(null)
  /** 当前窗口在途发送的会话键（受理前）：同样用于全局互斥 */
  const inFlightSendKey = ref<string | null>(null)

  /** 审批决策提交在途标记（`storyId\0sessionId\0interruptionId`）：重复点击 / 并发不重复发送 */
  const submittingInterruptions = new Set<string>()
  /** 响应式审批/提问提交中状态（按 `storyId\0sessionId\0interruptionId` 记录操作方向，驱动按钮 loading） */
  const submittingInterruptionState = ref<Record<string, 'approve' | 'reject'>>({})
  /** 本窗口已成功提交的审批决策（`storyId\0sessionId\0interruptionId`，仅内存）：重复点击 / 迟到旧引用不重复提交 */
  const submittedInterruptions = new Set<string>()

  /**
   * 判断当前会话某交互项是否正在提交中。
   * @param interruptionId 交互 ID
   * @returns 提交在途返回 true
   */
  function isInterruptionSubmitting(interruptionId: string): boolean {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !interruptionId) return false
    const submitKey = consoleScopedKey(storyId, sessionId, interruptionId)
    return submitKey in submittingInterruptionState.value
  }

  /**
   * 读取当前会话某交互项在途提交的UI方向（`'approve' | 'reject'`）。
   * @param interruptionId 交互 ID
   * @returns 方向或 undefined
   */
  function interruptionSubmittingDecision(
    interruptionId: string,
  ): 'approve' | 'reject' | undefined {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !interruptionId) return undefined
    const submitKey = consoleScopedKey(storyId, sessionId, interruptionId)
    return submittingInterruptionState.value[submitKey]
  }

  /**
   * 处理待处理交互（审批 / 用户提问）列表（按归属会话写入其对话桶）。
   * - 以服务端（Node）保存的待处理项为准同步到对应会话：仍有效的项恢复展示（落位审批卡片），
   *   已不在列表中的项同步收起（标记已处理）；只写目标会话自己的桶，不串话到当前视图；
   * - 空列表或失效项不恢复；已处理项不因迟到快照被重新打开。
   * @param storyId 所属需求
   * @param sessionId 所属会话
   * @param items 待处理交互列表（服务端快照 / 增量）
   * @returns 是否对该会话产生了可见变化
   */
  function handlePendingInteractions(
    storyId: string,
    sessionId: string,
    items?: ConsolePendingInteraction[],
  ): boolean {
    const bucket = getConversation(storyId, sessionId)
    if (!bucket) return false
    const list = Array.isArray(items) ? items : []
    let changed = false
    const seenIds = new Set<string>()
    const seenToolIds = new Set<string>()
    for (const raw of list) {
      const kind =
        raw.kind === 'user' ? 'user' : raw.kind === 'permission' ? 'permission' : undefined
      const interruptionId = typeof raw.interruptionId === 'string' ? raw.interruptionId : ''
      if (!kind || !interruptionId) continue
      seenIds.add(interruptionId)
      if (typeof raw.toolCallId === 'string' && raw.toolCallId) seenToolIds.add(raw.toolCallId)
      const existing = findVisibleInterruption(
        bucket,
        interruptionId,
        typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined,
      )
      if (existing) {
        // 已恢复 / 已展示：仅补齐服务端最新描述；已收起（已处理）的项不被迟到快照重新打开
        if (existing.resolved) continue
        if (existing.kind !== kind) {
          existing.kind = kind
          changed = true
        }
        if (typeof raw.reason === 'string' && raw.reason && existing.reason !== raw.reason) {
          existing.reason = raw.reason
          changed = true
        }
        if (
          raw.toolInput !== undefined &&
          (existing.toolInput === undefined ||
            (hasQuestionsInput(raw.toolInput) && !hasQuestionsInput(existing.toolInput)))
        ) {
          existing.toolInput = raw.toolInput
          if (typeof raw.toolName === 'string' && raw.toolName) {
            existing.toolName = raw.toolName
          }
          changed = true
        } else if (typeof raw.toolName === 'string' && raw.toolName && !existing.toolName) {
          existing.toolName = raw.toolName
          changed = true
        }
        if (Array.isArray(raw.options)) {
          const options = raw.options.filter(isInterruptionDecision)
          if (options.length && options.join('|') !== existing.options.join('|')) {
            existing.options = options
            changed = true
          }
        }
        continue
      }
      const options = Array.isArray(raw.options) ? raw.options.filter(isInterruptionDecision) : []
      const target =
        resolveManagedAssistant(bucket) ??
        [...bucket.messages].reverse().find((msg) => msg.role === 'assistant') ??
        ensureAssistantMessage(bucket)
      const toolCallId =
        typeof raw.toolCallId === 'string' && raw.toolCallId ? raw.toolCallId : undefined
      const toolName = typeof raw.toolName === 'string' && raw.toolName ? raw.toolName : undefined
      const resolvedToolInput = resolvePendingToolInput(bucket, toolCallId, toolName, raw.toolInput)
      target.interruptions.push({
        interruptionId,
        kind,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        reason:
          typeof raw.reason === 'string' && raw.reason ? raw.reason : '需要确认后才能继续执行',
        options: options.length > 0 ? options : (['allow', 'deny'] as InterruptionDecision[]),
        ...(resolvedToolInput !== undefined ? { toolInput: resolvedToolInput } : {}),
      })
      changed = true
    }
    // 服务端已无记录的待处理项：同步收起为已处理（不移除卡片，保持既有「已处理」展示语义）
    for (const msg of bucket.messages) {
      for (const intr of msg.interruptions) {
        if (intr.resolved) continue
        const stillPending =
          seenIds.has(intr.interruptionId) ||
          (Boolean(intr.toolCallId) && seenToolIds.has(intr.toolCallId!))
        if (!stillPending) {
          intr.resolved = true
          changed = true
        }
      }
    }
    if (changed && isActiveSession(storyId, sessionId)) setConversation(storyId, sessionId, bucket)
    return changed
  }
  /**
   * 从 `/status` 载荷中恢复该会话的轮次执行状态（仅未跟踪时兜底）与待处理审批 / 提问。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param raw Node `/status` 响应载荷
   */
  function applyPendingInteractionsFromStatus(
    storyId: string,
    sessionId: string,
    raw: SessionNodeStatusPayload | Record<string, unknown>,
  ): void {
    const turn = raw?.turn as
      | {
          turnId?: unknown
          state?: unknown
          phase?: unknown
          toolName?: unknown
          phaseStartedAt?: unknown
          lastEventAt?: unknown
          finishedAt?: unknown
          terminalSource?: unknown
          errorMessage?: unknown
        }
      | undefined
    if (typeof turn?.turnId === 'string' && turn.turnId) {
      const tracked = getTrackedExecution(storyId, sessionId)
      if (!tracked) {
        const state = typeof turn.state === 'string' ? turn.state : undefined
        if (isExecutionStateValue(state)) {
          setSessionExecution(storyId, sessionId, {
            storyId,
            sessionId,
            turnId: turn.turnId,
            state,
            ...(typeof turn.phase === 'string' && turn.phase ? { phase: turn.phase } : {}),
            ...(typeof turn.toolName === 'string' && turn.toolName
              ? { toolName: turn.toolName }
              : {}),
            ...(typeof turn.phaseStartedAt === 'number'
              ? { phaseStartedAt: turn.phaseStartedAt }
              : {}),
            ...(typeof turn.lastEventAt === 'number' ? { lastEventAt: turn.lastEventAt } : {}),
            ...(typeof turn.finishedAt === 'number' ? { finishedAt: turn.finishedAt } : {}),
            ...(typeof turn.terminalSource === 'string' && turn.terminalSource
              ? { terminalSource: turn.terminalSource }
              : {}),
            ...(typeof turn.errorMessage === 'string' && turn.errorMessage
              ? { errorMessage: turn.errorMessage }
              : {}),
          })
        }
      }
    }
    const items = Array.isArray(raw?.pendingInteractions)
      ? (raw.pendingInteractions as ConsolePendingInteraction[])
      : []
    if (Array.isArray(raw?.pendingInteractions)) {
      stageLifecycle.ensureConsoleEventsForRestore()
    }
    handlePendingInteractions(storyId, sessionId, items)
  }

  /**
   * 读取某会话当前仍有效的待处理交互（审批 / 用户提问）与其所属轮次，用于重新进入或切换窗口后恢复。
   * 只读 Node 内存状态（`/status`），不访问上游、不重发任何决策。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param seq 该次打开的序号（过期结果丢弃，避免串话）
   */
  async function restorePendingInteractions(
    storyId: string,
    sessionId: string,
    seq: number,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const raw = (await apiRequest<Record<string, unknown>>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/status`,
        signal ? { signal } : undefined,
      )) as Record<string, unknown>
      // 会话已切换 / 已重新打开：丢弃过期恢复结果，避免串话写入当前对话
      if (seq !== openSequence || signal?.aborted) return
      applyPendingInteractionsFromStatus(storyId, sessionId, raw)
    } catch {
      // 旧服务不支持或读取失败：静默降级，不影响已渲染内容（不猜测待处理项）
    }
  }
  /**
   * 轮次执行键：`storyId \0 sessionId`（与共享键、后端归属键同口径，见 `consoleSessionKey`）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 组合键
   */
  function sessionExecKey(storyId: string, sessionId: string): string {
    return consoleSessionKey(storyId, sessionId)
  }

  /**
   * 拆分本模块使用的会话执行键（`sessionExecKey` / `consoleSessionKey` 的产物）。
   * @param key 组合键
   * @returns 需求 ID 与会话 ID；非法键返回 undefined
   */
  function parseSessionExecKey(key: string): { storyId: string; sessionId: string } | undefined {
    return parseConsoleSessionKey(key)
  }

  /**
   * 取得某会话的对话状态桶；不存在时创建一个独立空桶并写入（保证每个会话各自持有消息、阶段、配置等）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 该会话的对话状态
   */
  function ensureConversation(storyId: string, sessionId: string): AcpConversationState {
    const key = sessionExecKey(storyId, sessionId)
    const existing = conversationsBySession.value[key]
    if (existing) return existing
    const created = createEmptyConversationState()
    conversationsBySession.value = { ...conversationsBySession.value, [key]: created }
    return created
  }

  /**
   * 读取某会话的对话状态桶（不存在返回 undefined，不创建）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 该会话的对话状态或 undefined
   */
  function getConversation(storyId: string, sessionId: string): AcpConversationState | undefined {
    return conversationsBySession.value[sessionExecKey(storyId, sessionId)]
  }

  /**
   * 写入某会话的对话状态（不可变替换以触发响应式更新）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param next 新状态
   */
  function setConversation(storyId: string, sessionId: string, next: AcpConversationState): void {
    conversationsBySession.value = {
      ...conversationsBySession.value,
      [sessionExecKey(storyId, sessionId)]: next,
    }
  }

  /**
   * 写入某会话的用量账本（不可变替换）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param next 用量账本或 null
   */
  function setSessionCost(
    storyId: string,
    sessionId: string,
    next: CodeBuddySessionCost | null,
  ): void {
    costsBySession.value = { ...costsBySession.value, [sessionExecKey(storyId, sessionId)]: next }
  }

  /**
   * 设置某会话的输入草稿（按会话隔离，不清其他会话草稿）。
   * @param sessionId 会话 ID（未选中会话时的草稿键为空串）
   * @param text 草稿文本
   */
  function setDraft(sessionId: string | null, text: string): void {
    const storyId = activeStoryId.value ?? ''
    const key = sessionExecKey(storyId, sessionId ?? '')
    draftBySession.value = { ...draftBySession.value, [key]: text }
  }

  /**
   * 读取某会话的草稿（未设置返回空串）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 草稿文本
   */
  function draftOf(storyId: string, sessionId: string): string {
    return draftBySession.value[sessionExecKey(storyId, sessionId)] ?? ''
  }

  /** 当前会话视图的草稿（双向读写：读取当前桶草稿，写入当前桶草稿） */
  const activeDraft = computed<string>({
    get() {
      const storyId = activeStoryId.value ?? ''
      const sessionId = activeSessionId.value ?? ''
      return draftBySession.value[sessionExecKey(storyId, sessionId)] ?? ''
    },
    set(text: string) {
      setDraft(activeSessionId.value, text)
    },
  })

  /**
   * 判断某会话是否正在生成（含在途发送）：仅该会话自己的视图展示停止按钮。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 是否生成中
   */
  function isSessionStreaming(storyId: string, sessionId: string): boolean {
    const key = sessionExecKey(storyId, sessionId)
    if (streamingSessionKey.value === key || inFlightSendKey.value === key) return true
    const bucket = conversationsBySession.value[key]
    return Boolean(bucket?.messages.some((m) => m.status === 'streaming'))
  }
  /**
   * 判断给定会话是否为当前激活会话。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 是否当前会话
   */
  function isActiveSession(storyId: string, sessionId: string): boolean {
    return activeStoryId.value === storyId && activeSessionId.value === sessionId
  }

  /**
   * 记录当前会话视图是否在底部（用户上翻为 false；回到底部为 true 并清零新内容提示）。
   * 仅对当前激活会话生效，后台会话不回写当前视图滚动状态。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param state 滚动状态
   */
  function setScrollState(storyId: string, sessionId: string, state: { atBottom: boolean }): void {
    if (!isActiveSession(storyId, sessionId)) return
    scrollAtBottom.value = state.atBottom
    if (state.atBottom) unseenUpdateCount.value = 0
  }

  /**
   * 从所有会话桶中清除指定需求下的某个会话状态（删除会话只清对应状态）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  function purgeSessionState(storyId: string, sessionId: string): void {
    const key = sessionExecKey(storyId, sessionId)
    const nextConv = { ...conversationsBySession.value }
    delete nextConv[key]
    conversationsBySession.value = nextConv
    const nextCost = { ...costsBySession.value }
    delete nextCost[key]
    costsBySession.value = nextCost
    const nextDraft = { ...draftBySession.value }
    delete nextDraft[key]
    draftBySession.value = nextDraft
    const nextExec = { ...turnExecutionBySession.value }
    delete nextExec[key]
    turnExecutionBySession.value = nextExec
    openSessionFreshKeys.delete(key)
    syncedSessions.delete(key)
    localCreatedSessions.delete(key)
    managedTurnsBySession.delete(key)
    forgetManagedTurn(key)
    settingSeqBySession.delete(key)
    receivedSettingSeqBySession.delete(key)
    clearSessionSendRecords(key)
    lastTurnActivityBySession.delete(key)
    if (
      pendingDeleteConfirm.value?.storyId === storyId &&
      pendingDeleteConfirm.value?.sessionId === sessionId
    ) {
      pendingDeleteConfirm.value = null
    }
    if (streamingSessionKey.value === key) streamingSessionKey.value = null
  }

  /**
   * 清除指定需求下全部会话状态（清理需求时释放其全部状态）。
   * @param storyId 需求 ID
   */
  function purgeStoryState(storyId: string): void {
    const prefix = consoleStoryKeyPrefix(storyId)
    const sweep = <T>(record: Record<string, T>): Record<string, T> => {
      const next: Record<string, T> = {}
      for (const [key, value] of Object.entries(record)) {
        if (!key.startsWith(prefix)) next[key] = value
      }
      return next
    }
    conversationsBySession.value = sweep(conversationsBySession.value)
    costsBySession.value = sweep(costsBySession.value)
    draftBySession.value = sweep(draftBySession.value)
    turnExecutionBySession.value = sweep(turnExecutionBySession.value)
    for (const key of [...managedTurnsBySession.keys()]) {
      if (key.startsWith(prefix)) managedTurnsBySession.delete(key)
    }
    for (const key of [...lastManagedTurnBySession.keys()]) {
      if (key.startsWith(prefix)) lastManagedTurnBySession.delete(key)
    }
    for (const key of [...openSessionFreshKeys]) {
      if (key.startsWith(prefix)) openSessionFreshKeys.delete(key)
    }
    for (const key of [...syncedSessions]) {
      if (key.startsWith(prefix)) syncedSessions.delete(key)
    }
    for (const key of [...localCreatedSessions.keys()]) {
      if (key.startsWith(prefix)) localCreatedSessions.delete(key)
    }
    sessionsRequestSeqByStory.delete(storyId)
    if (storyId in instanceActiveSessionByStory.value) {
      const nextActive = { ...instanceActiveSessionByStory.value }
      delete nextActive[storyId]
      instanceActiveSessionByStory.value = nextActive
    }
    if (storyId in instanceBusyByStory.value) {
      const nextBusy = { ...instanceBusyByStory.value }
      delete nextBusy[storyId]
      instanceBusyByStory.value = nextBusy
    }
    for (const key of [...settingSeqBySession.keys()]) {
      if (key.startsWith(prefix)) settingSeqBySession.delete(key)
    }
    for (const key of [...receivedSettingSeqBySession.keys()]) {
      if (key.startsWith(prefix)) receivedSettingSeqBySession.delete(key)
    }
    clearStorySendRecords(storyId)
    for (const key of [...lastTurnActivityBySession.keys()]) {
      if (key.startsWith(prefix)) lastTurnActivityBySession.delete(key)
    }
    if (pendingDeleteConfirm.value?.storyId === storyId) pendingDeleteConfirm.value = null
    if (streamingSessionKey.value?.startsWith(prefix)) streamingSessionKey.value = null
    if (inFlightSendKey.value?.startsWith(prefix)) inFlightSendKey.value = null
  }

  /**
   * 读取某会话的已跟踪执行状态。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 执行状态；未跟踪返回 undefined
   */
  function getTrackedExecution(
    storyId: string,
    sessionId: string,
  ): TrackedSessionExecution | undefined {
    return turnExecutionBySession.value[sessionExecKey(storyId, sessionId)]
  }

  /**
   * 写入某会话的最后已知执行状态（不可变替换以触发 Vue 响应式更新）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param next 新状态
   */
  function setSessionExecution(
    storyId: string,
    sessionId: string,
    next: TrackedSessionExecution,
  ): void {
    turnExecutionBySession.value = {
      ...turnExecutionBySession.value,
      [sessionExecKey(storyId, sessionId)]: next,
    }
  }

  /**
   * 处理页面级 SSE 中的执行状态事件（turn.accepted / turn.status / turn.finished）。
   * 只有明确终态才收敛轮次；缺终态的断流由 applyStreamDisconnected 进入结果待确认。
   * @param event 控制台 SSE 事件
   */
  /**
   * 轮次进入明确终态后统一清理本窗口的轮次跟踪、缓冲与未确认发送记录，并兑现延后的恢复。
   * 无论终态是正常落定还是本地中断后的迟到远端终态，都必须经过此清理以防状态泄漏与无限阻塞。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param key 会话执行键
   * @param state 终态类型
   * @param turnId 轮次 ID
   */
  function finalizeTerminalTracking(
    storyId: string,
    sessionId: string,
    key: string,
    state: AcpExecutionState,
    turnId: string | undefined,
  ): void {
    clearTurnLocalTracking(key, turnId)
    if (turnId) clearInflightTurnUpdates(storyId, sessionId, turnId)
    if (
      state === 'completed' ||
      state === 'cancelled' ||
      state === 'refusal' ||
      state === 'error'
    ) {
      // 明确终态（含 error）：清理该会话已受理与未确认发送记录，允许用户手动重试时使用全新 sendId
      const accepted = acceptedManagedSends.get(key)
      if (accepted) pendingManagedSends.delete(managedSendKey(key, accepted.prompt))
      for (const [sendKey, record] of [...pendingManagedSends.entries()]) {
        if (record.sessionKey === key) pendingManagedSends.delete(sendKey)
      }
      acceptedManagedSends.delete(key)
    } else if (state === 'unconfirmed') {
      // 结果待确认：恢复为「未确认发送」，保留原 sendId 供显式重试复用（服务端幂等返回原轮次）
      holdPendingSendAfterUnconfirmed(key)
    }
    if (streamingSessionKey.value === key) streamingSessionKey.value = null
  }

  /**
   * 仅当当前故事的实例忙锁仍指向刚完结的同一会话（与同轮次）时释放忙锁占位，
   * 避免已完结轮次离开只读预览后永久锁死其它预览会话。
   */
  function clearMatchingInstanceBusy(storyId: string, sessionId: string, turnId?: string): void {
    const busy = instanceBusyByStory.value[storyId]
    if (!busy || busy.sessionId !== sessionId) return
    if (busy.turnId && turnId && busy.turnId !== turnId) return
    setInstanceBusy(storyId, null)
  }

  function handleExecutionEvent(event: ConsoleEventPayload): void {
    const storyId = event.storyId
    const sessionId = event.sessionId
    if (!storyId || !sessionId) return
    const key = sessionExecKey(storyId, sessionId)
    const previous = turnExecutionBySession.value[key]
    const execution = event.execution
    // 事件明确携带轮次时以其为准（不沿用旧轮次）：换轮时不得被上一轮本地中断标记拦截
    const nextTurnId = execution?.turnId ?? event.turnId
    const state = isExecutionStateValue(event.status)
      ? event.status
      : isExecutionStateValue(execution?.state)
        ? execution!.state!
        : undefined
    if (!state) {
      // 未知值不猜测：只记录最后事件时间
      if (previous)
        setSessionExecution(storyId, sessionId, { ...previous, lastEventAt: Date.now() })
      return
    }
    const isTerminal = isExecutionTerminal(state) && state !== 'locally_cancelled'
    const isExplicitRemoteTerminal =
      state === 'completed' || state === 'cancelled' || state === 'refusal' || state === 'error'
    // 结果待确认（unconfirmed）允许在收到明确终态（如回放空闲快照校准）时升级一次；其它终态只归并一次
    const canUpgradeUnconfirmed = previous?.state === 'unconfirmed' && isExplicitRemoteTerminal
    // 同一轮次已落定的终态只归并一次：迟到的状态事件不重启动画、不改写终态。
    // 本地已中断后，迟到远端结果只在后端事实层面更新（远端停止/完成），不得把本地中断标记改为普通终态。
    if (
      previous &&
      (previous.turnId === nextTurnId || nextTurnId === undefined) &&
      !canUpgradeUnconfirmed &&
      (previous.state === 'locally_cancelled' || isExecutionTerminal(previous.state))
    ) {
      if (previous.state === 'locally_cancelled' && isRemoteTerminalState(state)) {
        // 远端明确终态（迟到结果）：仅记录远端事实，本地中断标记与动画状态保持不变，并清理轮次跟踪/延后恢复
        const bucket = getConversation(storyId, sessionId)
        if (bucket) bucket.remoteStopReason = state
        if (nextTurnId) managedTurns.delete(nextTurnId)
        finalizeTerminalTracking(storyId, sessionId, key, state, nextTurnId)
      }
      if (isTerminal) {
        clearMatchingInstanceBusy(storyId, sessionId, nextTurnId)
        if (isRemoteTerminalState(state)) schedulePostTurnSessionsRefresh(storyId)
      }
      return
    }
    // 迟到结果不影响下一轮：换轮次时允许新轮次正常进入执行状态。
    const phase = execution?.phase ?? event.phase ?? previous?.phase
    const toolName = execution?.toolName ?? (execution ? undefined : event.toolName) ?? undefined
    const phaseStartedAt =
      execution?.phaseStartedAt ?? event.phaseStartedAt ?? previous?.phaseStartedAt
    const terminalSource =
      typeof (execution as { terminalSource?: unknown } | undefined)?.terminalSource === 'string'
        ? (execution as { terminalSource: string }).terminalSource
        : undefined
    const errorMessage =
      typeof (execution as { errorMessage?: unknown } | undefined)?.errorMessage === 'string' &&
      (execution as { errorMessage: string }).errorMessage
        ? (execution as { errorMessage: string }).errorMessage
        : typeof event.message === 'string' && event.message
          ? event.message
          : undefined
    const next: TrackedSessionExecution = {
      storyId,
      sessionId,
      ...(nextTurnId ? { turnId: nextTurnId } : {}),
      state,
      ...(phase ? { phase } : {}),
      ...(toolName ? { toolName } : {}),
      ...(phaseStartedAt !== undefined ? { phaseStartedAt } : {}),
      ...(terminalSource ? { terminalSource } : {}),
      ...(errorMessage && (state === 'error' || state === 'refusal') ? { errorMessage } : {}),
      lastEventAt: execution?.lastEventAt ?? previous?.lastEventAt ?? Date.now(),
      ...(execution?.finishedAt !== undefined
        ? { finishedAt: execution.finishedAt }
        : isTerminal
          ? { finishedAt: Date.now() }
          : previous?.finishedAt !== undefined &&
              (nextTurnId === undefined || previous.turnId === nextTurnId)
            ? { finishedAt: previous.finishedAt }
            : {}),
    }
    setSessionExecution(storyId, sessionId, next)
    if (isExecutionActive(state)) {
      setInstanceActiveSession(storyId, sessionId)
    } else if (isTerminal) {
      clearMatchingInstanceBusy(storyId, sessionId, nextTurnId)
    }

    // 同步进该会话自己的对话桶（无论是否为当前视图）：切回时直接看到最新执行事实
    const bucket = getConversation(storyId, sessionId)
    if (bucket) {
      // 防御：同一轮次本地已中断后，禁止迟到状态把 executionState 拨回 running/completed 等，避免重启动画。
      // 换轮（新 turnId）时不受旧轮本地中断标记影响，允许新一轮正常进入执行状态。
      const sameTurnAsLocalCancel =
        bucket.executionState === 'locally_cancelled' &&
        (nextTurnId === undefined || nextTurnId === previous?.turnId)
      if (sameTurnAsLocalCancel && state !== 'locally_cancelled') {
        if (isRemoteTerminalState(state)) {
          bucket.remoteStopReason = state
        }
        if (nextTurnId) managedTurns.delete(nextTurnId)
        return
      }
      bucket.executionState = state
      if (phase) bucket.agentPhase = phase
      if (phaseStartedAt !== undefined) bucket.executionPhaseStartedAt = phaseStartedAt
      if (toolName) bucket.executionToolName = toolName
      else if (
        state === 'running' &&
        phase !== 'tool_executing' &&
        phase !== 'waiting_for_permission'
      ) {
        delete bucket.executionToolName
      }
      if (isTerminal) {
        bucket.executionFinishedAt = next.finishedAt
        const managed = nextTurnId ? managedTurns.get(nextTurnId) : undefined
        finalizeBucketStreamingMessages(bucket, state, {
          ...(errorMessage ? { errorMessage } : {}),
          ...(managed?.assistantId ? { managedAssistantId: managed.assistantId } : {}),
        })
        if (nextTurnId) managedTurns.delete(nextTurnId)
        if (streamingSessionKey.value === key) streamingSessionKey.value = null
      }
    }
    if (isTerminal) {
      finalizeTerminalTracking(storyId, sessionId, key, state, nextTurnId)
      if (isRemoteTerminalState(state)) schedulePostTurnSessionsRefresh(storyId)
    }
  }
  /**
   * 处理页面级 SSE 的 `turn.interaction` 事件：Node 保存的待处理交互增量（新增 / 变化 / 空列表）。
   * 与恢复共用同一实现，确保离开期间出现、变化或失效的审批 / 提问同步到对应会话。
   * @param event 控制台 SSE 事件
   */
  function handleTurnInteractionEvent(event: ConsoleEventPayload): void {
    const storyId = event.storyId
    const sessionId = event.sessionId
    if (!storyId || !sessionId) return
    handlePendingInteractions(storyId, sessionId, event.pendingInteractions)
  }

  /**
   * 处理页面级 SSE 的 `interaction.resolved` 事件：其他窗口（或本窗口）提交的审批决策同步到所有观察者并立即收起。
   * 仅作用于归属完全匹配的会话桶；未展示的项不会凭空创建。
   * @param event 控制台 SSE 事件
   */
  function handleInteractionResolvedEvent(event: ConsoleEventPayload): void {
    const storyId = event.storyId
    const sessionId = event.sessionId
    const interactionId = typeof event.interactionId === 'string' ? event.interactionId : ''
    if (!storyId || !sessionId || !interactionId) return
    const bucket = getConversation(storyId, sessionId)
    if (!bucket) return
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
    const decision = isInterruptionDecision(event.decision) ? event.decision : undefined
    const answers = toStringAnswersRecord(event.answers)
    const target = findVisibleInterruption(bucket, interactionId, toolCallId)
    if (!target) return
    target.resolved = true
    if (decision) target.decision = decision
    if (answers) target.answers = answers
    // 等待审批 / 等待回答状态在决策已处理且轮次未落定时回到执行中（与既有 permissionResolved 语义一致）
    if (
      !isExecutionTerminal(bucket.executionState) &&
      (bucket.executionState === 'waiting_permission' || bucket.executionState === 'waiting_answer')
    ) {
      const hasPending = bucket.messages.some((msg) =>
        msg.interruptions.some((item) => !item.resolved),
      )
      if (!hasPending) {
        bucket.executionState = 'running'
        delete bucket.executionToolName
      }
    }
    setConversation(storyId, sessionId, bucket)
  }

  /**
   * 处理页面级 SSE 的 `turn.cancel_requested` 事件（任一窗口点击停止后的共享观察）。
   * - `requested`：取消通知已请求，等待远端确认（不得宣称远端已停止）；
   * - `unconfirmed`：取消失败或远端未确认，显示未确认提示并保留重新核对入口。
   * @param event 控制台 SSE 事件
   */
  function handleCancelRequestedEvent(event: ConsoleEventPayload): void {
    const storyId = event.storyId
    const sessionId = event.sessionId
    const turnId = event.turnId
    const status = event.status
    if (!storyId || !sessionId || !turnId) return
    if (status !== 'requested' && status !== 'unconfirmed') return
    cancelObservationByTurn.value = {
      ...cancelObservationByTurn.value,
      [turnId]: {
        status,
        ...(status === 'unconfirmed' && event.message ? { message: event.message } : {}),
      },
    }
    // 远端未确认（他窗口请求失败 / 上游未确认）：解除本窗口的已请求拦截，允许再次显式重试（仍幂等）
    if (status === 'unconfirmed') requestedCancelTurns.delete(turnId)
    // 仅写入该会话自己的桶：其他窗口的会话只更新观察记录，不串话改写当前展示的会话
    const bucket = getConversation(storyId, sessionId)
    if (bucket) {
      bucket.cancelStatus = status
      if (status === 'unconfirmed' && event.message) bucket.cancelError = event.message
      else if (status === 'requested') delete bucket.cancelError
    }
  }

  /**
   * 处理页面级 SSE 的 `turn.settings` 事件（Node 托管设置成功后的实时同步）。
   * 按事件自带的需求 / 会话归属写入对应会话桶的设置区（不写入其他会话）；
   * 同一会话若已有较新的设置结果（本地请求序号更高或 SSE 序号过期），迟到事件不覆盖。
   * @param event 控制台 SSE 事件
   */
  function handleSettingEvent(event: ConsoleEventPayload): void {
    const storyId = event.storyId
    const sessionId = event.sessionId
    if (!storyId || !sessionId) return
    const sessionKey = sessionExecKey(storyId, sessionId)
    // 设置同步只写入事件自带的会话桶：查看 B 时收到 A 的设置只更新 A，不串入当前视图
    const bucket = ensureConversation(storyId, sessionId)
    // SSE 事件自带的增序（缺省 0）用于同一会话的迟到事件判定：较小值不覆盖较新结果
    const incomingSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : 0
    const lastSeq = receivedSettingSeqBySession.get(sessionKey) ?? 0
    if (incomingSeq > 0 && incomingSeq < lastSeq) return
    if (incomingSeq > 0) receivedSettingSeqBySession.set(sessionKey, incomingSeq)
    if (typeof event.modelId === 'string' && event.modelId) {
      bucket.settings.currentModelId = event.modelId
    }
    if (typeof event.modeId === 'string' && event.modeId) {
      bucket.settings.currentModeId = event.modeId
    }
    if (Array.isArray(event.configOptions)) {
      bucket.settings.configOptions = parseConfigOptions(event.configOptions).options
    }
  }

  /**
   * 兼容：未携带 execution 字段的 `turn.finished` 事件仍按 status 收敛乐观占位消息。
   * @param event 控制台 SSE 事件
   */
  function handleLegacyTurnFinished(event: ConsoleEventPayload): void {
    const { storyId, sessionId, turnId } = event
    if (!storyId || !sessionId || !turnId) return
    if (isExecutionStateValue(event.status)) return
    const managed = managedTurns.get(turnId)
    if (!managed) return
    const bucket = getConversation(storyId, sessionId)
    const target = bucket?.messages.find(
      (msg) => msg.id === managed.assistantId && msg.status === 'streaming',
    )
    if (target) target.status = event.status === 'error' ? 'error' : 'done'
    managedTurns.delete(turnId)
  }

  /**
   * 推断某会话待处理交互所属轮次：优先本窗口最近受理的托管轮次，其次 SSE 跟踪的当前轮次。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 轮次 ID；无活动轮次返回 undefined（退回既有 ACP 路径）
   */
  function resolveInterruptionTurnId(storyId: string, sessionId: string): string | undefined {
    const key = sessionExecKey(storyId, sessionId)
    const lastManaged = lastManagedTurnBySession.get(key)?.turnId
    if (lastManaged) return lastManaged
    const tracked = turnExecutionBySession.value[key]
    if (tracked?.turnId) return tracked.turnId
    return turnIdBySession.get(key)
  }

  /**
   * 记录本窗口最近受理（并已得到 Node 受理回执）的托管轮次，取消 / 审批提交时优先作为目标轮次。
   * 标记为 active；本地中断或终态后不再优先（回退到页面 SSE 跟踪的执行轮次）。
   * @param sessionKey 会话执行键
   * @param turnId 控制台轮次 ID
   * @param state 记录状态（受理即 active；本地中断时为 locally_cancelled）
   */
  function rememberManagedTurn(
    sessionKey: string,
    turnId: string,
    state: 'active' | 'locally_cancelled' = 'active',
  ): void {
    lastManagedTurnBySession.set(sessionKey, { turnId, state })
  }

  /**
   * 记录某会话最近一次属于当前活动轮次的 turnId（审批决策恢复时推断轮次归属）。
   * @param sessionKey 会话执行键
   * @param turnId 轮次 ID
   */
  function rememberTurnId(sessionKey: string, turnId: string): void {
    turnIdBySession.set(sessionKey, turnId)
  }

  /**
   * 删除会话时释放该会话的托管轮次映射与最近托管轮次跟踪（sessionKey 粒度）。
   * @param sessionKey 会话执行键
   */
  function forgetManagedTurn(sessionKey: string): void {
    managedTurnsBySession.delete(sessionKey)
    lastManagedTurnBySession.delete(sessionKey)
  }

  /**
   * 轮次落定终态后清理本窗口对该轮次的本地跟踪：最近托管轮次与取消请求记录随轮次结束失效；
   * 页面 SSE 的取消观察记录保留（供迟到事实展示），仅在会话删除 / 需求清理时移除。
   * @param sessionKey 会话执行键
   * @param turnId 已落定轮次 ID
   */
  function clearTurnLocalTracking(sessionKey: string, turnId?: string): void {
    const last = lastManagedTurnBySession.get(sessionKey)
    if (last && (turnId === undefined || last.turnId === turnId)) {
      lastManagedTurnBySession.delete(sessionKey)
    }
    if (!turnId) return
    requestedCancelTurns.delete(turnId)
    // 轮次明确终态后，该轮次的取消观察（未确认 / 不存在）不再适用
    // 轮次明确终态后，该轮次的取消观察（未确认 / 不存在）不再适用
    if (cancelObservationByTurn.value[turnId]) {
      const next = { ...cancelObservationByTurn.value }
      delete next[turnId]
      cancelObservationByTurn.value = next
    }
  }

  /**
   * 结果待确认时把该会话最近一次托管发送恢复为「未确认」：保留原 sendId 与内容，
   * 用户显式重试同一内容时复用它（服务端按 sendId 幂等返回原轮次，不重复执行）。
   * @param sessionKey 会话执行键
   */
  function holdPendingSendAfterUnconfirmed(sessionKey: string): void {
    const accepted = acceptedManagedSends.get(sessionKey)
    if (!accepted) return
    pendingManagedSends.set(managedSendKey(sessionKey, accepted.prompt), {
      sendId: accepted.sendId,
      sessionKey,
      sessionId: accepted.sessionId,
    })
  }

  /**
   * 清理某会话相关的发送标识记录（会话删除时释放该会话的未确认发送与已受理发送记录）。
   * @param sessionKey 会话执行键（`storyId \0 sessionId`）
   */
  function clearSessionSendRecords(sessionKey: string): void {
    for (const [key, record] of [...pendingManagedSends.entries()]) {
      if (record.sessionKey === sessionKey) pendingManagedSends.delete(key)
    }
    acceptedManagedSends.delete(sessionKey)
  }

  /**
   * 清理某需求下全部发送标识记录（需求清理时释放该需求的未确认发送与已受理发送记录）。
   * @param storyId 需求 ID
   */
  function clearStorySendRecords(storyId: string): void {
    const prefix = consoleStoryKeyPrefix(storyId)
    for (const [key, record] of [...pendingManagedSends.entries()]) {
      if (record.sessionKey.startsWith(prefix)) pendingManagedSends.delete(key)
    }
    for (const key of [...acceptedManagedSends.keys()]) {
      if (key.startsWith(prefix)) acceptedManagedSends.delete(key)
    }
  }

  /**
   * 判断某托管轮次当前是否仍在途（尚未收到终态且未被本地中断）：
   * - 有页面 SSE 跟踪状态：以跟踪状态为准（执行中 / 等待交互为在途，终态或 locally_cancelled 不在途）；
   * - 尚无跟踪状态（已受理未收到首个事件）：视为在途。
   * @param key 会话执行键
   * @param record 最近托管轮次记录
   * @returns 仍在途返回 true
   */
  function resolvePendingInflightRestore(
    storyId: string,
    sessionId: string,
    updateTurnId: string,
  ): { turnId: string; startedAt: number } | undefined {
    const pendingRestore = pendingInflightRestore.get(sessionExecKey(storyId, sessionId))
    return pendingRestore && pendingRestore.turnId === updateTurnId ? pendingRestore : undefined
  }

  /**
   * 读取当前会话用于取消的目标轮次：
   * 优先取当前窗口最后受理的托管轮次；否则回退到页面 SSE 已跟踪的执行状态轮次。
   * @returns 目标轮次 ID；无正在执行的托管轮次时返回 undefined
   */
  function resolveCancelTurnId(): string | undefined {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return undefined
    const key = sessionExecKey(storyId, sessionId)
    const lastManaged = lastManagedTurnBySession.get(key)?.turnId
    if (lastManaged) return lastManaged
    const tracked = turnExecutionBySession.value[key]
    if (tracked && (isExecutionActive(tracked.state) || tracked.state === 'locally_cancelled')) {
      return tracked.turnId
    }
    return undefined
  }

  /** 页面级 SSE 建立时拉取一次已跟踪会话状态快照（只读内存状态，不访问上游）。 */
  async function refreshConsoleSessionStatus(): Promise<void> {
    try {
      const payload = (await apiRequest<{ sessions?: ConsoleSessionsStatusPayload }>(
        '/api/v1/console/session-status',
      )) as { sessions?: ConsoleSessionsStatusPayload }
      const sessions = Array.isArray(payload?.sessions) ? payload.sessions : []
      if (sessions.length) serverSessionStatus.value = sessions
      // 已跟踪会话的待处理交互：重连 / 重新进入后恢复仍有效的审批或提问（空列表不恢复）
      for (const session of sessions) {
        const pending = Array.isArray(session.pendingInteractions)
          ? session.pendingInteractions
          : []
        if (pending.length > 0) {
          handlePendingInteractions(session.storyId, session.sessionId, pending)
        }
      }
    } catch {
      // 旧服务或读取失败：静默降级，不触发执行状态猜测
    }
  }
  /**
   * 把某会话的未落定轮次标记为「结果待确认」（缺明确终态）：保留最后已知阶段与时间，
   * 不置成功、不自动重发。仅对仍处于运行 / 等待态或仍有流式占位的会话生效；可重复调用（幂等）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  function markSessionUnconfirmed(storyId: string, sessionId: string): void {
    const tracked = getTrackedExecution(storyId, sessionId)
    const bucket = getConversation(storyId, sessionId)
    const now = Date.now()
    const next = buildUnconfirmedExecution(storyId, sessionId, tracked, bucket, now)
    if (!next) return
    setSessionExecution(storyId, sessionId, next)
    if (bucket) {
      applyExecutionUnconfirmed(bucket)
      bucket.executionFinishedAt = now
    }
  }

  /**
   * 页面级 SSE 意外断开（缺终态）：仅当前选中、正在执行或等待交互的轮次进入「结果待确认」，
   * 保留最后已知阶段与时间；不置成功、不自动重发。明确终态已落定的轮次不受影响。
   * SSE 断开本身只说明浏览器 ↔ 控制台这条边异常：订阅层在断开时先以「正在恢复连接」+ Node 状态核对
   * （见 `reconcileAfterStreamDisconnect`），只有 Node 也无法确认时才由本函数兜底标为待确认；
   * 也可供外部直接调用。
   */
  function applyStreamDisconnected(): void {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return
    markSessionUnconfirmed(storyId, sessionId)
  }

  /**
   * 用 Node 给出的执行事实收敛某会话的本地执行状态（明确终态 / 结果待确认 / 运行中均可）：
   * 统一走 `handleExecutionEvent`，确保终态只归并一次、本地中断标记不被改写。
   * @param target 需求与会话
   * @param turn Node 返回的轮次执行快照
   */
  function applyNodeTurnExecution(
    target: { storyId: string; sessionId: string },
    turn: SessionNodeStatusPayload['turn'],
  ): void {
    if (!turn || !isExecutionStateValue(turn.state)) return
    const state = turn.state
    handleExecutionEvent({
      type: state === 'unconfirmed' ? 'turn.finished' : 'turn.status',
      storyId: target.storyId,
      sessionId: target.sessionId,
      ...(typeof turn.turnId === 'string' && turn.turnId ? { turnId: turn.turnId } : {}),
      status: state,
      execution: {
        ...(typeof turn.turnId === 'string' && turn.turnId ? { turnId: turn.turnId } : {}),
        state,
        ...(typeof turn.phase === 'string' && turn.phase ? { phase: turn.phase } : {}),
        ...(typeof turn.toolName === 'string' && turn.toolName ? { toolName: turn.toolName } : {}),
        ...(typeof turn.phaseStartedAt === 'number' ? { phaseStartedAt: turn.phaseStartedAt } : {}),
        ...(typeof turn.lastEventAt === 'number' ? { lastEventAt: turn.lastEventAt } : {}),
        ...(typeof turn.finishedAt === 'number' ? { finishedAt: turn.finishedAt } : {}),
        ...(typeof turn.terminalSource === 'string' && turn.terminalSource
          ? { terminalSource: turn.terminalSource }
          : {}),
        ...(typeof turn.errorMessage === 'string' && turn.errorMessage
          ? { errorMessage: turn.errorMessage }
          : {}),
      },
    })
  }

  /**
   * SSE 意外断开后的状态核对：SSE 断开不等于轮次失去终态——Node 可能仍在正常跟踪。
   * 1. 读取 Node 跟踪状态（`/api/v1/console/session-status`，只读内存）：仍被跟踪且未落定的会话以 Node 状态为准，
   *    由重连后的增量 / 快照继续推进，不要仅因 SSE 断开误标「结果待确认」；
   * 2. 已不再被 Node 跟踪、本地仍未落定的会话：查其 `/status`，Node 明确给出终态或结果待确认则以 Node 为准；
   * 3. 仅当 Node 确实无法确认（会话已清理 / 状态不可读）时，才进入「结果待确认」。
   * @returns 核对是否成功完成（Node 状态接口可读）
   */
  async function reconcileAfterStreamDisconnect(): Promise<boolean> {
    let statuses: ConsoleSessionsStatusPayload[] | undefined
    try {
      const payload = (await apiRequest<{ sessions?: ConsoleSessionsStatusPayload[] }>(
        '/api/v1/console/session-status',
      )) as { sessions?: ConsoleSessionsStatusPayload[] }
      statuses = Array.isArray(payload?.sessions) ? payload.sessions : []
    } catch {
      // Node 状态不可读：无法确认，按当前会话兜底进入结果待确认
      applyStreamDisconnected()
      return false
    }
    if (statuses.length) serverSessionStatus.value = statuses
    const trackedKeys = new Set<string>()
    for (const status of statuses) {
      if (!status?.storyId || !status.sessionId || !status.turn?.state) continue
      const target = { storyId: status.storyId, sessionId: status.sessionId }
      trackedKeys.add(sessionExecKey(target.storyId, target.sessionId))
      // 仍被跟踪的会话以 Node 状态为准（不因 SSE 断开误标待确认）
      applyNodeTurnExecution(target, status.turn)
      const pending = Array.isArray(status.pendingInteractions) ? status.pendingInteractions : []
      if (pending.length > 0) handlePendingInteractions(target.storyId, target.sessionId, pending)
    }
    // 本地仍显示未落定、但 Node 已不再跟踪的会话：以 Node 的最终执行事实或有界兜底为准
    const candidates = new Set<string>()
    for (const item of Object.values(turnExecutionBySession.value)) {
      if (!isExecutionActive(item.state)) continue
      const key = sessionExecKey(item.storyId, item.sessionId)
      if (!trackedKeys.has(key)) candidates.add(key)
    }
    for (const key of candidates) {
      const parsed = parseSessionExecKey(key)
      if (!parsed) continue
      const nodeStatus = await fetchSessionNodeStatus(parsed.storyId, parsed.sessionId)
      const nodeTurn = nodeStatus?.turn
      if (nodeStatus?.tracked && nodeTurn) {
        // Node 仍跟踪该会话：以 Node 状态为准
        applyNodeTurnExecution(parsed, nodeTurn)
        continue
      }
      if (nodeTurn && isExecutionStateValue(nodeTurn.state)) {
        // Node 已给出最终执行事实（明确终态或结果待确认）：同步后不再兜底
        applyNodeTurnExecution(parsed, nodeTurn)
        continue
      }
      // Node 已不再跟踪且没有给出终态（无法确认）：才进入结果待确认
      markSessionUnconfirmed(parsed.storyId, parsed.sessionId)
    }
    return true
  }

  /** 每个会话最近一次收到轮次推进事件的时间戳（毫秒），用于静默期兜底对账 */
  const lastTurnActivityBySession = new Map<string, number>()
  const silentReconcileMs = options.silentReconcileMs ?? CONSOLE_SILENT_RECONCILE_MS
  const SYNC_ERROR_MESSAGE = '同步会话最新状态失败，请稍后重试。'
  let silentReconcileTimer: ReturnType<typeof setTimeout> | null = null
  let silentReconcileInFlight = false
  let knownServerGeneration: number | null = null
  let disposed = false
  /** 手动/自动同步当前会话在途承诺（同会话并发同步串行/合并，避免竞态写桶） */
  let activeSyncPromise: Promise<boolean> | null = null
  let activeSyncKey: string | null = null

  /**
   * 评估会话桶的内容丰富度（仅作增量保护参考：用于防止回放落后时覆盖本地实时流式内容）。
   */
  function measureConversationRichness(bucket: AcpConversationState): number {
    let score = 0
    for (const msg of bucket.messages) {
      score += 1 + msg.content.length + msg.thought.length
      score += msg.plan.length * 5 + msg.interruptions.length * 5
      for (const tc of msg.toolCalls) {
        score += 10 + (tc.inputText?.length ?? 0) + (tc.outputText?.length ?? 0)
        if (tc.status === 'completed' || tc.status === 'failed') score += 5
      }
    }
    return score
  }

  /**
   * 重建活跃轮次对话后，把 `managedAssistantId` 重新绑定到本轮尾部常规助手气泡（若有），
   * 避免沿用已失效的旧本地占位 ID 而被 `restoreInflightTurn` 追加第二条空白流式气泡。
   */
  function rebindStreamingAssistantPlaceholder(
    rebuilt: AcpConversationState,
    sessionKey: string,
    turnId?: string,
  ): void {
    let lastUserIdx = -1
    for (let i = rebuilt.messages.length - 1; i >= 0; i -= 1) {
      if (rebuilt.messages[i]!.role === 'user') {
        lastUserIdx = i
        break
      }
    }
    let trailingAssistant: AcpChatMessage | undefined
    for (let i = rebuilt.messages.length - 1; i > lastUserIdx; i -= 1) {
      const candidate = rebuilt.messages[i]!
      if (
        candidate.role === 'assistant' &&
        candidate.kind !== 'compact' &&
        candidate.kind !== 'teammate'
      ) {
        trailingAssistant = candidate
        break
      }
    }
    if (trailingAssistant) {
      trailingAssistant.status = 'streaming'
      rebuilt.managedAssistantId = trailingAssistant.id
      if (turnId) registerManagedTurn(sessionKey, turnId, trailingAssistant.id)
    } else {
      delete rebuilt.managedAssistantId
    }
  }

  /** 清理活跃轮次静默检测定时器 */
  function clearSilentReconcileTimer(): void {
    if (silentReconcileTimer !== null) {
      clearTimeout(silentReconcileTimer)
      silentReconcileTimer = null
    }
  }

  /**
   * 记录某会话收到轮次推进事件的时间；若为当前正在生成中的活跃会话，则重置静默检测定时器。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  function recordTurnActivity(storyId: string, sessionId: string): void {
    const key = sessionExecKey(storyId, sessionId)
    lastTurnActivityBySession.set(key, Date.now())
    if (!disposed && isActiveSession(storyId, sessionId) && isStreaming.value) {
      scheduleSilentReconcileTimer()
    }
  }

  /**
   * 基于服务端 `/status` 与 `/replay` 校准指定会话的消息与执行态（保持输入草稿不丢）：
   * - 若服务端仍跟踪活跃轮次，优先安全更新阶段与待处理交互；仅当本地无消息或手动/代次同步拿到更完整回放时替换并重绑占位，不覆盖本地流式正文、不重复生成占位气泡；
   * - 若服务端已不再跟踪（`tracked === false`）、进程代次变化或轮次已进入终态/待确认，
   *   刷新权威回放并收敛本地执行态与消息状态，防止界面卡死在 `running` / `streaming`。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param preloadedNodeStatus 已查询的 `/status`（避免重复请求）
   * @param syncOptions.generationChanged 是否检测到服务端代次变化
   * @param syncOptions.forceReplay 活跃轮次下是否也拉取 `/replay` 对比补齐（手动同步 / 代次变化为 true）
   * @returns 是否成功同步
   */
  async function reconcileActiveSessionWithServer(
    storyId: string,
    sessionId: string,
    preloadedNodeStatus?: SessionNodeStatusPayload,
    syncOptions: { generationChanged?: boolean; forceReplay?: boolean } = {},
  ): Promise<boolean> {
    if (disposed || !isActiveSession(storyId, sessionId)) return false
    const nodeStatus =
      preloadedNodeStatus !== undefined
        ? preloadedNodeStatus
        : await fetchSessionNodeStatus(storyId, sessionId)
    if (disposed || !isActiveSession(storyId, sessionId)) return false
    if (nodeStatus !== undefined) {
      applyNodeLiveSession(storyId, nodeStatus)
      setInstanceBusy(storyId, nodeStatus.instanceBusy ?? null)
    }

    const key = sessionExecKey(storyId, sessionId)
    const previous = getConversation(storyId, sessionId) ?? createEmptyConversationState()
    const trackedBefore = getTrackedExecution(storyId, sessionId)
    const wasPendingBefore = isPendingTerminalExecution(trackedBefore, previous)
    const serverTurn = nodeStatus?.turn
    const serverState = isExecutionStateValue(serverTurn?.state) ? serverTurn.state : undefined
    const serverStillActive =
      Boolean(nodeStatus?.tracked) && serverState !== undefined && isExecutionActive(serverState)

    // 活跃轮次在非手动/非代次变化且本地已有对话内容时，只同步 Node 运行态与交互，跳过冗余 `/replay`
    if (
      serverStillActive &&
      serverTurn &&
      previous.messages.length > 0 &&
      !syncOptions.forceReplay &&
      !syncOptions.generationChanged
    ) {
      applyNodeSessionStatus(storyId, sessionId, nodeStatus!)
      applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus!)
      lastTurnActivityBySession.set(key, Date.now())
      return true
    }

    let replayEvents: Array<Record<string, unknown>> = []
    let replayCwd: string | undefined
    let replaySnapshot: { busy?: boolean; activeGoal?: unknown } | undefined
    try {
      const replayRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/replay?fresh=1`,
      )
      if (disposed || !isActiveSession(storyId, sessionId)) return false
      const replay = codeBuddySessionReplaySchema.parse(replayRaw)
      replayEvents = replay.events
      replayCwd = replay.cwd
      replaySnapshot = replay.snapshot
    } catch {
      return false
    }
    if (replayCwd && !activeCwd.value) activeCwd.value = replayCwd

    if (serverStillActive && serverTurn) {
      if (replayEvents.length > 0) {
        const rebuilt = buildConversationFromReplay(replayEvents, previous.settings)
        const shouldAdoptReplay =
          previous.messages.length === 0 ||
          rebuilt.messages.length > previous.messages.length ||
          (rebuilt.messages.length === previous.messages.length &&
            measureConversationRichness(rebuilt) > measureConversationRichness(previous))
        if (shouldAdoptReplay) {
          preserveLocalConversationFacts(rebuilt, previous, {
            includeExecutionToolName: true,
            includeExecutionUsage: true,
          })
          const hadNoLocalMessages = previous.messages.length === 0
          const turnId = typeof serverTurn.turnId === 'string' ? serverTurn.turnId : undefined
          rebindStreamingAssistantPlaceholder(rebuilt, key, turnId)
          setConversation(storyId, sessionId, rebuilt)
          if (turnId) {
            if (hadNoLocalMessages) {
              restoreInflightTurn(
                storyId,
                sessionId,
                turnId,
                typeof serverTurn.phaseStartedAt === 'number'
                  ? serverTurn.phaseStartedAt
                  : Date.now(),
                nodeStatus?.prompt,
              )
            } else {
              // /replay 已提供比本地更完整的当前轮状态：清理已被覆盖的旧在途缓冲，避免后续 restore 用旧分片截断正文
              clearInflightTurnUpdates(storyId, sessionId, turnId)
              if (!rebuilt.managedAssistantId) {
                const placeholderId = nextLocalId('local-assistant')
                rebuilt.messages.push(createLocalAssistantPlaceholder(placeholderId, Date.now()))
                rebuilt.managedAssistantId = placeholderId
                registerManagedTurn(key, turnId, placeholderId)
              }
            }
          }
        }
      }
      applyNodeSessionStatus(storyId, sessionId, nodeStatus!)
      applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus!)
      lastTurnActivityBySession.set(key, Date.now())
      return true
    }

    // 服务端不再跟踪、代次变化、或已进入明确终态/待确认：仅当回放不丢失本地已展示的当前轮内容时替换
    // 若本地多出的仅是尚未落入内容的乐观 streaming 占位，允许在终态/untracked 下直接用权威回放收敛
    if (replayEvents.length > 0) {
      const rebuilt = buildConversationFromReplay(replayEvents, previous.settings)
      const previousWithoutEmptyStreaming = previous.messages.filter(
        (m) =>
          !(
            m.role === 'assistant' &&
            m.status === 'streaming' &&
            !m.content.trim() &&
            m.toolCalls.length === 0
          ),
      )
      const safeToReplace =
        previous.messages.length === 0 ||
        rebuilt.messages.length >= previousWithoutEmptyStreaming.length ||
        measureConversationRichness(rebuilt) >= measureConversationRichness(previous)
      if (safeToReplace) {
        if (previous.usage && !rebuilt.usage) rebuilt.usage = previous.usage
        if (previous.executionState === 'locally_cancelled') {
          preserveLocalConversationFacts(rebuilt, previous, { includeExecutionUsage: true })
        } else {
          applyIdleSnapshotCompletion(rebuilt, replaySnapshot)
        }
        setConversation(storyId, sessionId, rebuilt)
      }
    }

    if (serverTurn && serverState !== undefined) {
      applyNodeTurnExecution({ storyId, sessionId }, serverTurn)
      if (nodeStatus) applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
      lastTurnActivityBySession.set(key, Date.now())
      return true
    }

    const currentBucket = getConversation(storyId, sessionId)
    const replayTerminalState =
      currentBucket?.executionState && isExecutionTerminal(currentBucket.executionState)
        ? currentBucket.executionState
        : undefined
    if (replayTerminalState) {
      const finishedAt = currentBucket?.executionFinishedAt ?? Date.now()
      handleExecutionEvent({
        type: 'turn.finished',
        storyId,
        sessionId,
        ...(trackedBefore?.turnId ? { turnId: trackedBefore.turnId } : {}),
        status: replayTerminalState,
        execution: {
          ...(trackedBefore?.turnId ? { turnId: trackedBefore.turnId } : {}),
          state: replayTerminalState,
          finishedAt,
        },
      })
      if (nodeStatus) applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
      lastTurnActivityBySession.set(key, Date.now())
      return true
    }

    if (
      wasPendingBefore &&
      (nodeStatus?.tracked === false || syncOptions.generationChanged || !nodeStatus)
    ) {
      if (trackedBefore && isExecutionActive(trackedBefore.state)) {
        markSessionUnconfirmed(storyId, sessionId)
      } else if (currentBucket) {
        applyExecutionUnconfirmed(currentBucket)
        currentBucket.executionFinishedAt = Date.now()
        setSessionExecution(storyId, sessionId, {
          storyId,
          sessionId,
          ...(trackedBefore?.turnId ? { turnId: trackedBefore.turnId } : {}),
          state: 'unconfirmed',
          finishedAt: Date.now(),
          lastEventAt: trackedBefore?.lastEventAt ?? Date.now(),
        })
      }
      finalizeTerminalTracking(storyId, sessionId, key, 'unconfirmed', trackedBefore?.turnId)
    }
    if (nodeStatus) applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
    lastTurnActivityBySession.set(key, Date.now())
    return true
  }

  /**
   * 在同会话串行锁内执行对账任务，避免手动点击与静默定时对账并发覆盖状态。
   */
  async function runLockedSync(
    storyId: string,
    sessionId: string,
    work: () => Promise<boolean>,
  ): Promise<boolean> {
    const key = sessionExecKey(storyId, sessionId)
    if (activeSyncPromise && activeSyncKey === key) return activeSyncPromise
    const task = work()
    activeSyncKey = key
    activeSyncPromise = task
    try {
      return await task
    } finally {
      if (activeSyncPromise === task) {
        activeSyncPromise = null
        activeSyncKey = null
      }
    }
  }

  /**
   * 静默期低频兜底对账：仅在活跃会话处于生成中且超过阈值未收到推进事件时执行一次只读校验。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  async function runSilentReconcile(storyId: string, sessionId: string): Promise<void> {
    if (
      disposed ||
      silentReconcileInFlight ||
      openingSessionSeq !== null ||
      !isStreaming.value ||
      !isActiveSession(storyId, sessionId)
    ) {
      return
    }
    const openSeqAtStart = openSequence
    const key = sessionExecKey(storyId, sessionId)
    if (activeSyncPromise && activeSyncKey === key) return
    silentReconcileInFlight = true
    try {
      await runLockedSync(storyId, sessionId, async () => {
        const [nodeStatus, capsRaw] = await Promise.all([
          fetchSessionNodeStatus(storyId, sessionId),
          apiRequest<Record<string, unknown>>('/api/v1/console-capabilities').catch(
            () => undefined,
          ),
        ])
        if (
          disposed ||
          openingSessionSeq !== null ||
          openSequence !== openSeqAtStart ||
          !isActiveSession(storyId, sessionId)
        ) {
          return false
        }

        const capsGen = typeof capsRaw?.generation === 'number' ? capsRaw.generation : undefined
        const streamGen = stageLifecycle.getLastStreamGeneration()
        const generationChanged =
          capsGen !== undefined &&
          ((knownServerGeneration !== null && capsGen !== knownServerGeneration) ||
            (streamGen !== null && capsGen !== streamGen))
        if (capsGen !== undefined) knownServerGeneration = capsGen

        const tracked = getTrackedExecution(storyId, sessionId)
        const serverTurn = nodeStatus?.turn
        const serverState = isExecutionStateValue(serverTurn?.state) ? serverTurn.state : undefined
        const needsReconcile =
          generationChanged ||
          nodeStatus?.tracked === false ||
          (serverState !== undefined &&
            (isExecutionTerminal(serverState) || serverState !== tracked?.state))

        if (needsReconcile) {
          return await reconcileActiveSessionWithServer(storyId, sessionId, nodeStatus, {
            generationChanged,
          })
        }
        // 同一活跃 state 下若阶段/工具/待处理交互发生漂移，直接依据已取得的 /status 增量对齐，无需拉 /replay
        if (nodeStatus?.tracked && serverTurn) {
          const drifted =
            tracked === undefined ||
            serverTurn.phase !== tracked.phase ||
            serverTurn.toolName !== tracked.toolName ||
            (nodeStatus.pendingInteractions?.length ?? 0) > 0
          if (drifted) {
            applyNodeSessionStatus(storyId, sessionId, nodeStatus)
            applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
          }
        }
        return true
      })
    } finally {
      silentReconcileInFlight = false
      lastTurnActivityBySession.set(key, Date.now())
      if (
        !disposed &&
        openingSessionSeq === null &&
        isStreaming.value &&
        isActiveSession(storyId, sessionId)
      ) {
        scheduleSilentReconcileTimer()
      }
    }
  }

  /** 为当前处于生成中的活跃会话安排一次静默期兜底校验（幂等、限频） */
  function scheduleSilentReconcileTimer(): void {
    clearSilentReconcileTimer()
    if (disposed || openingSessionSeq !== null || !(silentReconcileMs > 0)) return
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !isStreaming.value) return
    const key = sessionExecKey(storyId, sessionId)
    const lastAt = lastTurnActivityBySession.get(key)
    const elapsed = lastAt !== undefined ? Date.now() - lastAt : 0
    const delay = Math.max(0, silentReconcileMs - elapsed)
    silentReconcileTimer = setTimeout(() => {
      silentReconcileTimer = null
      void runSilentReconcile(storyId, sessionId)
    }, delay)
  }

  /**
   * 供视图层调用的只读同步入口：拉取 `/status` 与 `/replay` 校准当前会话最新状态与消息，
   * 保持输入草稿不丢，并在非主动退订场景确保事件流订阅已建立。
   * @returns 同步是否成功
   */
  async function syncActiveSession(): Promise<boolean> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (disposed || !storyId || !sessionId) return false
    if (actionError.value === SYNC_ERROR_MESSAGE) actionError.value = ''
    return runLockedSync(storyId, sessionId, async () => {
      const ok = await reconcileActiveSessionWithServer(storyId, sessionId, undefined, {
        forceReplay: true,
      })
      if (!disposed) {
        if (!ok && isActiveSession(storyId, sessionId)) {
          actionError.value = SYNC_ERROR_MESSAGE
        }
        stageLifecycle.ensureConsoleEventsForRestore()
        if (isActiveSession(storyId, sessionId) && isStreaming.value) {
          scheduleSilentReconcileTimer()
        }
      }
      return ok
    })
  }
  /**
   * 页面级 SSE 首包快照中按轮次归属的活动轮次更新缓冲（`storyId \0 sessionId \0 turnId` → update 列表）。
   * 刷新 / 重开时订阅先于会话打开建立：此时对话桶尚未由 `/replay` 重建，快照内当前轮次的
   * `session.update` 会随重建被覆盖丢失；先按轮次缓冲，打开会话确认 Node 跟踪该轮次后再回填。
   */
  const inflightTurnUpdates = new Map<string, Record<string, unknown>[]>()
  /** 单个进行中轮次最多缓冲的更新条数（超出淘汰最旧，防止长轮次无界增长） */
  const INFLIGHT_TURN_UPDATES_MAX = 2000
  /**
   * 已确认由 Node 跟踪、但打开时尚无缓冲内容可回填的进行中轮次（会话键 → 轮次 ID 与起始时间）：
   * 订阅晚于打开（如深链并行进入）时，快照随后才到；收到该轮次首条更新时补做恢复。
   */
  const pendingInflightRestore = new Map<string, { turnId: string; startedAt: number }>()

  /** 进行中轮次缓冲键：`storyId \0 sessionId \0 turnId`（按 storyId + sessionId + turnId 归属，不串会话） */
  function inflightTurnKey(storyId: string, sessionId: string, turnId: string): string {
    return consoleScopedKey(storyId, sessionId, turnId)
  }

  /**
   * 缓冲一条属于某进行中轮次的上游更新（供刷新 / 重开后恢复当前轮次）。
   * 仅缓存带轮次归属的 `session.update`；超出上限淘汰最旧一条。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 轮次 ID
   * @param update 归一化后的 session/update 负载
   */
  function bufferInflightTurnUpdate(
    storyId: string,
    sessionId: string,
    turnId: string,
    update: Record<string, unknown>,
  ): void {
    const key = inflightTurnKey(storyId, sessionId, turnId)
    const list = inflightTurnUpdates.get(key) ?? []
    list.push(update)
    if (list.length > INFLIGHT_TURN_UPDATES_MAX) list.shift()
    inflightTurnUpdates.set(key, list)
  }

  /**
   * 清除某轮次的进行中缓冲（轮次落定终态后不再需要）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 轮次 ID
   */
  function clearInflightTurnUpdates(storyId: string, sessionId: string, turnId: string): void {
    inflightTurnUpdates.delete(inflightTurnKey(storyId, sessionId, turnId))
  }

  /**
   * 读取并清空某轮次的进行中缓冲。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 轮次 ID
   * @returns 该轮次缓冲的更新列表（按到达顺序）
   */
  function takeInflightTurnUpdates(
    storyId: string,
    sessionId: string,
    turnId: string,
  ): Record<string, unknown>[] {
    const key = inflightTurnKey(storyId, sessionId, turnId)
    const list = inflightTurnUpdates.get(key) ?? []
    inflightTurnUpdates.delete(key)
    return list
  }

  /**
   * 打开一个 Node 正在跟踪的活动轮次时恢复当前轮次的可见内容（刷新 / 关闭重开 / 他窗口发起的轮次）：
   * `/replay` 只含已落入上游历史的旧轮次，进行中的轮次需要按已知事实重建——
   * 1. 助手占位：建立托管落点（`managedAssistantId`，已存在本轮 streaming 占位时沿用），承接缓冲内的正文 / 思考 / 工具；
   * 2. 本轮用户消息：优先取快照缓冲中该轮次的 `user_message_chunk`；上游停滞尚未回显时，
   *    回退使用 `/status` 从 Node 内存返回的提示词原文恢复本地用户消息，按正文与占位前一条去重；
   * 3. 把缓冲中属于该轮次（storyId + sessionId + turnId）的更新按到达顺序应用到本会话桶。
   * 不重发 `/prompt`、不推断完成：执行事实随后由 Node 状态与新增事件推进。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId Node 跟踪的活动轮次 ID
   * @param startedAt 轮次已知起始时间（缺省取当前时间）
   * @param promptText Node 内存中的本轮提示词原文（上游未回显用户分片时用于恢复用户消息）
   * @returns 是否找到了会话桶并完成恢复
   */
  function restoreInflightTurn(
    storyId: string,
    sessionId: string,
    turnId: string,
    startedAt: number,
    promptText?: string,
  ): boolean {
    const bucket = getConversation(storyId, sessionId)
    if (!bucket) return false
    const updates = takeInflightTurnUpdates(storyId, sessionId, turnId)
    const sessionKey = sessionExecKey(storyId, sessionId)
    pendingInflightRestore.delete(sessionKey)
    // 打开时快照尚未到达（订阅晚于打开）：登记待恢复，收到该轮次首条更新时再补做
    if (updates.length === 0) {
      pendingInflightRestore.set(sessionKey, { turnId, startedAt })
    }
    const now = Date.now()
    // 先恢复本轮用户消息（取缓冲内该轮次的用户分片，按 messageId / 正文去重，不与历史重复）：
    // 必须先于助手占位落入，保证对话顺序为「上一轮历史 → 本轮用户消息 → 本轮助手占位」
    let echoedUser = false
    for (const update of updates) {
      if (update.sessionUpdate === 'user_message_chunk') {
        echoedUser = true
        applySessionUpdate(bucket, update, { source: 'post' })
      }
    }
    // 上游停滞、尚无 user_message_chunk 回显时，用 Node 受理时记住的原文恢复用户消息；
    // 检查助手占位前一条是否已恢复过同正文，避免重复调用恢复时产生两条用户气泡
    if (promptText && !echoedUser) {
      const managed = resolveManagedAssistant(bucket)
      const placeholderIndex = managed
        ? bucket.messages.findIndex((msg) => msg.id === managed.id)
        : -1
      const preceding =
        placeholderIndex > 0
          ? bucket.messages[placeholderIndex - 1]
          : bucket.messages[bucket.messages.length - 1]
      const alreadyRestored =
        preceding?.role === 'user' &&
        preceding.content.trim() === promptText.trim() &&
        (placeholderIndex > 0 ||
          (isLocalUserMessageId(preceding.id) &&
            (!preceding.messageId || isLightSyntheticMessageId(preceding.messageId))))
      if (!alreadyRestored) {
        bucket.messages.push(createLocalUserMessage(promptText, startedAt))
      }
    }
    // 已有属于本轮的 streaming 助手占位（例如本窗口发送后未刷新）时沿用该占位，不重复建立
    const existing = resolveManagedAssistant(bucket)
    if (!existing || existing.status !== 'streaming') {
      const assistantId = nextLocalId('local-assistant')
      bucket.messages.push(createLocalAssistantPlaceholder(assistantId, now))
      bucket.managedAssistantId = assistantId
      bucket.executionState = 'running'
      bucket.executionPhaseStartedAt = startedAt
      delete bucket.executionFinishedAt
      registerManagedTurn(sessionKey, turnId, assistantId)
    }
    // 缓冲内属于该轮次的其余更新按到达顺序应用：正文 / 思考 / 工具落入占位，阶段事件校准执行态
    for (const update of updates) applySessionUpdate(bucket, update, { source: 'post' })
    // 用户消息晚于占位到达（上游先推正文、后回显用户消息）：把本轮用户分片挪到占位之前，保持对话顺序
    reorderInflightUserMessagesInConversation(bucket)
    return true
  }

  /**
   * 同步 `/clear` 会话重置通知中的新 sessionId。
   * SDK 在清空上下文后会创建新 session 并通过 session_info_update 下发
   * `_meta["codebuddy.ai/sessionReset"]=true` 与 `newSessionId`；
   * 前端切换到新 id，保证后续 prompt 发往新会话而非已废弃的旧会话。
   * 仅当带重置通知的会话正是当前展示会话时切换当前视图；后台会话只清理它自己桶的标题。
   * @param update 原始 ACP session/update 负载
   * @param storyId 事件归属需求 ID（缺省为当前需求，兼容轻量调用）
   * @param sessionId 事件归属会话 ID（缺省为当前会话）
   */
  function syncSessionResetId(
    update: Record<string, unknown>,
    storyId: string = activeStoryId.value ?? '',
    sessionId: string = activeSessionId.value ?? '',
  ): void {
    if (update.sessionUpdate !== 'session_info_update') return
    const meta = update._meta as Record<string, unknown> | undefined
    if (meta?.['codebuddy.ai/sessionReset'] !== true) return
    const newId = meta['codebuddy.ai/newSessionId']
    if (typeof newId === 'string' && newId) {
      if (!storyId || !sessionId) return
      // 清空上下文：该会话桶的历史消息不再属于新会话，重置为空态（保留配置以便继续对话）
      const previousSettings = getConversation(storyId, sessionId)?.settings
      const fresh = createEmptyConversationState()
      if (previousSettings) fresh.settings = previousSettings
      fresh.agentPhase = 'idle'
      fresh.lastPhase = { phase: 'idle' }
      setConversation(storyId, newId, fresh)
      conversationsBySession.value = Object.fromEntries(
        Object.entries(conversationsBySession.value).filter(
          ([key]) => key !== sessionExecKey(storyId, sessionId),
        ),
      )
      streamingSessionKey.value = null
      // 仅当重置发生在当前展示会话时切换当前视图；后台会话只更新它自己的状态
      if (storyId === (activeStoryId.value ?? '') && sessionId === (activeSessionId.value ?? '')) {
        activeSessionId.value = newId
      }
    }
  }
  const historyLoading = ref(false)

  /**
   * 会话设置不可用的会话键集合（`storyId \0 sessionId`）：resume 成功但上游未返回任何配置时标记，
   * 供页面给出可见提示，而不是设置区静默空白。成功返回配置或切换会话重新打开时清除。
   */
  const settingsUnavailableKeys = ref<Record<string, boolean>>({})
  /**
   * 标记或清除某会话「设置不可用」状态（不可变替换以触发响应式更新）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param unavailable 是否不可用
   */
  function setSettingsUnavailable(storyId: string, sessionId: string, unavailable: boolean): void {
    const key = sessionExecKey(storyId, sessionId)
    const next = { ...settingsUnavailableKeys.value }
    if (unavailable) next[key] = true
    else delete next[key]
    settingsUnavailableKeys.value = next
  }

  /** 当前会话的设置是否不可用（resume 成功但上游未返回任何配置） */
  const settingsUnavailable = computed(() =>
    Boolean(activeSessionKey.value && settingsUnavailableKeys.value[activeSessionKey.value]),
  )
  /** 删除定时任务专属会话遇 409 需二次确认时保存的待确认详情 */
  const pendingDeleteConfirm = ref<PendingDeleteSessionConfirm | null>(null)
  /** 每个 Story 当前在 Node 连接上激活的唯一会话 ID（区别于界面正在预览的 activeSessionId） */
  const instanceActiveSessionByStory = ref<Record<string, string | null>>({})
  /** 每个 Story 当前由服务端报告的忙锁占用信息（主会话轮次或定时巡检在途） */
  const instanceBusyByStory = ref<Record<string, SessionNodeInstanceBusy | null>>({})
  /** 本窗口已通过 live ACP（new/resume/load/activate/settings）同步过实时配置的会话键 */
  const syncedSessions = new Set<string>()
  const connecting = ref(false)
  /** 新建会话（session/new）进行中：防止未拿到新 sessionId 前发送导致双重建会话竞态 */
  const creatingSession = ref(false)
  let pendingCreateSession: {
    seq: number
    storyId: string
    promise: Promise<string | null>
  } | null = null
  /** 本窗口在途托管发送（受理请求尚未返回）：全局只允许一个主动生成轮次 */
  const sending = ref(false)
  const cancelling = ref(false)
  const actionError = ref('')
  const settingBusy = ref(false)

  /**
   * 已成功加载过会话列表的 Story 集合，仅用于点击选中时的按需加载去重。
   * 与 sessionsLoadingByStory（仅表示请求在途）区分：loading 为 false 不代表已加载过。
   */
  const sessionsLoadedByStory = new Set<string>()
  /** 每个 Story 最近一次会话列表请求序号，防止新建会话期间旧列表请求反超覆盖新列表 */
  const sessionsRequestSeqByStory = new Map<string, number>()
  /** 本窗口新建但上游 `/sessions` 尚未持久化返回前的本地占位会话 */
  const localCreatedSessions = new Map<string, CodeBuddySession>()
  let promptAbortController: AbortController | null = null
  /** 已受理轮次：turnId → 乐观占位消息 id（托管轮次下作为唯一助手落点） */
  const managedTurns = new Map<string, { turnId: string; assistantId: string }>()
  /** 托管轮次的取消请求在途标记（按 turnId）：重复点击 / 公告已请求后不再重复发送 */
  const inFlightCancelTurns = new Set<string>()
  /** 已发出取消请求的轮次（按 turnId）：本窗口不再重复 POST /cancel；多窗口由 Node 幂等保证 */
  const requestedCancelTurns = new Set<string>()
  /** 当前窗口最后受理的托管轮次（按会话执行键）：取消时优先作为目标轮次；随轮次终态清理 */
  const lastManagedTurnBySession = new Map<
    string,
    { turnId: string; state: 'active' | 'locally_cancelled' }
  >()
  /**
   * 未确认的托管发送：同一会话 + 同一内容保留发送标识直到明确受理 / 明确冲突，供响应丢失或重新调用时复用，
   * 避免重试时换新 sendId 导致上游重复执行。
   */
  const pendingManagedSends = new Map<
    string,
    { sendId: string; sessionKey: string; sessionId: string; accepted?: boolean }
  >()
  /**
   * 已受理托管发送记录（按会话执行键）：结果待确认时据此恢复「未确认发送」，供显式重试复用原 sendId；
   * 覆盖写入同一会话的较新受理记录（同一会话同一时刻只有一个主动轮次）。
   */
  const acceptedManagedSends = new Map<
    string,
    { sendId: string; prompt: string; sessionId: string }
  >()
  /** 已受理托管轮次 → 乐观助手占位消息 id，按会话键分组（删除/清理需求会话时一并释放） */
  const managedTurnsBySession = new Map<string, Map<string, string>>()
  /** 本窗口已用 /replay 初始化过的会话键：再次切回时保留桶内实时内容，不用旧历史覆盖 */
  const openSessionFreshKeys = new Set<string>()
  /** 未能确认的取消观察（按 turnId）：供页面展示「远端未确认」与重新核对 / 重试入口 */
  /** 收到带轮次归属的控制台事件时记录该会话最近一次活动轮次 id（审批决策时校验轮次归属） */
  const turnIdBySession = new Map<string, string>()
  const cancelObservationByTurn = ref<
    Record<string, { status: 'requested' | 'unconfirmed'; message?: string }>
  >({})
  /**
   * 当前视图会话的取消观察（响应式，随取消接口返回 / SSE turn.cancel_requested / 重新核对更新）：
   * 供页面在「本地已中断」横幅上展示「重试取消」入口（仅远端未确认时可重试）。
   */
  const activeCancelObservation = computed(() => {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return undefined
    const turnId = resolveCancelTurnId()
    if (!turnId) return undefined
    return cancelObservationByTurn.value[turnId]
  })
  /** 轮次 `storyId:sessionId` → 最后一次已知执行状态（跨会话保留，供会话列表标记） */
  const turnExecutionBySession = ref<Record<string, TrackedSessionExecution>>({})
  /** 服务端已跟踪的会话执行标记（来自 /api/v1/console/session-status，内存状态不唤醒实例） */
  const serverSessionStatus = ref<
    Array<{
      storyId: string
      sessionId: string
      turn?: { state?: string; phase?: string; toolName?: string }
      pendingInteractions?: Array<{ kind?: string }>
    }>
  >([])
  /** 每会话设置修改的请求序号：迟到结果（过期序号）不得覆盖较新设置或写入其他会话 */
  const settingSeqBySession = new Map<string, number>()
  /** 页面级 SSE 设置事件按会话的接收顺序（`seq` 缺省时按到达顺序）：过期设置事件不覆盖较新结果 */
  const receivedSettingSeqBySession = new Map<string, number>()
  let openSequence = 0
  let openingSessionSeq: number | null = null
  /** 当前正在进行的 openSession 请求控制器：切走或离开会话时立即中止旧请求 */
  let openAbortController: AbortController | null = null

  function abortPendingOpen(): void {
    openAbortController?.abort()
    openAbortController = null
  }
  let rpcIdCounter = 1
  /** 轻量回复/提示词本地消息 id 的自增序，保证同一毫秒内多次发送也唯一 */
  let localIdSeq = 0

  /**
   * 生成本地乐观消息 id（`local-user-` / `local-assistant-` / `light-user-`），
   * 时间戳 + 自增序确保同一毫秒内多次发送也不冲突。
   * @param prefix 前缀
   * @returns 唯一本地 id
   */
  function nextLocalId(prefix: 'local-user' | 'local-assistant' | 'light-user'): string {
    localIdSeq += 1
    return `${prefix}-${Date.now()}-${localIdSeq}`
  }

  const activeSessions = computed<CodeBuddySession[]>(() =>
    activeStoryId.value ? (sessionsByStory.value[activeStoryId.value] ?? []) : [],
  )

  const activeSessionMeta = computed<CodeBuddySession | null>(() => {
    if (!activeStoryId.value || !activeSessionId.value) return null
    return activeSessions.value.find((item) => item.id === activeSessionId.value) ?? null
  })

  const activeLiveSession = computed<CodeBuddyLiveSession | undefined>(() =>
    activeStoryId.value ? liveSessionByStory.value[activeStoryId.value] : undefined,
  )

  /**
   * 某会话是否正在生成（在途发送、SSE 执行中/等待交互、或该桶内仍有 streaming 占位消息）。
   * 仅用于展示「停止生成」：其他会话在后台生成时不阻断当前视图发送，但全局仍只允许一个主动生成轮次。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 是否生成中
   */
  function isSessionGenerating(storyId: string, sessionId: string): boolean {
    const key = sessionExecKey(storyId, sessionId)
    if (inFlightSendKey.value === key) return true
    if (streamingSessionKey.value === key) return true
    const tracked = turnExecutionBySession.value[key]
    if (tracked && isExecutionActive(tracked.state)) return true
    const bucket = conversationsBySession.value[key]
    return Boolean(bucket?.messages.some((msg) => msg.status === 'streaming'))
  }

  /**
   * 当前视图所属会话（或未建会话的当前需求草稿态）是否正在生成；决定「停止生成」按钮可见性。
   * 后台会话生成中时，当前查看的其他会话不显示停止按钮，避免误停。
   */
  const isStreaming = computed(() => {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId) return false
    if (!sessionId) return sending.value
    return isSessionGenerating(storyId, sessionId)
  })

  /** 是否有任一会话正在生成（同一页面全局只允许一个主动生成轮次）：为 true 时禁止发送 */
  const hasActiveGeneration = computed(() => {
    if (streamingSessionKey.value || inFlightSendKey.value) return true
    return Object.values(turnExecutionBySession.value).some((tracked) =>
      isExecutionActive(tracked.state),
    )
  })

  /** 当前会话视图因其他会话生成中而不能发送（用于提示/禁用） */
  const sessionSendingBlocked = computed(() => hasActiveGeneration.value && !isStreaming.value)

  /** 当前会话可用的斜杠命令清单（由 ACP `available_commands_update` 下发，含 Skill） */
  const availableCommands = computed(() => conversation.value.availableCommands)

  /** 更新某 Story 当前唯一激活会话 ID（不改变当前浏览器正在预览的 activeSessionId） */
  function setInstanceActiveSession(storyId: string, sessionId: string | null): void {
    if (!storyId) return
    if ((instanceActiveSessionByStory.value[storyId] ?? null) === sessionId) return
    instanceActiveSessionByStory.value = {
      ...instanceActiveSessionByStory.value,
      [storyId]: sessionId,
    }
  }

  /** 更新某 Story 当前实例忙锁占位信息 */
  function setInstanceBusy(storyId: string, busy: SessionNodeInstanceBusy | null): void {
    if (!storyId) return
    instanceBusyByStory.value = {
      ...instanceBusyByStory.value,
      [storyId]: busy,
    }
  }

  /**
   * 把 Node `/status` 或 `/activate` 返回的能力元数据缓存合并到会话桶，
   * 确保未发 `session/resume` 的只读预览会话也能完整渲染设置栏与 `/` 斜杠菜单。
   */
  function applyMetadataSnapshotToBucket(
    bucket: AcpConversationState,
    metadata: AcpSessionMetadataSnapshot | undefined,
    sessionSynced: boolean,
  ): void {
    if (!metadata) return
    if (
      metadata.availableModels.length > 0 &&
      (bucket.settings.availableModels.length === 0 || !sessionSynced)
    ) {
      bucket.settings.availableModels = metadata.availableModels.map((m) => ({ ...m }))
    }
    if (
      metadata.availableModes.length > 0 &&
      (bucket.settings.availableModes.length === 0 || !sessionSynced)
    ) {
      bucket.settings.availableModes = metadata.availableModes.map((m) => ({ ...m }))
    }
    if (
      metadata.configOptions.length > 0 &&
      (bucket.settings.configOptions.length === 0 || !sessionSynced)
    ) {
      bucket.settings.configOptions = metadata.configOptions.map((opt) => ({
        ...opt,
        options: opt.options.map((sub) => ({ ...sub })),
      }))
    }
    if (
      metadata.currentModelId &&
      (!bucket.settings.currentModelId || (metadata.source === 'session' && !sessionSynced))
    ) {
      bucket.settings.currentModelId = metadata.currentModelId
    }
    if (
      metadata.currentModeId &&
      (!bucket.settings.currentModeId || (metadata.source === 'session' && !sessionSynced))
    ) {
      bucket.settings.currentModeId = metadata.currentModeId
    }
    if (
      metadata.availableCommands.length > 0 &&
      (bucket.availableCommands.length === 0 || !sessionSynced)
    ) {
      bucket.availableCommands = metadata.availableCommands.map((cmd) => ({ ...cmd }))
    }
  }

  /** 当前选中的 Story 在 Node 侧持有的唯一激活会话 ID */
  const activeInstanceSessionId = computed<string | null>(() =>
    activeStoryId.value ? (instanceActiveSessionByStory.value[activeStoryId.value] ?? null) : null,
  )

  /** 当前选中的 Story 的忙锁占位信息 */
  const instanceBusy = computed<SessionNodeInstanceBusy | null>(() =>
    activeStoryId.value ? (instanceBusyByStory.value[activeStoryId.value] ?? null) : null,
  )

  /**
   * 当前正在查看的会话是否处于「只读回放预览态」（非该实例当前的唯一激活会话）。
   */
  const isPreviewingSession = computed<boolean>(() => {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return false
    const activeOnInstance = instanceActiveSessionByStory.value[storyId] ?? null
    if (activeOnInstance === sessionId) return false
    if (activeOnInstance !== null) return true
    if (syncedSessions.has(sessionExecKey(storyId, sessionId))) return false
    if (isSessionGenerating(storyId, sessionId)) return false
    return true
  })

  /**
   * 会话列表执行标记：优先使用 SSE 已跟踪的轮次状态；未收到时退回服务端已跟踪会话快照。
   * 活会话 / 写入占用只作辅助信息，不派生执行中或已完成标记。
   */
  const sessionExecutionMarks = computed<
    Record<string, { kind: 'running' | 'permission' | 'answer' | 'unconfirmed'; label: string }>
  >(() => {
    const marks: Record<
      string,
      { kind: 'running' | 'permission' | 'answer' | 'unconfirmed'; label: string }
    > = {}
    for (const status of serverSessionStatus.value) {
      const stateFromInteractions = status.pendingInteractions?.some(
        (item) => item.kind === 'permission',
      )
        ? 'waiting_permission'
        : status.pendingInteractions?.some((item) => item.kind === 'user')
          ? 'waiting_answer'
          : undefined
      const derived = deriveSessionExecutionMark(
        isExecutionStateValue(status.turn?.state) ? status.turn.state : stateFromInteractions,
      )
      if (derived) marks[sessionExecKey(status.storyId, status.sessionId)] = derived
    }
    for (const [key, tracked] of Object.entries(turnExecutionBySession.value)) {
      const derived = deriveSessionExecutionMark(tracked.state)
      if (derived) marks[key] = derived
      else delete marks[key]
    }
    return marks
  })

  /**
   * 当前会话当前的轮次执行展示数据（阶段、工具、起始时间与中文标签）。
   * 未跟踪时返回 active=false，不展示猜测阶段。
   */
  const turnExecution = computed<TurnExecutionView>(() => {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    const tracked =
      storyId && sessionId
        ? turnExecutionBySession.value[sessionExecKey(storyId, sessionId)]
        : undefined
    if (!tracked) {
      return {
        active: false,
        phaseLabel: null,
        tone: null,
      }
    }
    const label = resolveTurnPhaseLabel(tracked.phase, tracked.toolName)
    return {
      active:
        tracked.state === 'running' ||
        tracked.state === 'waiting_permission' ||
        tracked.state === 'waiting_answer',
      state: tracked.state,
      ...(tracked.phase ? { phase: tracked.phase } : {}),
      ...(tracked.toolName ? { toolName: tracked.toolName } : {}),
      ...(tracked.phaseStartedAt !== undefined ? { phaseStartedAt: tracked.phaseStartedAt } : {}),
      ...(tracked.lastEventAt !== undefined ? { lastEventAt: tracked.lastEventAt } : {}),
      ...(tracked.finishedAt !== undefined ? { finishedAt: tracked.finishedAt } : {}),
      ...(tracked.terminalSource ? { terminalSource: tracked.terminalSource } : {}),
      ...(tracked.errorMessage ? { errorMessage: tracked.errorMessage } : {}),
      phaseLabel: label?.label ?? null,
      tone: label?.tone ?? null,
    }
  })

  /**
   * 外部客户端正在占用当前会话写锁时提示用户（仍允许查看或轻量投递 reply）。
   * 仅当服务端明确裁决 `writerOwner === 'external'` 且命中当前会话时启用，杜绝自持连接误走轻量投递。
   */
  const writerOccupiedByExternal = computed(() => {
    const live = activeLiveSession.value
    if (!live || !activeSessionId.value) return false
    return (
      live.writerOccupied &&
      live.writerOwner === 'external' &&
      live.sessionId === activeSessionId.value &&
      !isSessionGenerating(activeStoryId.value ?? '', activeSessionId.value)
    )
  })

  /**
   * 定时巡检正在占用当前实例写锁时禁止主会话发送并提示用户。
   */
  const writerOccupiedByCron = computed(() => {
    const live = activeLiveSession.value
    return Boolean(live?.writerOccupied && live.writerOwner === 'cron')
  })

  function nextRpcId(): number {
    rpcIdCounter += 1
    return rpcIdCounter
  }

  /**
   * 查询某会话在 Node 侧的跟踪状态；旧服务（404）或网络失败时返回 undefined。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param signal 可选中止信号
   * @param options.includeLive 为 true 时附带 `?includeLive=1` 由服务端一并返回当前 liveSession/writerOwner
   * @returns 状态载荷或 undefined
   */
  async function fetchSessionNodeStatus(
    storyId: string,
    sessionId: string,
    signal?: AbortSignal,
    options: { includeLive?: boolean } = {},
  ): Promise<SessionNodeStatusPayload | undefined> {
    try {
      const suffix = options.includeLive ? '?includeLive=1' : ''
      const raw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/status${suffix}`,
        signal ? { signal } : undefined,
      )
      if (typeof raw !== 'object' || raw === null) return undefined
      return raw as SessionNodeStatusPayload
    } catch {
      return undefined
    }
  }

  /**
   * 从 `/status?includeLive=1` 响应合并写入归属快照到 `liveSessionByStory`（存在且格式合法时）。
   */
  function applyNodeLiveSession(
    storyId: string,
    status: SessionNodeStatusPayload | undefined,
  ): void {
    if (!status?.liveSession) return
    const parsedLive = codeBuddyLiveSessionSchema.safeParse(status.liveSession)
    if (parsedLive.success) {
      liveSessionByStory.value = { ...liveSessionByStory.value, [storyId]: parsedLive.data }
    }
  }

  /**
   * 把 Node 返回的活动轮次状态并入当前会话的执行桶，供页面直接复用（不重新发起 resume/load）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param status Node 状态载荷
   */
  function applyNodeSessionStatus(
    storyId: string,
    sessionId: string,
    status: SessionNodeStatusPayload,
  ): void {
    const turn = status.turn
    if (!turn) return
    if (!isExecutionStateValue(turn.state)) return
    const next: TrackedSessionExecution = {
      storyId,
      sessionId,
      ...(typeof turn.turnId === 'string' && turn.turnId ? { turnId: turn.turnId } : {}),
      state: turn.state,
      ...(typeof turn.phase === 'string' && turn.phase ? { phase: turn.phase } : {}),
      ...(typeof turn.toolName === 'string' && turn.toolName ? { toolName: turn.toolName } : {}),
      ...(typeof turn.phaseStartedAt === 'number' ? { phaseStartedAt: turn.phaseStartedAt } : {}),
      ...(typeof turn.lastEventAt === 'number' ? { lastEventAt: turn.lastEventAt } : {}),
      ...(typeof turn.finishedAt === 'number' ? { finishedAt: turn.finishedAt } : {}),
      ...(typeof turn.terminalSource === 'string' && turn.terminalSource
        ? { terminalSource: turn.terminalSource }
        : {}),
      ...(typeof turn.errorMessage === 'string' && turn.errorMessage
        ? { errorMessage: turn.errorMessage }
        : {}),
    }
    setSessionExecution(storyId, sessionId, next)
    if (isExecutionActive(next.state)) {
      setInstanceActiveSession(storyId, sessionId)
    } else if (isExecutionTerminal(next.state) && next.state !== 'locally_cancelled') {
      clearMatchingInstanceBusy(storyId, sessionId, next.turnId)
    }
    if (next.turnId) turnIdBySession.set(sessionExecKey(storyId, sessionId), next.turnId)
    const bucket = getConversation(storyId, sessionId)
    if (!bucket) return
    bucket.executionState = next.state
    if (next.phase) bucket.agentPhase = next.phase
    if (next.phaseStartedAt !== undefined) bucket.executionPhaseStartedAt = next.phaseStartedAt
    if (next.toolName) bucket.executionToolName = next.toolName
    if (next.finishedAt !== undefined) bucket.executionFinishedAt = next.finishedAt
    if (isExecutionTerminal(next.state) && next.state !== 'locally_cancelled') {
      finalizeBucketStreamingMessages(bucket, next.state, {
        ...(next.errorMessage ? { errorMessage: next.errorMessage } : {}),
      })
      if (streamingSessionKey.value === sessionExecKey(storyId, sessionId)) {
        streamingSessionKey.value = null
      }
    }
  }

  /**
   * 底层调用 Node 托管 `POST /api/v1/stories/:storyId/acp`（连接由 Node `AcpConnectionOwner` 自动持有并复用），
   * 并解析 SSE 流中的 JSON-RPC 响应。
   */
  async function callAcpRpc(
    storyId: string,
    method: string,
    params?: Record<string, unknown>,
    options: { signal?: AbortSignal; notification?: boolean; sessionId?: string } = {},
  ): Promise<AcpRpcResult> {
    const token = readConsoleToken()
    const requestId = options.notification ? undefined : nextRpcId()
    const response = await fetch(`/api/v1/stories/${encodeURIComponent(storyId)}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-devtask-token': token } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(requestId !== undefined ? { id: requestId } : {}),
        method,
        ...(params ? { params } : {}),
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    })

    if (!response.ok) {
      let detail = `ACP ${method} failed (HTTP ${response.status}).`
      try {
        const errBody = (await response.json()) as { error?: { message?: string } }
        if (errBody?.error?.message) detail = errBody.error.message
      } catch {
        // 忽略非 JSON 错误体
      }
      throw new AcpRpcCallError(detail)
    }

    if (options.notification || response.status === 204) {
      return {}
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) {
      const payload = (await response.json().catch(() => ({}))) as AcpRpcResult
      // 非 SSE 回执里的 JSON-RPC 错误与流内错误同口径：保留数值错误码抛出
      const rpcError = payload.error
      if (rpcError && (rpcError.message || typeof rpcError.code === 'number')) {
        throw new AcpRpcCallError(rpcError.message || 'ACP RPC failed.', rpcError.code)
      }
      return payload
    }

    let rpcResult: AcpRpcResult = {}
    let sawReplayBoundary = false
    let streamSessionId = options.sessionId ?? ''
    const pendingUpdates: Array<{ update: Record<string, unknown>; isReplayUpdate: boolean }> = []
    // 帧级合并：SSE 一帧内到达的多条 session/update 合并为一次状态写入，减少重渲染
    const frame = createFrameCoalescer()
    const enqueueUpdate = (
      targetSession: string,
      update: Record<string, unknown>,
      isReplayUpdate: boolean,
    ): void => {
      frame.push(() => {
        syncSessionResetId(update, storyId, targetSession)
        // POST /acp 响应流为有序主数据源，标记 source 供前端优先采用其分片序列
        applySessionUpdate(ensureConversation(storyId, targetSession), update, {
          isReplay: isReplayUpdate,
          source: 'post',
        })
      })
    }
    try {
      await consumeAcpSseStream(
        response,
        (msg) => {
          if (
            msg.method === 'session/update' &&
            typeof msg.params === 'object' &&
            msg.params !== null
          ) {
            const p = msg.params as { sessionId?: string; update?: Record<string, unknown> }
            if (p.sessionId && !streamSessionId) streamSessionId = p.sessionId
            if (
              p.update &&
              typeof p.update.sessionUpdate === 'string' &&
              (!p.sessionId || !activeSessionId.value || p.sessionId === activeSessionId.value)
            ) {
              const isReplayUpdate = method === 'session/load' && sawReplayBoundary
              if (method === 'session/load') {
                const meta = p.update._meta as Record<string, unknown> | undefined
                if (meta?.['codebuddy.ai/historyReplay'] === 'start') {
                  sawReplayBoundary = true
                }
              }
              const update = p.update
              const targetSession =
                options.sessionId ?? p.sessionId ?? streamSessionId ?? activeSessionId.value ?? ''
              if (targetSession) {
                enqueueUpdate(targetSession, update, isReplayUpdate)
              } else {
                pendingUpdates.push({ update, isReplayUpdate })
              }
            }
            return
          }
          if (requestId !== undefined && msg.id === requestId) {
            if ('error' in msg && typeof msg.error === 'object' && msg.error !== null) {
              rpcResult = { error: msg.error as AcpRpcResult['error'] }
            } else {
              rpcResult = { result: msg.result }
              const resultObj =
                msg.result && typeof msg.result === 'object'
                  ? (msg.result as { sessionId?: unknown })
                  : undefined
              if (typeof resultObj?.sessionId === 'string' && resultObj.sessionId) {
                streamSessionId = resultObj.sessionId
                if (pendingUpdates.length > 0) {
                  for (const pending of pendingUpdates.splice(0)) {
                    enqueueUpdate(streamSessionId, pending.update, pending.isReplayUpdate)
                  }
                }
              }
            }
          }
        },
        options.signal,
      )
    } finally {
      // 流结束后立即同步执行剩余队列，保证终态消息落地
      frame.flushNow()
    }

    if (rpcResult.error && (rpcResult.error.message || typeof rpcResult.error.code === 'number')) {
      throw new AcpRpcCallError(
        rpcResult.error.message || 'ACP RPC failed.',
        typeof rpcResult.error.code === 'number' ? rpcResult.error.code : undefined,
      )
    }
    return rpcResult
  }

  function updateLocalSessionTitle(storyId: string, sessionId: string, name: string): void {
    if (!sessionId) return
    const key = sessionExecKey(storyId, sessionId)
    const local = localCreatedSessions.get(key)
    if (local) {
      localCreatedSessions.set(key, { ...local, name })
    }
    const list = sessionsByStory.value[storyId]
    if (!list) return
    sessionsByStory.value = {
      ...sessionsByStory.value,
      [storyId]: list.map((item) => (item.id === sessionId ? { ...item, name } : item)),
    }
  }

  /**
   * 把新建会话就地插入到当前 Story 的会话列表（排在置顶会话之后、非置顶会话最前），
   * 避免上游尚未持久化空会话或 `/sessions` 慢响应期间侧栏缺失新会话。
   */
  function registerLocalCreatedSession(storyId: string, sessionId: string, cwd = ''): void {
    if (!storyId || !sessionId) return
    const key = sessionExecKey(storyId, sessionId)
    const now = Date.now()
    const bucketTitle = getConversation(storyId, sessionId)?.sessionTitle
    const existing =
      sessionsByStory.value[storyId]?.find((item) => item.id === sessionId) ??
      localCreatedSessions.get(key)
    const entry: CodeBuddySession = {
      id: sessionId,
      name: bucketTitle || existing?.name || '新会话',
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing?.updatedAt ?? now,
      messageCount: existing?.messageCount ?? 0,
      isCurrent: existing?.isCurrent ?? true,
      pinned: existing?.pinned ?? false,
      storyId,
      ...(cwd ? { cwd } : existing?.cwd ? { cwd: existing.cwd } : {}),
    }
    localCreatedSessions.set(key, entry)
    const current = sessionsByStory.value[storyId]
    if (!current) {
      sessionsByStory.value = { ...sessionsByStory.value, [storyId]: [entry] }
      return
    }
    if (current.some((item) => item.id === sessionId)) return
    sessionsByStory.value = {
      ...sessionsByStory.value,
      [storyId]: mergeLocalCreatedSessions(storyId, current),
    }
  }

  /**
   * 合并服务端返回列表与尚未落入上游列表的新建本地会话，保持置顶与更新时间排序。
   */
  function mergeLocalCreatedSessions(
    storyId: string,
    serverSessions: CodeBuddySession[],
  ): CodeBuddySession[] {
    const serverIds = new Set(serverSessions.map((item) => item.id))
    const prefix = consoleStoryKeyPrefix(storyId)
    const pendingLocals: CodeBuddySession[] = []
    for (const [key, local] of [...localCreatedSessions.entries()]) {
      if (!key.startsWith(prefix)) continue
      if (serverIds.has(local.id)) {
        localCreatedSessions.delete(key)
      } else {
        pendingLocals.push(local)
      }
    }
    if (pendingLocals.length === 0) return serverSessions
    const pinned = serverSessions.filter((item) => item.pinned)
    const unpinned = serverSessions.filter((item) => !item.pinned)
    pendingLocals.sort((a, b) => b.updatedAt - a.updatedAt)
    return [...pinned, ...pendingLocals, ...unpinned]
  }

  function handleSessionTitleUpdate(storyId: string, sessionId: string, title: string): void {
    updateLocalSessionTitle(storyId, sessionId, title)
    const list = sessionsByStory.value[storyId]
    if (!list?.some((item) => item.id === sessionId) && sessionsLoadedByStory.has(storyId)) {
      registerLocalCreatedSession(storyId, sessionId)
      updateLocalSessionTitle(storyId, sessionId, title)
    }
  }

  function bumpLocalSessionActivity(storyId: string, sessionId: string): void {
    const now = Date.now()
    const key = sessionExecKey(storyId, sessionId)
    const local = localCreatedSessions.get(key)
    if (local) {
      localCreatedSessions.set(key, {
        ...local,
        updatedAt: now,
        messageCount: local.messageCount + 2,
      })
    }
    const list = sessionsByStory.value[storyId]
    if (!list) return
    sessionsByStory.value = {
      ...sessionsByStory.value,
      [storyId]: list.map((item) =>
        item.id === sessionId
          ? { ...item, updatedAt: now, messageCount: item.messageCount + 2 }
          : item,
      ),
    }
  }

  /**
   * 静默刷新某个 Story 的 live 会话与外部写锁状态；失败时静默忽略。
   * @param storyId Story 标识
   */
  async function refreshLiveSession(storyId: string): Promise<void> {
    const liveRaw = await apiRequest<unknown>(
      `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/live`,
    ).catch(() => undefined)
    if (!liveRaw) return
    const liveParsed = codeBuddyLiveSessionSchema.safeParse(liveRaw)
    if (liveParsed.success) {
      liveSessionByStory.value = { ...liveSessionByStory.value, [storyId]: liveParsed.data }
    }
  }

  /**
   * 加载某个 Story 的会话列表；live 状态默认拉取，可通过 includeLive 关闭。
   * @param storyId Story 标识
   * @param options.includeLive 是否同时请求 /sessions/live，默认 true 兼容历史调用
   * @param options.quiet 为 true 时不设置 loading/error 提示（后台轮次完结刷新用）
   */
  async function loadStorySessions(
    storyId: string,
    options: { includeLive?: boolean; quiet?: boolean } = {},
  ): Promise<void> {
    const { includeLive = true, quiet = false } = options
    const seq = (sessionsRequestSeqByStory.get(storyId) ?? 0) + 1
    sessionsRequestSeqByStory.set(storyId, seq)
    if (!quiet) {
      sessionsLoadingByStory.value = { ...sessionsLoadingByStory.value, [storyId]: true }
      sessionsErrorByStory.value = { ...sessionsErrorByStory.value, [storyId]: '' }
    }
    try {
      // 会话列表始终加载；live 状态按需请求，失败时静默忽略。
      const listRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions`,
      )
      if (disposed || sessionsRequestSeqByStory.get(storyId) !== seq) return
      const parsed = codeBuddySessionListResponseSchema.parse(listRaw)
      sessionsByStory.value = {
        ...sessionsByStory.value,
        [storyId]: mergeLocalCreatedSessions(storyId, parsed.sessions),
      }
      sessionsLoadedByStory.add(storyId)
      if (includeLive) {
        await refreshLiveSession(storyId)
      }
    } catch (cause) {
      if (!quiet && !disposed) {
        sessionsErrorByStory.value = {
          ...sessionsErrorByStory.value,
          [storyId]: cause instanceof Error ? cause.message : '读取会话列表失败。',
        }
      }
    } finally {
      if (!quiet && !disposed) {
        sessionsLoadingByStory.value = { ...sessionsLoadingByStory.value, [storyId]: false }
      }
    }
  }

  /**
   * 轮次终结后静默刷新会话列表，使新会话标题、消息数与激活徽标自动同步到左侧列表。
   */
  function schedulePostTurnSessionsRefresh(storyId: string): void {
    if (disposed) return
    const hasLocalCreated = [...localCreatedSessions.keys()].some((k) =>
      k.startsWith(consoleStoryKeyPrefix(storyId)),
    )
    if (!sessionsLoadedByStory.has(storyId) && !hasLocalCreated) return
    void loadStorySessions(storyId, { includeLive: false, quiet: true })
  }

  /**
   * 点击选中实例时按需加载会话列表（仅请求 /sessions，不请求 live）。
   * 已加载过或正在加载则跳过，避免重复点击造成重复请求。
   * @param storyId Story 标识
   */
  async function loadStorySessionsOnly(storyId: string): Promise<void> {
    if (sessionsLoadedByStory.has(storyId) || sessionsLoadingByStory.value[storyId]) return
    await loadStorySessions(storyId, { includeLive: false })
  }

  function clearStorySessions(storyId: string): void {
    const next = { ...sessionsByStory.value }
    delete next[storyId]
    sessionsByStory.value = next
    const nextLive = { ...liveSessionByStory.value }
    delete nextLive[storyId]
    liveSessionByStory.value = nextLive
    sessionsLoadedByStory.delete(storyId)
    const storyPrefix = `${storyId}\u0000`
    if (streamingSessionKey.value?.startsWith(storyPrefix)) streamingSessionKey.value = null
    if (inFlightSendKey.value?.startsWith(storyPrefix)) inFlightSendKey.value = null
    // 清理需求：释放该需求下全部会话状态（消息、草稿、用量、执行标记、轮次映射）
    purgeStoryState(storyId)
    if (activeStoryId.value === storyId) {
      resetActiveConversation()
    }
    clearSilentReconcileTimer()
    // 只有当前已无其他运行中需求 / 活动会话时才退订整页 SSE；停用单个实例不得切断其他运行中实例的事件流
    const hasRemainingStories =
      Object.keys(sessionsByStory.value).length > 0 ||
      Object.keys(turnExecutionBySession.value).length > 0 ||
      Object.keys(conversationsBySession.value).length > 0
    if (!hasRemainingStories) {
      stopConsoleEventStream({ reset: true })
    }
  }

  function resetActiveConversation(): void {
    openSequence += 1
    abortPendingOpen()
    pendingCreateSession = null
    creatingSession.value = false
    promptAbortController?.abort()
    promptAbortController = null
    activeSessionId.value = null
    sending.value = false
    inFlightSendKey.value = null
    cancelling.value = false
    actionError.value = ''
    unseenUpdateCount.value = 0
    scrollAtBottom.value = true
    // 切换 / 重置会话：清理本窗口滞留在途的审批提交标记，避免影响后续会话
    submittingInterruptions.clear()
    submittingInterruptionState.value = {}
  }

  /**
   * 聚焦某个 Story（进入「新建对话」草稿态或准备聊天；若指定 cwd 则记住以便 session/new 使用）。
   * 不销毁其它会话的状态桶，只切换当前视图。
   */
  function focusStoryWorkspace(storyId: string, cwd = ''): void {
    if (pendingDeleteConfirm.value?.storyId === storyId) pendingDeleteConfirm.value = null
    openSequence += 1
    abortPendingOpen()
    pendingCreateSession = null
    creatingSession.value = false
    activeStoryId.value = storyId
    activeCwd.value = cwd
    activeSessionId.value = null
    actionError.value = ''
    unseenUpdateCount.value = 0
    scrollAtBottom.value = true
  }

  /**
   * 创建全新的 ACP 会话并直接激活，适合手动点「+ 新建会话」。
   * - 同 Story 在途重复点击合并为同一次 `session/new`；
   * - 受 `openSequence` 与 `AbortController` 保护，中途切走其他会话后迟到结果不会覆盖新视图。
   */
  async function createNewSession(storyId: string, cwd = ''): Promise<string | null> {
    if (sending.value && activeStoryId.value === storyId && !activeSessionId.value) return null
    if (
      pendingCreateSession &&
      pendingCreateSession.storyId === storyId &&
      pendingCreateSession.seq === openSequence
    ) {
      return pendingCreateSession.promise
    }
    const seq = ++openSequence
    abortPendingOpen()
    const createController = new AbortController()
    openAbortController = createController
    const signal = createController.signal
    activeStoryId.value = storyId
    if (cwd) activeCwd.value = cwd
    activeSessionId.value = null
    actionError.value = ''
    creatingSession.value = true

    const task = (async (): Promise<string | null> => {
      try {
        const params: Record<string, unknown> = { mcpServers: [] }
        if (activeCwd.value) params.cwd = activeCwd.value
        const { result } = await callAcpRpc(storyId, 'session/new', params, { signal })
        if (seq !== openSequence || signal.aborted) return null
        const sessionId =
          result && typeof result === 'object' && 'sessionId' in result
            ? String((result as { sessionId: unknown }).sessionId ?? '')
            : ''
        if (!sessionId) throw new AcpRpcCallError('ACP session/new did not return a sessionId.')
        activeSessionId.value = sessionId
        setInstanceActiveSession(storyId, sessionId)
        syncedSessions.add(sessionExecKey(storyId, sessionId))
        const createdBucket = ensureConversation(storyId, sessionId)
        createdBucket.settings = applySessionInitResult(createdBucket.settings, result)
        registerLocalCreatedSession(storyId, sessionId, activeCwd.value)
        void loadStorySessions(storyId, { includeLive: false, quiet: true })
        return sessionId
      } catch (cause) {
        if (seq !== openSequence || signal.aborted) return null
        actionError.value = cause instanceof Error ? cause.message : '新建会话失败。'
        return null
      } finally {
        if (pendingCreateSession?.seq === seq) {
          pendingCreateSession = null
          creatingSession.value = false
        }
        if (openAbortController === createController) openAbortController = null
      }
    })()

    pendingCreateSession = { seq, storyId, promise: task }
    return task
  }

  /**
   * 打开并恢复一个已有会话：
   * 1. 拉取 `/replay` 渲染历史；`/cost` 单独异步回填，不参与 historyLoading，超时也不阻塞消息渲染；
   * 2. 查询 Node 是否正在持续跟踪该会话的活动轮次：已跟踪时直接复用 Node 状态，不重复 resume/load；
   * 3. 同一 ACP 连接上存在在途活动轮次（本窗口或其他窗口 / 其他会话）时，不触发会打断在途 POST 的
   *    `session/resume` / `session/load`，本次只读回放渲染，运行态恢复延后到在途轮次落定之后；
   * 4. 确需恢复运行态时先 `session/resume`，仅数值错误码 `-32601` 回退一次 `session/load`；
   *    其他错误保留已显示历史并提示，不切换路径、不清空当前内容。
   * 切换只改变当前展示的会话桶：不中断原会话在途轮次、不清空任一草稿、不影响其它桶的执行状态。
   */
  /**
   * 判断指定 Story 下是否存在其它会话的在途活动轮次（运行中 / 等待审批 / 等待回答 / 在途发送）。
   * 不同 Story 各自独立进程与连接，互不影响。
   * @param storyId 需求 ID
   * @param excludeSessionId 可选排除的会话 ID（通常为正准备打开的目标会话）
   * @returns 存在其它会话在途轮次返回 true
   */
  function hasActiveStoryTurn(storyId: string, excludeSessionId?: string): boolean {
    if (!storyId) return false
    if (inFlightSendKey.value) {
      const parsed = parseSessionExecKey(inFlightSendKey.value)
      if (
        parsed &&
        parsed.storyId === storyId &&
        (excludeSessionId === undefined || parsed.sessionId !== excludeSessionId)
      ) {
        return true
      }
    }
    if (streamingSessionKey.value) {
      const parsed = parseSessionExecKey(streamingSessionKey.value)
      if (
        parsed &&
        parsed.storyId === storyId &&
        (excludeSessionId === undefined || parsed.sessionId !== excludeSessionId)
      ) {
        return true
      }
    }
    for (const tracked of Object.values(turnExecutionBySession.value)) {
      if (tracked.storyId !== storyId) continue
      if (excludeSessionId !== undefined && tracked.sessionId === excludeSessionId) continue
      if (isExecutionActive(tracked.state)) return true
    }
    for (const status of serverSessionStatus.value) {
      if (status.storyId !== storyId) continue
      if (excludeSessionId !== undefined && status.sessionId === excludeSessionId) continue
      const key = sessionExecKey(status.storyId, status.sessionId)
      // 本地 SSE 已写入该会话执行状态时以 turnExecutionBySession 为准，避免陈旧快照误判
      if (turnExecutionBySession.value[key]) continue
      const state = isExecutionStateValue(status.turn?.state) ? status.turn.state : undefined
      if (isExecutionActive(state)) return true
      if (
        status.pendingInteractions?.some(
          (item) => item.kind === 'permission' || item.kind === 'user',
        )
      ) {
        return true
      }
    }
    return false
  }

  /**
   * 当后端明确返回 `tracked: false` 且无本窗口在途首次发送时，清除本地缓存中遗留的流式/运行中标记，
   * 确保后续基于权威 `/replay` 重建对话视图时不会把已过期的 `running` / `streaming` 状态回写到界面。
   */
  function clearStaleLocalStreamingState(
    storyId: string,
    sessionId: string,
    key: string,
    bucket: AcpConversationState,
  ): boolean {
    const trackedExec = turnExecutionBySession.value[key]
    const hasStaleStreaming =
      streamingSessionKey.value === key ||
      isExecutionActive(trackedExec?.state) ||
      trackedExec?.state === 'unconfirmed' ||
      isExecutionActive(bucket.executionState) ||
      bucket.executionState === 'unconfirmed' ||
      Boolean(bucket.managedAssistantId) ||
      bucket.messages.some((m) => m.status === 'streaming')
    if (!hasStaleStreaming) return false

    if (streamingSessionKey.value === key) streamingSessionKey.value = null
    if (
      trackedExec &&
      (isExecutionActive(trackedExec.state) || trackedExec.state === 'unconfirmed')
    ) {
      const nextExec = { ...turnExecutionBySession.value }
      delete nextExec[key]
      turnExecutionBySession.value = nextExec
    }
    const turnIds = managedTurnsBySession.get(key)
    if (turnIds) {
      for (const turnId of turnIds.keys()) {
        managedTurns.delete(turnId)
        clearInflightTurnUpdates(storyId, sessionId, turnId)
      }
    }
    clearTurnLocalTracking(key)
    forgetManagedTurn(key)
    pendingInflightRestore.delete(key)
    openSessionFreshKeys.delete(key)

    if (isExecutionActive(bucket.executionState) || bucket.executionState === 'unconfirmed') {
      delete bucket.executionState
    }
    delete bucket.agentPhase
    delete bucket.executionToolName
    delete bucket.executionPhaseStartedAt
    delete bucket.executionFinishedAt
    delete bucket.managedAssistantId
    for (const msg of bucket.messages) {
      if (msg.status === 'streaming') {
        if (msg.role === 'assistant' && msg.kind !== 'compact') {
          msg.status = msg.content.trim() ? 'done' : 'error'
        } else {
          msg.status = 'done'
        }
      }
    }
    return true
  }

  async function openSession(storyId: string, sessionId: string, cwd = ''): Promise<void> {
    const seq = ++openSequence
    const key = sessionExecKey(storyId, sessionId)
    // 打开会话期间挂起静默对账计时器并刷新活动时间戳，避免置位 activeSessionId 后在同一微任务/渲染周期以 0ms 并发双发
    openingSessionSeq = seq
    clearSilentReconcileTimer()
    lastTurnActivityBySession.set(key, Date.now())
    abortPendingOpen()
    const openController = new AbortController()
    openAbortController = openController
    const signal = openController.signal
    activeStoryId.value = storyId
    if (cwd) activeCwd.value = cwd
    activeSessionId.value = sessionId
    historyLoading.value = true
    actionError.value = ''
    unseenUpdateCount.value = 0
    scrollAtBottom.value = true
    // 重新打开会话时清除上次的「设置不可用」标记：本次 resume 结果重新判定
    setSettingsUnavailable(storyId, sessionId, false)
    // 目标会话桶：若该会话正在后台生成，保留其运行态与已采集消息，仅以历史校准为空/无消息时不覆盖 streaming 桶
    const existing = getConversation(storyId, sessionId)
    const bucket = existing ?? ensureConversation(storyId, sessionId)

    // 用量属只读增强：单独发起后回填，失败静默；不与 replay 一起进入 historyLoading 的等待
    apiRequest<unknown>(
      `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/cost`,
      { signal },
    )
      .then((costRaw) => {
        if (seq !== openSequence || signal.aborted) return
        const parsedCost = codeBuddySessionCostSchema.safeParse(costRaw)
        if (parsedCost.success) setSessionCost(storyId, sessionId, parsedCost.data)
      })
      .catch(() => undefined)

    try {
      // 先查询 Node 已跟踪状态（只读内存，附带 ?includeLive=1 合并实时占用裁决，不增加额外并发请求）
      const nodeStatus = await fetchSessionNodeStatus(storyId, sessionId, signal, {
        includeLive: true,
      })
      if (seq !== openSequence || signal.aborted) return
      applyNodeLiveSession(storyId, nodeStatus)

      const serverActiveSessionId =
        typeof nodeStatus?.activeSessionId === 'string' && nodeStatus.activeSessionId
          ? nodeStatus.activeSessionId
          : typeof nodeStatus?.connection?.activeSessionId === 'string' &&
              nodeStatus.connection.activeSessionId
            ? nodeStatus.connection.activeSessionId
            : undefined
      if (serverActiveSessionId) {
        setInstanceActiveSession(storyId, serverActiveSessionId)
      } else if (nodeStatus?.connection && !nodeStatus.connection.activeSessionId) {
        setInstanceActiveSession(storyId, null)
      }
      setInstanceBusy(storyId, nodeStatus?.instanceBusy ?? null)

      const trackedBefore = getTrackedExecution(storyId, sessionId)
      const trackedTurn = nodeStatus?.turn
      const trackedState = isExecutionStateValue(trackedTurn?.state) ? trackedTurn.state : undefined
      const hasPendingInteractions = (nodeStatus?.pendingInteractions?.length ?? 0) > 0
      const isStaleUntracked = nodeStatus?.tracked === false && inFlightSendKey.value !== key
      const hadStaleActiveLocal =
        isStaleUntracked &&
        (isPendingTerminalExecution(trackedBefore, bucket) ||
          trackedBefore?.state === 'unconfirmed' ||
          bucket.executionState === 'unconfirmed')
      // 若后端已明确不再跟踪且本窗口无挂起发送，先清掉本地遗留流式/等待/待确认状态，
      // 禁止 preserveLocalConversationFacts 把过期的 running / unconfirmed 状态回写到重建结果上
      const clearedStaleStreaming =
        isStaleUntracked && clearStaleLocalStreamingState(storyId, sessionId, key, bucket)

      const localActiveOrPending =
        isPendingTerminalExecution(trackedBefore, bucket) ||
        isExecutionActive(bucket.executionState) ||
        bucket.executionState === 'unconfirmed' ||
        trackedBefore?.state === 'unconfirmed'
      const serverTerminalWhileLocalActive = Boolean(
        nodeStatus?.tracked &&
        isExecutionTerminal(trackedState) &&
        (localActiveOrPending ||
          (trackedBefore !== undefined && trackedBefore.state !== trackedState)),
      )
      const shouldBypassReplayCache =
        hadStaleActiveLocal ||
        clearedStaleStreaming ||
        serverTerminalWhileLocalActive ||
        trackedState === 'unconfirmed' ||
        trackedTurn?.terminalSource === 'replay_idle_snapshot'

      // 历史先展示：仅首次进入或桶内无内容时应用 /replay，避免二次回放闪烁；
      // 快速切换时迟到的 replay 结果由上方序号守卫丢弃，不覆盖新会话。
      const replayRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/replay${shouldBypassReplayCache ? '?fresh=1' : ''}`,
        { signal },
      )
      if (seq !== openSequence || signal.aborted) return
      const replay = codeBuddySessionReplaySchema.parse(replayRaw)
      // 深链 / 书签直接进入时实例服务列表可能尚未加载（视图层拿不到 cwd）：
      // 上游 session/resume 要求 cwd 必填，从权威回放响应补齐，避免 -32602 Invalid params
      if (!activeCwd.value && replay.cwd) activeCwd.value = replay.cwd
      // 历史只用于首次展示与会话校准：切回已由实时事件采集过的会话时保留其桶内最新内容，
      // 避免用较旧/为空的 /replay 覆盖切回前已采集的后台消息与流式状态（不闪空、不丢进度）
      const hasLiveContent = bucket.messages.length > 0
      const alreadyFresh = openSessionFreshKeys.has(key)
      if (
        !hasLiveContent ||
        (!alreadyFresh && replay.events.length > 0) ||
        ((clearedStaleStreaming || hadStaleActiveLocal || serverTerminalWhileLocalActive) &&
          replay.events.length > 0)
      ) {
        const rebuilt = buildConversationFromReplay(replay.events, bucket.settings)
        preserveLocalConversationFacts(rebuilt, bucket, {
          includeExecutionToolName:
            !hadStaleActiveLocal && !clearedStaleStreaming && hasLiveContent,
          includeExecutionUsage: true,
        })
        if (hadStaleActiveLocal) {
          const completedAt = applyIdleSnapshotCompletion(rebuilt, replay.snapshot)
          if (completedAt !== undefined) {
            setSessionExecution(storyId, sessionId, {
              storyId,
              sessionId,
              state: 'completed',
              finishedAt: completedAt,
            })
          }
        }
        setConversation(storyId, sessionId, rebuilt)
      } else if (clearedStaleStreaming || hadStaleActiveLocal) {
        setConversation(storyId, sessionId, { ...bucket })
      }
      openSessionFreshKeys.add(key)
      const finalBucket = ensureConversation(storyId, sessionId)
      applyMetadataSnapshotToBucket(finalBucket, nodeStatus?.metadata, syncedSessions.has(key))
      const hasCachedMetadata = Boolean(nodeStatus?.metadata)
      historyLoading.value = false

      // 由本控制台持续跟踪的活动 / 待确认 / 待交互轮次直接复用 Node 状态：不重复 session/resume 或 session/load
      const shouldReuseTrackedOnly =
        Boolean(nodeStatus?.tracked) &&
        (isExecutionActive(trackedState) ||
          trackedState === 'unconfirmed' ||
          hasPendingInteractions)
      if (nodeStatus?.tracked) {
        if (seq !== openSequence || signal.aborted) return
        // 进行中的轮次：/replay 只含已落入上游历史的旧轮次，恢复本轮用户消息、助手占位与缓冲内已收内容
        if (
          typeof trackedTurn?.turnId === 'string' &&
          trackedTurn.turnId &&
          isExecutionActive(trackedState)
        ) {
          restoreInflightTurn(
            storyId,
            sessionId,
            trackedTurn.turnId,
            typeof trackedTurn.phaseStartedAt === 'number'
              ? trackedTurn.phaseStartedAt
              : Date.now(),
            nodeStatus.prompt,
          )
        }
        // 执行事实以 Node 已跟踪状态为准（在恢复占位后写入，阶段 / 工具 / 起始时间不被覆盖）
        applyNodeSessionStatus(storyId, sessionId, nodeStatus)
        applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
        if (shouldReuseTrackedOnly) {
          return
        }
      } else if (nodeStatus) {
        // 直接复用前面 fetchSessionNodeStatus 已拿到的 /status 载荷，避免重复请求 /status
        applyPendingInteractionsFromStatus(storyId, sessionId, nodeStatus)
      } else {
        // 未能从 Node 预取到状态（如旧服务/网络瞬断）：回退单独读取 /status 恢复待处理审批 / 提问
        void restorePendingInteractions(storyId, sessionId, seq, signal)
      }
      lastTurnActivityBySession.set(sessionExecKey(storyId, sessionId), Date.now())

      // 切换查看其它主会话默认为只读回放预览（不发 session/resume，且不登记任何轮次结束后的被动接管）；
      // 仅在实例完全空闲、尚无其它激活会话、且本窗口尚未同步且未从 /status 取得缓存元数据时执行一次轻量初始化校准。
      const knownActiveSession =
        serverActiveSessionId ?? instanceActiveSessionByStory.value[storyId] ?? null
      const alreadyActiveOnValidConnection =
        nodeStatus?.activeSessionId === sessionId && nodeStatus?.connection?.connected !== false
      const instanceIdle =
        !hasActiveStoryTurn(storyId, sessionId) &&
        !nodeStatus?.instanceBusy &&
        !writerOccupiedByCron.value
      const shouldInitialIdleSync =
        instanceIdle &&
        !alreadyActiveOnValidConnection &&
        (!knownActiveSession || knownActiveSession === sessionId) &&
        !syncedSessions.has(key) &&
        !hasCachedMetadata
      if (!shouldInitialIdleSync) {
        return
      }

      // 接管 ACP 运行态以支持流式追问与模型/模式切换
      await resumeSessionRuntime(storyId, sessionId, seq, signal)
    } catch (cause) {
      if (seq !== openSequence || signal.aborted) return
      // replay 失败不清空已加载的会话列表与骨架，仅记录错误提示
      actionError.value = cause instanceof Error ? cause.message : '加载会话失败。'
    } finally {
      if (openAbortController === openController) openAbortController = null
      if (seq === openSequence) {
        openingSessionSeq = null
        historyLoading.value = false
        lastTurnActivityBySession.set(key, Date.now())
        if (!disposed && isActiveSession(storyId, sessionId) && isStreaming.value) {
          scheduleSilentReconcileTimer()
        }
      }
    }
  }

  /**
   * 接管某会话的 ACP 运行态（支持流式追问与模型 / 模式切换）：
   * 1. 先 `session/resume`；仅数值错误码 `-32601`（方法不存在）时回退一次 `session/load`；
   * 2. 其他错误保留已显示历史并提示，不切换路径、不清空当前内容；
   * 3. 成功时只把初始化结果合并到目标会话自己的设置，迟到结果不写入其他会话；
   * 4. load 失败时回滚到已回放的快照并提示，不白屏。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param seq 打开会话的序号（过期结果丢弃，避免串话）
   * @param signal 中止信号（切走会话时取消在途 RPC）
   */
  async function resumeSessionRuntime(
    storyId: string,
    sessionId: string,
    seq: number,
    signal?: AbortSignal,
    cwdOverride = '',
  ): Promise<void> {
    if (seq !== openSequence || signal?.aborted) return
    const targetCwd = cwdOverride || activeCwd.value
    const resumeParams: Record<string, unknown> = { sessionId }
    if (targetCwd) resumeParams.cwd = targetCwd
    try {
      const { result } = await callAcpRpc(storyId, 'session/resume', resumeParams, {
        sessionId,
        ...(signal ? { signal } : {}),
      })
      if (seq !== openSequence || signal?.aborted) return
      // 以当前对话桶为准（而非打开时捕获的引用）：/replay 重建会替换桶对象，
      // 写入旧引用会让设置区静默为空（刷新后打开历史会话偶发设置区空白）
      const current = ensureConversation(storyId, sessionId)
      current.settings = applySessionInitResult(current.settings, result)
      setInstanceActiveSession(storyId, sessionId)
      syncedSessions.add(sessionExecKey(storyId, sessionId))
      // resume 成功但未返回任何配置且会话原本也没有配置：标记为不可用，供页面给出可见提示而非静默空白
      setSettingsUnavailable(
        storyId,
        sessionId,
        !hasAnySessionConfig(result) && !hasAnySessionConfigSettings(current.settings),
      )
    } catch (resumeError) {
      // 仅数值错误码 -32601（方法不支持）时回退一次 session/load；其他错误保留历史并提示
      if (seq !== openSequence || signal?.aborted) return
      if (!isMethodNotFoundError(resumeError)) {
        if (seq === openSequence) {
          actionError.value =
            resumeError instanceof Error ? resumeError.message : '恢复会话运行态失败。'
        }
        return
      }
      // 若远端仅支持 session/load，则用 load 接管并覆盖回放结果；load 失败时回滚到已回放的快照
      const replaySnapshot = getConversation(storyId, sessionId) ?? createEmptyConversationState()
      const loadParams: Record<string, unknown> = { sessionId, mcpServers: [] }
      if (targetCwd) loadParams.cwd = targetCwd
      // 保留已显示历史：先以现有快照为底，只清理临时 streaming 占位状态，不用空态覆盖
      const fresh = createEmptyConversationState()
      fresh.messages = replaySnapshot.messages.map((msg) =>
        msg.role === 'assistant' && msg.status === 'streaming' ? { ...msg, status: 'done' } : msg,
      )
      fresh.settings = replaySnapshot.settings
      fresh.availableCommands = replaySnapshot.availableCommands
      fresh.sessionTitle = replaySnapshot.sessionTitle
      fresh.executionState = replaySnapshot.executionState
      fresh.executionPhaseStartedAt = replaySnapshot.executionPhaseStartedAt
      fresh.executionToolName = replaySnapshot.executionToolName
      fresh.usage = replaySnapshot.usage
      fresh.managedAssistantId = replaySnapshot.managedAssistantId
      setConversation(storyId, sessionId, fresh)
      try {
        const { result } = await callAcpRpc(storyId, 'session/load', loadParams, {
          sessionId,
          ...(signal ? { signal } : {}),
        })
        if (seq !== openSequence || signal?.aborted) return
        const loaded = ensureConversation(storyId, sessionId)
        loaded.settings = applySessionInitResult(loaded.settings, result)
        setInstanceActiveSession(storyId, sessionId)
        syncedSessions.add(sessionExecKey(storyId, sessionId))
        // 历史回放区间内事件不作为实时部分展示：已由 /replay 展示的历史保留且不重复
        for (const msg of loaded.messages) {
          if (msg.role === 'assistant' && msg.status === 'streaming') msg.status = 'done'
        }
      } catch (loadError) {
        if (seq !== openSequence || signal?.aborted) return
        setConversation(storyId, sessionId, replaySnapshot)
        actionError.value = loadError instanceof Error ? loadError.message : '加载会话失败。'
      }
    }
  }

  /**
   * 刷新指定会话的成本账本（只读；不影响草稿与其它会话）。
   */
  async function refreshSessionCost(storyId: string, sessionId: string): Promise<void> {
    try {
      const raw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/cost`,
      )
      const parsed = codeBuddySessionCostSchema.safeParse(raw)
      if (parsed.success) {
        setSessionCost(storyId, sessionId, parsed.data)
      }
    } catch {
      // 成本账本属只读增强，失败静默忽略
    }
  }

  /**
   * 生成本地用户消息（乐观回显：通知流提前回显同正文时调用方不重复推送）。
   * @param text 消息正文
   * @param now 创建时间
   * @returns 本地用户消息
   */
  function createLocalUserMessage(text: string, now: number): AcpChatMessage {
    return {
      id: nextLocalId('local-user'),
      role: 'user',
      content: text,
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'done',
      createdAt: now,
    }
  }

  /**
   * 生成本地助手流式占位消息（终态由页面级 SSE 事件或旧代理整轮结果收尾）。
   * @param id 乐观占位消息 id
   * @param now 创建时间
   * @returns 本地助手占位消息
   */
  function createLocalAssistantPlaceholder(id: string, now: number): AcpChatMessage {
    return {
      id,
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      interruptions: [],
      status: 'streaming',
      createdAt: now,
    }
  }

  /**
   * 新一轮开始前的本地乐观状态复位：阶段回到准备中、清理上一轮的本地中断与取消观察标记，
   * 避免旧标记误拦截新一轮（服务端 turn.accepted / turn.status 会覆盖阶段）。
   * @param bucket 目标会话对话桶
   * @param assistantId 本轮乐观助手占位消息 id
   * @param startedAt 本轮起始时间
   */
  function prepareLocalTurnStart(
    bucket: AcpConversationState,
    assistantId: string,
    startedAt: number,
  ): void {
    bucket.agentPhase = 'preparing'
    bucket.lastPhase = { phase: 'preparing', startedAt }
    bucket.executionState = 'running'
    bucket.executionPhaseStartedAt = startedAt
    bucket.managedAssistantId = assistantId
    delete bucket.executionFinishedAt
    delete bucket.cancelStatus
    delete bucket.cancelError
    delete bucket.locallyCancelledAt
    delete bucket.remoteStopReason
    delete bucket.remotePhase
  }

  /**
   * 进入托管轮次的本地流式态：登记流式会话键与「准备中」执行状态，并确保页面级 SSE 已建立。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param sessionKey 会话执行键
   * @param startedAt 本轮起始时间
   */
  function enterManagedTurnStreaming(
    storyId: string,
    sessionId: string,
    sessionKey: string,
    startedAt: number,
  ): void {
    streamingSessionKey.value = sessionKey
    lastTurnActivityBySession.set(sessionKey, startedAt)
    setSessionExecution(storyId, sessionId, {
      storyId,
      sessionId,
      state: 'running',
      phase: 'preparing',
      phaseStartedAt: startedAt,
      lastEventAt: startedAt,
    })
    startConsoleEventStream()
  }
  /**
   * 提交一次托管发送（POST `/sessions/:id/prompt`）并登记受理结果（两个托管分支共用）：
   * - 同一会话 + 同一内容存在未确认的发送时复用原 sendId（服务端按 sendId 幂等返回原轮次，不重复执行）；
   * - 新发送首次即生成并登记 sendId；受理成功后保留为「已受理发送」，供结果待确认后的显式重试复用原轮次；
   * - 明确冲突（409：同 sendId 不同内容 / 会话已有未落定活动轮次）后清理该未确认发送：下次调用视为新发送重新申请标识；
   * - 受理成功登记轮次（取消 / 审批目标）；受理前的本地流式状态已由调用方设置。
   * @param request.storyId 需求 ID
   * @param request.sessionId 会话 ID
   * @param request.sessionKey 会话执行键
   * @param request.text 消息内容
   * @param request.assistantId 本轮乐观助手占位消息 id
   * @param request.bucket 目标会话对话桶
   */
  async function acceptManagedPrompt(request: {
    storyId: string
    sessionId: string
    sessionKey: string
    text: string
    assistantId: string
    bucket: AcpConversationState
  }): Promise<void> {
    const { storyId, sessionId, sessionKey, text, assistantId, bucket } = request
    const prompt = JSON.stringify([{ type: 'text', text }])
    const sendKey = managedSendKey(sessionKey, prompt)
    const existing = pendingManagedSends.get(sendKey)
    const sendId = existing?.sendId ?? `${Date.now()}-${nextLocalId('local-user')}`
    if (!existing) {
      pendingManagedSends.set(sendKey, { sendId, sessionKey, sessionId })
    }
    const token = readConsoleToken()
    const acceptResponse = await fetch(
      `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-devtask-token': token } : {}),
        },
        body: JSON.stringify({ sendId, prompt: [{ type: 'text', text }] }),
      },
    )
    if (!acceptResponse.ok) {
      if (acceptResponse.status === 409) {
        // 明确冲突（同 sendId 不同内容 / 会话已有未落定活动轮次）：清理未确认发送，下次视为新发送
        pendingManagedSends.delete(sendKey)
        throw new AcpRpcCallError(await describePromptConflict(acceptResponse))
      }
      throw new AcpRpcCallError(`托管发送失败（HTTP ${acceptResponse.status}）`)
    }
    const acceptance = (await acceptResponse.json()) as { turnId?: string }
    // 已受理：未确认发送转为已受理记录（保留 sendId，结果待确认后显式重试仍复用原轮次）
    if (pendingManagedSends.get(sendKey)?.sendId === sendId) {
      pendingManagedSends.delete(sendKey)
    }
    acceptedManagedSends.set(sessionKey, { sendId, prompt, sessionId })
    setInstanceActiveSession(storyId, sessionId)
    bucket.managedAssistantId = assistantId
    if (acceptance.turnId) {
      registerManagedTurn(sessionKey, acceptance.turnId, assistantId)
      rememberManagedTurn(sessionKey, acceptance.turnId)
    }
  }

  /**
   * 发送对话消息：若尚未选中会话，自动创建新会话后立即触发 `session/prompt` 实时流式执行。
   */
  async function sendPrompt(rawText: string, cwd = ''): Promise<boolean> {
    const text = rawText.trim()
    const storyId = activeStoryId.value
    // 同一页面全局只允许一个主动生成轮次：任一会话生成中/在途发送时拒绝并发发送
    if (!storyId || !text || sending.value || hasActiveGeneration.value) return false
    if (writerOccupiedByCron.value) {
      actionError.value = '定时巡检正在占用当前实例执行任务，主会话暂不可发送，请稍候再试。'
      return false
    }
    if (cwd) activeCwd.value = cwd

    actionError.value = ''
    const pendingSession = activeSessionId.value ?? ''
    const pendingSendKey = sessionExecKey(storyId, pendingSession)
    inFlightSendKey.value = pendingSendKey
    sending.value = true
    cancelling.value = false
    const controller = new AbortController()
    promptAbortController = controller

    let targetSessionId = activeSessionId.value
    let optimisticCreated = false
    // 本轮乐观插入的助手占位消息 id：compact 等内部消息会插到数组末尾，
    // 收尾时必须按 id 精确定位，不能只取 messages 最后一条。
    let optimisticAssistantId = ''

    /**
     * 收尾本轮遗留的 streaming 助手消息。
     * - 优先按乐观占位消息 id 精确定位：compact 等内部消息会插到数组末尾，
     *   仅取最后一条会漏掉真正的占位消息，导致「准备中/生成中」卡住。
     * - 再兜底收尾最后一条 streaming 消息，兼容服务端直接流式生成内容、
     *   前端用 ensureAssistantMessage 创建消息的场景。
     */
    const finalizeStreamingAssistant = (
      status: 'done' | 'cancelled' | 'error',
      errorMessage?: string,
    ): void => {
      const messages = conversation.value.messages
      const targetIds = new Set<string>()
      const optimistic = optimisticAssistantId
        ? messages.find((m) => m.id === optimisticAssistantId && m.status === 'streaming')
        : undefined
      if (optimistic) targetIds.add(optimistic.id)
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && last.status === 'streaming') targetIds.add(last.id)
      for (const msg of messages) {
        if (targetIds.has(msg.id)) {
          msg.status = status
          if (status === 'error' && errorMessage) msg.errorMessage = errorMessage
        }
      }
    }

    try {
      // 若同 Story 已有正在进行的 `createNewSession`，复用其生成的 sessionId，避免重复发起 `session/new` 引发竞态跳转
      if (!targetSessionId && pendingCreateSession && pendingCreateSession.storyId === storyId) {
        const created = await pendingCreateSession.promise
        if (controller.signal.aborted || activeStoryId.value !== storyId) return false
        targetSessionId = created ?? activeSessionId.value
        if (!targetSessionId) return false
      }
      // 首次新会话先通过 Node 托管的 `session/new` 创建会话并应用初始化配置，再统一走托管 `/prompt`。
      if (!targetSessionId) {
        const params: Record<string, unknown> = { mcpServers: [] }
        if (activeCwd.value) params.cwd = activeCwd.value
        const { result } = await callAcpRpc(storyId, 'session/new', params, {
          signal: controller.signal,
        })
        const createdId =
          result && typeof result === 'object' && 'sessionId' in result
            ? String((result as { sessionId: unknown }).sessionId ?? '')
            : ''
        if (!createdId) throw new AcpRpcCallError('ACP session/new did not return a sessionId.')
        targetSessionId = createdId
        activeSessionId.value = createdId
        setInstanceActiveSession(storyId, createdId)
        syncedSessions.add(sessionExecKey(storyId, createdId))
        const createdBucket = ensureConversation(storyId, createdId)
        createdBucket.settings = applySessionInitResult(createdBucket.settings, result)
        registerLocalCreatedSession(storyId, createdId, activeCwd.value)
        void loadStorySessions(storyId, { includeLive: false, quiet: true })
      }
      const session = targetSessionId
      const sessionKey = sessionExecKey(storyId, session)
      const bucket = ensureConversation(storyId, session)
      const now = Date.now()
      const messages = bucket.messages
      // 仅检查当前仍处于在途/活动态尾部（上一条非流式助手消息之后）中尚未绑定真实标识的本地乐观气泡；
      // 已落定失败或取消（error / locally_cancelled 等终态）的上一轮遗留 local-user-* 不得抑制本次重发。
      const tailMessages = messages.slice(findLastNonStreamingAssistantIndex(messages) + 1)
      const hasInFlightTail =
        !isExecutionTerminal(bucket.executionState) &&
        (isExecutionActive(bucket.executionState) ||
          tailMessages.some((msg) => msg.role === 'assistant' && msg.status === 'streaming'))
      if (
        !hasInFlightTail ||
        !tailMessages.some(
          (msg) =>
            msg.role === 'user' &&
            msg.content.trim() === text &&
            isLocalUserMessageId(msg.id) &&
            (!msg.messageId || isLightSyntheticMessageId(msg.messageId)),
        )
      ) {
        messages.push(createLocalUserMessage(text, now))
      }
      const existingPlaceholder = messages.find(
        (msg) => msg.role === 'assistant' && msg.status === 'streaming' && !msg.kind,
      )
      optimisticAssistantId = existingPlaceholder
        ? existingPlaceholder.id
        : nextLocalId('local-assistant')
      if (!existingPlaceholder) {
        messages.push(createLocalAssistantPlaceholder(optimisticAssistantId, now))
      }
      optimisticCreated = true
      const startedAt = Date.now()
      prepareLocalTurnStart(bucket, optimisticAssistantId, startedAt)
      enterManagedTurnStreaming(storyId, session, sessionKey, startedAt)
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0))
      await acceptManagedPrompt({
        storyId,
        sessionId: session,
        sessionKey,
        text,
        assistantId: optimisticAssistantId,
        bucket,
      })
      bumpLocalSessionActivity(storyId, session)
      return true
    } catch (cause) {
      const failBucket = targetSessionId ? getConversation(storyId, targetSessionId) : undefined
      if (controller.signal.aborted) {
        if (failBucket) finalizeStreamingAssistant('cancelled')
        return false
      }
      const message = cause instanceof Error ? cause.message : '发送消息失败。'
      actionError.value = message
      if (failBucket && (optimisticCreated || failBucket.managedAssistantId)) {
        // 受理失败/发送异常：轮次没有进入执行，乐观占位消息标为异常，不伪造结果待确认
        finalizeStreamingAssistant('error', message)
        if (failBucket.managedAssistantId) {
          failBucket.executionState = 'error'
          failBucket.executionFinishedAt = Date.now()
          delete failBucket.managedAssistantId
          const key = sessionExecKey(storyId, targetSessionId ?? '')
          const tracked = turnExecutionBySession.value[key]
          if (tracked && !isExecutionTerminal(tracked.state)) {
            setSessionExecution(storyId, targetSessionId!, {
              ...tracked,
              state: 'error',
              finishedAt: Date.now(),
            })
          } else if (!tracked) {
            // 尚无 SSE 跟踪事件时也写入本地 error 事实，避免该会话被误判为仍在途而阻断其他会话恢复
            setSessionExecution(storyId, targetSessionId!, {
              storyId,
              sessionId: targetSessionId!,
              state: 'error',
              finishedAt: Date.now(),
              lastEventAt: Date.now(),
            })
          }
          if (streamingSessionKey.value === key) streamingSessionKey.value = null
        }
      }
      return false
    } finally {
      if (promptAbortController === controller) promptAbortController = null
      sending.value = false
      if (inFlightSendKey.value === pendingSendKey) inFlightSendKey.value = null
      cancelling.value = false
    }
  }

  /**
   * 把取消观察结果写回本窗口（按轮次与目标会话桶）：不改写本地中断标记，只更新「等待远端确认 / 远端未确认」观察。
   * 未确认时解除本窗口的已请求拦截，允许用同一 turnId 显式重试（仍幂等）。
   * @param turnId 目标轮次
   * @param status 观察状态（requested 已请求 / unconfirmed 远端未确认）
   * @param message 未确认原因（仅 unconfirmed）
   * @param target 取消目标会话
   */
  function applyCancelOutcomeToLocal(
    turnId: string,
    status: 'requested' | 'unconfirmed',
    message: string | undefined,
    target: { storyId: string; sessionId: string },
  ): void {
    cancelObservationByTurn.value = {
      ...cancelObservationByTurn.value,
      [turnId]: status === 'unconfirmed' ? { status, ...(message ? { message } : {}) } : { status },
    }
    if (status === 'requested') requestedCancelTurns.add(turnId)
    else requestedCancelTurns.delete(turnId)
    const bucket = getConversation(target.storyId, target.sessionId)
    if (bucket) applyCancelObservation(bucket, status, message)
  }

  /**
   * 停止生成：立即结束本地动画、显示「已中断 · 等待远端确认」，保留已输出正文与工具记录；
   * - 托管路径（Node 已受理轮次）按目标 turnId 走 `POST /sessions/:id/cancel`：取消只作用于目标轮次；
   * - 取消失败 / 远端未确认：显示「本地已中断，远端停止未确认」，保留「重新核对」（只读）与「重试取消」入口；
   * - 同一轮次已确认请求（requested）或在途（inFlight）：重复点击一律幂等不重发；仅显式重试（同 turnId、
   *   上次未确认）才带 `retry: true` 重新发送（服务端同样仅在此显式重试时向上游重发）；
   * - 旧服务（无托管能力）保留原有 `session/cancel` 通知路径。
   */
  async function cancelTurn(): Promise<void> {
    return cancelTurnInternal(false)
  }

  /**
   * 停止生成 / 显式重试取消的统一实现（只允许一个主动并发取消）。
   * @param retry 是否来自显式「重试取消」入口（仅此时在同一 turnId 上次未确认时携带 retry: true）
   */
  async function cancelTurnInternal(retry: boolean): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || cancelling.value) return
    const key = sessionExecKey(storyId, sessionId)
    const cancelTarget = { storyId, sessionId }
    const tracked = turnExecutionBySession.value[key]
    const targetTurnId = resolveCancelTurnId()
    // 仅当前视图所属会话正在生成时才允许停止：避免查看 B 时误停后台生成的 A 或其它会话；
    // 显式重试且该会话已本地中断（远端未确认）时也允许按同一 turnId 重试。
    const retryingUnconfirmed =
      retry &&
      getConversation(storyId, sessionId)?.executionState === 'locally_cancelled' &&
      (getConversation(storyId, sessionId)?.cancelStatus === 'unconfirmed' ||
        (targetTurnId !== undefined &&
          cancelObservationByTurn.value[targetTurnId]?.status === 'unconfirmed'))
    if (!isSessionGenerating(storyId, sessionId) && !retryingUnconfirmed) return
    if (!targetTurnId) {
      if (inFlightSendKey.value === key) promptAbortController?.abort()
      return
    }

    // 同一轮次的取消在途或已确认请求：重复点击一律不重复发送（多窗口由 Node 幂等保证）；
    // 仅显式重试且同一 turnId 上次未确认时才会走下面的重发路径。
    if (inFlightCancelTurns.has(targetTurnId)) return
    if (requestedCancelTurns.has(targetTurnId)) return
    if (!retry && cancelObservationByTurn.value[targetTurnId]?.status !== 'unconfirmed') {
      // 非重试路径下已存在未确认观察（如后端状态查询已标记未确认）也只返回，不自动重发；
      // 显式重试入口才允许对同一 turnId 附加 retry: true。
      const observed = cancelObservationByTurn.value[targetTurnId]
      if (observed && observed.status === 'unconfirmed') return
    }
    // 本地已中断标记保持不变：重试只重发取消，不重启动画、不改写远端事实。
    const firstAttempt =
      tracked?.state !== 'locally_cancelled' &&
      getConversation(storyId, sessionId)?.executionState !== 'locally_cancelled'
    cancelling.value = true
    inFlightCancelTurns.add(targetTurnId)
    const bucket = ensureConversation(storyId, sessionId)
    if (firstAttempt) {
      applyLocalCancel(bucket)
      bucket.cancelStatus = 'requested'
      delete bucket.cancelError
      if (streamingSessionKey.value === key) streamingSessionKey.value = null
      setSessionExecution(storyId, sessionId, {
        ...(tracked ?? {
          storyId,
          sessionId,
          state: 'running' as AcpExecutionState,
        }),
        ...((tracked?.turnId ?? targetTurnId) ? { turnId: tracked?.turnId ?? targetTurnId } : {}),
        state: 'locally_cancelled',
        finishedAt: Date.now(),
        lastEventAt: Date.now(),
      })
    }
    // 多窗口共享：本窗口的取消结果由接口返回与 SSE turn.cancel_requested 共同更新
    const token = readConsoleToken()
    try {
      const response = await fetch(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-devtask-token': token } : {}),
          },
          body: JSON.stringify({ turnId: targetTurnId, ...(retry ? { retry: true } : {}) }),
        },
      )
      const outcome = (await response.json().catch(() => ({}))) as {
        status?: string
        errorMessage?: string
        error?: { code?: string; message?: string }
      }
      if (!response.ok) {
        // 轮次不匹配 / 已结束：取消未生效（不清除本地中断标记），保留远端未确认提示与重新核对 / 重试入口
        const detail =
          response.status === 409
            ? (outcome.error?.message ?? '目标轮次已变化')
            : (outcome.error?.message ?? `取消失败（HTTP ${response.status}）`)
        markCancelUnconfirmed(targetTurnId, detail, cancelTarget)
        return
      }
      if (outcome.status === 'unconfirmed') {
        markCancelUnconfirmed(
          targetTurnId,
          outcome.errorMessage ?? outcome.error?.message ?? '取消失败',
          cancelTarget,
        )
        return
      }
      // 已请求：不宣称远端已停止，仅标记「等待远端确认」；SSE 迟到终态到达后可更新远端事实
      applyCancelOutcomeToLocal(targetTurnId, 'requested', undefined, cancelTarget)
    } catch (cause) {
      // 网络失败：本地已中断，远端停止未确认；保留重新核对 / 重试入口
      markCancelUnconfirmed(
        targetTurnId,
        cause instanceof Error ? cause.message : '取消请求失败',
        cancelTarget,
      )
    } finally {
      inFlightCancelTurns.delete(targetTurnId)
      cancelling.value = false
    }
  }

  /**
   * 重试取消：仅当目标轮次上次取消未确认（unconfirmed）或网络失败时可用，用同一 turnId 再次提交取消
   * （服务端按轮次幂等，同一时刻只向上游发送一次）；已确认请求（requested）时为空操作。
   * 本地中断标记与动画保持不变；是否已确认仅以本次接口返回与取消观察状态为准。
   * @returns 本次重试是否确认取消请求已发往上游（requested）
   */
  async function retryCancelTurn(): Promise<boolean> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return false
    const turnId = resolveCancelTurnId()
    if (!turnId) return false
    if (cancelObservationByTurn.value[turnId]?.status !== 'unconfirmed') return false
    // 显式重试：与 cancelTurn 共用幂等规则，但携带 retry 标记让服务端仅在此场景重发上游取消
    await cancelTurnInternal(true)
    // 重试后以最新取消观察为准
    const latest = cancelObservationByTurn.value[turnId]
    return latest !== undefined && latest.status !== 'unconfirmed'
  }

  /**
   * 标记某轮次的取消为远端未确认：不改写本地中断标记（仍为 locally_cancelled），
   * 不重启动画；保留重新核对与重试入口供用户再次核对或重试远端取消。
   * @param turnId 目标轮次
   * @param message 未确认原因
   * @param target 取消目标会话
   */
  function markCancelUnconfirmed(
    turnId: string,
    message: string,
    target?: { storyId: string; sessionId: string },
  ): void {
    requestedCancelTurns.delete(turnId)
    const storyId = target?.storyId ?? activeStoryId.value
    const sessionId = target?.sessionId ?? activeSessionId.value
    if (storyId && sessionId) {
      // 写入取消目标会话自己的桶：即使用户已切到其它会话，返回时仍能看到「远端未确认」
      applyCancelOutcomeToLocal(turnId, 'unconfirmed', message, { storyId, sessionId })
      return
    }
    cancelObservationByTurn.value = {
      ...cancelObservationByTurn.value,
      [turnId]: { status: 'unconfirmed', message },
    }
  }

  /**
   * 重新核对当前会话目标轮次的远端状态（只读状态接口，不重复发送取消、不改写本地中断标记）。
   * @returns 核对请求是否成功完成
   */
  async function recheckRemoteStatus(): Promise<boolean> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return false
    const turnId = resolveCancelTurnId()
    try {
      const status = (await apiRequest<Record<string, unknown>>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/status`,
      )) as Record<string, unknown>
      const turn = status?.turn as Record<string, unknown> | undefined
      const cancel = status?.cancel as Record<string, unknown> | undefined
      if (turn && typeof turn.state === 'string' && isExecutionStateValue(turn.state)) {
        // 远端事实：仅记录，不覆盖本地中断标记（locally_cancelled）
        if (cancel && typeof cancel.status === 'string') {
          const cancelStatus = cancel.status === 'unconfirmed' ? 'unconfirmed' : 'requested'
          cancelObservationByTurn.value = {
            ...cancelObservationByTurn.value,
            ...(turnId ? { [turnId]: { status: cancelStatus } } : {}),
          }
          if (turnId) {
            if (cancelStatus === 'requested') requestedCancelTurns.add(turnId)
            else requestedCancelTurns.delete(turnId)
          }
        }
      }
      return true
    } catch {
      // 核对失败：保留当前本地中断与未确认提示，不谎报远端状态
      return false
    }
  }

  /**
   * 统计未落定尾部（上一条非流式助手消息之后）中同正文用户消息的数量，
   * 用于在轻量投递等待返回期间识别是否已由 SSE 提前回显本条新消息。
   */
  function countUnsettledTailUserMessages(
    messages: readonly AcpChatMessage[],
    trimmedText: string,
  ): number {
    const tailStart = findLastNonStreamingAssistantIndex(messages) + 1
    let count = 0
    for (let i = tailStart; i < messages.length; i += 1) {
      const msg = messages[i]!
      if (msg.role === 'user' && msg.content.trim() === trimmedText) count += 1
    }
    return count
  }

  /**
   * 轻量向活会话投递回复（不占用 ACP writer，适合外部窗口占用写锁时）。
   */
  async function sendLightReply(
    storyId: string,
    sessionId: string,
    text: string,
  ): Promise<boolean> {
    const trimmed = text.trim()
    if (!trimmed) return false
    actionError.value = ''
    const isTargetActiveBefore =
      activeStoryId.value === storyId && activeSessionId.value === sessionId
    const tailUserCountBefore = isTargetActiveBefore
      ? countUnsettledTailUserMessages(conversation.value.messages, trimmed)
      : 0
    try {
      await apiRequest(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/reply`,
        {
          method: 'POST',
          body: JSON.stringify({ text: trimmed }),
        },
      )
      // 仅在当前仍停留在目标会话时补充本地用户气泡；不额外造空助手占位，避免多余消息。
      // 仅当本次投递等待期间通知流已在该尾部新增回显时复用，不再跨历史或无回复前轮吞掉同文新发送。
      if (
        activeStoryId.value === storyId &&
        activeSessionId.value === sessionId &&
        countUnsettledTailUserMessages(conversation.value.messages, trimmed) <= tailUserCountBefore
      ) {
        const now = Date.now()
        conversation.value.messages.push({
          id: nextLocalId('light-user'),
          role: 'user',
          content: trimmed,
          thought: '',
          toolCalls: [],
          plan: [],
          interruptions: [],
          status: 'done',
          createdAt: now,
        })
      }
      return true
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '投递消息失败。'
      return false
    }
  }

  /**
   * 提交一次托管设置修改（模型 / 权限模式 / 配置项）：由 Node 代浏览器调用对应 ACP 方法。
   * 浏览器不再自行持有连接；失败（HTTP 非 2xx 或 `{ ok: false }`）抛出带提示的错误，由调用方回滚。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param body 设置操作负载（`action` + 对应参数）
   * @returns Node 返回的托管设置结果
   */
  async function submitManagedSetting(
    storyId: string,
    sessionId: string,
    body: Record<string, unknown>,
  ): Promise<ManagedSettingReply> {
    const token = readConsoleToken()
    const response = await fetch(
      `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/settings`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-devtask-token': token } : {}),
        },
        body: JSON.stringify(body),
      },
    )
    if (!response.ok) {
      if (response.status === 409) {
        throw new AcpRpcCallError(await describePromptConflict(response, '设置修改被拒绝'))
      }
      const payload = (await response.json().catch(() => ({}))) as ManagedSettingReply
      throw new AcpRpcCallError(
        payload?.error?.message ?? payload?.message ?? `设置失败（HTTP ${response.status}）`,
      )
    }
    const payload = (await response.json().catch(() => ({}))) as ManagedSettingReply
    if (!payload.ok) {
      throw new AcpRpcCallError(payload?.message ?? payload?.error?.message ?? '设置失败，已回滚。')
    }
    setInstanceActiveSession(storyId, payload.activeSessionId ?? sessionId)
    syncedSessions.add(sessionExecKey(storyId, sessionId))
    setSettingsUnavailable(storyId, sessionId, false)
    return payload
  }

  /**
   * 显式激活目标会话：实例空闲时由 Node 串行队列按需懒执行 `session/resume` 并更新当前激活会话；
   * 若实例正忙则返回 false 并把 `409 STORY_TURN_BUSY` 冲突提示写入 `actionError`。
   */
  async function activateSession(
    storyId = activeStoryId.value ?? '',
    sessionId = activeSessionId.value ?? '',
  ): Promise<boolean> {
    if (!storyId || !sessionId) return false
    actionError.value = ''
    const token = readConsoleToken()
    try {
      const response = await fetch(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/activate`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-devtask-token': token } : {}),
          },
          body: JSON.stringify(activeCwd.value ? { cwd: activeCwd.value } : {}),
        },
      )
      if (!response.ok) {
        if (response.status === 409) {
          actionError.value = await describePromptConflict(response, '激活会话被拒绝')
          return false
        }
        const errBody = (await response.json().catch(() => ({}))) as {
          error?: { message?: string }
        }
        actionError.value = errBody.error?.message ?? `激活会话失败（HTTP ${response.status}）`
        return false
      }
      const payload = (await response.json().catch(() => ({}))) as {
        activeSessionId?: string
        result?: unknown
        metadata?: AcpSessionMetadataSnapshot
      }
      const resolvedActiveId =
        typeof payload.activeSessionId === 'string' && payload.activeSessionId
          ? payload.activeSessionId
          : sessionId
      setInstanceActiveSession(storyId, resolvedActiveId)
      const key = sessionExecKey(storyId, sessionId)
      syncedSessions.add(key)
      const current = ensureConversation(storyId, sessionId)
      if (payload.result && typeof payload.result === 'object') {
        current.settings = applySessionInitResult(current.settings, payload.result)
      }
      if (payload.metadata) {
        applyMetadataSnapshotToBucket(current, payload.metadata, true)
      }
      if (hasAnySessionConfigSettings(current.settings) || current.availableCommands.length > 0) {
        setSettingsUnavailable(storyId, sessionId, false)
      }
      return true
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '激活会话失败。'
      return false
    }
  }

  /**
   * 记录一次设置同步/修改在会话内的递增序号：迟到的旧结果（较小序号或 SSE 过期事件）不覆盖较新设置。
   * @param sessionKey 会话执行键
   * @returns 本次请求序号（仅请求路径使用）
   */
  function nextSettingSeq(sessionKey: string): number {
    const next = (settingSeqBySession.get(sessionKey) ?? 0) + 1
    settingSeqBySession.set(sessionKey, next)
    return next
  }

  /**
   * 托管修改模型：POST 会话设置接口（Node 调 `session/set_model`）。
   * 成功才把本地模型值更新为回执值；失败保持（回滚到）提交前的值并提示；
   * 同会话已有较新请求时丢弃本请求的迟到结果，不写入其他会话。
   * @param modelId 目标模型 ID
   */
  async function setModel(modelId: string): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !modelId) return
    const sessionKey = sessionExecKey(storyId, sessionId)
    const seq = nextSettingSeq(sessionKey)
    const targetBucket = ensureConversation(storyId, sessionId)
    const previous = targetBucket.settings.currentModelId
    settingBusy.value = true
    actionError.value = ''
    try {
      const reply = await submitManagedSetting(storyId, sessionId, { action: 'set_model', modelId })
      if (settingSeqBySession.get(sessionKey) !== seq) return
      const echo = typeof reply.modelId === 'string' && reply.modelId ? reply.modelId : modelId
      const current = ensureConversation(storyId, sessionId)
      current.settings.currentModelId = echo
    } catch (cause) {
      if (settingSeqBySession.get(sessionKey) !== seq) return
      // 失败回滚到提交前的值（只回滚该会话自己的桶）
      ensureConversation(storyId, sessionId).settings.currentModelId = previous
      actionError.value = cause instanceof Error ? cause.message : '切换模型失败。'
    } finally {
      if (settingSeqBySession.get(sessionKey) === seq) settingBusy.value = false
    }
  }

  /**
   * 托管修改权限模式：POST 会话设置接口（Node 调 `session/set_mode`）。
   * 成功才采用上游回执的 modeId；失败回滚到提交前的值并提示，迟到结果不写其他会话。
   * @param modeId 目标权限模式 ID
   */
  async function setMode(modeId: string): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !modeId) return
    const sessionKey = sessionExecKey(storyId, sessionId)
    const seq = nextSettingSeq(sessionKey)
    const targetBucket = ensureConversation(storyId, sessionId)
    const previous = targetBucket.settings.currentModeId
    settingBusy.value = true
    actionError.value = ''
    try {
      const reply = await submitManagedSetting(storyId, sessionId, { action: 'set_mode', modeId })
      if (settingSeqBySession.get(sessionKey) !== seq) return
      const current = ensureConversation(storyId, sessionId)
      current.settings.currentModeId =
        typeof reply.modeId === 'string' && reply.modeId ? reply.modeId : modeId
    } catch (cause) {
      if (settingSeqBySession.get(sessionKey) !== seq) return
      ensureConversation(storyId, sessionId).settings.currentModeId = previous
      actionError.value = cause instanceof Error ? cause.message : '切换权限模式失败。'
    } finally {
      if (settingSeqBySession.get(sessionKey) === seq) settingBusy.value = false
    }
  }

  /**
   * 托管修改会话配置项（字符串 / 布尔 / 数值）：POST 会话设置接口（Node 调 `session/set_config_option`）。
   * 本地先应用新值（保留原类型）以便开关立即响应；失败回滚到提交前的值并提示；
   * 上游返回的配置项列表只做归一化（非法子项跳过不丢弃整个配置）；迟到结果不写入其他会话。
   * @param configId 配置项标识
   * @param value 目标值（字符串 / 布尔 / 数值）
   */
  async function setConfigOption(configId: string, value: AcpConfigValue): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId || !configId) return
    if (!isConfigValue(value)) {
      actionError.value = '配置值类型不受支持。'
      return
    }
    const sessionKey = sessionExecKey(storyId, sessionId)
    const seq = nextSettingSeq(sessionKey)
    const bucket = ensureConversation(storyId, sessionId)
    const previousOption = bucket.settings.configOptions.find((opt) => opt.id === configId)
    const previousValue = previousOption?.currentValue
    // 本地乐观应用（保留字符串 / 布尔 / 数值原类型；布尔开关立即切换）
    bucket.settings.configOptions = bucket.settings.configOptions.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    )
    settingBusy.value = true
    actionError.value = ''
    try {
      const reply = await submitManagedSetting(storyId, sessionId, {
        action: 'set_config_option',
        configId,
        value,
      })
      if (settingSeqBySession.get(sessionKey) !== seq) return
      const targetBucket = ensureConversation(storyId, sessionId)
      if (Array.isArray(reply.configOptions)) {
        targetBucket.settings.configOptions = parseConfigOptions(reply.configOptions).options
      } else {
        // 无回执列表：按配置标识回填提交后的值（保留类型）
        targetBucket.settings.configOptions = targetBucket.settings.configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        )
      }
    } catch (cause) {
      if (settingSeqBySession.get(sessionKey) !== seq) return
      // 回滚该配置项到提交前的值（保留原类型）
      const targetBucket = ensureConversation(storyId, sessionId)
      targetBucket.settings.configOptions = targetBucket.settings.configOptions.map((opt) =>
        opt.id === configId && previousValue !== undefined
          ? { ...opt, currentValue: previousValue }
          : opt,
      )
      actionError.value = cause instanceof Error ? cause.message : '修改配置失败。'
    } finally {
      if (settingSeqBySession.get(sessionKey) === seq) settingBusy.value = false
    }
  }

  /**
   * 提交审批 / 用户提问决策：沿用既有 `interruption_request` → `_codebuddy.ai/resolveInterruption` 决策链路与枚举。
   * - 同一决策提交在途或已成功时幂等：重复点击不重复发送；
   * - 提交前校验待处理项仍有效（已处理/已失效项不再提交）；
   * - 兼容结构化 `AgentAskAnswers` 对象与可选字符串说明（`{ feedback }`），并支持 `options` 对象传参；
   * - `kind !== 'user'`（审批类型）未显式传入 `decision` 时自动兜底为 `'allow'`；`kind === 'user'` 缺省时不传 `decision`；
   * - 提交失败保留未处理，允许重试；成功即收起本窗口审批并写回已提交答案，广播「已处理」供其他窗口同步收起。
   * @param interruption 审批/提问卡片项
   * @param decisionOrOptions 既有决策枚举或 options 对象
   * @param feedbackOrAnswers 可选补充说明字符串或结构化答复对象
   */
  async function resolveInterruption(
    interruption: AcpInterruptionItem,
    decisionOrOptions?: InterruptionDecision | ResolveInterruptionOptions,
    feedbackOrAnswers?: string | AgentAskAnswers,
  ): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return
    // 已收起 / 已处理：不再重复提交
    if (interruption.resolved) return
    // 同一审批的提交已在途或本窗口已成功提交：重复点击不重复发送
    const submitKey = consoleScopedKey(storyId, sessionId, interruption.interruptionId)
    if (submittingInterruptions.has(submitKey) || submittedInterruptions.has(submitKey)) return
    const turnId = resolveInterruptionTurnId(storyId, sessionId)
    if (!turnId) {
      actionError.value = '当前审批缺少所属轮次，请刷新后重试。'
      return
    }
    let rawDecision: InterruptionDecision | undefined
    let rawFeedback: string | undefined
    let rawAnswers: AgentAskAnswers | undefined
    if (typeof decisionOrOptions === 'object' && decisionOrOptions !== null) {
      rawDecision = decisionOrOptions.decision
      rawFeedback = decisionOrOptions.feedback
      rawAnswers = decisionOrOptions.answers
    } else {
      rawDecision = decisionOrOptions
      if (typeof feedbackOrAnswers === 'string') {
        rawFeedback = feedbackOrAnswers
      } else if (
        typeof feedbackOrAnswers === 'object' &&
        feedbackOrAnswers !== null &&
        !Array.isArray(feedbackOrAnswers)
      ) {
        rawAnswers = feedbackOrAnswers
      }
    }
    const resolvedDecision: InterruptionDecision | undefined =
      rawDecision ?? (interruption.kind !== 'user' ? 'allow' : undefined)
    const normalizedObjAnswers = rawAnswers ? toStringAnswersRecord(rawAnswers) : undefined
    const answersPayload: Record<string, unknown> | undefined = normalizedObjAnswers
      ? rawAnswers
      : rawFeedback?.trim()
        ? { feedback: rawFeedback.trim() }
        : undefined
    const uiDecision: 'approve' | 'reject' =
      resolvedDecision === 'deny' || resolvedDecision === 'rejectAndExitPlan' ? 'reject' : 'approve'

    actionError.value = ''
    submittingInterruptions.add(submitKey)
    submittingInterruptionState.value = {
      ...submittingInterruptionState.value,
      [submitKey]: uiDecision,
    }
    try {
      const token = readConsoleToken()
      const response = await fetch(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(interruption.interruptionId)}/resolve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-devtask-token': token } : {}),
          },
          body: JSON.stringify({
            turnId,
            ...(resolvedDecision ? { decision: resolvedDecision } : {}),
            ...(interruption.toolCallId ? { toolCallId: interruption.toolCallId } : {}),
            ...(answersPayload ? { answers: answersPayload } : {}),
          }),
        },
      )
      if (!response.ok) {
        if (response.status === 409) {
          interruption.resolved = true
        }
        let detail = `提交审批决策失败（HTTP ${response.status}）`
        try {
          const errBody = (await response.json()) as { error?: { message?: string } }
          if (errBody?.error?.message) detail = errBody.error.message
        } catch {
          // 忽略非 JSON 错误体
        }
        throw new AcpRpcCallError(detail)
      }
      const outcome = (await response.json().catch(() => ({}))) as {
        error?: { message?: string }
      }
      if (outcome.error?.message) throw new AcpRpcCallError(outcome.error.message)
      interruption.resolved = true
      if (resolvedDecision) interruption.decision = resolvedDecision
      const storedAnswers = toStringAnswersRecord(answersPayload)
      if (storedAnswers) interruption.answers = storedAnswers
      submittedInterruptions.add(submitKey)
      stageLifecycle.ensureConsoleEventsForRestore()
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '提交审批决策失败。'
    } finally {
      submittingInterruptions.delete(submitKey)
      if (submitKey in submittingInterruptionState.value) {
        const nextState = { ...submittingInterruptionState.value }
        delete nextState[submitKey]
        submittingInterruptionState.value = nextState
      }
    }
  }

  async function renameSession(storyId: string, sessionId: string, name: string): Promise<boolean> {
    const trimmed = name.trim()
    if (!trimmed) return false
    actionError.value = ''
    try {
      await apiRequest(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/rename`,
        {
          method: 'POST',
          body: JSON.stringify({ name: trimmed }),
        },
      )
      updateLocalSessionTitle(storyId, sessionId, trimmed)
      return true
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '重命名会话失败。'
      return false
    }
  }

  async function togglePinSession(
    storyId: string,
    sessionId: string,
    pinned: boolean,
  ): Promise<void> {
    actionError.value = ''
    try {
      await apiRequest(`/api/v1/stories/${encodeURIComponent(storyId)}/sessions/pins`, {
        method: 'PUT',
        body: JSON.stringify({ sessionId, pinned }),
      })
      await loadStorySessions(storyId, { includeLive: false })
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '更新置顶状态失败。'
    }
  }

  /**
   * 删除指定会话；支持 `?confirm=true` 二次确认删除定时任务专属会话。
   * - 命中后端 `409 CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED` 时写入 `pendingDeleteConfirm` 并返回 `false`；
   * - 命中后端 `400`（如删除当前活会话）时给出明确切换/新建后再删除的提示并返回 `false`。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param options 删除选项（`confirm: true` 跳过定时任务专属会话守卫）
   * @returns 删除成功返回 `true`，需确认或失败返回 `false`
   */
  async function deleteSession(
    storyId: string,
    sessionId: string,
    options?: DeleteSessionOptions,
  ): Promise<boolean> {
    actionError.value = ''
    pendingDeleteConfirm.value = null
    const query = options?.confirm ? '?confirm=true' : ''
    try {
      await apiRequest(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}${query}`,
        { method: 'DELETE' },
      )
      // 删除会话只清该会话自己的状态（消息、草稿、用量、执行标记），不影响其它会话
      purgeSessionState(storyId, sessionId)
      if (activeStoryId.value === storyId && activeSessionId.value === sessionId) {
        resetActiveConversation()
      }
      await loadStorySessions(storyId, { includeLive: false })
      return true
    } catch (cause) {
      const apiErr = cause as {
        status?: number
        code?: string
        message?: string
        payload?: {
          error?: { code?: string; message?: string }
          affectedTasks?: unknown
          requiresConfirm?: unknown
        }
      }
      const errorCode = apiErr?.code ?? apiErr?.payload?.error?.code
      if (apiErr?.status === 409 && errorCode === 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED') {
        const affectedTasks = Array.isArray(apiErr.payload?.affectedTasks)
          ? apiErr.payload.affectedTasks.filter((id): id is string => typeof id === 'string')
          : []
        const message =
          apiErr.payload?.error?.message ??
          (cause instanceof Error && cause.message
            ? cause.message
            : `该会话是 ${affectedTasks.length || 1} 个定时任务的专属会话，删除后这些任务将在下次操作时自动重建专属会话。`)
        pendingDeleteConfirm.value = {
          storyId,
          sessionId,
          affectedTasks,
          message,
        }
        return false
      }
      if (apiErr?.status === 400) {
        const detail = cause instanceof Error && cause.message ? cause.message : ''
        actionError.value = detail
          ? `无法删除当前活会话，请先切换或新建其他会话后再试。（${detail}）`
          : '无法删除当前活会话，请先切换或新建其他会话后再试。'
        return false
      }
      actionError.value = cause instanceof Error ? cause.message : '删除会话失败。'
      return false
    }
  }

  /**
   * 确认执行因 `409 CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED` 挂起的定时任务专属会话删除。
   * @returns 删除成功返回 `true`
   */
  async function confirmPendingDeleteSession(): Promise<boolean> {
    const pending = pendingDeleteConfirm.value
    if (!pending) return false
    return deleteSession(pending.storyId, pending.sessionId, { confirm: true })
  }

  /**
   * 取消待确认的定时任务专属会话删除提示。
   */
  function cancelPendingDeleteSession(): void {
    pendingDeleteConfirm.value = null
  }

  function disposeAll(): void {
    disposed = true
    clearSilentReconcileTimer()
    lastTurnActivityBySession.clear()
    syncedSessions.clear()
    instanceActiveSessionByStory.value = {}
    instanceBusyByStory.value = {}
    pendingDeleteConfirm.value = null
    submittingInterruptions.clear()
    submittingInterruptionState.value = {}
    openSequence += 1
    abortPendingOpen()
    pendingCreateSession = null
    creatingSession.value = false
    promptAbortController?.abort()
    promptAbortController = null
    streamingSessionKey.value = null
    inFlightSendKey.value = null
    stopConsoleEventStream({ reset: true })
  }

  watch(
    () => [isStreaming.value, activeStoryId.value, activeSessionId.value] as const,
    ([streaming, storyId, sessionId]) => {
      clearSilentReconcileTimer()
      if (disposed || !streaming || !storyId || !sessionId) return
      const key = sessionExecKey(storyId, sessionId)
      if (!lastTurnActivityBySession.has(key)) {
        lastTurnActivityBySession.set(key, Date.now())
      }
      scheduleSilentReconcileTimer()
    },
    { immediate: true },
  )

  /**
   * 登记已受理的托管轮次 → 乐观助手占位消息 id（按会话键分组）。
   * @param sessionKey 会话执行键
   * @param turnId 控制台轮次 ID
   * @param assistantId 乐观占位消息 id
   */
  function registerManagedTurn(sessionKey: string, turnId: string, assistantId: string): void {
    const map = managedTurnsBySession.get(sessionKey) ?? new Map<string, string>()
    map.set(turnId, assistantId)
    managedTurnsBySession.set(sessionKey, map)
    managedTurns.set(turnId, { turnId, assistantId })
  }

  onUnmounted(disposeAll)

  return {
    sessionsByStory,
    sessionsLoadingByStory,
    sessionsErrorByStory,
    liveSessionByStory,
    activeStoryId,
    activeSessionId,
    activeSessions,
    activeSessionMeta,
    activeLiveSession,
    activeInstanceSessionId,
    isPreviewingSession,
    instanceBusy,
    conversation,
    sessionCost,
    historyLoading,
    connecting,
    creatingSession,
    sending,
    cancelling,
    isStreaming,
    consoleConnection,
    consoleConnectionNotice,
    startConsoleEventStream,
    stopConsoleEventStream,
    syncActiveSession,
    writerOccupiedByExternal,
    writerOccupiedByCron,
    availableCommands,
    sessionExecutionMarks,
    turnExecution,
    applyStreamDisconnected,
    actionError,
    settingBusy,
    loadStorySessions,
    loadStorySessionsOnly,
    refreshLiveSession,
    clearStorySessions,
    focusStoryWorkspace,
    createNewSession,
    openSession,
    activateSession,
    settingsUnavailable,
    refreshSessionCost,
    sendPrompt,
    cancelTurn,
    retryCancelTurn,
    recheckRemoteStatus,
    activeCancelObservation,
    sendLightReply,
    setModel,
    setMode,
    setConfigOption,
    resolveInterruption,
    submittingInterruptionState,
    isInterruptionSubmitting,
    interruptionSubmittingDecision,
    renameSession,
    togglePinSession,
    deleteSession,
    pendingDeleteConfirm,
    confirmPendingDeleteSession,
    cancelPendingDeleteSession,
    hasActiveStoryTurn,
    resetActiveConversation,
    disposeAll,
    conversationsBySession,
    costsBySession,
    draftBySession,
    activeDraft,
    setDraft,
    draftOf,
    activeSessionKey,
    sessionSendingBlocked,
    hasActiveGeneration,
    isSessionStreaming,
    isSessionGenerating,
    unseenUpdateCount,
    scrollAtBottom,
    setScrollState,
    purgeSessionState,
    purgeStoryState,
  }
}
