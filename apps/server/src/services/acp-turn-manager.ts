import { randomUUID } from 'node:crypto'
import { appendSessionReplayEvents } from '../aggregator/sessions-cache.js'
import type { AcpConnectionOwner } from './acp-connection-owner.js'
import type { CodeBuddyApi } from './codebuddy-api.js'
import type { StoryService } from './story-service-supervisor.js'

/** 页面级 SSE 事件类型；状态、终态、取消与心跳共用一条会话事件流 */
export type ConsoleEventType =
  | 'session.update'
  | 'turn.accepted'
  | 'turn.status'
  | 'turn.cancel_requested'
  | 'turn.finished'
  | 'heartbeat'

/** 远端取消请求的观察结果：仅用于区分「远端已确认停止」与「本地已中断、远端未确认」 */
export type TurnCancelStatus = 'requested' | 'unconfirmed'

/** 上游 agentPhase 枚举（与 OpenAPI AgentPhaseInfo.phase 一致） */
export type TurnAgentPhase =
  | 'preparing'
  | 'model_requesting'
  | 'model_streaming'
  | 'model_done'
  | 'tool_executing'
  | 'waiting_for_permission'
  | 'waiting_for_user'
  | 'retrying'
  | 'idle'

/** 轮次执行状态：执行中、等待交互、已收敛终态或缺少终态的结果待确认 */
export type TurnExecutionState =
  | 'running'
  | 'waiting_permission'
  | 'waiting_answer'
  | 'completed'
  | 'cancelled'
  | 'refusal'
  | 'error'
  | 'unconfirmed'

/** 待处理交互（审批 / 提问），按会话维护，供状态接口与页面展示 */
export interface PendingInteraction {
  kind: 'permission' | 'user'
  interruptionId: string
  toolCallId?: string
  toolName?: string
  reason?: string
  options?: string[]
  receivedAt: number
}

/**
 * 外部可观察的轮次执行状态快照。
 * `finishedAt` 仅在明确终态或结果待确认后出现；`lastEventAt` 保留最后已知事件时间。
 */
export interface TurnExecutionSnapshot {
  turnId: string
  state: TurnExecutionState
  /** 最后一次已知的 agentPhase；未知时不猜测 */
  phase?: TurnAgentPhase
  /** 当前执行工具（仅 tool_executing 等阶段有值） */
  toolName?: string
  toolCallId?: string
  /** 当前阶段开始时间（来自上游 startedAt 或本地首次见到该阶段的时间） */
  phaseStartedAt?: number
  /** 最近一次收到与该轮次有关事件的时间 */
  lastEventAt?: number
  /** 终态或待确认时间 */
  finishedAt?: number
  /** 明确上报的终态原因（end_turn / cancelled / refusal / error / eof / read_failed） */
  stopReason?: string
  /** 错误说明（明确执行错误） */
  errorMessage?: string
  /** 运行时辅助标记（不参与终态判定） */
  live?: boolean
  writerOccupied?: boolean
}

/** 页面级事件负载：带需求、会话、轮次与单调事件序号。 */
export interface ConsoleEvent {
  type: ConsoleEventType
  /** 流内事件种类：普通轮次事件缺省；`snapshot` / `resync.required` 为订阅控制事件，不占会话序号 */
  stream?: 'snapshot' | 'resync.required'
  sequence: number
  generation: number
  sessionSequence: number
  storyId: string
  sessionId: string
  turnId: string
  update?: Record<string, unknown>
  status?: string
  /** 上游流方向：POST 主来源或 GET 补充来源 */
  source?: 'post' | 'get'
  /** 当前事件是否新写入回放；双流重复为 false */
  appended?: boolean
  /** turn.status / turn.finished 携带的最新执行状态快照 */
  execution?: TurnExecutionSnapshot
  /** 当前阶段 / 工具名（便于页面直接读取） */
  phase?: string
  toolName?: string
  phaseStartedAt?: number
  /** 上游明确上报的终态原因 */
  stopReason?: string
  message?: string
  /** 快照控制事件携带：本连接订阅边界处的事件游标与代次 */
  cursor?: { sequence: number; generation: number }
  /** 重新同步控制事件携带：请求的旧游标（已过期或代次不符） */
  requestedCursor?: { sequence: number; generation?: number }
}

/** 订阅选项：携带本地游标时只补发游标之后的事件，跳过与快照重复的旧事件 */
export interface SubscribeOptions {
  /** 浏览器已应用到的最后事件游标（全局 sequence + generation） */
  after?: { sequence: number; generation?: number }
  /** 是否发送快照控制事件（默认 true） */
  snapshot?: boolean
}

/** 外部采集入口的单条更新：复用路由层已归一化的回放事件形状 */
export interface CollectedTurnUpdate {
  source: 'post' | 'get'
  sessionId: string
  event: Record<string, unknown>
  update: Record<string, unknown>
}

/** 消息受理响应 */
export interface PromptAcceptance {
  turnId: string
  status: 'accepted'
  /** 重复提交时返回原轮次 */
  duplicate: boolean
}

/** 轮次管理器依赖 */
export interface TurnManagerDeps {
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  api: CodeBuddyApi
  connectionOwner: AcpConnectionOwner
}

/** 去重键：同一需求、会话与发送标识唯一确定一个轮次 */
interface TurnKey {
  storyId: string
  sessionId: string
  sendId: string
  content: string
}

/** 一次已受理的轮次及其执行状态 */
interface ManagedTurn {
  turnId: string
  key: TurnKey
  execution: TurnExecutionSnapshot
  /** 明确终态已落定后，迟到事件不再改写执行事实，也不重复广播终态 */
  settled: boolean
  /** 最近一条 session.update 事件携带的 update，供 POST 结束后的归属窗口读取 */
  lastUpdate?: Record<string, unknown>
}

/** 会话维度聚合：当前/最近轮次、待处理交互与最后已消费的状态事件序号 */
export interface SessionExecutionStatus {
  storyId: string
  sessionId: string
  tracked: boolean
  turn?: TurnExecutionSnapshot
  pendingInteractions: PendingInteraction[]
  /** 最近一次已广播的状态事件序号，供 SSE 游标恢复衔接（后续工单使用） */
  lastEventSequence?: number
}

/** 上游 session_end 的 stopReason 枚举 */
const STOP_REASONS = new Set(['end_turn', 'cancelled', 'refusal'])

/** 九个上游阶段枚举 */
const AGENT_PHASES = new Set<TurnAgentPhase>([
  'preparing',
  'model_requesting',
  'model_streaming',
  'model_done',
  'tool_executing',
  'waiting_for_permission',
  'waiting_for_user',
  'retrying',
  'idle',
])

/** 页面级 SSE 首次快照保留的事件数（供晚订阅者了解已受理轮次与最新更新） */
const SNAPSHOT_LIMIT = 200

/** 终态后继续保留轮次归属的窗口：GET 通知可能晚于 POST 结束到达 */
const SETTLE_RETENTION_MS = 30_000

/** 取消不匹配 / 已结束时的显式拒绝错误，路由层映射为 409 且不得转发上游 */
export class TurnCancelMismatchError extends Error {
  readonly code = 'TURN_MISMATCH'
  constructor(message: string) {
    super(message)
    this.name = 'TurnCancelMismatchError'
  }
}

/** 取消失败但已写入本地远端未确认事实：调用方仍返回 200，不谎报远端已停止 */
export interface TurnCancelOutcome {
  turnId: string
  status: TurnCancelStatus
  duplicate: boolean
  errorMessage?: string
}

/** 服务关闭后等待宿主最终确定终态的最长时间（毫秒） */
const HOST_FINISH_TIMEOUT_MS = 2_000

/**
 * 判断字符串是否为已知 agentPhase。
 * @param value 待判定值
 * @returns 是已知阶段返回 true
 */
function isAgentPhase(value: unknown): value is TurnAgentPhase {
  return typeof value === 'string' && AGENT_PHASES.has(value as TurnAgentPhase)
}

/**
 * 判断内容是否为对象记录。
 * @param value 待判定值
 * @returns 是对象返回 true
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 在 Node 侧登记轮次、持续消费上游 POST 流并维护每个轮次独立的执行状态。
 * 浏览器订阅只接收事件，不参与上游生命周期；重连、取消与恢复留给后续工单。
 */
export class AcpTurnManager {
  private readonly listeners = new Set<(event: ConsoleEvent) => void>()
  private readonly turns = new Map<string, ManagedTurn>()
  private readonly activeTurnsBySession = new Map<string, ManagedTurn>()
  private readonly recentEventsBySession = new Map<string, ConsoleEvent[]>()
  private readonly sessionSequences = new Map<string, number>()
  private readonly pendingInteractionsBySession = new Map<string, PendingInteraction[]>()
  /** 轮次取消观察结果：仅在途/已请求轮次记录，终态保留供多窗口回读 */
  private readonly cancelStates = new Map<string, TurnCancelOutcome>()
  private sequence = 0
  /** 进程内控制台代次；服务重启后递增，供后续游标恢复识别旧代次 */
  private readonly generation = Date.now()

  /** 最近事件缓冲上限（按会话与全局各保留一份，供断线续传与过期判定） */
  private readonly recentEvents: ConsoleEvent[] = []
  private readonly traceLimit: number

  /**
   * @param deps 轮次管理器依赖
   * @param options.traceLimit 全局增量缓冲上限（默认与单会话快照上限一致）
   */
  constructor(
    private readonly deps: TurnManagerDeps,
    options: { traceLimit?: number } = {},
  ) {
    this.traceLimit = Math.max(1, options.traceLimit ?? SNAPSHOT_LIMIT)
  }

  /** 服务关闭时等待宿主最终确定终态的异步句柄（后续工单可接入，关闭流程不阻塞） */
  private hostFinish: Promise<void> | undefined

  /**
   * 登记宿主的「最终确定」异步句柄：在途 POST 流结束后会先等待该句柄，
   * 在流中没有明确终态时才进入结果待确认。用于服务关闭/连接回收后仍能收到最终结果的场景。
   * @param promise 宿主完成确认的 Promise（resolve 后不再等待）
   */
  bindHostFinish(promise: Promise<void>): void {
    this.hostFinish = promise
  }

  /** 清空待处理交互与归属窗口定时器（服务关闭时调用，不发起上游请求） */
  close(): void {
    this.pendingInteractionsBySession.clear()
    this.cancelStates.clear()
  }

  /**
   * 读取最近事件缓冲（供页面 SSE 在同一序列边界发送快照与增量；不暴露内部数组，返回副本）。
   * @param minSequenceExclusive 仅返回序号大于该值的事件；缺省返回全部缓冲
   * @returns 当前边界序号、代次与事件副本
   */
  readTrace(minSequenceExclusive?: number): {
    boundary: number
    generation: number
    events: ConsoleEvent[]
  } {
    return {
      boundary: this.sequence,
      generation: this.generation,
      events: this.recentEvents.filter(
        (event) => minSequenceExclusive === undefined || event.sequence > minSequenceExclusive,
      ),
    }
  }

  /**
   * 订阅页面级事件（在同一同步边界内确定「快照 / 增量 / 缺口」，不漏不重）。
   * - 无游标：先发 `snapshot` 控制事件（携带边界游标），再发缓冲内事件（晚订阅者的既有内容）；
   * - 携带当前代次且仍在缓冲内的游标：跳过已应用事件，只补发游标之后的增量，不发快照；
   * - 代次不符、游标领先或早于缓冲起点：先发 `resync.required` 控制事件（说明缺口），再按无游标发快照与缓冲。
   * 发送与登记监听处于同一同步块，中间无 await，因此边界之后的新事件只会以增量送达一次。
   * @param listener 事件监听器
   * @param options 续传游标与是否发送快照
   * @returns 取消订阅函数
   */
  subscribe(listener: (event: ConsoleEvent) => void, options: SubscribeOptions = {}): () => void {
    const safeListener = (event: ConsoleEvent): void => {
      try {
        listener(event)
      } catch {
        // 单个慢订阅者/异常订阅者不影响其他观察者与上游消费
      }
    }
    const boundary = this.sequence
    const after = options.after
    const sendSnapshot = options.snapshot ?? true
    if (after) {
      const generationMatches =
        after.generation === undefined || after.generation === this.generation
      // 游标不能领先于当前边界（伪造或来自其它实例）：按过期处理，强制快照重新同步
      const sequenceValid = after.sequence >= 0 && after.sequence <= boundary
      const oldest = this.recentEvents[0]?.sequence ?? boundary + 1
      if (generationMatches && sequenceValid && after.sequence >= oldest - 1) {
        for (const event of this.recentEvents) {
          if (event.sequence > after.sequence) safeListener(event)
        }
        this.listeners.add(safeListener)
        return () => this.listeners.delete(safeListener)
      }
      // 游标过旧或代次变化：明确通知缺口，随后以同一边界快照自动重新同步
      if (sendSnapshot) {
        safeListener(
          this.controlEvent('resync.required', boundary, {
            requestedCursor: {
              sequence: after.sequence,
              ...(after.generation !== undefined ? { generation: after.generation } : {}),
            },
          }),
        )
      }
    }
    if (sendSnapshot) {
      safeListener(this.controlEvent('snapshot', boundary))
    }
    // 与发送快照处于同一同步块：边界之后的新事件尚未发出，交给下方监听按增量送达一次
    for (const event of this.recentEvents) {
      if (event.sequence > boundary) safeListener(event)
    }
    this.listeners.add(safeListener)
    return () => this.listeners.delete(safeListener)
  }

  /**
   * 构造订阅控制事件（快照 / 需要重新同步），不占会话序号、不进入增量缓冲。
   * @param stream 控制事件种类
   * @param boundarySequence 该连接的订阅边界序号
   * @param extra 附加字段
   * @returns 控制事件
   */
  private controlEvent(
    stream: 'snapshot' | 'resync.required',
    boundarySequence: number,
    extra: Record<string, unknown> = {},
  ): ConsoleEvent {
    return {
      type: 'heartbeat',
      stream,
      sequence: boundarySequence,
      generation: this.generation,
      sessionSequence: 0,
      storyId: '',
      sessionId: '',
      turnId: '',
      cursor: { sequence: boundarySequence, generation: this.generation },
      ...extra,
    }
  }

  /**
   * 受理一次发送，立即返回轮次标识并登记为「准备中」。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param sendId 客户端发送标识
   * @param prompt 消息内容
   * @returns 受理响应
   */
  async accept(
    storyId: string,
    sessionId: string,
    sendId: string,
    prompt: unknown[],
  ): Promise<PromptAcceptance> {
    const content = JSON.stringify(prompt)
    const dedupeKey = `${storyId}\u0000${sessionId}\u0000${sendId}`
    const existing = this.turns.get(dedupeKey)
    if (existing) {
      if (existing.key.content !== content) {
        throw new Error('sendId was already used with different content.')
      }
      return { turnId: existing.turnId, status: 'accepted', duplicate: true }
    }

    const turnId = randomUUID()
    const now = Date.now()
    const turn: ManagedTurn = {
      turnId,
      key: { storyId, sessionId, sendId, content },
      execution: {
        turnId,
        state: 'running',
        phase: 'preparing',
        phaseStartedAt: now,
        lastEventAt: now,
      },
      settled: false,
    }
    this.turns.set(dedupeKey, turn)
    // 同一主会话同时只允许一个主动轮次；GET 通知按当前活动轮次归属，绝不写入未登记会话。
    this.activeTurnsBySession.set(`${storyId}\u0000${sessionId}`, turn)
    this.emit('turn.accepted', storyId, sessionId, turnId, {
      status: 'accepted',
      execution: { ...turn.execution },
      phase: turn.execution.phase,
      phaseStartedAt: turn.execution.phaseStartedAt,
    })
    this.broadcastStatus(turn)

    // 上游消费在后台进行：浏览器断开与订阅数量均不影响本轮次。
    void this.consume(turn, prompt).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'unknown upstream error'
      this.finishTurn(turn, {
        state: 'error',
        stopReason: 'read_failed',
        errorMessage: message,
      })
    })
    return { turnId, status: 'accepted', duplicate: false }
  }

  /**
   * 按目标轮次（turnId）向当前持有者发送 `session/cancel` 通知。
   * - 仅在目标轮次仍是该会话当前活动轮次（且尚未落定终态）时转发；
   * - 同一轮次的取消幂等，已请求/未确认时重复调用返回 duplicate，不再发上游；
   * - 通知发送成功只表示「已请求」，不等于远端已停止；发送失败/未确认时返回 unconfirmed 并保留重新核对入口。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 客户端指定的目标轮次（过期/不匹配时必须拒绝，不得作用于新一轮）
   * @returns 取消受理结果；轮次不匹配或已结束时抛出 TurnCancelMismatchError
   */
  async cancel(storyId: string, sessionId: string, turnId: string): Promise<TurnCancelOutcome> {
    const key = `${storyId}\u0000${sessionId}`
    const active = this.activeTurnsBySession.get(key)
    if (!active || active.turnId !== turnId) {
      throw new TurnCancelMismatchError(
        active
          ? `cancel rejected: turn ${turnId} does not match the active turn ${active.turnId}`
          : `cancel rejected: turn ${turnId} is no longer active`,
      )
    }
    if (active.settled) {
      throw new TurnCancelMismatchError(`cancel rejected: turn ${turnId} has already finished`)
    }
    const existing = this.cancelStates.get(turnId)
    // 同一轮次重复取消：即使上次发送失败（unconfirmed）也不再重复发送；多窗口与重复点击都幂等，统一标 duplicate。
    if (existing) return { ...existing, duplicate: true }

    // 先登记请求中状态并广播：多窗口立刻看到「取消已请求」（仍不等于远端已停止），避免并发重复发送。
    const pending: TurnCancelOutcome = { turnId, status: 'requested', duplicate: false }
    this.cancelStates.set(turnId, pending)

    try {
      const { connectionId } = await this.deps.connectionOwner.ensure(storyId, true)
      const service = await this.deps.ensureStoryService(storyId, { allowStopped: false })
      await this.deps.api.request(
        service.port,
        '/api/v1/acp',
        'POST',
        {
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId, turnId },
        },
        { headers: { 'acp-connection-id': connectionId } },
      )
      this.emit('turn.cancel_requested', storyId, sessionId, turnId, {
        status: 'requested',
        execution: { ...active.execution },
      })
      return { ...pending }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'cancel request failed'
      const failed: TurnCancelOutcome = {
        turnId,
        status: 'unconfirmed',
        duplicate: false,
        errorMessage: message,
      }
      // 失败仍保留远端未确认事实：不自动重发，保留远程未确认提示与重新核对入口。
      this.cancelStates.set(turnId, failed)
      this.emit('turn.cancel_requested', storyId, sessionId, turnId, {
        status: 'unconfirmed',
        message,
        execution: { ...active.execution },
      })
      return failed
    }
  }

  /**
   * 读取某轮次的取消观察状态（不访问上游）。
   * @param turnId 轮次 ID
   * @returns 取消观察结果；未请求过取消返回 undefined
   */
  getCancelState(turnId: string): TurnCancelOutcome | undefined {
    const state = this.cancelStates.get(turnId)
    return state ? { ...state } : undefined
  }

  /**
   * 消费上游 POST 响应流，逐条转换并广播 ACP session/update，同时驱动轮次执行状态。
   * 只有明确终态（session_end 或匹配的 stopReason 结果）才收敛轮次；
   * 缺终态的 EOF / 读取失败进入「结果待确认」。
   * @param turn 已登记轮次
   * @param prompt 消息内容
   */
  private async consume(turn: ManagedTurn, prompt: unknown[]): Promise<void> {
    const { storyId, sessionId } = turn.key
    const controller = new AbortController()
    const releaseUse = this.deps.connectionOwner.beginUse(storyId)
    let readFailed = false
    let terminalFailure: string | undefined
    try {
      const connection = await this.deps.connectionOwner.ensure(storyId)
      const service = await this.deps.ensureStoryService(storyId)
      this.updateExecution(turn, { live: true })
      const upstream = await this.deps.api.openStream(
        service.port,
        '/api/v1/acp',
        controller.signal,
        {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId, prompt } },
          headers: {
            'acp-connection-id': connection.connectionId,
            accept: 'text/event-stream, application/json',
          },
        },
      )
      if (!upstream.body) {
        // 无响应体：已收到响应但缺少流与终态，不能视为成功。
        readFailed = true
        return
      }
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      for await (const chunk of upstream.body) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          this.handlePostLine(turn, line)
        }
      }
      const tail = buffer + decoder.decode()
      this.handlePostLine(turn, tail)
    } catch (error) {
      // 读取失败 / 上游连接异常：保留最后已知阶段，交由下方进入结果待确认。
      readFailed = true
      terminalFailure = error instanceof Error ? error.message : 'upstream stream failed'
    } finally {
      // 宿主若登记了最终确认句柄，先等其落定（限时），避免过早把可确认结果标成待确认。
      if (this.hostFinish && !turn.settled) {
        await Promise.race([
          this.hostFinish.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, HOST_FINISH_TIMEOUT_MS)),
        ])
      }
      // 终端事件后仍保留短暂归属窗口：GET 通知可能晚于 POST 结束到达。
      setTimeout(() => {
        if (this.activeTurnsBySession.get(`${storyId}\u0000${sessionId}`) === turn) {
          this.activeTurnsBySession.delete(`${storyId}\u0000${sessionId}`)
        }
      }, SETTLE_RETENTION_MS).unref?.()
      if (!turn.settled) {
        if (readFailed || terminalFailure) {
          this.finishTurn(turn, {
            state: 'unconfirmed',
            stopReason: 'read_failed',
            ...(terminalFailure ? { errorMessage: terminalFailure } : {}),
          })
        } else {
          // EOF 缺少明确终态：不置成功、不自动重发，进入结果待确认。
          this.finishTurn(turn, { state: 'unconfirmed', stopReason: 'eof' })
        }
      }
      releaseUse()
    }
  }

  /**
   * 处理 POST 响应流中的一行：解析 session/update 或匹配的 JSON-RPC 结果。
   * @param turn 当前轮次
   * @param rawLine 原始行
   */
  private handlePostLine(turn: ManagedTurn, rawLine: string): void {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(line.slice(5).trim()) as unknown
      if (!isRecord(parsed)) return
      message = parsed
    } catch {
      return
    }
    const { sessionId } = turn.key
    if (message.method === 'session/update') {
      const update = this.parseUpdate(message)
      if (!update) return
      this.collect({
        source: 'post',
        sessionId,
        update,
        event: { type: 'sessionUpdate', sessionId, update },
      })
      return
    }
    if (message.id === 1) {
      if (isRecord(message.error)) {
        const messageText =
          typeof message.error.message === 'string'
            ? message.error.message
            : 'session/prompt failed'
        this.finishTurn(turn, { state: 'error', stopReason: 'error', errorMessage: messageText })
        return
      }
      if (isRecord(message.result)) {
        const result = message.result
        const stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined
        if (stopReason && STOP_REASONS.has(stopReason)) {
          this.applyStopReason(turn, stopReason, result)
        }
      }
    }
  }

  /**
   * 按明确 stopReason 收敛轮次；禁止重复收敛。
   * @param turn 轮次
   * @param stopReason end_turn / cancelled / refusal
   * @param result 结果对象（可能携带 errorMessage）
   */
  private applyStopReason(
    turn: ManagedTurn,
    stopReason: string,
    result: Record<string, unknown>,
  ): void {
    if (turn.settled) return
    if (stopReason === 'cancelled') {
      this.finishTurn(turn, { state: 'cancelled', stopReason: 'cancelled' })
    } else if (stopReason === 'refusal') {
      const errorMessage =
        typeof result.errorMessage === 'string' && result.errorMessage
          ? result.errorMessage
          : '模型拒绝执行该请求'
      this.finishTurn(turn, { state: 'refusal', stopReason: 'refusal', errorMessage })
    } else {
      this.finishTurn(turn, { state: 'completed', stopReason: 'end_turn' })
    }
  }

  /**
   * 判断某会话是否存在可归属的活动轮次。
   * @param sessionId 会话 ID
   * @returns 存在返回 true
   */
  hasActiveTurn(sessionId: string, storyId?: string): boolean {
    return [...this.activeTurnsBySession.values()].some(
      (candidate) =>
        candidate.key.sessionId === sessionId &&
        (storyId === undefined || candidate.key.storyId === storyId),
    )
  }

  /**
   * 接收已归一化的 ACP 会话更新（POST 与 GET 共用）。
   * 无活动轮次或会话未登记时不写入当前会话；写入统一走回放缓存，再由页面 SSE 广播一次。
   * 执行状态（阶段、工具、待处理交互、终态）由更新事件驱动，重复事件不重复推进终态。
   * @param input 采集到的更新
   * @returns 是否实际写入回放；归属不明或去重丢弃时返回 false
   */
  collect(input: CollectedTurnUpdate & { storyId?: string }): boolean {
    // 只接管本控制台登记且仍在归属窗口内的轮次；无归属通知不得进入当前会话。
    // 同一需求 + 会话共同确定归属；sessionId 重名但需求不同时不得串话。
    const active = [...this.activeTurnsBySession.values()].find(
      (candidate) =>
        candidate.key.sessionId === input.sessionId &&
        (input.storyId === undefined || candidate.key.storyId === input.storyId),
    )
    if (!active) return false
    const { storyId, sessionId, turnId } = {
      storyId: active.key.storyId,
      sessionId: active.key.sessionId,
      turnId: active.turnId,
    }
    // 执行状态推进在回放去重之前按事件语义处理：重复事件的终态只归并一次，状态推进本身幂等。
    this.applyUpdateToExecution(active, input.update)
    let appendResult: ReturnType<typeof appendSessionReplayEvents>
    try {
      appendResult = appendSessionReplayEvents(storyId, sessionId, [input.event], {
        source: input.source,
      })
    } catch {
      return false
    }
    const appended = appendResult.appended > 0
    // 回放层已判定为重复的事件不再广播：页面 SSE 只呈现一次，避免双推导致跳动。
    if (appended) {
      active.lastUpdate = input.update
      this.emit('session.update', storyId, sessionId, turnId, {
        update: input.update,
        source: input.source,
        appended,
      })
    }
    return appended
  }

  /**
   * 读取某会话的当前执行状态快照（不唤醒已停止实例，不发起上游请求）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 会话执行状态；未跟踪返回 tracked=false 且不含猜测值
   */
  getSessionStatus(storyId: string, sessionId: string): SessionExecutionStatus {
    const key = `${storyId}\u0000${sessionId}`
    const sessionEvents = this.recentEventsBySession.get(key)
    const lastEventSequence = sessionEvents?.[sessionEvents.length - 1]?.sessionSequence
    const active = this.activeTurnsBySession.get(key)
    const cancel = active ? this.cancelStates.get(active.turnId) : undefined
    return {
      storyId,
      sessionId,
      tracked: Boolean(active),
      ...(active ? { turn: { ...active.execution } } : {}),
      ...(cancel ? { cancel: { ...cancel } } : {}),
      pendingInteractions: (this.pendingInteractionsBySession.get(key) ?? []).map((item) => ({
        ...item,
        ...(item.options ? { options: [...item.options] } : {}),
      })),
      ...(lastEventSequence !== undefined ? { lastEventSequence } : {}),
    }
  }

  /**
   * 返回所有仍被跟踪的会话状态，供会话列表标记（执行中 / 待审批 / 等待回答）。
   * @returns 已跟踪会话的状态数组
   */
  listTrackedSessions(): SessionExecutionStatus[] {
    return [...this.activeTurnsBySession.values()].map((turn) =>
      this.getSessionStatus(turn.key.storyId, turn.key.sessionId),
    )
  }

  /**
   * 将一条 session/update 应用到轮次的执行状态，并在变化时广播 turn.status / turn.finished。
   * @param turn 轮次
   * @param update 归一化后的 SessionUpdate 体
   */
  private applyUpdateToExecution(turn: ManagedTurn, update: Record<string, unknown>): void {
    const now = Date.now()
    // 已落定轮次：记住最后事件时间，但迟到事件不改写终态、不重广播动画状态。
    if (turn.settled) {
      turn.execution.lastEventAt = now
      return
    }
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    const { storyId, sessionId } = turn.key
    const key = `${storyId}\u0000${sessionId}`

    if (kind === 'session_end') {
      turn.execution.lastEventAt = now
      const stopReason = typeof update.stopReason === 'string' ? update.stopReason : undefined
      if (stopReason && STOP_REASONS.has(stopReason)) {
        this.applyStopReason(turn, stopReason, update)
      } else if (typeof update.errorMessage === 'string' && update.errorMessage) {
        this.finishTurn(turn, {
          state: 'error',
          stopReason: 'error',
          errorMessage: update.errorMessage,
        })
      } else {
        // stopReason 缺失或未知：不猜测成功，保持结果待确认。
        this.finishTurn(turn, { state: 'unconfirmed', stopReason: 'missing_stop_reason' })
      }
      return
    }

    if (kind === 'session_info_update' && isRecord(update._meta)) {
      const meta = update._meta
      if (meta['codebuddy.ai/permissionResolved'] === true) {
        const toolCallId =
          typeof meta['codebuddy.ai/toolCallId'] === 'string' ? meta['codebuddy.ai/toolCallId'] : ''
        this.resolveInteractions(storyId, sessionId, toolCallId)
        // 权限解决后即便阶段事件未更新，也不再显示等待审批/等待回答状态。
        if (
          turn.execution.state === 'waiting_permission' ||
          turn.execution.state === 'waiting_answer'
        ) {
          this.updateExecution(turn, { state: 'running', lastEventAt: now })
          this.broadcastStatus(turn)
        }
      }
      const phaseInfo = meta['codebuddy.ai/agentPhase']
      if (isRecord(phaseInfo) && isAgentPhase(phaseInfo.phase)) {
        const phase = phaseInfo.phase
        // 工具名/工具调用只属于 tool_executing 与等待权限确认；其它阶段不沿用旧工具，避免误报。
        const keepsTool = phase === 'tool_executing' || phase === 'waiting_for_permission'
        const toolName = keepsTool
          ? typeof phaseInfo.toolName === 'string' && phaseInfo.toolName
            ? phaseInfo.toolName
            : phase === 'tool_executing'
              ? turn.execution.toolName
              : undefined
          : undefined
        const toolCallId = keepsTool
          ? typeof phaseInfo.toolCallId === 'string' && phaseInfo.toolCallId
            ? phaseInfo.toolCallId
            : phase === 'tool_executing'
              ? turn.execution.toolCallId
              : undefined
          : undefined
        const startedAt =
          typeof phaseInfo.startedAt === 'number' && Number.isFinite(phaseInfo.startedAt)
            ? phaseInfo.startedAt
            : now
        const patch: Partial<TurnExecutionSnapshot> = {
          phase,
          lastEventAt: now,
          phaseStartedAt: startedAt,
          toolName,
          toolCallId,
        }
        if (phase === 'waiting_for_permission') patch.state = 'waiting_permission'
        else if (phase === 'waiting_for_user') patch.state = 'waiting_answer'
        else patch.state = 'running'
        this.updateExecution(turn, patch)
        this.broadcastStatus(turn)
        return
      }
    }

    if (kind === 'tool_call') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
      const toolName =
        typeof update.toolName === 'string' && update.toolName
          ? update.toolName
          : typeof update.title === 'string' && update.title
            ? update.title
            : undefined
      const startedAt =
        typeof update.startedAt === 'number' && Number.isFinite(update.startedAt)
          ? update.startedAt
          : now
      this.updateExecution(turn, {
        phase: 'tool_executing',
        state: 'running',
        ...(toolName ? { toolName } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        phaseStartedAt: startedAt,
        lastEventAt: now,
      })
      this.broadcastStatus(turn)
      return
    }

    if (kind === 'interruption_request') {
      const interruptionId = typeof update.interruptionId === 'string' ? update.interruptionId : ''
      if (interruptionId) {
        const list = this.pendingInteractionsBySession.get(key) ?? []
        if (!list.some((item) => item.interruptionId === interruptionId)) {
          const toolCallId =
            typeof update.toolCallId === 'string' && update.toolCallId
              ? update.toolCallId
              : undefined
          const toolName =
            typeof update.toolName === 'string' && update.toolName ? update.toolName : undefined
          list.push({
            kind: 'permission',
            interruptionId,
            ...(toolCallId ? { toolCallId } : {}),
            ...(toolName ? { toolName } : {}),
            ...(typeof update.reason === 'string' && update.reason
              ? { reason: update.reason }
              : {}),
            ...(Array.isArray(update.options)
              ? {
                  options: update.options.filter(
                    (item): item is string => typeof item === 'string',
                  ),
                }
              : {}),
            receivedAt: now,
          })
          this.pendingInteractionsBySession.set(key, list)
        }
      }
      this.updateExecution(turn, {
        state: 'waiting_permission',
        phase: 'waiting_for_permission',
        lastEventAt: now,
        ...(typeof update.toolName === 'string' && update.toolName
          ? { toolName: update.toolName }
          : {}),
        ...(typeof update.toolCallId === 'string' && update.toolCallId
          ? { toolCallId: update.toolCallId }
          : {}),
      })
      this.broadcastStatus(turn)
      return
    }

    // 其它更新：只刷新最后事件时间；阶段与状态由阶段事件决定，不凭空猜测。
    turn.execution.lastEventAt = now
  }

  /**
   * 移除已解决的待处理交互（按 toolCallId 精确匹配；无 toolCallId 时移除全部）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param toolCallId 关联工具调用 ID，可为空
   */
  private resolveInteractions(storyId: string, sessionId: string, toolCallId: string): void {
    const key = `${storyId}\u0000${sessionId}`
    const list = this.pendingInteractionsBySession.get(key)
    if (!list?.length) return
    const remaining = list.filter((item) => (toolCallId ? item.toolCallId !== toolCallId : false))
    if (remaining.length) this.pendingInteractionsBySession.set(key, remaining)
    else this.pendingInteractionsBySession.delete(key)
  }

  /**
   * 更新轮次执行快照字段。
   * @param turn 轮次
   * @param patch 需覆盖的字段（undefined 值表示清除该字段）
   */
  private updateExecution(turn: ManagedTurn, patch: Partial<TurnExecutionSnapshot>): void {
    const next = { ...turn.execution } as Record<string, unknown>
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete next[field]
      else next[field] = value
    }
    turn.execution = next as unknown as TurnExecutionSnapshot
  }

  /**
   * 广播当前执行状态（phase / toolName / phaseStartedAt 等）。
   * @param turn 轮次
   */
  private broadcastStatus(turn: ManagedTurn): void {
    const { storyId, sessionId } = turn.key
    const execution = { ...turn.execution }
    this.emit('turn.status', storyId, sessionId, turn.turnId, {
      status: execution.state,
      execution,
      ...(execution.phase ? { phase: execution.phase } : {}),
      ...(execution.toolName ? { toolName: execution.toolName } : {}),
      ...(execution.phaseStartedAt !== undefined
        ? { phaseStartedAt: execution.phaseStartedAt }
        : {}),
    })
  }

  /**
   * 落定明确终态（只归并一次）并广播 turn.finished；终态后清除待处理交互。
   * @param turn 轮次
   * @param terminal 终态字段
   */
  private finishTurn(
    turn: ManagedTurn,
    terminal: Pick<TurnExecutionSnapshot, 'state' | 'stopReason' | 'errorMessage'>,
  ): void {
    if (turn.settled) return
    const now = Date.now()
    turn.settled = true
    const next: TurnExecutionSnapshot = {
      ...turn.execution,
      state: terminal.state,
      lastEventAt: turn.execution.lastEventAt ?? now,
      finishedAt: now,
      ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}),
      ...(terminal.errorMessage ? { errorMessage: terminal.errorMessage } : {}),
    }
    if (
      terminal.state === 'completed' ||
      terminal.state === 'cancelled' ||
      terminal.state === 'refusal'
    ) {
      // 终态后不再展示工具动画，但保留最后已知阶段与工具名便于排查。
      delete next.toolCallId
    } else if (terminal.state === 'unconfirmed') {
      // 结果待确认：保留最后已知阶段、工具与时间，不置成功。
    }
    turn.execution = next
    const key = `${turn.key.storyId}\u0000${turn.key.sessionId}`
    this.pendingInteractionsBySession.delete(key)
    const { storyId, sessionId } = turn.key
    // 迟到结果可更新远端事实（终态）；取消请求曾未确认时，终态不代表远端确认了取消，
    // 取消观察记录保留供前端展示「远端未确认 / 迟到结果」并保持本地中断标记不被改写。
    this.emit('turn.finished', storyId, sessionId, turn.turnId, {
      status: terminal.state,
      execution: { ...next },
      ...(next.phase ? { phase: next.phase } : {}),
      ...(next.toolName ? { toolName: next.toolName } : {}),
      ...(next.stopReason ? { stopReason: next.stopReason } : {}),
      ...(next.errorMessage ? { message: next.errorMessage } : {}),
    })
  }

  /**
   * 从 JSON-RPC session/update 消息中提取 update 体。
   * @param message JSON-RPC 消息
   * @returns update 对象；非 session/update 返回 undefined
   */
  private parseUpdate(message: Record<string, unknown>): Record<string, unknown> | undefined {
    if (message.method !== 'session/update') return undefined
    const params = isRecord(message.params) ? message.params : undefined
    return params && isRecord(params.update) ? params.update : undefined
  }

  /**
   * 分配序号并广播事件。
   * @param type 事件类型
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @param turnId 轮次 ID
   * @param payload 附加字段
   */
  private emit(
    type: ConsoleEventType,
    storyId: string,
    sessionId: string,
    turnId: string,
    payload: Record<string, unknown>,
  ): void {
    this.sequence += 1
    const sessionKey = `${storyId}\u0000${sessionId}`
    const sessionSequence = (this.sessionSequences.get(sessionKey) ?? 0) + 1
    this.sessionSequences.set(sessionKey, sessionSequence)
    const event: ConsoleEvent = {
      type,
      sequence: this.sequence,
      generation: this.generation,
      sessionSequence,
      storyId,
      sessionId,
      turnId,
      ...payload,
    }
    const recent = this.recentEventsBySession.get(sessionKey) ?? []
    recent.push(event)
    if (recent.length > SNAPSHOT_LIMIT) recent.shift()
    this.recentEventsBySession.set(sessionKey, recent)
    this.recentEvents.push(event)
    if (this.recentEvents.length > this.traceLimit) {
      this.recentEvents.splice(0, this.recentEvents.length - this.traceLimit)
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个慢订阅者/异常订阅者不影响其他观察者与上游消费
      }
    }
  }
}
