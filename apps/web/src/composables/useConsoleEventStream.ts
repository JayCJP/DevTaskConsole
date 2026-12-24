/**
 * 页面级 SSE（浏览器 ↔ 控制台）连接控制器：建立订阅、按全局游标 / 代次去重续传、
 * 指数退避重连、`resync.required` 时以权威历史合并已知尾部重新同步，以及意外断开后的状态核对触发。
 *
 * 控制器只持有连接层状态（连接状态、游标、已知尾部、计时器与在途连接）；
 * 事件归属、会话桶写入、执行状态收敛与重新同步的内容合并通过依赖注入回调完成，
 * 保证控制台多需求多会话共享同一条连接且不串话。所有回调在连接/重同步的异步流程中执行，
 * 计时器、`fetch` 与 `apiRequest` 均在调用时解析，遵循与既有实现一致的行为。
 */
import { codeBuddySessionReplaySchema, consoleSessionKey } from '@devtask/shared'
import { ref, type Ref } from 'vue'
import { apiRequest, readConsoleToken } from '../api/client'
import {
  applySessionUpdate,
  buildConversationFromReplay,
  consumeAcpSseStream,
  createEmptyConversationState,
  resolveManagedAssistant,
  type AcpConversationState,
} from '../utils/acp-events'
import { createFrameCoalescer } from '../utils/acp-stream'
import {
  CONSOLE_SSE_BACKOFF_MS,
  CONSOLE_SSE_HEARTBEAT_TIMEOUT_MS,
  CONSOLE_SSE_STABLE_MS,
  AcpRpcCallError,
  preserveLocalConversationFacts,
  type ConsoleConnectionState,
  type ConsoleEventPayload,
} from './story-agent-session.support'

/** 页面级 SSE 控制器的生命周期辅助：托管轮次与发送标识记录的清理、查询（由会话编排提供） */
export interface ConsoleEventStreamLifecycle {
  /** 删除会话时释放该会话的托管轮次映射与最近托管轮次跟踪 */
  forgetManagedTurn: (sessionKey: string) => void
  /** 清理某会话相关的发送标识记录（未确认发送与已受理发送） */
  clearSessionSendRecords: (sessionKey: string) => void
  /** 清理某需求下全部发送标识记录 */
  clearStorySendRecords: (storyId: string) => void
}

/** 连接层依赖：由 `useStoryAgentSession` 注入的会话状态读取与事件分发回调 */
export interface ConsoleEventStreamDeps {
  /** 当前激活的需求 ID（无则 null）：用于重新同步当前会话与恢复订阅判断 */
  activeStoryId: Ref<string | null>
  /** 当前激活的会话 ID（无则 null） */
  activeSessionId: Ref<string | null>
  /** 当前会话视图是否停在底部（用户上翻时不累计新内容提示） */
  scrollAtBottom: Ref<boolean>
  /** 用户停留在非底部时当前会话新到达的内容分片计数 */
  unseenUpdateCount: Ref<number>
  /** 读取指定会话的对话状态桶（不存在返回 undefined，不创建） */
  getConversation: (storyId: string, sessionId: string) => AcpConversationState | undefined
  /** 取得某会话的对话状态桶（不存在时创建一个独立空桶并写入） */
  ensureConversation: (storyId: string, sessionId: string) => AcpConversationState
  /** 写入某会话的对话状态（不可变替换以触发响应式更新） */
  setConversation: (storyId: string, sessionId: string, next: AcpConversationState) => void
  /** 判断某会话是否为当前激活会话 */
  isActiveSession: (storyId: string, sessionId: string) => boolean
  /** 处理 `turn.cancel_requested` 事件（多窗口共享的取消观察） */
  handleCancelRequestedEvent: (event: ConsoleEventPayload) => void
  /** 处理 `turn.settings` 事件（Node 托管设置结果实时同步） */
  handleSettingEvent: (event: ConsoleEventPayload) => void
  /** 处理 `interaction.resolved` 事件（多窗口共享的审批/提问处理结果） */
  handleInteractionResolvedEvent: (event: ConsoleEventPayload) => void
  /** 处理 `turn.interaction` 事件（Node 保存的待处理交互增量） */
  handleTurnInteractionEvent: (event: ConsoleEventPayload) => void
  /** 处理 `turn.accepted` / `turn.status` / `turn.finished` 执行状态事件 */
  handleExecutionEvent: (event: ConsoleEventPayload) => void
  /** 处理不带 execution 字段的兼容终态事件（`turn.finished`） */
  handleLegacyTurnFinished: (event: ConsoleEventPayload) => void
  /** 同步 `/clear` 会话重置通知中的新 sessionId */
  syncSessionResetId: (update: Record<string, unknown>, storyId: string, sessionId: string) => void
  /** 记录带轮次归属的 `session.update` 到进行中轮次缓冲（刷新 / 重开后恢复当前轮次用） */
  bufferInflightTurnUpdate: (
    storyId: string,
    sessionId: string,
    turnId: string,
    update: Record<string, unknown>,
  ) => void
  /**
   * 判断某会话的进行中轮次是否「打开时快照未到、待收到该轮次首条更新时补做恢复」：
   * 返回待恢复轮次 ID 与起始时间；无需补做返回 undefined。
   */
  resolvePendingInflightRestore: (
    storyId: string,
    sessionId: string,
    updateTurnId: string,
  ) => { turnId: string; startedAt: number } | undefined
  /** 恢复进行中轮次的可见内容（把缓冲内的更新应用到该会话桶） */
  restoreInflightTurn: (
    storyId: string,
    sessionId: string,
    turnId: string,
    startedAt: number,
  ) => boolean
  /** 把紧跟占位之后的本轮用户消息挪到占位之前（保持对话顺序） */
  reorderInflightUserMessages: (bucket: AcpConversationState) => void
  /** 记录某会话最近一次属于当前活动轮次的 turnId（审批决策时校验轮次归属） */
  rememberTurnId: (sessionKey: string, turnId: string) => void
  /** 托管轮次与发送标识记录的生命周期辅助 */
  lifecycle: ConsoleEventStreamLifecycle
  /** 页面级 SSE 建立时拉取一次已跟踪会话状态快照（并恢复待处理交互） */
  refreshConsoleSessionStatus: () => Promise<void>
  /** SSE 意外断开后的状态核对：以 Node 状态为准，无法确认时才提示结果待确认 */
  reconcileAfterStreamDisconnect: () => Promise<boolean>
  /** 可选：收到某会话的有效控制台推进事件时回调，用于重置活跃轮次静默检测计时器 */
  onSessionActivity?: (storyId: string, sessionId: string) => void
  /** 可选：收到 session_info_update 标题变更时同步更新侧栏会话列表标题 */
  onSessionTitle?: (storyId: string, sessionId: string, title: string) => void
}

/** 页面级 SSE 控制器可配置选项（主要用于测试注入短超时） */
export interface ConsoleEventStreamOptions {
  /** SSE 心跳超时看门狗阈值（毫秒），默认 `CONSOLE_SSE_HEARTBEAT_TIMEOUT_MS`（45_000）；<= 0 表示禁用 */
  heartbeatTimeoutMs?: number
}

/** 页面级 SSE 连接控制器（由 `useConsoleEventStream` 返回，供会话编排与测试清理使用） */
export interface ConsoleEventStreamController {
  /** 页面级 SSE 连接状态（「正在恢复连接」/ 缺口提示等展示依据） */
  consoleConnection: Ref<ConsoleConnectionState>
  /** 无法补齐事件缺口时的提示文本（空串表示无缺口）；保留当前可见内容不清空 */
  consoleConnectionNotice: Ref<string>
  /** 删除会话时释放该会话的托管轮次映射与最近托管轮次跟踪 */
  forgetManagedTurn: (sessionKey: string) => void
  /** 清理某会话相关的发送标识记录（未确认发送与已受理发送） */
  clearSessionSendRecords: (sessionKey: string) => void
  /** 清理某需求下全部发送标识记录 */
  clearStorySendRecords: (storyId: string) => void
  /**
   * 按归属字段处理一条控制台事件（建连接前即被证明的托管路径、或测试直接注入事件时用）：
   * 与订阅回调共享同一分发逻辑，不推进游标。
   * @param event 控制台 SSE 事件负载
   */
  dispatchConsoleEvent: (event: ConsoleEventPayload) => void
  /** 会话恢复 / 审批提交后确保页面级事件订阅已建立（主动退订 / 实例停止后不自动重连） */
  ensureConsoleEventsForRestore: () => void
  /** 订阅页面级 SSE（幂等；已连接或有待重试计时器时直接返回） */
  startConsoleEventStream: () => void
  /**
   * 主动退订页面级 SSE：中止在途连接、清除待重试计时器，此后不再自动重连。
   * 主动退订与实例停止都不会触发重连，也不会把网络异常推断为上游停止。
   * @param options.reset 是否把连接状态复位为 idle 并清空缺口提示（实例停止/销毁时 true）
   */
  stopConsoleEventStream: (options?: { reset?: boolean }) => void
  /**
   * 记录一条当前会话的事件为「已知尾部」，供游标过期重新同步时与权威历史合并；
   * 只保留最近若干条，避免无界增长。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param update 归一化后的 session/update 负载
   */
  recordConsolePendingTail: (
    storyId: string,
    sessionId: string,
    update: Record<string, unknown>,
  ) => void
  /**
   * 游标过期或代次变化时自动重新同步当前会话：
   * 拉取权威历史（复用 `/replay`），合并尚未落入历史的已知尾部后一次性替换当前可见内容（不闪烁）；
   * 拉取失败时保留当前可见内容不清空，进入缺口提示（degraded）。
   * @returns 是否成功重新同步
   */
  resyncActiveSessionFromReplay: () => Promise<boolean>
  /** 读取最近从 SSE 流控制帧或事件中观测到的控制台代次 */
  getLastStreamGeneration: () => number | null
}

/** 内部分发动作：订阅回调与直接注入共用，由本模块闭包执行 */
type EventDispatcher = (event: ConsoleEventPayload) => void

/**
 * 创建页面级 SSE 连接控制器（每个 `useStoryAgentSession` 实例一份）。
 * @param deps 会话状态读取与事件分发回调
 * @param options 可选连接层参数（如测试用短心跳超时）
 * @returns 连接控制器
 */
export function useConsoleEventStream(
  deps: ConsoleEventStreamDeps,
  options: ConsoleEventStreamOptions = {},
): ConsoleEventStreamController {
  /** 页面级 SSE 连接状态（「正在恢复连接」/ 缺口提示等展示依据） */
  const consoleConnection = ref<ConsoleConnectionState>('idle')
  /** 无法补齐事件缺口时的提示文本（空串表示无缺口）；保留当前可见内容不清空 */
  const consoleConnectionNotice = ref('')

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
  /** 本窗口已实际消费过的最高事件序号：仅用于增量去重，不因 snapshot 边界值提前吞掉同批缓冲事件 */
  let appliedSseCursor: { sequence: number; generation?: number } | null = null
  /** 本窗口已收到但可能尚未落入权威历史（/replay）的已知尾部：重新同步时合并，避免丢可见内容 */
  let consolePendingTail: Array<{
    storyId: string
    sessionId: string
    turnId?: string
    update: Record<string, unknown>
  }> = []
  /** 已落定终态的轮次 ID（用于在 resync 合并已知尾部时跳过已被 /replay 覆盖的已完成轮次） */
  const settledTurnIds = new Set<string>()
  /** 重新同步串行号：期间过期结果不覆盖较新结果 */
  let consoleResyncSeq = 0
  /** 主动退订令牌：每次主动退订/新开连接递增，过期连接的收尾不再安排重连 */
  let consoleSseToken = 0
  /** 页面级 SSE 已主动退订（实例停止/销毁）：不再由宿主挂载或后台轮次自动重建订阅 */
  let consoleSseRetired = false
  /** 最近一次从 SSE 流观测到的服务端代次（用于静默期比对代次变化） */
  let lastStreamGeneration: number | null = null

  /** 实际事件分发器：首次连接时绑定，之后每条事件按归属交给会话编排的处理器 */
  let dispatch: EventDispatcher = () => undefined

  /**
   * 按控制台事件类型分发到会话编排的处理器（经帧合并器排队，保证一帧内多次状态写入合并）。
   * 只对带 storyId / sessionId / type 的事件生效。
   * @param event 控制台 SSE 事件负载
   */
  function dispatchConsoleEvent(event: ConsoleEventPayload): void {
    dispatch(event)
  }

  /**
   * 构造事件分发器：按事件类型分派到具体处理器，并维护全局游标去重、轮次归属与已知尾部 / 进行中轮次缓冲。
   * @param frame 当前连接的帧合并器
   * @returns 事件分发器
   */
  function createEventDispatcher(frame: ReturnType<typeof createFrameCoalescer>): EventDispatcher {
    return (event: ConsoleEventPayload): void => {
      const streamControl = (event as { stream?: string }).stream
      // 订阅控制事件：快照边界游标 / 需要重新同步（缺口提示）；不占会话序号
      if (streamControl === 'snapshot' || streamControl === 'resync.required') {
        const cursor = (event as { cursor?: { sequence?: number; generation?: number } }).cursor
        const rawGen = (event as { generation?: unknown }).generation
        const ctrlGen =
          typeof cursor?.generation === 'number'
            ? cursor.generation
            : typeof rawGen === 'number'
              ? rawGen
              : undefined
        if (ctrlGen !== undefined) lastStreamGeneration = ctrlGen
        if (typeof cursor?.sequence === 'number') {
          consoleSseCursor = {
            sequence: cursor.sequence,
            ...(typeof cursor.generation === 'number' ? { generation: cursor.generation } : {}),
          }
        }
        // snapshot 控制帧之后会紧跟边界内既有缓冲事件（sequence <= cursor.sequence）：
        // 重置已消费游标避免把整批缓冲快照事件过滤掉；resync.required 同样从新边界重新消费。
        appliedSseCursor = null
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
      // Node 归并后的事件带全局单调序号与代次：按已消费游标去重，并独立推进重连游标
      const eventSequence = event.sequence
      const eventGeneration = (event as { generation?: number }).generation
      if (typeof eventGeneration === 'number') lastStreamGeneration = eventGeneration
      if (typeof eventSequence === 'number') {
        const sameAppliedGeneration =
          appliedSseCursor?.generation === undefined ||
          eventGeneration === undefined ||
          appliedSseCursor.generation === eventGeneration
        if (
          sameAppliedGeneration &&
          appliedSseCursor &&
          eventSequence <= appliedSseCursor.sequence
        ) {
          return
        }
        appliedSseCursor =
          sameAppliedGeneration && appliedSseCursor
            ? { ...appliedSseCursor, sequence: eventSequence }
            : {
                sequence: eventSequence,
                ...(typeof eventGeneration === 'number' ? { generation: eventGeneration } : {}),
              }
        // 同代次重连游标单调前移（保留 snapshot 声明的更高边界，避免空增量或乱序退回）
        const sameCursorGeneration =
          consoleSseCursor?.generation === undefined ||
          eventGeneration === undefined ||
          consoleSseCursor.generation === eventGeneration
        consoleSseCursor =
          sameCursorGeneration && consoleSseCursor
            ? {
                ...consoleSseCursor,
                sequence: Math.max(consoleSseCursor.sequence, eventSequence),
              }
            : {
                sequence: eventSequence,
                ...(typeof eventGeneration === 'number' ? { generation: eventGeneration } : {}),
              }
      }
      deps.onSessionActivity?.(event.storyId, event.sessionId)
      const isExecutionEvent =
        event.type === 'turn.accepted' ||
        event.type === 'turn.status' ||
        event.type === 'turn.finished' ||
        event.type === 'turn.cancel_requested'
      if (event.type === 'turn.cancel_requested') {
        // 多窗口共享的取消观察：requested 表示已请求，unconfirmed 表示远端未确认（不得宣称已停止）
        frame.push(() => deps.handleCancelRequestedEvent(event))
        return
      }
      if (event.type === 'turn.settings') {
        // Node 托管设置结果（模型 / 权限模式 / 配置项）实时同步：按 sessionId 归属写入对应会话桶，不串话
        frame.push(() => deps.handleSettingEvent(event))
        return
      }
      if (event.type === 'interaction.resolved') {
        // 多窗口共享的审批/提问处理结果：同步收起已处理项，不重发决策
        frame.push(() => deps.handleInteractionResolvedEvent(event))
        return
      }
      if (event.type === 'turn.interaction') {
        // Node 保存的待处理交互增量（新增 / 变化 / 空列表）：与恢复共用同一列表同步
        frame.push(() => deps.handleTurnInteractionEvent(event))
        return
      }
      if (isExecutionEvent) {
        frame.push(() => deps.handleExecutionEvent(event))
      }
      // 记录该会话所属轮次（恢复后提交审批决策时校验轮次所属）
      {
        const { storyId, sessionId } = event
        const turnId = event.turnId || event.execution?.turnId
        if (turnId) {
          deps.rememberTurnId(consoleSessionKey(storyId, sessionId), turnId)
          if (event.type === 'turn.finished') {
            settledTurnIds.add(turnId)
          } else if (event.type === 'turn.accepted') {
            // 新轮次启动：清理同会话已落定旧轮次的已知尾部缓冲，避免历史回放重演旧轮次分片与工具卡
            consolePendingTail = consolePendingTail.filter(
              (item) =>
                item.storyId !== storyId ||
                item.sessionId !== sessionId ||
                !item.turnId ||
                item.turnId === turnId ||
                !settledTurnIds.has(item.turnId),
            )
          }
        }
      }
      // 单会话模式：当前已打开会话直接应用增量；尚未打开具体会话（如刷新后刚建链等待点击）时仅按轮次缓冲，不建后台会话桶
      if (event.type === 'session.update' && event.update) {
        const { storyId, sessionId } = event
        const update = event.update
        if (
          update.sessionUpdate === 'session_info_update' &&
          typeof update.title === 'string' &&
          update.title
        ) {
          const nextTitle = update.title
          frame.push(() => deps.onSessionTitle?.(storyId, sessionId, nextTitle))
        }
        const updateTurnId = event.turnId || event.execution?.turnId
        const hasTurnId = typeof updateTurnId === 'string' && Boolean(updateTurnId)
        const isTargetActive = deps.isActiveSession(storyId, sessionId)
        if (isTargetActive) {
          recordConsolePendingTail(
            storyId,
            sessionId,
            update,
            hasTurnId ? (updateTurnId as string) : undefined,
          )
        }
        const pendingRestore = hasTurnId
          ? deps.resolvePendingInflightRestore(storyId, sessionId, updateTurnId as string)
          : undefined
        const restoreBeforeApply =
          Boolean(pendingRestore) &&
          pendingRestore!.turnId === updateTurnId &&
          Boolean(deps.getConversation(storyId, sessionId))
        if (hasTurnId && (isTargetActive || !deps.activeSessionId.value) && !restoreBeforeApply) {
          deps.bufferInflightTurnUpdate(storyId, sessionId, updateTurnId as string, update)
        }
        if (!isTargetActive) return
        frame.push(() => {
          const bucket = deps.ensureConversation(storyId, sessionId)
          if (hasTurnId) {
            const activePending = deps.resolvePendingInflightRestore(
              storyId,
              sessionId,
              updateTurnId as string,
            )
            if (activePending) {
              deps.restoreInflightTurn(
                storyId,
                sessionId,
                updateTurnId as string,
                activePending.startedAt,
              )
            }
          }
          deps.syncSessionResetId(update, storyId, sessionId)
          applySessionUpdate(bucket, update, { source: 'post' })
          if (hasTurnId) {
            if (resolveManagedAssistant(bucket)) deps.reorderInflightUserMessages(bucket)
          }
          if (!deps.scrollAtBottom.value) {
            deps.unseenUpdateCount.value += 1
          }
        })
      }
      if (event.type === 'turn.finished' && event.turnId) {
        // 兼容：未携带 execution 字段的终态事件仍按 status 收敛占位消息
        frame.push(() => deps.handleLegacyTurnFinished(event))
      }
    }
  }

  /**
   * 重新进入会话时确保页面级事件订阅已建立（主动退订 / 实例停止后不自动重连）。
   */
  function ensureConsoleEventsForRestore(): void {
    if (consoleSseAbortController && !consoleSseAbortController.signal.aborted) return
    if (consoleSseRetryTimer !== null) return
    if (deps.activeStoryId.value) startConsoleEventStream()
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
      appliedSseCursor = null
      consolePendingTail = []
      settledTurnIds.clear()
      lastStreamGeneration = null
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
    turnId?: string,
  ): void {
    consolePendingTail.push({
      storyId,
      sessionId,
      ...(turnId ? { turnId } : {}),
      update,
    })
    if (consolePendingTail.length > 1000)
      consolePendingTail.splice(0, consolePendingTail.length - 1000)
  }

  function extractUpdateMsgId(update: Record<string, unknown>): string | undefined {
    if (typeof update.messageId === 'string' && update.messageId) return update.messageId
    const meta =
      typeof update._meta === 'object' && update._meta !== null
        ? (update._meta as Record<string, unknown>)
        : undefined
    const namespaced = meta?.['codebuddy.ai/messageId']
    if (typeof namespaced === 'string' && namespaced) return namespaced
    return typeof meta?.messageId === 'string' && meta.messageId ? meta.messageId : undefined
  }

  /**
   * 游标过期或代次变化时自动重新同步当前会话：
   * 拉取权威历史（复用 `/replay`），合并尚未落入历史的已知尾部后一次性替换当前可见内容（不闪烁）；
   * 拉取失败时保留当前可见内容不清空，进入缺口提示（degraded）。
   * @returns 是否成功重新同步
   */
  async function resyncActiveSessionFromReplay(): Promise<boolean> {
    const storyId = deps.activeStoryId.value
    const sessionId = deps.activeSessionId.value
    if (!storyId || !sessionId) return true
    const seq = ++consoleResyncSeq
    consoleConnection.value = 'resyncing'
    try {
      const replayRaw = await apiRequest<unknown>(
        `/api/v1/stories/${encodeURIComponent(storyId)}/sessions/${encodeURIComponent(sessionId)}/replay?fresh=1`,
      )
      const replay = codeBuddySessionReplaySchema.parse(replayRaw)
      if (seq !== consoleResyncSeq) return true
      if (deps.activeStoryId.value !== storyId || deps.activeSessionId.value !== sessionId)
        return true
      const previous = deps.getConversation(storyId, sessionId) ?? createEmptyConversationState()
      const rebuilt = buildConversationFromReplay(replay.events, previous.settings)
      const replayedMessageIds = new Set<string>()
      const replayedToolCallIds = new Set<string>()
      for (const msg of rebuilt.messages) {
        if (msg.messageId && (msg.content.length > 0 || msg.toolCalls.length > 0)) {
          replayedMessageIds.add(msg.messageId)
        }
        for (const tc of msg.toolCalls) replayedToolCallIds.add(tc.toolCallId)
      }
      // 已知尾部合并：跳过已被 /replay 权威历史覆盖的已完结轮次分片/工具，避免重演双倍气泡与双倍正文
      const tail = consolePendingTail.filter(
        (item) => item.storyId === storyId && item.sessionId === sessionId,
      )
      for (const item of tail) {
        const isSettledItem = Boolean(item.turnId && settledTurnIds.has(item.turnId))
        if (isSettledItem) {
          const kind = item.update.sessionUpdate
          const msgId = extractUpdateMsgId(item.update)
          const toolCallId =
            typeof item.update.toolCallId === 'string' ? item.update.toolCallId : undefined
          if (
            (kind === 'agent_message_chunk' || kind === 'user_message_chunk') &&
            msgId &&
            replayedMessageIds.has(msgId)
          ) {
            continue
          }
          if (
            (kind === 'tool_call' || kind === 'tool_call_update') &&
            toolCallId &&
            replayedToolCallIds.has(toolCallId)
          ) {
            continue
          }
        }
        applySessionUpdate(rebuilt, item.update, { isReplay: true })
      }
      // 执行状态、取消观察等本地事实历史无法表达：原样保留
      preserveLocalConversationFacts(rebuilt, previous)
      // 准备好后一次性替换该会话桶的可见内容（不清空草稿）
      deps.setConversation(storyId, sessionId, rebuilt)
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
    const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? CONSOLE_SSE_HEARTBEAT_TIMEOUT_MS
    let watchdogTimedOut = false
    let heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null
    const clearHeartbeatWatchdog = (): void => {
      if (heartbeatTimeoutTimer !== null) {
        clearTimeout(heartbeatTimeoutTimer)
        heartbeatTimeoutTimer = null
      }
    }
    const resetHeartbeatWatchdog = (): void => {
      clearHeartbeatWatchdog()
      if (!(heartbeatTimeoutMs > 0)) return
      if (controller.signal.aborted || consoleSseRetired || tokenId !== consoleSseToken) return
      heartbeatTimeoutTimer = setTimeout(() => {
        heartbeatTimeoutTimer = null
        if (
          consoleSseAbortController !== controller ||
          controller.signal.aborted ||
          consoleSseRetired ||
          tokenId !== consoleSseToken
        ) {
          return
        }
        // 心跳超时：标记为非主动退订的超时断线并立即中止挂死连接，触发状态对账与退避重连
        watchdogTimedOut = true
        consoleConnection.value = 'reconnecting'
        controller.abort()
      }, heartbeatTimeoutMs)
    }
    controller.signal.addEventListener('abort', clearHeartbeatWatchdog, { once: true })
    const isUnexpectedDisconnect = (): boolean =>
      (!controller.signal.aborted || watchdogTimedOut) &&
      tokenId === consoleSseToken &&
      !consoleSseRetired
    // 每条连接使用独立分发器（共享当前游标与退避/连接状态）；直接注入的事件使用最近一次的分发器
    dispatch = createEventDispatcher(frame)
    void (async () => {
      resetHeartbeatWatchdog()
      let streamFailed = false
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
        resetHeartbeatWatchdog()
        void deps.refreshConsoleSessionStatus()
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
              dispatch(msg as unknown as ConsoleEventPayload)
            },
            controller.signal,
            {
              onActivity: () => {
                resetHeartbeatWatchdog()
              },
            },
          )
        } finally {
          clearTimeout(stabilityTimer)
        }
      } catch {
        // 页面级订阅断开不中止上游轮次：下方统一展示「正在恢复连接」、保留既有内容并向 Node 状态核对
        streamFailed = true
      } finally {
        clearHeartbeatWatchdog()
        // 先把队列中照常落定的终态/阶段事件冲刷落地，再以 Node 跟踪状态校准未收敛轮次
        frame.flushNow()
        if (consoleSseAbortController === controller) consoleSseAbortController = null
        // 主动退订（abort / 令牌失效）或实例停止不重连；意外断开 / 读取失败 / 心跳超时 / 连不上进入退避重连
        if (isUnexpectedDisconnect()) {
          if (streamFailed || watchdogTimedOut) consoleConnection.value = 'reconnecting'
          void deps.reconcileAfterStreamDisconnect()
          scheduleConsoleReconnect()
        }
      }
    })()
  }

  return {
    consoleConnection,
    consoleConnectionNotice,
    forgetManagedTurn: (sessionKey) => deps.lifecycle.forgetManagedTurn(sessionKey),
    clearSessionSendRecords: (sessionKey) => deps.lifecycle.clearSessionSendRecords(sessionKey),
    clearStorySendRecords: (storyId) => deps.lifecycle.clearStorySendRecords(storyId),
    dispatchConsoleEvent,
    ensureConsoleEventsForRestore,
    startConsoleEventStream,
    stopConsoleEventStream,
    recordConsolePendingTail,
    resyncActiveSessionFromReplay,
    getLastStreamGeneration: () => lastStreamGeneration,
  }
}
