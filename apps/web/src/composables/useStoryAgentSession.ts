import { computed, onUnmounted, ref } from 'vue'
import {
  acpConnectResponseSchema,
  codeBuddyLiveSessionSchema,
  codeBuddySessionCostSchema,
  codeBuddySessionListResponseSchema,
  codeBuddySessionReplaySchema,
  consoleScopedKey,
  consoleSessionKey,
  consoleStoryKeyPrefix,
  isConfigValue,
  parseConsoleSessionKey,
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
  createEmptyAcpSettings,
  createEmptyConversationState,
  deriveSessionExecutionMark,
  ensureAssistantMessage,
  isExecutionTerminal,
  parseConfigOptions,
  resolveManagedAssistant,
  type AcpChatMessage,
  type AcpConfigValue,
  type AcpConversationState,
  type AcpExecutionState,
  type AcpInterruptionItem,
  type AcpSessionSettings,
} from '../utils/acp-events'

/** Node 托管设置接口（POST /sessions/:id/settings）的返回体 */
interface ManagedSettingReply {
  ok?: boolean
  action?: string
  message?: string
  error?: { code?: string; message?: string }
  modelId?: string
  modeId?: string
  configOptions?: unknown[]
  skippedSubItems?: string[]
}

interface AcpRpcResult {
  result?: unknown
  error?: { code?: number; message?: string }
}

/** 单个 tracked 会话的执行状态（来自控制台 SSE 的 turn.status / turn.finished 或状态接口） */
export interface TrackedSessionExecution {
  storyId: string
  sessionId: string
  turnId?: string
  /** 执行状态机：running / waiting_permission / waiting_answer / completed / cancelled / refusal / error / unconfirmed */
  state: AcpExecutionState
  /** 最后已知 agentPhase；未知时留空，不猜测 */
  phase?: string
  /** 当前执行工具（仅工具执行/等待审批等阶段有值） */
  toolName?: string
  /** 当前阶段开始时间（毫秒） */
  phaseStartedAt?: number
  /** 最后已知事件时间（毫秒） */
  lastEventAt?: number
  /** 终态或结果待确认时间（毫秒） */
  finishedAt?: number
}

/** 当前跟踪的轮次执行展示数据（当前会话视图消费） */
export interface TurnExecutionView {
  active: boolean
  state?: AcpExecutionState
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  lastEventAt?: number
  finishedAt?: number
  /** 阶段中文标签（未知阶段为 null） */
  phaseLabel: string | null
  /** 展示色调，未知阶段为空 */
  tone: 'neutral' | 'brand' | 'warning' | 'success' | null
}

/**
 * 页面级 SSE 连接状态（浏览器 ↔ 控制台这条边，不推断上游是否停止）：
 * - `idle`：尚未建立或已主动退订；
 * - `open`：实时连接正常；
 * - `reconnecting`：意外断开，按指数退避等待重连或正在重连（「正在恢复连接」）；
 * - `resyncing`：游标过期或代次变化，正在拉取权威历史合并已知尾部；
 * - `degraded`：无法补齐事件缺口，保留当前可见内容并明确提示。
 */
export type ConsoleConnectionState = 'idle' | 'open' | 'reconnecting' | 'resyncing' | 'degraded'

/** 页面级 SSE 退避间隔（毫秒）：1, 2, 4, 8, 16, 30 封顶 30 秒，稳定后重置 */
const CONSOLE_SSE_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const
/** 连接稳定判定：连上后持续存活超过该时长才重置退避序号 */
const CONSOLE_SSE_STABLE_MS = 10_000

/**
 * 判断是否为明确远端终态（completed / cancelled / refusal / error；不含 locally_cancelled 与 unconfirmed）。
 * @param state 执行状态
 * @returns 明确远端终态返回 true
 */
function isRemoteTerminalState(state: AcpExecutionState): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'refusal' || state === 'error'
}

/**
 * 把终态执行状态映射为助手消息收敛状态。
 * @param state 执行状态
 * @returns done / cancelled / error；非终态返回 null
 */
function terminalMessageStatus(state: AcpExecutionState): 'done' | 'cancelled' | 'error' | null {
  if (state === 'completed') return 'done'
  if (state === 'cancelled') return 'cancelled'
  if (state === 'error' || state === 'refusal' || state === 'unconfirmed') return 'error'
  return null
}

/** 服务端 `/api/v1/console/session-status` 的已跟踪会话条目 */
interface ConsoleSessionsStatusPayload {
  storyId: string
  sessionId: string
  tracked?: boolean
  turn?: { state?: string; phase?: string; toolName?: string; phaseStartedAt?: number }
  pendingInteractions?: ConsolePendingInteraction[]
}

/** 服务端保存的待处理交互（审批 / 用户提问）条目 */
interface ConsolePendingInteraction {
  kind?: string
  interruptionId?: string
  toolCallId?: string
  toolName?: string
  reason?: string
  options?: string[]
  toolInput?: unknown
  receivedAt?: number
}

/** Node 会话状态响应（含可选历史缓存事件） */
interface SessionNodeStatusPayload {
  storyId?: string
  sessionId?: string
  tracked?: boolean
  turn?: {
    turnId?: string
    state?: string
    phase?: string
    toolName?: string
    phaseStartedAt?: number
    lastEventAt?: number
    finishedAt?: number
  }
  history?: Array<Record<string, unknown>>
}

/** ACP JSON-RPC 错误对象：数值错误码用于恢复能力判断（-32601 方法不存在等） */
interface AcpRpcError extends Error {
  code?: number
}

/**
 * 带数值错误码的 ACP/RPC 调用错误。
 * 用于需要按错误码分支的场景（如仅数值 `-32601` 才允许回退 `session/load`）；
 * 无错误码的控制台接口错误（HTTP 状态码 / 托管发送失败）同样以此类型抛出，`code` 缺省。
 */
class AcpRpcCallError extends Error implements AcpRpcError {
  /** JSON-RPC 数值错误码（仅上游明确返回时存在；HTTP 层错误缺省） */
  code?: number
  /**
   * @param message 错误说明（可直接展示给用户）
   * @param code JSON-RPC 数值错误码（可选）
   */
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'AcpRpcCallError'
    if (code !== undefined) this.code = code
  }
}

/** 控制台 SSE 事件负载（按归属字段过滤） */
interface ConsoleEventPayload {
  type?: string
  storyId?: string
  sessionId?: string
  turnId?: string
  update?: Record<string, unknown>
  status?: string
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  /** turn.cancel_requested 等事件附带的未确认原因 */
  message?: string
  /** turn.settings 事件携带的设置操作结果 */
  action?: string
  modelId?: string
  modeId?: string
  configId?: string
  configOptions?: unknown[]
  seq?: number
  /** interaction.resolved 等事件携带：已处理交互 ID / 审批决策枚举 / 关联工具调用 */
  interactionId?: string
  toolCallId?: string
  decision?: string
  /** turn.interaction 事件携带：Node 保存的该会话待处理交互全量（空数组表示已全部收起） */
  pendingInteractions?: ConsolePendingInteraction[]
  sequence?: number
  sessionSequence?: number
  generation?: number
  execution?: {
    turnId?: string
    state?: string
    phase?: string
    toolName?: string
    phaseStartedAt?: number
    lastEventAt?: number
    finishedAt?: number
  }
}

/** 判断字符串是否为合法执行状态枚举 */
function isExecutionStateValue(value: unknown): value is AcpExecutionState {
  return (
    value === 'running' ||
    value === 'waiting_permission' ||
    value === 'waiting_answer' ||
    value === 'completed' ||
    value === 'cancelled' ||
    value === 'refusal' ||
    value === 'error' ||
    value === 'unconfirmed' ||
    value === 'locally_cancelled'
  )
}

/** 审批决策枚举：与既有 resolveInterruption 决策语义一致，不新增取值 */
const INTERRUPTION_DECISIONS = ['allow', 'allowAll', 'deny', 'rejectAndExitPlan'] as const
/** 审批决策取值 */
type InterruptionDecision = (typeof INTERRUPTION_DECISIONS)[number]

/**
 * 判断字符串是否为既有审批决策枚举。
 * @param value 待判定值
 * @returns 是合法决策枚举返回 true
 */
function isInterruptionDecision(value: unknown): value is InterruptionDecision {
  return typeof value === 'string' && (INTERRUPTION_DECISIONS as readonly string[]).includes(value)
}

/**
 * 按 interruptionId（或 toolCallId）在会话可见消息中查找待处理审批项。
 * 审批卡片沿用消息内 `interruptions` 列表；恢复与同步收起都作用在同一列表。
 * @param state 会话状态
 * @param interruptionId 审批项 ID
 * @param toolCallId 关联工具调用 ID（可空）
 * @returns 命中的审批项；未找到返回 undefined
 */
function findVisibleInterruption(
  state: AcpConversationState,
  interruptionId: string,
  toolCallId?: string,
): AcpInterruptionItem | undefined {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const msg = state.messages[index]!
    for (let itemIndex = msg.interruptions.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = msg.interruptions[itemIndex]!
      if (item.interruptionId === interruptionId) return item
      if (toolCallId && item.toolCallId === toolCallId) return item
    }
  }
  return undefined
}

/**
 * Story 实例的「Sessions 会话管理 + ACP 实时对话」组合式状态管理。
 * 替代过去基于 `AgentJobs`（1 秒轮询 JSONL + 退出后需 respawn）的非实时交互。
 */
export function useStoryAgentSession() {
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

  /** 页面级 SSE 连接状态（「正在恢复连接」/ 缺口提示等展示依据） */
  const consoleConnection = ref<ConsoleConnectionState>('idle')
  /** 无法补齐事件缺口时的提示文本（空串表示无缺口）；保留当前可见内容不清空 */
  const consoleConnectionNotice = ref('')
  /** 收到的事件中该会话（`storyId\0sessionId`）最近一次为当前活动轮次的 turnId */
  const turnIdBySession = new Map<string, string>()
  /** 审批决策提交在途标记（`storyId\0sessionId\0interruptionId`）：重复点击 / 并发不重复发送 */
  const submittingInterruptions = new Set<string>()
  /** 本窗口已成功提交的审批决策（`storyId\0sessionId\0interruptionId`，仅内存）：重复点击 / 迟到旧引用不重复提交 */
  const submittedInterruptions = new Set<string>()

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
        if (typeof raw.reason === 'string' && raw.reason && existing.reason !== raw.reason) {
          existing.reason = raw.reason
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
      target.interruptions.push({
        interruptionId,
        ...(typeof raw.toolCallId === 'string' && raw.toolCallId
          ? { toolCallId: raw.toolCallId }
          : {}),
        ...(typeof raw.toolName === 'string' && raw.toolName ? { toolName: raw.toolName } : {}),
        reason:
          typeof raw.reason === 'string' && raw.reason ? raw.reason : '需要确认后才能继续执行',
        options: options.length > 0 ? options : (['allow', 'deny'] as InterruptionDecision[]),
        ...(raw.toolInput !== undefined ? { toolInput: raw.toolInput } : {}),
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
    const target = findVisibleInterruption(bucket, interactionId, toolCallId)
    if (!target) return
    target.resolved = true
    if (decision) target.decision = decision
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
  ): Promise<void> {
    try {
      const raw = (await apiRequest<Record<string, unknown>>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/status`,
      )) as Record<string, unknown>
      // 会话已切换 / 已重新打开：丢弃过期恢复结果，避免串话写入当前对话
      if (seq !== openSequence) return
      const turn = raw?.turn as
        | {
            turnId?: unknown
            state?: unknown
            phase?: unknown
            toolName?: unknown
            phaseStartedAt?: unknown
            lastEventAt?: unknown
            finishedAt?: unknown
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
            })
          }
        }
      }
      const items = Array.isArray(raw?.pendingInteractions)
        ? (raw.pendingInteractions as ConsolePendingInteraction[])
        : []
      const managedStatus = Array.isArray(raw?.pendingInteractions)
      if (managedStatus) {
        if (consoleEventsAvailable === undefined) consoleEventsAvailable = true
        ensureConsoleEventsForRestore()
      }
      handlePendingInteractions(storyId, sessionId, items)
    } catch {
      // 旧服务不支持或读取失败：静默降级，不影响已渲染内容（不猜测待处理项）
    }
  }

  /**
   * 重新进入会话时确保页面级事件订阅已建立，以便恢复待处理交互并同步多窗口处理结果。
   * 仅在托管能力可用且尚未订阅时触发一次；主动退订 / 实例停止后不自动重连。
   */
  function ensureConsoleEventsForRestore(): void {
    if (consoleEventsAvailable !== true) return
    if (consoleSseAbortController && !consoleSseAbortController.signal.aborted) return
    if (consoleSseRetryTimer !== null) return
    if (activeStoryId.value) startConsoleEventStream()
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
   * 记录当前会话视图是否在底部（用户上翻为 false；回到底部为 true 并清零新内容提示）。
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
   * 判断给定会话是否为当前激活会话。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 是否当前会话
   */
  function isActiveSession(storyId: string, sessionId: string): boolean {
    return activeStoryId.value === storyId && activeSessionId.value === sessionId
  }

  /**
   * 判断某托管轮次当前是否仍在途（尚未收到终态且未被本地中断）：
   * - 有页面 SSE 跟踪状态：以跟踪状态为准（执行中 / 等待交互为在途，终态或 locally_cancelled 不在途）；
   * - 尚无跟踪状态（已受理未收到首个事件）：视为在途。
   * @param key 会话执行键
   * @param record 最近托管轮次记录
   * @returns 仍在途返回 true
   */
  function isManagedTurnInflight(
    key: string,
    record: { turnId: string; state: 'active' | 'locally_cancelled' },
  ): boolean {
    if (record.state !== 'active') return false
    const tracked = turnExecutionBySession.value[key]
    if (!tracked) return true
    if (tracked.state === 'locally_cancelled') return false
    if (isExecutionTerminal(tracked.state)) return false
    return true
  }

  /**
   * 计算未确认托管发送的保留键：同一会话 + 同一内容（`storyId \0 sessionId \0 send \0 内容`）。
   * 同一会话同一内容只保留一个发送标识，供响应丢失或重新调用时复用。
   * @param sessionKey 会话执行键
   * @param prompt 发送内容（已规范化的提示词 JSON）
   * @returns 保留键
   */
  function managedSendKey(sessionKey: string, prompt: string): string {
    return consoleScopedKey(sessionKey, 'send', prompt)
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
   * 查找指定需求下仍有未落定在途活动轮次的会话键（用于打开其他会话时避免并发 session/resume / load）：
   * 1. 本窗口正在流式输出的托管轮次（`streamingSessionKey`，尚未落定终态）；
   * 2. 已受理且仍在途的最近托管轮次；
   * 3. 页面 SSE 跟踪到的同需求活动 / 等待中轮次（可能来自其他窗口）；
   * 4. Node 内存状态快照中同需求的未落定跟踪会话（可能来自其他窗口）。
   * 已落定终态（含本地受理失败兜底、本地中断）的轮次不算在途，不阻断其他会话的恢复。
   * @param storyId 需求 ID
   * @param allowSessionId 允许返回的会话 ID（缺省表示任意会话）
   * @returns 在途会话键；不存在返回 undefined
   */
  function findInflightSessionKeyInStory(
    storyId: string,
    allowSessionId?: string,
  ): string | undefined {
    const streaming = streamingSessionKey.value
    if (streaming) {
      const parsed = parseSessionExecKey(streaming)
      if (
        parsed?.storyId === storyId &&
        (allowSessionId === undefined || parsed.sessionId === allowSessionId)
      ) {
        const tracked = turnExecutionBySession.value[streaming]
        if (!tracked || !isExecutionTerminal(tracked.state)) return streaming
      }
    }
    for (const [key, record] of lastManagedTurnBySession) {
      const parsed = parseSessionExecKey(key)
      if (
        parsed?.storyId !== storyId ||
        (allowSessionId !== undefined && parsed.sessionId !== allowSessionId)
      ) {
        continue
      }
      if (isManagedTurnInflight(key, record)) return key
    }
    for (const [key, tracked] of Object.entries(turnExecutionBySession.value)) {
      const parsed = parseSessionExecKey(key)
      if (parsed?.storyId !== storyId) continue
      if (allowSessionId !== undefined && parsed.sessionId !== allowSessionId) continue
      if (isExecutionActive(tracked.state)) return key
    }
    for (const status of serverSessionStatus.value) {
      if (status.storyId !== storyId) continue
      if (allowSessionId !== undefined && status.sessionId !== allowSessionId) continue
      if (isExecutionStateValue(status.turn?.state) && isExecutionActive(status.turn.state)) {
        return sessionExecKey(status.storyId, status.sessionId)
      }
    }
    return undefined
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
    managedTurnsBySession.delete(key)
    lastManagedTurnBySession.delete(key)
    settingSeqBySession.delete(key)
    receivedSettingSeqBySession.delete(key)
    clearSessionSendRecords(key)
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
    for (const key of [...settingSeqBySession.keys()]) {
      if (key.startsWith(prefix)) settingSeqBySession.delete(key)
    }
    for (const key of [...receivedSettingSeqBySession.keys()]) {
      if (key.startsWith(prefix)) receivedSettingSeqBySession.delete(key)
    }
    clearStorySendRecords(storyId)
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
    // 同一轮次已落定的终态只归并一次：迟到的状态事件不重启动画、不改写终态。
    // 本地已中断后，迟到远端结果只在后端事实层面更新（远端停止/完成），不得把本地中断标记改为普通终态。
    if (
      previous &&
      (previous.turnId === nextTurnId || nextTurnId === undefined) &&
      (previous.state === 'locally_cancelled' || isExecutionTerminal(previous.state))
    ) {
      if (previous.state === 'locally_cancelled' && isRemoteTerminalState(state)) {
        // 远端明确终态（迟到结果）：仅记录远端事实，本地中断标记与动画状态保持不变。
        const bucket = getConversation(storyId, sessionId)
        if (bucket) bucket.remoteStopReason = state
      }
      return
    }
    // 迟到结果不影响下一轮：换轮次时允许新轮次正常进入执行状态。
    const phase = execution?.phase ?? event.phase ?? previous?.phase
    const toolName = execution?.toolName ?? (execution ? undefined : event.toolName) ?? undefined
    const phaseStartedAt =
      execution?.phaseStartedAt ?? event.phaseStartedAt ?? previous?.phaseStartedAt
    const next: TrackedSessionExecution = {
      storyId,
      sessionId,
      ...(nextTurnId ? { turnId: nextTurnId } : {}),
      state,
      ...(phase ? { phase } : {}),
      ...(toolName ? { toolName } : {}),
      ...(phaseStartedAt !== undefined ? { phaseStartedAt } : {}),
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
        const targetStatus = terminalMessageStatus(state)
        if (targetStatus) {
          const messages = bucket.messages
          const target =
            (managed && messages.find((m) => m.id === managed.assistantId)) ??
            [...messages].reverse().find((m) => m.role === 'assistant' && m.status === 'streaming')
          if (target && target.role === 'assistant' && target.status === 'streaming') {
            target.status = targetStatus
            if (state === 'unconfirmed') target.errorMessage = '结果待确认'
            for (const tc of target.toolCalls) {
              if (
                tc.status === 'pending' ||
                tc.status === 'in_progress' ||
                tc.status === 'running'
              ) {
                tc.status = targetStatus === 'done' ? 'completed' : 'failed'
              }
            }
            if (state === 'completed') delete bucket.executionToolName
          }
          // 同轮可能有多条 streaming 残留（如工具占位），统一收敛到终态消息状态
          for (const msg of messages) {
            if (msg.role !== 'assistant' || msg.status !== 'streaming' || msg.kind === 'compact')
              continue
            if (state === 'completed') msg.status = 'done'
            else if (state === 'cancelled') msg.status = 'cancelled'
            else {
              msg.status = 'error'
              if (state === 'unconfirmed') msg.errorMessage = '结果待确认'
            }
          }
        }
        if (nextTurnId) managedTurns.delete(nextTurnId)
        if (streamingSessionKey.value === key) streamingSessionKey.value = null
      }
    }
    if (isTerminal) {
      // 终态：清理本窗口的轮次跟踪（最近托管轮次不再作为取消/审批目标；已请求的取消随轮次结束失效）
      clearTurnLocalTracking(key, nextTurnId)
      if (nextTurnId) clearInflightTurnUpdates(storyId, sessionId, nextTurnId)
      if (state === 'completed' || state === 'cancelled' || state === 'refusal') {
        // 明确终态：该会话未确认的发送已确定受理结果，清理发送标识记录
        const accepted = acceptedManagedSends.get(key)
        if (accepted) pendingManagedSends.delete(managedSendKey(key, accepted.prompt))
        acceptedManagedSends.delete(key)
      } else if (state === 'unconfirmed') {
        // 结果待确认：恢复为「未确认发送」，保留原 sendId 供显式重试复用（服务端幂等返回原轮次）
        holdPendingSendAfterUnconfirmed(key)
      }
      // 轮次落定后兑现延后的运行态恢复（仅当有在途轮次曾阻断另一会话的 resume 时）
      if (state !== 'unconfirmed') tryDeferredResume(storyId, sessionId)
    }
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
    if (tracked && isExecutionActive(tracked.state)) return tracked.turnId
    // 旧代理路径：该会话仍存在 streaming 占位消息时也允许沿用 session/cancel 通知
    const bucket = conversationsBySession.value[key]
    if (bucket?.messages.some((msg) => msg.role === 'assistant' && msg.status === 'streaming')) {
      return `legacy-${key}`
    }
    return undefined
  }

  /**
   * 判断执行状态是否仍处于可取消的运行/等待态。
   * @param state 执行状态
   * @returns 运行中或等待交互返回 true
   */
  function isExecutionActive(state: AcpExecutionState | undefined): boolean {
    return state === 'running' || state === 'waiting_permission' || state === 'waiting_answer'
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
   * 判断某会话当前是否处于可被「缺终态」收敛的运行 / 等待态：已跟踪状态或对话桶仍在执行 / 等待，
   * 或仍有流式助手占位消息。已落定终态（含刚收到的 completed/cancelled）不受订阅断开影响。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 需要进入结果待确认或可被 Node 状态校准返回 true
   */
  function isSessionPendingTerminal(storyId: string, sessionId: string): boolean {
    const tracked = getTrackedExecution(storyId, sessionId)
    const bucket = getConversation(storyId, sessionId)
    if (tracked && isExecutionTerminal(tracked.state)) return false
    if (bucket && isExecutionTerminal(bucket.executionState)) return false
    const trackedPending =
      tracked !== undefined &&
      (tracked.state === 'running' ||
        tracked.state === 'waiting_permission' ||
        tracked.state === 'waiting_answer')
    const conversationStreaming = Boolean(
      bucket?.messages.some((msg) => msg.role === 'assistant' && msg.status === 'streaming'),
    )
    return trackedPending || conversationStreaming
  }

  /**
   * 把某会话的未落定轮次标记为「结果待确认」（缺明确终态）：保留最后已知阶段与时间，
   * 不置成功、不自动重发。仅对仍处于运行 / 等待态或仍有流式占位的会话生效；可重复调用（幂等）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  function markSessionUnconfirmed(storyId: string, sessionId: string): void {
    if (!isSessionPendingTerminal(storyId, sessionId)) return
    const tracked = getTrackedExecution(storyId, sessionId)
    const bucket = getConversation(storyId, sessionId)
    const now = Date.now()
    setSessionExecution(storyId, sessionId, {
      ...(tracked ?? {
        storyId,
        sessionId,
        state: 'running' as AcpExecutionState,
        ...(bucket?.agentPhase ? { phase: bucket.agentPhase } : {}),
        ...(bucket?.executionToolName ? { toolName: bucket.executionToolName } : {}),
        ...(bucket?.executionPhaseStartedAt !== undefined
          ? { phaseStartedAt: bucket.executionPhaseStartedAt }
          : {}),
      }),
      state: 'unconfirmed',
      finishedAt: now,
      lastEventAt: tracked?.lastEventAt ?? now,
    })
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

  /** 页面级 SSE 在途连接控制器：同一目标最多一个在途连接 */
  let consoleSseAbortController: AbortController | null = null
  /** 页面级 SSE 待重试计时器：同一目标最多一个待重试计时器 */
  let consoleSseRetryTimer: ReturnType<typeof setTimeout> | null = null
  /** 连续重连序号（退避数组下标），连接稳定后重置 */
  let consoleSseRetryAttempt = 0
  /**
   * 本地页面级事件游标：服务端为整个控制台分配全局单调 sequence 与进程代次 generation，
   * 重连时携带，服务端据此在同一个序列边界只补发游标之后的事件。
   */
  let consoleSseCursor: { sequence: number; generation?: number } | null = null
  /** 本窗口已收到但可能尚未落入权威历史（/replay）的已知尾部：重新同步时合并，避免丢可见内容 */
  let consolePendingTail: Array<{
    storyId: string
    sessionId: string
    update: Record<string, unknown>
  }> = []
  /** 重新同步串行号：期间过期结果不覆盖较新结果 */
  let consoleResyncSeq = 0
  /** 主动退订令牌：每次主动退订/新开连接递增，过期连接的收尾不再安排重连 */
  let consoleSseToken = 0
  /** 页面级 SSE 已主动退订（实例停止/销毁）：不再由宿主挂载或后台轮次自动重建订阅 */
  let consoleSseRetired = false
  /**
   * 页面级 SSE 首包快照中按轮次归属的活动轮次更新缓冲（`storyId \0 sessionId \0 turnId` → update 列表）。
   * 刷新 / 重开时订阅先于会话打开建立：此时对话桶尚未由 `/replay` 重建，快照内当前轮次的
   * `session.update` 会随重建被覆盖丢失；先按轮次缓冲，打开会话确认 Node 跟踪该轮次后再回填。
   */
  const inflightTurnUpdates = new Map<string, Record<string, unknown>[]>()
  /** 单个进行中轮次最多缓冲的更新条数（超出淘汰最旧，防止长轮次无界增长） */
  const INFLIGHT_TURN_UPDATES_MAX = 400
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
   * 2. 本轮用户消息：取快照缓冲中该轮次的 `user_message_chunk`（上游尚未回显时无法得知原文，不臆造），
   *    按 messageId / 正文去重，不与历史消息重复；
   * 3. 把缓冲中属于该轮次（storyId + sessionId + turnId）的更新按到达顺序应用到本会话桶。
   * 不重发 `/prompt`、不推断完成：执行事实随后由 Node 状态与新增事件推进。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId Node 跟踪的活动轮次 ID
   * @param startedAt 轮次已知起始时间（缺省取当前时间）
   * @returns 是否找到了会话桶并完成恢复
   */
  function restoreInflightTurn(
    storyId: string,
    sessionId: string,
    turnId: string,
    startedAt: number,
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
    for (const update of updates) {
      if (update.sessionUpdate === 'user_message_chunk') {
        applySessionUpdate(bucket, update, { source: 'post' })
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
    reorderInflightUserMessages(bucket)
    return true
  }

  /**
   * 把紧跟在进行中助手占位之后的本轮用户消息挪到占位之前，保持「用户提问 → 助手回答」的对话顺序
   * （恢复时上游可能先推送正文、后回显用户消息）。只调整占位之后连续的用户消息，不动历史消息。
   * @param bucket 目标会话对话桶
   */
  function reorderInflightUserMessages(bucket: AcpConversationState): void {
    const placeholderIndex = bucket.messages.findIndex((msg) => msg.id === bucket.managedAssistantId)
    if (placeholderIndex < 0) return
    // 占位之后若已出现其他助手消息（如 compact），不重排，避免打乱既有顺序
    const trailing = bucket.messages.slice(placeholderIndex + 1)
    if (trailing.length === 0 || trailing.some((msg) => msg.role !== 'user')) return
    bucket.messages.splice(placeholderIndex + 1, trailing.length)
    bucket.messages.splice(placeholderIndex, 0, ...trailing)
  }

  /**
   * 清除待重试计时器（主动退订 / 实例停止 / 组件销毁时不再重连）。
   */
  function clearConsoleSseRetryTimer(): void {
    if (consoleSseRetryTimer !== null) {
      clearTimeout(consoleSseRetryTimer)
      consoleSseRetryTimer = null
    }
  }

  /**
   * 主动退订页面级 SSE：中止在途连接、清除待重试计时器，此后不再自动重连。
   * 主动退订与实例停止都不会触发重连，也不会把网络异常推断为上游停止。
   * @param options.reset 是否把连接状态复位为 idle 并清空缺口提示（实例停止/销毁时 true）
   */
  function stopConsoleEventStream(options: { reset?: boolean } = {}): void {
    consoleSseToken += 1
    if (options.reset) consoleSseRetired = true
    clearConsoleSseRetryTimer()
    consoleSseAbortController?.abort()
    consoleSseAbortController = null
    if (options.reset) {
      consoleConnection.value = 'idle'
      consoleConnectionNotice.value = ''
      consoleSseRetryAttempt = 0
      consoleSseCursor = null
      consolePendingTail = []
    }
  }

  /**
   * 记录一条当前会话的事件为「已知尾部」，供游标过期重新同步时与权威历史合并；
   * 只保留最近若干条，避免无界增长。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param update 归一化后的 session/update 负载
   */
  function recordConsolePendingTail(
    storyId: string,
    sessionId: string,
    update: Record<string, unknown>,
  ): void {
    consolePendingTail.push({ storyId, sessionId, update })
    if (consolePendingTail.length > 200)
      consolePendingTail.splice(0, consolePendingTail.length - 200)
  }

  /**
   * 游标过期或代次变化时自动重新同步当前会话：
   * 拉取权威历史（复用 `/replay`），合并尚未落入历史的已知尾部后一次性替换当前可见内容（不闪烁）；
   * 拉取失败时保留当前可见内容不清空，进入缺口提示（degraded）。
   * @returns 是否成功重新同步
   */
  async function resyncActiveSessionFromReplay(): Promise<boolean> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return true
    const seq = ++consoleResyncSeq
    consoleConnection.value = 'resyncing'
    try {
      const replayRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/replay`,
      )
      const replay = codeBuddySessionReplaySchema.parse(replayRaw)
      if (seq !== consoleResyncSeq) return true
      if (activeStoryId.value !== storyId || activeSessionId.value !== sessionId) return true
      const previous = getConversation(storyId, sessionId) ?? createEmptyConversationState()
      const rebuilt = buildConversationFromReplay(replay.events, previous.settings)
      // 已知尾部合并：重新应用到重建结果上（幂等去重），不丢已见内容
      const tail = consolePendingTail.filter(
        (item) => item.storyId === storyId && item.sessionId === sessionId,
      )
      for (const item of tail) {
        applySessionUpdate(rebuilt, item.update, { source: 'post', isReplay: true })
      }
      // 执行状态、取消观察等本地事实历史无法表达：原样保留
      if (previous.executionState) rebuilt.executionState = previous.executionState
      if (previous.executionPhaseStartedAt !== undefined) {
        rebuilt.executionPhaseStartedAt = previous.executionPhaseStartedAt
      }
      if (previous.executionToolName) rebuilt.executionToolName = previous.executionToolName
      if (previous.executionFinishedAt !== undefined) {
        rebuilt.executionFinishedAt = previous.executionFinishedAt
      }
      if (previous.managedAssistantId) rebuilt.managedAssistantId = previous.managedAssistantId
      if (previous.cancelStatus) rebuilt.cancelStatus = previous.cancelStatus
      if (previous.cancelError) rebuilt.cancelError = previous.cancelError
      if (previous.locallyCancelledAt !== undefined) {
        rebuilt.locallyCancelledAt = previous.locallyCancelledAt
      }
      if (previous.remoteStopReason) rebuilt.remoteStopReason = previous.remoteStopReason
      // 准备好后一次性替换该会话桶的可见内容（不清空草稿）
      setConversation(storyId, sessionId, rebuilt)
      consoleConnectionNotice.value = ''
      consoleConnection.value = 'open'
      return true
    } catch {
      if (seq !== consoleResyncSeq) return false
      // 无法补齐：保留当前可见内容，明确提示缺口
      consoleConnection.value = 'degraded'
      consoleConnectionNotice.value = '连接恢复后未能补齐遗漏事件，当前显示可能不完整'
      return false
    }
  }

  /**
   * 构造页面级 SSE 订阅地址：携带本地游标（服务端据此只补发游标之后的增量）。
   * @returns 带续传游标的地址；无游标时为裸地址（首次订阅）
   */
  function buildConsoleEventsUrl(): string {
    if (!consoleSseCursor) return '/api/v1/events'
    const params = new URLSearchParams({ afterSequence: String(consoleSseCursor.sequence) })
    if (consoleSseCursor.generation !== undefined) {
      params.set('generation', String(consoleSseCursor.generation))
    }
    return `/api/v1/events?${params.toString()}`
  }

  /**
   * 按指数退避安排下一次重连（1, 2, 4, 8, 16, 30 秒，封顶 30 秒）；同一目标只保留一个待重试计时器。
   * 等待与重连期间页面显示「正在恢复连接」，不推断上游已停止。
   */
  function scheduleConsoleReconnect(): void {
    // 已主动退订（实例停止/销毁）不再自动重连
    if (consoleSseRetired) return
    // 幂等：同一目标最多一个待重试计时器（重复调度不叠加）
    if (consoleSseRetryTimer !== null) return
    const delay =
      CONSOLE_SSE_BACKOFF_MS[Math.min(consoleSseRetryAttempt, CONSOLE_SSE_BACKOFF_MS.length - 1)]!
    consoleSseRetryAttempt += 1
    consoleConnection.value = 'reconnecting'
    consoleSseRetryTimer = setTimeout(() => {
      consoleSseRetryTimer = null
      openConsoleEventStream()
    }, delay)
  }

  /**
   * 订阅页面级 SSE：一条连接承载多需求多会话事件，按归属字段过滤后交给现有渲染函数。
   * 意外断开 / 读取失败按指数退避自动重连（携带本地游标）并恢复实时；
   * 主动退订、实例停止不重连；重连不重发提示词、不重发审批决策。
   */
  function startConsoleEventStream(): void {
    consoleSseRetired = false
    if (
      (consoleSseAbortController && !consoleSseAbortController.signal.aborted) ||
      consoleSseRetryTimer !== null
    ) {
      return
    }
    // 之前曾意外断开（有待重试状态）：新的订阅立即尝试一次，并显示「正在恢复连接」
    if (consoleSseRetryAttempt > 0) consoleConnection.value = 'reconnecting'
    // 本地已有游标时重连：沿用游标续传（服务端若判定游标过期/代次变化会先发 resync.required 再让客户端校准），
    // 避免把暂态断网当成永久缺口提前提示；首次订阅（无游标）直接走快照。
    openConsoleEventStream()
  }

  /**
   * 打开一次页面级 SSE 连接并消费至流结束或失败（首次订阅与退避重连共用）。
   * 结束后若为意外断开（未主动 abort）按指数退避安排下一次重连。
   */
  function openConsoleEventStream(): void {
    clearConsoleSseRetryTimer()
    const tokenId = ++consoleSseToken
    const controller = new AbortController()
    consoleSseAbortController = controller
    const token = readConsoleToken()
    const frame = createFrameCoalescer()
    const url = buildConsoleEventsUrl()
    void (async () => {
      try {
        const response = await fetch(url, {
          headers: {
            accept: 'text/event-stream',
            ...(token ? { 'x-devtask-token': token } : {}),
          },
          signal: controller.signal,
        })
        if (!response.ok || !response.body) {
          throw new AcpRpcCallError(`Console events unavailable (HTTP ${response.status}).`)
        }
        consoleConnection.value = 'open'
        void refreshConsoleSessionStatus()
        // 稳定判定：持续存活超过阈值后重置退避序号（由独立计时器触发，不依赖消息到达）
        const stabilityTimer = setTimeout(() => {
          if (consoleSseAbortController === controller && !controller.signal.aborted) {
            consoleSseRetryAttempt = 0
          }
        }, CONSOLE_SSE_STABLE_MS)
        try {
          await consumeAcpSseStream(
            response,
            (msg) => {
              const event = msg as unknown as ConsoleEventPayload
              const streamControl = (event as { stream?: string }).stream
              // 订阅控制事件：快照边界游标 / 需要重新同步（缺口提示）；不占会话序号
              if (streamControl === 'snapshot' || streamControl === 'resync.required') {
                const cursor = (event as { cursor?: { sequence?: number; generation?: number } })
                  .cursor
                if (typeof cursor?.sequence === 'number') {
                  consoleSseCursor = {
                    sequence: cursor.sequence,
                    ...(typeof cursor.generation === 'number'
                      ? { generation: cursor.generation }
                      : {}),
                  }
                }
                if (streamControl === 'resync.required') {
                  // 游标过期 / 代次变化：不清空当前内容；服务端随后的快照与增量将继续送达，
                  // 同时拉取权威历史并合并已知尾部自动重新同步（下一次重连不再携带旧游标）。
                  consoleConnectionNotice.value = ''
                  consoleSseCursor = null
                  void resyncActiveSessionFromReplay()
                }
                return
              }
              if (!event.storyId || !event.sessionId || !event.type) return
              // Node 归并后的事件带全局单调序号与代次：按全局游标去重并推进本地游标
              const eventSequence = event.sequence
              const eventGeneration = (event as { generation?: number }).generation
              if (typeof eventSequence === 'number') {
                // 同代次：按全局游标去重（跨会话统一递增）；代次变化：接受新代次并重置游标
                const sameGeneration =
                  consoleSseCursor?.generation === undefined ||
                  eventGeneration === undefined ||
                  consoleSseCursor.generation === eventGeneration
                if (
                  sameGeneration &&
                  consoleSseCursor &&
                  eventSequence <= consoleSseCursor.sequence
                ) {
                  return
                }
                consoleSseCursor =
                  sameGeneration && consoleSseCursor
                    ? { ...consoleSseCursor, sequence: eventSequence }
                    : {
                        sequence: eventSequence,
                        ...(typeof eventGeneration === 'number'
                          ? { generation: eventGeneration }
                          : {}),
                      }
                if (eventGeneration === undefined) {
                  // 旧服务无代次：维持原有按会话序号去重
                  if (eventSequence <= lastConsoleEventSequence) return
                  lastConsoleEventSequence = eventSequence
                }
              }
              // 带归属字段即证明对端为控制台事件流；旧代理流无这些字段，不启用托管路径。
              consoleEventsAvailable = true
              const isExecutionEvent =
                event.type === 'turn.accepted' ||
                event.type === 'turn.status' ||
                event.type === 'turn.finished' ||
                event.type === 'turn.cancel_requested'
              if (event.type === 'turn.cancel_requested') {
                // 多窗口共享的取消观察：requested 表示已请求，unconfirmed 表示远端未确认（不得宣称已停止）
                frame.push(() => handleCancelRequestedEvent(event))
                return
              }
              if (event.type === 'turn.settings') {
                // Node 托管设置结果（模型 / 权限模式 / 配置项）实时同步：按 sessionId 归属写入对应会话桶，不串话
                frame.push(() => handleSettingEvent(event))
                return
              }
              if (event.type === 'interaction.resolved') {
                // 多窗口共享的审批/提问处理结果：同步收起已处理项，不重发决策
                frame.push(() => handleInteractionResolvedEvent(event))
                return
              }
              if (event.type === 'turn.interaction') {
                // Node 保存的待处理交互增量（新增 / 变化 / 空列表）：与恢复共用同一列表同步
                frame.push(() => handleTurnInteractionEvent(event))
                return
              }
              if (isExecutionEvent) {
                frame.push(() => handleExecutionEvent(event))
              }
              // 记录该会话所属轮次（恢复后提交审批决策时校验轮次所属）
              {
                const { storyId, sessionId } = event
                const turnId = event.turnId || event.execution?.turnId
                if (turnId) turnIdBySession.set(sessionExecKey(storyId, sessionId), turnId)
              }
              // 归属由事件自带的 storyId/sessionId 决定，而不是当前选中的会话：
              // 后台会话的更新仍写入它自己的桶，只在切回时展示，不串入当前视图。
              if (event.type === 'session.update' && event.update) {
                const { storyId, sessionId } = event
                const update = event.update
                recordConsolePendingTail(storyId, sessionId, update)
                // 带轮次归属的更新同时按轮次缓冲：刷新/重开时订阅先于打开建立，快照内当前轮次内容
                // 会被随后的 /replay 重建覆盖，打开会话确认 Node 跟踪该轮次后从缓冲回填
                const updateTurnId = event.turnId || event.execution?.turnId
                const hasTurnId = typeof updateTurnId === 'string' && Boolean(updateTurnId)
                // 打开会话时快照尚未到达的进行中轮次（订阅晚于打开）：本条缓冲后由帧内逻辑补做恢复；
                // 恢复会把缓冲（含本条）应用到新建占位，随后下方常规应用按 messageId / 内容去重为空操作
                const pendingRestore = hasTurnId
                  ? pendingInflightRestore.get(sessionExecKey(storyId, sessionId))
                  : undefined
                const restoreBeforeApply =
                  Boolean(pendingRestore) &&
                  pendingRestore!.turnId === updateTurnId &&
                  Boolean(getConversation(storyId, sessionId))
                if (hasTurnId) {
                  bufferInflightTurnUpdate(storyId, sessionId, updateTurnId as string, update)
                }
                frame.push(() => {
                  const bucket = ensureConversation(storyId, sessionId)
                  if (restoreBeforeApply) {
                    restoreInflightTurn(
                      storyId,
                      sessionId,
                      updateTurnId as string,
                      pendingRestore!.startedAt,
                    )
                  }
                  syncSessionResetId(update, storyId, sessionId)
                  applySessionUpdate(bucket, update, { source: 'post' })
                  // 进行中轮次的用户回显晚于占位到达：挪到占位之前，保持对话顺序
                  if (hasTurnId && resolveManagedAssistant(bucket)) reorderInflightUserMessages(bucket)
                  // 仅当前视图且用户上翻阅读时累计新内容提示；后台会话不打扰当前视图
                  if (isActiveSession(storyId, sessionId) && !scrollAtBottom.value) {
                    unseenUpdateCount.value += 1
                  }
                })
              }
              if (event.type === 'turn.finished' && event.turnId) {
                // 兼容：未携带 execution 字段的终态事件仍按 status 收敛占位消息
                const { storyId, sessionId, turnId } = event
                frame.push(() => {
                  if (isExecutionStateValue(event.status)) return
                  const managed = managedTurns.get(turnId!)
                  if (!managed) return
                  const bucket = getConversation(storyId, sessionId)
                  const target = bucket?.messages.find(
                    (msg) => msg.id === managed.assistantId && msg.status === 'streaming',
                  )
                  if (target) target.status = event.status === 'error' ? 'error' : 'done'
                  managedTurns.delete(turnId!)
                })
              }
            },
            controller.signal,
          )
        } finally {
          clearTimeout(stabilityTimer)
        }
        // 先把队列中照常落定的终态/阶段事件，再以 Node 跟踪状态校准未收敛轮次的真实执行状态
        frame.flushNow()
        // 流正常结束（无异常抛出）但仍有未收敛轮次：SSE 断开不直接判定成功或待确认，
        // 以 Node 跟踪状态 / 单会话状态核对后再决定是否进入结果待确认
        if (!controller.signal.aborted) {
          void reconcileAfterStreamDisconnect()
        }
      } catch {
        // 页面级订阅断开不中止上游轮次：先显示「正在恢复连接」并保留既有内容；
        // 以 Node 跟踪状态 / 状态快照校准，只有 Node 确实无法确认时才进入「结果待确认」
        frame.flushNow()
        if (!controller.signal.aborted) {
          consoleConnection.value = 'reconnecting'
          void reconcileAfterStreamDisconnect()
        }
      } finally {
        frame.flushNow()
        if (consoleSseAbortController === controller) consoleSseAbortController = null
        // 主动退订（abort / 令牌失效）或实例停止不重连；意外断开 / 读取失败 / 连不上进入退避重连
        if (!controller.signal.aborted && tokenId === consoleSseToken && !consoleSseRetired) {
          scheduleConsoleReconnect()
        }
      }
    })()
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
   * 判断 resume / load 结果是否携带任何会话配置（模型 / 模式 / 配置项任一字段）。
   * @param result session/resume 或 session/load 的 result（未知类型按无配置处理）
   * @returns 携带任一配置字段返回 true
   */
  function hasAnySessionConfig(result: unknown): boolean {
    return (
      typeof result === 'object' &&
      result !== null &&
      ('models' in result || 'modes' in result || 'configOptions' in result)
    )
  }

  /**
   * 判断会话设置对象是否已含任何可展示的配置（模型 / 模式 / 配置项任一非空）。
   * @param settings 会话设置
   * @returns 已含任一配置返回 true
   */
  function hasAnySessionConfigSettings(settings: AcpSessionSettings): boolean {
    return (
      settings.availableModels.length > 0 ||
      settings.availableModes.length > 0 ||
      settings.configOptions.length > 0
    )
  }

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
  const connecting = ref(false)
  /** 本窗口在途托管发送（受理请求尚未返回）：全局只允许一个主动生成轮次 */
  const sending = ref(false)
  const cancelling = ref(false)
  const actionError = ref('')
  const settingBusy = ref(false)

  /** 每个 Story 复用一条 ACP 连接 */
  const connectionsByStory = new Map<
    string,
    { connectionId: string; initialized: boolean; managed?: boolean }
  >()
  /**
   * 已成功加载过会话列表的 Story 集合，仅用于点击选中时的按需加载去重。
   * 与 sessionsLoadingByStory（仅表示请求在途）区分：loading 为 false 不代表已加载过。
   */
  const sessionsLoadedByStory = new Set<string>()
  let notifyAbortController: AbortController | null = null
  let notifyStoryId: string | null = null
  let promptAbortController: AbortController | null = null
  let consoleEventsAvailable: boolean | undefined
  /** 已消费的控制台事件序号：同一会话的重复推送与快照回放不再重复渲染 */
  let lastConsoleEventSequence = 0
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
  /** 延后运行态恢复请求：在途轮次占用连接时打开其他会话，仅回放渲染、待轮次落定后最多尝试一次 resume */
  let pendingResumeAfterIdle: {
    storyId: string
    sessionId: string
    conflictKey: string
    attempts: number
  } | null = null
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
      phaseLabel: label?.label ?? null,
      tone: label?.tone ?? null,
    }
  })

  /**
   * 在尚未创建会话的草稿态（如首次进入实例对话）提前建立 ACP 连接，
   * 触发服务端推送 `available_commands_update`，让输入 `/` 时菜单有数据。
   * 仅在已聚焦 Story 且尚无会话时执行，失败静默忽略（不影响发送时再建连）。
   * @param storyId Story 标识
   */
  async function warmupCommandCatalog(storyId: string): Promise<void> {
    if (!storyId || activeStoryId.value !== storyId || activeSessionId.value) return
    try {
      const connectionId = await ensureAcpConnection(storyId)
      void connectionId
    } catch {
      // 预热失败由后续真实发送流程容错
    }
  }

  /**
   * 外部客户端正在占用当前会话写锁时提示用户（仍允许查看或轻量投递 reply）。
   */
  const writerOccupiedByExternal = computed(() => {
    const live = activeLiveSession.value
    if (!live || !activeSessionId.value) return false
    return (
      live.writerOccupied &&
      live.sessionId === activeSessionId.value &&
      !connectionsByStory.has(activeStoryId.value ?? '')
    )
  })

  function nextRpcId(): number {
    rpcIdCounter += 1
    return rpcIdCounter
  }

  /**
   * 判断错误是否为 ACP/RPC 的「方法不存在」数值错误码 `-32601`。
   * 只有数值错误码才允许回退 session/load；其他错误（含无错误码的 HTTP 错误）不得切换路径。
   * @param error 抛出的错误对象
   * @returns 是 -32601 返回 true
   */
  function isMethodNotFoundError(error: unknown): boolean {
    return error instanceof AcpRpcCallError && error.code === -32601
  }

  /**
   * 查询某会话在 Node 侧的跟踪状态；旧服务（404）或网络失败时返回 undefined。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 状态载荷或 undefined
   */
  async function fetchSessionNodeStatus(
    storyId: string,
    sessionId: string,
  ): Promise<SessionNodeStatusPayload | undefined> {
    try {
      const raw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/status`,
      )
      if (typeof raw !== 'object' || raw === null) return undefined
      return raw as SessionNodeStatusPayload
    } catch {
      return undefined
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
    }
    setSessionExecution(storyId, sessionId, next)
    if (next.turnId) turnIdBySession.set(sessionExecKey(storyId, sessionId), next.turnId)
    const bucket = getConversation(storyId, sessionId)
    if (!bucket) return
    bucket.executionState = next.state
    if (next.phase) bucket.agentPhase = next.phase
    if (next.phaseStartedAt !== undefined) bucket.executionPhaseStartedAt = next.phaseStartedAt
    if (next.toolName) bucket.executionToolName = next.toolName
    if (next.finishedAt !== undefined) bucket.executionFinishedAt = next.finishedAt
  }

  /**
   * 底层调用 `POST /api/v1/stories/:storyId/acp` 并解析 SSE 流中的 JSON-RPC 响应。
   * 错误出口：
   * - HTTP 非 2xx：抛 `AcpRpcCallError`（无 JSON-RPC 错误码，code 缺省；上游错误消息优先）；
   * - 响应带 JSON-RPC `error`（流内 result 或非 SSE JSON 回执）：抛 `AcpRpcCallError`，数值 `code` 原样保留
   *   （供 `isMethodNotFoundError` 仅在 `-32601` 时回退 `session/load`）；
   * - 网络异常 / 中止：原样抛出（调用方按 AbortError 收尾）。
   * @param storyId 需求 ID
   * @param connectionId 本次使用的 ACP 连接 ID
   * @param method JSON-RPC 方法名
   * @param params 方法参数
   * @param options 中止信号 / 是否通知（无 id）/ 更新归属会话
   * @returns JSON-RPC result 载荷
   */
  async function callAcpRpc(
    storyId: string,
    connectionId: string,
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
        'acp-connection-id': connectionId,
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
    // 帧级合并：SSE 一帧内到达的多条 session/update 合并为一次状态写入，减少重渲染
    const frame = createFrameCoalescer()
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
              // 归属到目标会话桶（sendPrompt 可能已切换 activeSessionId，按目标会话写入）
              const targetStory = storyId
              const targetSession =
                (options as { sessionId?: string }).sessionId ?? activeSessionId.value ?? ''
              frame.push(() => {
                if (!targetSession) return
                syncSessionResetId(update, targetStory, targetSession)
                // POST /acp 响应流为有序主数据源，标记 source 供前端优先采用其分片序列
                applySessionUpdate(ensureConversation(targetStory, targetSession), update, {
                  isReplay: isReplayUpdate,
                  source: 'post',
                })
              })
            }
            return
          }
          if (requestId !== undefined && msg.id === requestId) {
            if ('error' in msg && typeof msg.error === 'object' && msg.error !== null) {
              rpcResult = { error: msg.error as AcpRpcResult['error'] }
            } else {
              rpcResult = { result: msg.result }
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

  function startNotificationStream(storyId: string, connectionId: string): void {
    if (
      notifyStoryId === storyId &&
      notifyAbortController &&
      !notifyAbortController.signal.aborted
    ) {
      return
    }
    notifyAbortController?.abort()
    const controller = new AbortController()
    notifyAbortController = controller
    notifyStoryId = storyId

    const token = readConsoleToken()
    void (async () => {
      try {
        const response = await fetch(`/api/v1/stories/${encodeURIComponent(storyId)}/acp`, {
          method: 'GET',
          headers: {
            'acp-connection-id': connectionId,
            ...(token ? { 'x-devtask-token': token } : {}),
          },
          signal: controller.signal,
        })
        if (!response.ok || !response.body) return
        // 通知通道可能一轮推送大量事件（含 team 成员流），同样做帧级合并
        const notifyFrame = createFrameCoalescer()
        try {
          await consumeAcpSseStream(
            response,
            (msg) => {
              if (
                msg.method !== 'session/update' ||
                typeof msg.params !== 'object' ||
                msg.params === null
              ) {
                return
              }
              const p = msg.params as { sessionId?: string; update?: Record<string, unknown> }
              if (!p.update) return
              const update = p.update
              const sessionId = p.sessionId
              notifyFrame.push(() => {
                // 归属到事件自带的会话桶（不再仅限当前选中会话）：切回后可见后台更新
                if (!sessionId) return
                syncSessionResetId(update, storyId, sessionId)
                // GET /acp 通知流为补充/补丁来源，可能乱序或重复到达
                applySessionUpdate(ensureConversation(storyId, sessionId), update, {
                  source: 'notify',
                })
                // 收到自动标题更新时同步左侧列表
                if (
                  update.sessionUpdate === 'session_info_update' &&
                  typeof update.title === 'string' &&
                  update.title
                ) {
                  updateLocalSessionTitle(storyId, sessionId, update.title)
                }
              })
            },
            controller.signal,
          )
        } finally {
          notifyFrame.flushNow()
        }
      } catch {
        // 通知通道断开或取消时静默收尾，由下次 RPC 按需重连
      }
    })()
  }

  function updateLocalSessionTitle(storyId: string, sessionId: string, name: string): void {
    if (!sessionId) return
    const list = sessionsByStory.value[storyId]
    if (!list) return
    sessionsByStory.value = {
      ...sessionsByStory.value,
      [storyId]: list.map((item) => (item.id === sessionId ? { ...item, name } : item)),
    }
  }

  /**
   * 判断 `/acp/connect` 响应是否为 Node 托管连接（`{ connectionId, managed: true }`）。
   * 托管响应不含标准 connect 的 `instanceId` 等字段，因此不走完整 `acpConnectResponseSchema`
   * （旧代理响应仍按标准 schema 校验，保持原有错误语义）。
   * @param raw 接口原始响应
   * @returns 是托管连接响应（且带有效 connectionId）返回 true
   */
  function isManagedConnectPayload(raw: unknown): raw is { connectionId: string; managed: true } {
    if (typeof raw !== 'object' || raw === null) return false
    const record = raw as Record<string, unknown>
    return (
      record.managed === true &&
      typeof record.connectionId === 'string' &&
      record.connectionId.length > 0
    )
  }

  async function ensureAcpConnection(storyId: string): Promise<string> {
    const cached = connectionsByStory.get(storyId)
    if (cached?.initialized) {
      // 托管连接由 Node 持有并消费通知流：真实实例只允许一个 ACP 连接，浏览器不得再开旧 GET 通知流
      if (!cached.managed) startNotificationStream(storyId, cached.connectionId)
      return cached.connectionId
    }

    connecting.value = true
    try {
      const rawConnect = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/acp/connect`,
        { method: 'POST' },
      )
      // 先识别托管连接（Node 已完成 connect + initialize）：此时响应只含 `connectionId + managed`，
      // 不再重复 initialize（真实实例会回 400 already initialized），
      // 也不再启动旧浏览器通知流（上游只允许一个 ACP 客户端连接，重复 GET 会触发 409 导致连接被重建）。
      if (isManagedConnectPayload(rawConnect)) {
        const connectionId = rawConnect.connectionId
        connectionsByStory.set(storyId, { connectionId, initialized: true, managed: true })
        return connectionId
      }
      const parsedConnect = acpConnectResponseSchema.parse(rawConnect)
      const { connectionId } = parsedConnect
      connectionsByStory.set(storyId, { connectionId, initialized: false })
      await callAcpRpc(storyId, connectionId, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'DevTaskConsole', version: '1.0.0' },
        clientCapabilities: {},
      })
      connectionsByStory.set(storyId, { connectionId, initialized: true })
      startNotificationStream(storyId, connectionId)
      return connectionId
    } catch (error) {
      connectionsByStory.delete(storyId)
      throw error
    } finally {
      connecting.value = false
    }
  }

  async function disconnectAcp(
    storyId: string,
    options: { keepalive?: boolean } = {},
  ): Promise<void> {
    const cached = connectionsByStory.get(storyId)
    connectionsByStory.delete(storyId)
    if (notifyStoryId === storyId) {
      notifyAbortController?.abort()
      notifyAbortController = null
      notifyStoryId = null
    }
    if (!cached) return
    const token = readConsoleToken()
    try {
      await fetch(`/api/v1/stories/${encodeURIComponent(storyId)}/acp`, {
        method: 'DELETE',
        headers: {
          'acp-connection-id': cached.connectionId,
          ...(token ? { 'x-devtask-token': token } : {}),
        },
        ...(options.keepalive ? { keepalive: true } : {}),
      })
    } catch {
      // 释放失败忽略，服务端连接会随超时回收
    }
  }

  /**
   * 加载某个 Story 的会话列表；live 状态默认拉取，可通过 includeLive 关闭。
   * @param storyId Story 标识
   * @param options.includeLive 是否同时请求 /sessions/live，默认 true 兼容历史调用
   */
  async function loadStorySessions(
    storyId: string,
    options: { includeLive?: boolean } = {},
  ): Promise<void> {
    const { includeLive = true } = options
    sessionsLoadingByStory.value = { ...sessionsLoadingByStory.value, [storyId]: true }
    sessionsErrorByStory.value = { ...sessionsErrorByStory.value, [storyId]: '' }
    try {
      // 会话列表始终加载；live 状态按需请求，失败时静默忽略。
      const listRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions`,
      )
      const parsed = codeBuddySessionListResponseSchema.parse(listRaw)
      sessionsByStory.value = { ...sessionsByStory.value, [storyId]: parsed.sessions }
      sessionsLoadedByStory.add(storyId)
      if (includeLive) {
        const liveRaw = await apiRequest<unknown>(
          `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/live`,
        ).catch(() => undefined)
        if (liveRaw) {
          const liveParsed = codeBuddyLiveSessionSchema.safeParse(liveRaw)
          if (liveParsed.success) {
            liveSessionByStory.value = { ...liveSessionByStory.value, [storyId]: liveParsed.data }
          }
        }
      }
    } catch (cause) {
      sessionsErrorByStory.value = {
        ...sessionsErrorByStory.value,
        [storyId]: cause instanceof Error ? cause.message : '读取会话列表失败。',
      }
    } finally {
      sessionsLoadingByStory.value = { ...sessionsLoadingByStory.value, [storyId]: false }
    }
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
    // 清理需求：释放该需求下全部会话状态（消息、草稿、用量、执行标记、轮次映射）
    purgeStoryState(storyId)
    void disconnectAcp(storyId)
    if (activeStoryId.value === storyId) {
      resetActiveConversation()
    }
    // 实例停止 / 清空：主动退订页面级 SSE 并复位（不触发自动重连，不推断上游状态）
    stopConsoleEventStream({ reset: true })
  }

  function resetActiveConversation(): void {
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
  }

  /**
   * 聚焦某个 Story（进入「新建对话」草稿态或准备聊天；若指定 cwd 则记住以便 session/new 使用）。
   * 不销毁其它会话的状态桶，只切换当前视图。
   */
  function focusStoryWorkspace(storyId: string, cwd = ''): void {
    activeStoryId.value = storyId
    activeCwd.value = cwd
    activeSessionId.value = null
    actionError.value = ''
    unseenUpdateCount.value = 0
    scrollAtBottom.value = true
  }

  /**
   * 创建全新的 ACP 会话并直接激活，适合手动点「+ 新建会话」。
   */
  async function createNewSession(storyId: string, cwd = ''): Promise<string | null> {
    activeStoryId.value = storyId
    if (cwd) activeCwd.value = cwd
    activeSessionId.value = null
    actionError.value = ''

    try {
      const connectionId = await ensureAcpConnection(storyId)
      const params: Record<string, unknown> = { mcpServers: [] }
      if (activeCwd.value) params.cwd = activeCwd.value
      const { result } = await callAcpRpc(storyId, connectionId, 'session/new', params)
      const sessionId =
        result && typeof result === 'object' && 'sessionId' in result
          ? String((result as { sessionId: unknown }).sessionId ?? '')
          : ''
      if (!sessionId) throw new AcpRpcCallError('ACP session/new did not return a sessionId.')
      activeSessionId.value = sessionId
      ensureConversation(storyId, sessionId).settings = applySessionInitResult(
        createEmptyAcpSettings(),
        result,
      )
      await loadStorySessions(storyId, { includeLive: false })
      return sessionId
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '新建会话失败。'
      return null
    }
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
  async function openSession(storyId: string, sessionId: string, cwd = ''): Promise<void> {
    const seq = ++openSequence
    // 打开其他会话：此前延后的运行态恢复只对原目标会话有效，切走后放弃（避免对用户已离开的会话发 resume）
    if (
      pendingResumeAfterIdle &&
      (pendingResumeAfterIdle.storyId !== storyId || pendingResumeAfterIdle.sessionId !== sessionId)
    ) {
      pendingResumeAfterIdle = null
    }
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
    )
      .then((costRaw) => {
        if (seq !== openSequence) return
        const parsedCost = codeBuddySessionCostSchema.safeParse(costRaw)
        if (parsedCost.success) setSessionCost(storyId, sessionId, parsedCost.data)
      })
      .catch(() => undefined)

    try {
      // 先查询 Node 已跟踪状态（只读内存，不访问上游），用于判断是否可直接复用活动轮次
      const nodeStatus = await fetchSessionNodeStatus(storyId, sessionId)
      if (seq !== openSequence) return

      // 历史先展示：仅首次进入或桶内无内容时应用 /replay，避免二次回放闪烁；
      // 快速切换时迟到的 replay 结果由上方序号守卫丢弃，不覆盖新会话。
      const replayRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/replay`,
      )
      if (seq !== openSequence) return
      const replay = codeBuddySessionReplaySchema.parse(replayRaw)
      // 深链 / 书签直接进入时实例服务列表可能尚未加载（视图层拿不到 cwd）：
      // 上游 session/resume 要求 cwd 必填，从权威回放响应补齐，避免 -32602 Invalid params
      if (!activeCwd.value && replay.cwd) activeCwd.value = replay.cwd
      // 历史只用于首次展示与会话校准：切回已由实时事件采集过的会话时保留其桶内最新内容，
      // 避免用较旧/为空的 /replay 覆盖切回前已采集的后台消息与流式状态（不闪空、不丢进度）
      const hasLiveContent = bucket.messages.length > 0
      const alreadyFresh = openSessionFreshKeys.has(sessionExecKey(storyId, sessionId))
      if (!hasLiveContent) {
        const rebuilt = buildConversationFromReplay(replay.events, bucket.settings)
        if (bucket.executionState) rebuilt.executionState = bucket.executionState
        if (bucket.executionPhaseStartedAt !== undefined) {
          rebuilt.executionPhaseStartedAt = bucket.executionPhaseStartedAt
        }
        if (bucket.usage) rebuilt.usage = bucket.usage
        if (bucket.managedAssistantId) rebuilt.managedAssistantId = bucket.managedAssistantId
        setConversation(storyId, sessionId, rebuilt)
      } else if (!alreadyFresh && replay.events.length > 0) {
        // 桶内已有内容但并非本窗口打开过（例如切换到未打开过的会话后有后台更新）：
        // 以权威历史为底合并，保留已知执行事实；不清空草稿
        const rebuilt = buildConversationFromReplay(replay.events, bucket.settings)
        if (bucket.executionState) rebuilt.executionState = bucket.executionState
        if (bucket.executionPhaseStartedAt !== undefined) {
          rebuilt.executionPhaseStartedAt = bucket.executionPhaseStartedAt
        }
        if (bucket.executionToolName) rebuilt.executionToolName = bucket.executionToolName
        if (bucket.usage) rebuilt.usage = bucket.usage
        if (bucket.managedAssistantId) rebuilt.managedAssistantId = bucket.managedAssistantId
        if (bucket.cancelStatus) rebuilt.cancelStatus = bucket.cancelStatus
        if (bucket.cancelError) rebuilt.cancelError = bucket.cancelError
        if (bucket.remoteStopReason) rebuilt.remoteStopReason = bucket.remoteStopReason
        setConversation(storyId, sessionId, rebuilt)
      }
      openSessionFreshKeys.add(sessionExecKey(storyId, sessionId))
      historyLoading.value = false
      // 恢复 Node 保存的待处理审批 / 提问（只读 /status，不访问上游、不重发任何决策；空或失效项不恢复）
      void restorePendingInteractions(storyId, sessionId, seq)

      // 由本控制台持续跟踪的活动轮次直接复用 Node 状态：不重复 session/resume 或 session/load
      if (nodeStatus?.tracked) {
        if (seq !== openSequence) return
        // 进行中的轮次：/replay 只含已落入上游历史的旧轮次，恢复本轮用户消息、助手占位与缓冲内已收内容
        const trackedTurn = nodeStatus.turn
        if (
          typeof trackedTurn?.turnId === 'string' &&
          trackedTurn.turnId &&
          isExecutionStateValue(trackedTurn.state) &&
          isExecutionActive(trackedTurn.state)
        ) {
          restoreInflightTurn(
            storyId,
            sessionId,
            trackedTurn.turnId,
            typeof trackedTurn.phaseStartedAt === 'number' ? trackedTurn.phaseStartedAt : Date.now(),
          )
        }
        // 执行事实以 Node 已跟踪状态为准（在恢复占位后写入，阶段 / 工具 / 起始时间不被覆盖）
        applyNodeSessionStatus(storyId, sessionId, nodeStatus)
        // 既有 ACP 连接仍按需建立（用于旧路径回退/取消等），但不触发 resume/load
        await ensureAcpConnection(storyId)
        return
      }

      // 同一 ACP 连接上存在在途活动轮次（本窗口正在生成的 A，或其他窗口 / Node 仍在跟踪的轮次）：
      // 上游对同一连接的并发 session/resume、session/load 会打断在途 POST（提前 EOF / 停在中转）；
      // 因此打开其他会话只读回放渲染，不触发 resume/load，恢复运行态延后到在途轮次落定之后。
      const inflightKey = findInflightSessionKeyInStory(storyId)
      if (inflightKey) {
        deferResumeUntilIdle(storyId, sessionId, inflightKey)
        return
      }

      // 接管 ACP 运行态以支持流式追问与模型/模式切换
      await resumeSessionRuntime(storyId, sessionId, seq)
    } catch (cause) {
      if (seq !== openSequence) return
      // replay 失败不清空已加载的会话列表与骨架，仅记录错误提示
      actionError.value = cause instanceof Error ? cause.message : '加载会话失败。'
    } finally {
      if (seq === openSequence) historyLoading.value = false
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
   */
  async function resumeSessionRuntime(
    storyId: string,
    sessionId: string,
    seq: number,
  ): Promise<void> {
    const connectionId = await ensureAcpConnection(storyId)
    if (seq !== openSequence) return
    const resumeParams: Record<string, unknown> = { sessionId }
    if (activeCwd.value) resumeParams.cwd = activeCwd.value
    try {
      const { result } = await callAcpRpc(storyId, connectionId, 'session/resume', resumeParams, {
        sessionId,
      })
      if (seq !== openSequence) return
      // 以当前对话桶为准（而非打开时捕获的引用）：/replay 重建会替换桶对象，
      // 写入旧引用会让设置区静默为空（刷新后打开历史会话偶发设置区空白）
      const current = ensureConversation(storyId, sessionId)
      current.settings = applySessionInitResult(current.settings, result)
      // resume 成功但未返回任何配置且会话原本也没有配置：标记为不可用，供页面给出可见提示而非静默空白
      setSettingsUnavailable(
        storyId,
        sessionId,
        !hasAnySessionConfig(result) && !hasAnySessionConfigSettings(current.settings),
      )
    } catch (resumeError) {
      // 仅数值错误码 -32601（方法不支持）时回退一次 session/load；其他错误保留历史并提示
      if (seq !== openSequence) return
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
      if (activeCwd.value) loadParams.cwd = activeCwd.value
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
        const { result } = await callAcpRpc(storyId, connectionId, 'session/load', loadParams, {
          sessionId,
        })
        if (seq !== openSequence) return
        const loaded = ensureConversation(storyId, sessionId)
        loaded.settings = applySessionInitResult(loaded.settings, result)
        // 历史回放区间内事件不作为实时部分展示：已由 /replay 展示的历史保留且不重复
        for (const msg of loaded.messages) {
          if (msg.role === 'assistant' && msg.status === 'streaming') msg.status = 'done'
        }
      } catch (loadError) {
        if (seq === openSequence) setConversation(storyId, sessionId, replaySnapshot)
        if (seq === openSequence) {
          actionError.value = loadError instanceof Error ? loadError.message : '加载会话失败。'
        }
      }
    }
  }

  /**
   * 延后运行态恢复：在途轮次占用同一连接时，打开其他会话只读回放渲染、不触发 resume/load；
   * 待该在途轮次落定终态、且用户仍停留在目标会话、Node 也未再跟踪目标会话时，再尝试一次
   * `session/resume`（仅一次，不循环）。期间用户切走或目标会话已由 Node 跟踪则放弃，不打扰阅读。
   * @param storyId 需求 ID
   * @param sessionId 目标会话 ID
   * @param conflictKey 当时在途轮次所属会话键
   */
  function deferResumeUntilIdle(storyId: string, sessionId: string, conflictKey: string): void {
    pendingResumeAfterIdle = { storyId, sessionId, conflictKey, attempts: 0 }
  }

  /**
   * 在途轮次落定后尝试兑现延后的运行态恢复（仅一次）：仍停留在目标会话、Node 未再跟踪该会话、
   * 且目标会话没有在途轮次时，走一次正常的 `session/resume`（-32601 仍回退一次 `session/load`）。
   * @param storyId 已落定轮次所属需求
   * @param sessionId 已落定轮次所属会话
   */
  function tryDeferredResume(storyId: string, sessionId: string): void {
    const pending = pendingResumeAfterIdle
    if (!pending || pending.attempts > 0) return
    if (pending.storyId !== storyId || pending.conflictKey !== sessionExecKey(storyId, sessionId)) {
      return
    }
    pending.attempts += 1
    const targetStory = pending.storyId
    const targetSession = pending.sessionId
    if (!isActiveSession(targetStory, targetSession)) {
      pendingResumeAfterIdle = null
      return
    }
    if (sending.value || isSessionGenerating(targetStory, targetSession)) {
      pendingResumeAfterIdle = null
      return
    }
    if (findInflightSessionKeyInStory(targetStory)) return
    pendingResumeAfterIdle = null
    // 捕获当前打开序号：期间用户再次切换会话（序号变化）或对话被重建时不写入，避免串话。
    const seq = openSequence
    void (async () => {
      try {
        const nodeStatus = await fetchSessionNodeStatus(targetStory, targetSession)
        if (seq !== openSequence || !isActiveSession(targetStory, targetSession)) return
        if (nodeStatus?.tracked) {
          // Node 已持续跟踪该会话：直接复用其状态，不再 resume/load
          applyNodeSessionStatus(targetStory, targetSession, nodeStatus)
          return
        }
        if (findInflightSessionKeyInStory(targetStory)) return
        // 延后恢复发生在较晚时刻：以现有对话桶（而非打开时的旧引用）承载初始化结果
        const current = getConversation(targetStory, targetSession)
        if (!current) return
        await resumeSessionRuntime(targetStory, targetSession, seq)
      } catch {
        // 延后恢复失败保持历史可见，不打断阅读、不重试
      }
    })()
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

/** 托管发送 409 的 error.code → 中文提示：按冲突原因给出可执行的下一步 */
const PROMPT_CONFLICT_MESSAGES: Record<string, string> = {
  PROMPT_CONTENT_CONFLICT: '发送标识冲突：同一发送标识已用于不同内容，请重新发送',
  PROMPT_TURN_OVERLAP: '会话仍在执行上一轮次，请等待其结束后稍后再试',
  PROMPT_INSTANCE_STOPPED: '实例已停止，请先启动实例后再发送',
}

/**
 * 解析托管发送 409 响应为面向用户的中文提示：优先按 `error.code` 给出明确原因与下一步，
 * 未分类冲突回退到服务端 `error.message`，响应体不可读时回退到通用说明。
 * @param response /prompt 的 409 响应
 * @returns 中文提示文案
 */
async function describePromptConflict(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } }
    const code = body.error?.code
    if (code && PROMPT_CONFLICT_MESSAGES[code]) return PROMPT_CONFLICT_MESSAGES[code]!
    if (body.error?.message) return `发送被拒绝：${body.error.message}`
    return '发送被拒绝：请求与当前会话状态冲突，请稍后重试'
  } catch {
    return '发送被拒绝：请求与当前会话状态冲突，请稍后重试'
  }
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
      // Node 托管能力探测：旧服务返回 404/空响应，继续走原有 POST /acp 路径。
      if (consoleEventsAvailable === undefined) {
        try {
          const capabilities = (await apiRequest<{ managedPrompts?: boolean }>(
            '/api/v1/console-capabilities',
          )) as { managedPrompts?: boolean }
          consoleEventsAvailable = capabilities?.managedPrompts === true
        } catch {
          consoleEventsAvailable = false
        }
      }
      // 已有会话走托管路径；首次新会话仍沿用 session/new 以完成初始化。
      if (consoleEventsAvailable && targetSessionId) {
        const story = storyId
        const session = targetSessionId
        const sessionKey = sessionExecKey(story, session)
        const bucket = ensureConversation(story, session)
        const now = Date.now()
        const messages = bucket.messages
        if (!messages.some((msg) => msg.role === 'user' && msg.content.trim() === text)) {
          messages.push(createLocalUserMessage(text, now))
        }
        const assistantId = nextLocalId('local-assistant')
        messages.push(createLocalAssistantPlaceholder(assistantId, now))
        // 受理前的本地乐观状态：准备中（服务端 turn.accepted / turn.status 会覆盖）
        const startedAt = Date.now()
        prepareLocalTurnStart(bucket, assistantId, startedAt)
        enterManagedTurnStreaming(story, session, sessionKey, startedAt)
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0))
        await acceptManagedPrompt({
          storyId: story,
          sessionId: session,
          sessionKey,
          text,
          assistantId,
          bucket,
        })
        return true
      }

      const connectionId = await ensureAcpConnection(storyId)
      if (!targetSessionId) {
        const params: Record<string, unknown> = { mcpServers: [] }
        if (activeCwd.value) params.cwd = activeCwd.value
        const { result } = await callAcpRpc(storyId, connectionId, 'session/new', params, {
          signal: controller.signal,
        })
        const createdId =
          result && typeof result === 'object' && 'sessionId' in result
            ? String((result as { sessionId: unknown }).sessionId ?? '')
            : ''
        if (!createdId) throw new AcpRpcCallError('ACP session/new did not return a sessionId.')
        targetSessionId = createdId
        activeSessionId.value = createdId
        ensureConversation(storyId, createdId).settings = applySessionInitResult(
          createEmptyAcpSettings(),
          result,
        )
        void loadStorySessions(storyId, { includeLive: false })
      }
      const legacySessionId = targetSessionId
      const legacyBucket = ensureConversation(storyId, legacySessionId)

      // 立即落入本地消息流，保证用户点击发送即见气泡与流式 Thinking；
      // 若通知流已提前回显同正文的用户消息，或已存在本地流式助手占位，复用而不重复推送
      const now = Date.now()
      const messages = legacyBucket.messages
      const echoExists = messages.some((msg) => msg.role === 'user' && msg.content.trim() === text)
      if (!echoExists) {
        messages.push({
          id: nextLocalId('local-user'),
          role: 'user',
          content: text,
          thought: '',
          toolCalls: [],
          plan: [],
          interruptions: [],
          status: 'done',
          createdAt: now,
        })
      }
      const existingPlaceholder = messages.find(
        (msg) => msg.role === 'assistant' && msg.status === 'streaming' && !msg.kind,
      )
      if (existingPlaceholder) {
        optimisticAssistantId = existingPlaceholder.id
      } else {
        optimisticAssistantId = nextLocalId('local-assistant')
        messages.push({
          id: optimisticAssistantId,
          role: 'assistant',
          content: '',
          thought: '',
          toolCalls: [],
          plan: [],
          interruptions: [],
          status: 'streaming',
          createdAt: now,
        })
      }
      // 新一轮开始：阶段复位为准备中，等待服务端 agentPhase 推送
      const startedAt = Date.now()
      legacyBucket.agentPhase = 'preparing'
      legacyBucket.lastPhase = { phase: 'preparing', startedAt }
      legacyBucket.executionState = 'running'
      legacyBucket.executionPhaseStartedAt = startedAt
      delete legacyBucket.executionFinishedAt
      delete legacyBucket.cancelStatus
      delete legacyBucket.cancelError
      delete legacyBucket.locallyCancelledAt
      delete legacyBucket.remoteStopReason
      delete legacyBucket.remotePhase
      optimisticCreated = true
      streamingSessionKey.value = sessionExecKey(storyId, legacySessionId)

      if (consoleEventsAvailable) {
        const sessionKey = sessionExecKey(storyId, legacySessionId)
        legacyBucket.managedAssistantId = optimisticAssistantId
        enterManagedTurnStreaming(storyId, legacySessionId, sessionKey, startedAt)
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0))
        await acceptManagedPrompt({
          storyId,
          sessionId: legacySessionId,
          sessionKey,
          text,
          assistantId: optimisticAssistantId,
          bucket: legacyBucket,
        })
        // 不等待整轮完成：终态由页面级 SSE 事件收尾乐观占位消息。
        return true
      }

      const { result } = await callAcpRpc(
        storyId,
        connectionId,
        'session/prompt',
        {
          sessionId: legacySessionId,
          prompt: [{ type: 'text', text }],
        },
        { signal: controller.signal, sessionId: legacySessionId },
      )

      const stopReason =
        result && typeof result === 'object' && 'stopReason' in result
          ? (result as { stopReason?: unknown }).stopReason
          : undefined
      if (stopReason === 'cancelled') finalizeStreamingAssistant('cancelled')
      else if (stopReason === 'refusal') {
        const errorMessage =
          result &&
          typeof result === 'object' &&
          typeof (result as { errorMessage?: unknown }).errorMessage === 'string'
            ? (result as { errorMessage: string }).errorMessage
            : '模型拒绝执行该请求'
        finalizeStreamingAssistant('error', errorMessage)
      } else {
        finalizeStreamingAssistant('done')
      }
      // 旧代理路径的整轮结果已返回：该会话桶不再处于执行中（不改变消息终态）
      if (legacyBucket.executionState === 'running') legacyBucket.executionState = 'completed'
      if (streamingSessionKey.value === sessionExecKey(storyId, legacySessionId)) {
        streamingSessionKey.value = null
      }

      if (legacySessionId) {
        void Promise.all([
          loadStorySessions(storyId, { includeLive: false }),
          refreshSessionCost(storyId, legacySessionId),
        ])
      }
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
    // 旧服务或非托管轮次（无 turnId）：沿用原有 session/cancel 通知路径
    if (!consoleEventsAvailable || !targetTurnId) {
      const cached = connectionsByStory.get(storyId)
      if (!cached) {
        if (inFlightSendKey.value === key) promptAbortController?.abort()
        return
      }
      cancelling.value = true
      try {
        await callAcpRpc(
          storyId,
          cached.connectionId,
          'session/cancel',
          { sessionId },
          { notification: true },
        )
      } catch (cause) {
        actionError.value = cause instanceof Error ? cause.message : '停止生成失败。'
      } finally {
        cancelling.value = false
      }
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
    try {
      await apiRequest(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/reply`,
        {
          method: 'POST',
          body: JSON.stringify({ text: trimmed }),
        },
      )
      // 仅在当前仍停留在目标会话时补充本地用户气泡；不额外造空助手占位，避免多余消息。
      // 通知流已先回显同正文的用户消息（任意 id 形态）时直接复用，不重复推本地气泡。
      if (
        activeStoryId.value === storyId &&
        activeSessionId.value === sessionId &&
        !conversation.value.messages.some(
          (msg) => msg.role === 'user' && msg.content.trim() === trimmed,
        )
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
    const payload = (await response.json().catch(() => ({}))) as ManagedSettingReply
    if (!response.ok) {
      throw new AcpRpcCallError(
        payload?.error?.message ?? payload?.message ?? `设置失败（HTTP ${response.status}）`,
      )
    }
    if (!payload.ok) {
      throw new AcpRpcCallError(payload?.message ?? payload?.error?.message ?? '设置失败，已回滚。')
    }
    return payload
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
   * - 提交失败保留未处理，允许重试；成功即收起本窗口审批并广播「已处理」供其他窗口同步收起，
   *   重连与窗口切换期间不自动重发任何决策。
   * @param interruption 审批卡片项
   * @param decision 既有决策枚举
   * @param feedback 可选补充说明（answers.feedback）
   */
  async function resolveInterruption(
    interruption: AcpInterruptionItem,
    decision: 'allow' | 'allowAll' | 'deny' | 'rejectAndExitPlan',
    feedback?: string,
  ): Promise<void> {
    const storyId = activeStoryId.value
    const sessionId = activeSessionId.value
    if (!storyId || !sessionId) return
    // 已收起 / 已处理：不再重复提交
    if (interruption.resolved) return
    // 同一审批的提交已在途或本窗口已成功提交：重复点击不重复发送
    const submitKey = consoleScopedKey(storyId, sessionId, interruption.interruptionId)
    if (submittingInterruptions.has(submitKey) || submittedInterruptions.has(submitKey)) return
    const cached = connectionsByStory.get(storyId)
    if (!cached) return
    actionError.value = ''
    submittingInterruptions.add(submitKey)
    try {
      // 沿用既有决策链路与枚举；所属会话取当前活动会话
      const payload = {
        sessionId,
        toolCallId: interruption.toolCallId ?? interruption.interruptionId,
        decision,
        ...(feedback?.trim() ? { answers: { feedback: feedback.trim() } } : {}),
      }
      // 控制台托管能力可用（或尚未探测）且有所属轮次时走 Node 决策入口：校验所属会话 / 轮次 / 待处理项，
      // 多窗口只提交一次并同步收起；旧服务未提供该入口（404 / 405 或返回非 JSON 响应）时退回既有 ACP 决策链路。
      const turnId = resolveInterruptionTurnId(storyId, sessionId)
      if (consoleEventsAvailable !== false && turnId) {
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
              decision,
              ...(interruption.toolCallId ? { toolCallId: interruption.toolCallId } : {}),
              ...(feedback?.trim() ? { answers: { feedback: feedback.trim() } } : {}),
            }),
          },
        )
        if (response.ok) {
          const contentType = response.headers.get('content-type') ?? ''
          if (contentType.includes('application/json')) {
            const outcome = (await response.json()) as {
              duplicate?: boolean
              decision?: string
              error?: { message?: string }
            }
            if (outcome.error?.message) throw new AcpRpcCallError(outcome.error.message)
            // 决策已被接受（含多窗口重复提交返回 duplicate）：立即收起本窗口审批卡片
            interruption.resolved = true
            interruption.decision = decision
            submittedInterruptions.add(submitKey)
            return
          }
          // 返回非 JSON（非本入口响应）：退回既有 ACP 决策链路
        } else if (response.status !== 404 && response.status !== 405) {
          if (response.status === 409) {
            // 会话 / 轮次 / 待处理项不匹配或已失效：不再展示为可提交，不重发决策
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
        // 404 / 405：旧服务未提供该入口，回退既有 ACP 决策链路
      }
      await callAcpRpc(storyId, cached.connectionId, '_codebuddy.ai/resolveInterruption', payload, {
        sessionId,
      })
      // 提交成功即收起：本窗口审批卡片同步到「已处理」，其他窗口由 Node 广播同步收起
      interruption.resolved = true
      interruption.decision = decision
      submittedInterruptions.add(submitKey)
      ensureConsoleEventsForRestore()
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : '提交审批决策失败。'
    } finally {
      submittingInterruptions.delete(submitKey)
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

  async function deleteSession(storyId: string, sessionId: string): Promise<boolean> {
    actionError.value = ''
    try {
      await apiRequest(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}`,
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
      actionError.value = cause instanceof Error ? cause.message : '删除会话失败。'
      return false
    }
  }

  function disposeAll(): void {
    promptAbortController?.abort()
    promptAbortController = null
    streamingSessionKey.value = null
    inFlightSendKey.value = null
    notifyAbortController?.abort()
    notifyAbortController = null
    stopConsoleEventStream({ reset: true })
    for (const storyId of [...connectionsByStory.keys()]) {
      void disconnectAcp(storyId, { keepalive: true })
    }
  }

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
    conversation,
    sessionCost,
    historyLoading,
    connecting,
    sending,
    cancelling,
    isStreaming,
    consoleConnection,
    consoleConnectionNotice,
    startConsoleEventStream,
    stopConsoleEventStream,
    writerOccupiedByExternal,
    availableCommands,
    sessionExecutionMarks,
    turnExecution,
    applyStreamDisconnected,
    warmupCommandCatalog,
    actionError,
    settingBusy,
    loadStorySessions,
    loadStorySessionsOnly,
    clearStorySessions,
    focusStoryWorkspace,
    createNewSession,
    openSession,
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
    renameSession,
    togglePinSession,
    deleteSession,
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
