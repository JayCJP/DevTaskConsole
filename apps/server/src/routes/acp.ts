import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  acpConnectResponseSchema,
  acpJsonRpcRequestSchema,
  isRecord,
  type CodeBuddyLiveSession,
} from '@devtask/shared'
import { CodeBuddyApi, CodeBuddyApiError, unwrapCodeBuddyData } from '../services/codebuddy-api.js'
import { AcpConnectionOwner, type BusyLockAcquireResult } from '../services/acp-connection-owner.js'
import { probeLiveSessionWithOwner } from '../services/live-writer-owner.js'
import { consumeNotifyLine, type NotifyLineState } from '../services/acp-notify-frame.js'
import {
  AcpPromptConflictError,
  AcpTurnManager,
  InteractionDecisionError,
  TurnCancelMismatchError,
  type AcpSubscriberLog,
  type ConsoleEvent,
  type ManagedSettingResult,
} from '../services/acp-turn-manager.js'
import { SETTING_UPDATE_KINDS } from '../services/acp-turn-types.js'
import { buildStoryTurnBusyError } from '../services/acp-turn-errors.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import {
  appendSessionReplayEvents,
  loadLiveSession,
  peekSessionReplayEvents,
  type ReplayAppendResult,
} from '../aggregator/sessions-cache.js'
import { codeBuddyError, StoryWorkspaceUnavailableError } from './errors.js'
import { acpConnectionIdSchema, codeBuddySessionIdSchema, storyParamsSchema } from './schemas.js'
import { invalidParameters } from './support.js'

/** ACP 上游流的方向：`post` 为 JSON-RPC 请求响应流（如 session/prompt），`get` 为通知流 */
export type AcpStreamSource = 'post' | 'get'

/** 通知流（GET /acp）没有请求方法，统一以固定标签作为流方法供过滤规则使用 */
const ACP_NOTIFICATION_METHOD = 'notification'

/** 会话恢复请求（session/resume）的初始化/配置类通知：属于接管运行态的通知，不写入回放缓存 */
const RESUME_SKIPPED_UPDATE_KINDS = new Set([
  'config_option_update',
  'session_info_update',
  'available_commands_update',
  'model_update',
  'mode_update',
  'current_mode_update',
])

/** 传输层发现、可交给调用方再次追加的 session/update（已通过 historyReplay 等过滤） */
export interface AcpCollectedSessionUpdate {
  /** 流方向 */
  source: AcpStreamSource
  /** 流所属的请求方法；通知流为固定标签 `notification` */
  method: string
  /** 事件所属会话 */
  sessionId: string
  /** 归一化后的规范回放事件：`{ type:'sessionUpdate', sessionId, update, _meta? }` */
  event: Record<string, unknown>
  /** 原始 JSON-RPC 消息（只读引用，便于调用方按需取其它字段） */
  message: Record<string, unknown>
}

/** 单条流式响应结束后的采集统计（由 `pipeAcpUpstreamResponse` 返回给路由层） */
export interface AcpStreamCollectionResult {
  /** 是否为 SSE 事件流；非 SSE 响应不会采集，恒为 false */
  sse: boolean
  /** 通过过滤、已交给 `onSessionUpdate`（或调用方）的更新条数 */
  collected: number
  /** append 实际写入/暂存待合并的事件数（含去重后仍成功的部分） */
  appendedCount: number
  /** 被每会话去重集合丢弃的事件数（跨 POST/GET 双流重复只写一次） */
  droppedCount: number
  /** 最近一次 append 返回的异常回退原因（归一化失败 / 超限）；正常为 undefined */
  fallback?: string
  /** 流输出侧是否异常结束（客户端中断 / 上游断开 / pipeline 抛错） */
  failed: boolean
  /** 是否因客户端主动断开（abort）而结束 */
  aborted: boolean
}

/**
 * ACP 交互结束回调的入参：在既有 storyId/method/sessionId 之上附带本次流的采集结果，
 * 供装配层决定“保留回放增量”还是“回退清空回放”。旧回调只读前三个字段仍完全兼容。
 * 判定保留增量的条件：`collected && appendedCount > 0 && !fallback && !failed`（见 server.ts 装配）。
 */
export interface AcpExchangeInput {
  /** 需求（Story）ID */
  storyId: string
  /** JSON-RPC 请求方法 */
  method: string
  /** 本次交互解析到的会话 ID（请求 params、session/new result 或流内 session/update） */
  sessionId?: string
  /** 本次流是否采集到并通过过滤的会话更新（session/update） */
  collected: boolean
  /** append 实际写入/暂存待合并的事件数 */
  appendedCount: number
  /** 被去重集合丢弃的事件数 */
  droppedCount: number
  /** 最近一次 append 的异常回退原因（归一化失败 / 超限） */
  fallback?: string
  /** 流是否异常结束（客户端中断 / 上游断开 / pipeline 抛错） */
  failed: boolean
  /** 是否客户端主动中断导致结束 */
  aborted: boolean
}

/** 单条更新追加后的结果（供观察回调区分：已追加 / 去重丢弃 / 回退清空） */
export type AcpReplayApplyOutcome = 'appended' | 'pending' | 'fallback' | 'deduplicated'

/** 默认 append 路径处理完一条通过过滤的会话更新后的只读观察入参 */
export interface AcpReplayUpdateAppliedInput extends AcpCollectedSessionUpdate {
  /** 事件所属需求（Story）ID */
  storyId: string
  /** 归一化后的 `params.update` 更新体（如 `agent_message_chunk` / `session_end`），便于观察方按类型过滤 */
  update: Record<string, unknown>
  /** 本次 append 的处理结果（pending 表示缓存未命中、已写入待合并队列） */
  outcome: AcpReplayApplyOutcome
  /** append 实际写入/暂存的事件数 */
  appendedCount: number
  /** 被去重集合丢弃的事件数 */
  droppedCount: number
  /** append 回退原因（仅 outcome 为 fallback 时有值） */
  fallback?: string
}

/** 日志码：SSE 帧解析异常 */
const ACP_REPLAY_FRAME_ERROR = 'ACP_REPLAY_FRAME_ERROR'
/** 日志码：采集回调异常 */
const ACP_REPLAY_CALLBACK_ERROR = 'ACP_REPLAY_CALLBACK_ERROR'

/** 回放采集错误日志入参：只含元信息与错误本身，不含请求/响应载荷（避免正文与凭据外泄） */
export interface AcpReplayErrorLog {
  /** 日志码：`ACP_REPLAY_FRAME_ERROR` 或 `ACP_REPLAY_CALLBACK_ERROR` */
  code: string
  /** 需求（Story）ID */
  storyId: string
  /** 请求方法；通知流为固定标签 `notification` */
  method: string
  /** 流方向 */
  source: AcpStreamSource
  /** 原始错误对象（由日志装配方决定记录的字段） */
  error?: unknown
}

/** 受单连接忙锁与串行队列保护的托管 ACP 方法（不影响 session/cancel 与只读探活） */
const MANAGED_ACP_SERIAL_METHODS = new Set([
  'session/new',
  'session/resume',
  'session/load',
  'session/prompt',
  'session/set_model',
  'session/set_mode',
  'session/set_config_option',
])

/** 统一输出托管冲突 409 响应（附带错误码与忙锁占用详情） */
function sendPromptConflictReply(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AcpPromptConflictError) {
    return reply.code(409).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? error.details : {}),
      },
    })
  }
  return reply.code(409).send({
    error: {
      message: error instanceof Error ? error.message : 'Request rejected.',
    },
  })
}
const INTERACTION_DECISIONS = ['allow', 'allowAll', 'deny', 'rejectAndExitPlan'] as const
type InteractionDecisionValue = (typeof INTERACTION_DECISIONS)[number]

/**
 * 判断请求携带的决策值是否属于既有审批决策枚举。
 * @param value 待判定值
 * @returns 是合法决策枚举返回 true
 */
function isInteractionDecision(value: unknown): value is InteractionDecisionValue {
  return typeof value === 'string' && (INTERACTION_DECISIONS as readonly string[]).includes(value)
}

/** 请求范围内解析事件来源标签的输入（供装配层按流方向、方法与会话生成稳定的日志 `source`） */
export interface AcpReplaySourceInput {
  /** 流方向：POST 请求响应流或 GET 通知流 */
  source: AcpStreamSource
  /** 请求方法；通知流为固定标签 `notification` */
  method: string
  /** 事件所属会话 */
  sessionId: string
}

/** 请求范围内的事件来源标签解析器：返回日志用的来源标签；异常按采集回调异常记录并回退默认标签 */
export type AcpReplaySourceResolver = (input: AcpReplaySourceInput) => string

/** ACP 路由依赖 */
export interface AcpRouteDeps {
  /** 服务登记表（可选；提供时只读探测 `/sessions/live` 前先确认服务为运行中，绝不唤醒未启动/已停止实例） */
  supervisor?: Pick<StoryServiceSupervisor, 'inspect'>
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回 */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
  /** Node 侧 ACP 连接所有者；提供后浏览器不再直接持有 connectionId */
  connectionOwner?: AcpConnectionOwner
  /** Node 侧轮次管理器；提供后开放页面级 SSE 与托管发送入口 */
  turnManager?: AcpTurnManager
  /**
   * 可选：把已归一化的 GET 通知交给轮次管理器统一归属、去重与广播。
   * 仅对存在活动托管轮次的会话生效；无归属事件仍走默认回放采集，保持外部会话与轻量回复行为不变。
   */
  onTurnSessionUpdate?: (
    input: AcpCollectedSessionUpdate & { update: Record<string, unknown>; storyId: string },
  ) => boolean
  /**
   * 一次 ACP 交互结束后的回调（正常结束 / 上游报错 / 客户端 abort 都会调用，放在 finally 里）。
   * 用于失效会话相关缓存与回放写切换：session/new 全量清；有 sessionId 的写操作在采集成功时保留回放增量，
   * 未采集到事件、流异常或追加 fallback 时回退清空该会话回放。
   * @param input storyId、JSON-RPC method、解析出的 sessionId（可能为空）与本次流的采集结果
   * @returns 无返回值
   */
  onAcpExchange?: (input: AcpExchangeInput) => void
  /**
   * 可选：在流代理外层自定义处理 session/update（例如直接控制是否追加、或替换默认追加逻辑）。
   * 不提供时路由层默认把过滤后的事件按 `appendSessionReplayEvents` 写入会话回放缓存。
   */
  onSessionUpdate?: (input: AcpCollectedSessionUpdate) => void
  /** 可选：请求范围内稳定的事件来源标签（日志用）；缺省使用 `acp` / `acp-get` */
  replaySource?: AcpReplaySourceResolver
  /**
   * 可选只读观察回调：路由层处理完一条通过过滤的会话更新后调用，供装配层感知采集到的会话更新
   * （如轻量回复的助手确认）。
   * - 默认 append 路径：在追加后调用，`outcome` 携带追加 / 待合并 / 去重丢弃 / 回退结果；
   * - 装配层自定义 `onSessionUpdate`：不走默认追加路径，自定义 handler 成功处理后同样调用，
   *   `outcome` 记为 `'appended'`（`appendedCount` 1、`droppedCount` 0）；
   * - 回调异常被吞掉，不影响追加结果与透传。
   * @param input 归一化事件、所属需求与会话、处理结果
   * @returns 无返回值
   */
  onReplayUpdateApplied?: (input: AcpReplayUpdateAppliedInput) => void
  /** 可选：追加失败或回调异常时的日志器；缺省静默（不引入对 request.log 的强依赖） */
  logReplayError?: (info: AcpReplayErrorLog) => void
  /** 可选：页面 SSE 订阅者诊断日志（慢订阅者/写背压/断开；脱敏，不含事件正文） */
  logAcpSubscriber?: (entry: AcpSubscriberLog) => void
  /** 可选：页面级 SSE 保活心跳间隔（毫秒），默认 15_000；<= 0 表示禁用 */
  sseHeartbeatMs?: number
}

/** 对流式响应逐条观察时的可选参数 */
export interface PipeAcpUpstreamOptions {
  /** 流方向 */
  source: AcpStreamSource
  /** POST 请求的 JSON-RPC method；缺省 `unknown`（GET 通知流由调用方传 notification 或用通知流默认值） */
  method?: string
  /** 回调：收到一条通过过滤的 `session/update` 时调用；由调用方负责追加或忽略 */
  onSessionUpdate?: (input: AcpCollectedSessionUpdate) => void
  /** 回调：收到设置/命令类更新（`SETTING_UPDATE_KINDS`）时调用（即使在 resume/new 流中被跳过回放） */
  onSettingUpdate?: (input: {
    sessionId: string
    update: Record<string, unknown>
    event: Record<string, unknown>
  }) => void
  /** 回调：JSON-RPC result（如 `session/new` / `session/resume` 初始化响应）到达时调用 */
  onRpcResult?: (info: { sessionId?: string; result: Record<string, unknown> }) => void
  /** 回调：SSE 帧解析或回调本身抛错时调用（不影响透传），供记录日志 */
  onError?: (error: unknown, context: { phase: 'parse' | 'callback' }) => void
}

/** 取普通对象（排除 null 与数组）：复用共享 `isRecord` 判定，未命中返回 undefined */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

/**
 * 判断服务端是否因客户端断开而中止（reply.raw 已关闭但尚未正常结束），
 * 用于在 pipeline 抛错后区分“客户端主动中断”与“上游/网络错误”。
 * @param reply Fastify 响应对象
 * @returns 客户端已中断返回 true
 */
function isReplyAborted(reply: FastifyReply): boolean {
  const raw = reply.raw
  return raw.destroyed || raw.closed
}

/**
 * 把控制台事件编码为 SSE 帧：`event` 取事件类型，`id` 对订阅控制事件加 `type:stream` 标记，
 * `data` 为事件 JSON（浏览器自动重连可凭该帧恢复，普通 EventSource 解析不受影响）。
 * @param event 控制台事件（含可选 stream 控制标记）
 * @returns 完整 SSE 帧文本
 */
function formatConsoleSseFrame(event: {
  type: string
  stream?: string
  [key: string]: unknown
}): string {
  const id = event.stream ? `${event.type}:${event.stream}` : event.type
  return `event: ${event.type}\nid: ${id}\ndata: ${JSON.stringify(event)}\n\n`
}

/** 页面 SSE 一次连接的订阅会话：边界包写出后再衔接实时增量 */
interface ConsoleSseSubscription {
  /** 取消订阅（连接关闭 / 写失败时调用） */
  unsubscribe: () => void
}

/** 慢订阅者判定阈值（字节）：连续写缓冲积压超过此值判为慢订阅者（不再硬截断健康/瞬时抖动连接） */
const SSE_SLOW_SUBSCRIBER_BYTES = 4 * 1024 * 1024
/** 短时间内单连接积压超过阈值的次数达到该值，持续慢则断开（瞬时抖动仅走背压计数容错，不立刻切断） */
const SSE_SLOW_STRIKES_LIMIT = 3

/** 心跳写入状态：正常写出 / 背压跳过 / 持续慢订阅者溢出 / 连接已关闭 */
type SseKeepaliveStatus = 'written' | 'backpressure' | 'overflow' | 'closed'

/**
 * 向单个 SSE 响应写帧与保活心跳；共用写背压与已关闭连接检测：
 * - 连接已销毁/已结束/已关闭：停止写入并返回失败；
 * - 写缓冲超过慢订阅者阈值：累计慢计数，达到上限判定为持续慢订阅者（由路由层隔离断开）。
 * @param raw 底层响应
 * @returns 帧写入器（事件帧 + 保活心跳）
 */
function createSseFrameWriter(raw: Writable): {
  writeFrame: (event: ConsoleEvent | Record<string, unknown>) => boolean
  writeKeepalive: () => SseKeepaliveStatus
} {
  let overflowed = false
  let slowStrikes = 0
  const checkBackpressure = (): 'ok' | 'backpressure' | 'overflow' => {
    if (overflowed) return 'overflow'
    if (raw.writableLength > SSE_SLOW_SUBSCRIBER_BYTES) {
      slowStrikes += 1
      if (slowStrikes >= SSE_SLOW_STRIKES_LIMIT) {
        overflowed = true
        return 'overflow'
      }
      return 'backpressure'
    }
    slowStrikes = 0
    return 'ok'
  }
  return {
    writeFrame: (event: ConsoleEvent | Record<string, unknown>): boolean => {
      if (raw.destroyed || raw.writableEnded || raw.closed) return false
      if (checkBackpressure() === 'overflow') return false
      try {
        raw.write(formatConsoleSseFrame(event as { type: string; stream?: string }))
        return true
      } catch {
        return false
      }
    },
    writeKeepalive: (): SseKeepaliveStatus => {
      if (raw.destroyed || raw.writableEnded || raw.closed) return 'closed'
      const pressure = checkBackpressure()
      if (pressure !== 'ok') return pressure
      try {
        raw.write(': keepalive\n\n')
        return 'written'
      } catch {
        return 'closed'
      }
    },
  }
}

/**
 * 在页面 SSE 连接上建立一次「同边界」订阅，由 `ConsoleSubscriberHub` 在同一同步块内完成
 * 快照 / 增量续传与实时监听；写函数返回 false（关闭 / 持续背压）时立即退订并回调 `onEnd`。
 */
function startConsoleSubscription(
  turnManager: AcpTurnManager,
  after: { sequence: number; generation?: number } | undefined,
  write: (event: ConsoleEvent) => boolean,
  onEnd?: (reason: 'overflow' | 'closed') => void,
): ConsoleSseSubscription {
  let stopped = false
  let liveUnsubscribe: (() => void) | undefined
  const finish = (reason: 'overflow' | 'closed'): void => {
    if (stopped) return
    stopped = true
    liveUnsubscribe?.()
    liveUnsubscribe = undefined
    onEnd?.(reason)
  }
  const writeOrStop = (event: ConsoleEvent): boolean => {
    if (stopped) return false
    if (!write(event)) {
      finish('overflow')
      return false
    }
    return true
  }
  liveUnsubscribe = turnManager.subscribe(writeOrStop, {
    ...(after ? { after } : {}),
    observer: {
      onClosed: () => finish('closed'),
      onOverflow: () => finish('overflow'),
    },
  })
  return {
    unsubscribe: () => {
      if (stopped) return
      stopped = true
      liveUnsubscribe?.()
      liveUnsubscribe = undefined
    },
  }
}

/**
 * 解析页面级 SSE 的续传游标：仅认查询参数 `afterSequence` / `generation`（控制台契约，不接收 `Last-Event-ID`）。
 * 参数非法时忽略（按无游标首次订阅处理，服务端先发快照）。
 * @param request Fastify 请求
 * @returns 游标对象；无有效游标返回 undefined
 */
function parseEventsCursor(
  request: FastifyRequest,
): { sequence: number; generation?: number } | undefined {
  const query = (request.query ?? {}) as Record<string, unknown>
  const pick = (value: unknown): string | undefined =>
    typeof value === 'string'
      ? value
      : Array.isArray(value) && typeof value[0] === 'string'
        ? value[0]
        : undefined
  const rawSequence = pick(query.afterSequence)
  const rawGeneration = pick(query.generation)
  if (rawSequence === undefined || !/^\d+$/.test(rawSequence.trim())) return undefined
  const sequence = Number(rawSequence.trim())
  if (!Number.isSafeInteger(sequence)) return undefined
  if (rawGeneration !== undefined && !/^\d+$/.test(rawGeneration.trim())) {
    return { sequence }
  }
  const generation = rawGeneration !== undefined ? Number(rawGeneration.trim()) : undefined
  if (generation !== undefined && !Number.isSafeInteger(generation)) return { sequence }
  return { sequence, ...(generation !== undefined ? { generation } : {}) }
}

function readConnectionId(request: FastifyRequest): string | undefined {
  const header = request.headers['acp-connection-id']
  if (typeof header !== 'string') return undefined
  const parsed = acpConnectionIdSchema.safeParse(header)
  return parsed.success ? parsed.data : undefined
}

function acpUpstreamError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (reply.raw.destroyed) return undefined
  if (error instanceof StoryWorkspaceUnavailableError) {
    return codeBuddyError(request, reply, error)
  }
  if (error instanceof CodeBuddyApiError && [400, 404, 409, 503].includes(error.status)) {
    return reply.code(error.status).send({
      error: { code: 'CODEBUDDY_ACP_ERROR', message: error.message },
    })
  }
  return codeBuddyError(request, reply, error)
}

/**
 * 单条流式响应内维护的 historyReplay 过滤状态。
 * historyReplay 边界按会话维护（同一会话在单条流内出现 start 置位、end 复位、区间内全部丢弃）。
 */
interface AcpHistoryReplayFilter {
  /** 某会话的历史回放区间是否处于进行中 */
  activeSessions: Set<string>
}

/**
 * 归一化一条 ACP `session/update` 通知为与上游 `/sessions/:id/replay` 一致的规范事件形状：
 * `{ type:'sessionUpdate', sessionId, update, _meta? }`（`_meta` 取 `update._meta`，缺省不写）。
 * @param sessionId 事件所属会话
 * @param update `params.update` 对象（SessionUpdate）
 * @returns 规范回放事件；更新体不是对象或缺少 sessionId 时返回 undefined
 */
function toReplayEvent(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const meta = asRecord(update._meta)
  return {
    type: 'sessionUpdate',
    sessionId,
    update,
    ...(meta ? { _meta: meta } : {}),
  }
}

/**
 * 判断一条更新是否应被过滤（不进入回放采集）。过滤规则（按设计 §3.6）：
 * 1. historyReplay 边界标记：`start` 置该会话区间进行中并丢弃；`end` 复位该会话并丢弃；区间内事件全部丢弃；
 * 2. `session/load` 响应流 v1 采用保守策略整段过滤（不 append），
 *    待上线日志确认 end 标记之后是否仍有实时事件，再决定是否放行；
 * 3. `session/resume` 不整段过滤：只丢弃区间内事件以及配置/会话信息等初始化通知，放行其他实时更新；
 * 4. 其它 method 只按 historyReplay 区间过滤。
 * @param filter 当前流的历史回放过滤状态
 * @param method 当前流所属方法（POST 请求 method；GET 通知流为 notification）
 * @param sessionId 事件所属会话
 * @param update `params.update` 对象
 * @returns 应丢弃返回 true；应采集返回 false
 */
function shouldDropReplayUpdate(
  filter: AcpHistoryReplayFilter,
  method: string,
  sessionId: string,
  update: Record<string, unknown>,
): boolean {
  const meta = asRecord(update._meta)
  const historyBoundary = meta?.['codebuddy.ai/historyReplay']
  if (historyBoundary === 'start') {
    filter.activeSessions.add(sessionId)
    return true
  }
  if (historyBoundary === 'end') {
    filter.activeSessions.delete(sessionId)
    return true
  }
  // 区间内的历史事件一律丢弃；未出现 start 的孤立历史事件由下面的 method 规则兜底
  if (filter.activeSessions.has(sessionId)) return true
  // session/load 响应流 v1 保守整段过滤：其内容都是历史重建，不追加到回放增量（避免与全量快照重复）。
  // 后续若确认 end 之后存在实时事件，可在此处改为“仅允许 end 之后的非回放标记事件”。
  if (method === 'session/load') return true
  // session/resume 与 session/new 不整段过滤，但初始化配置/会话信息/命令清单通知不写入对话回放
  if (method === 'session/resume' || method === 'session/new') {
    const kind = update.sessionUpdate
    if (typeof kind === 'string' && RESUME_SKIPPED_UPDATE_KINDS.has(kind)) return true
  }
  return false
}

/**
 * 处理一条 SSE `data:` 载荷：解析 JSON-RPC 消息并交给 sessionId 提取、元数据采集与 `session/update` 采集。
 * 仅由观察流调用；任何解析/回调异常都在内部消化，不向外抛出，确保透传不中断。
 * @param payload `data:` 行拼接后的文本
 * @param sessionIdOut 输出：首次解析到的 sessionId
 * @param options 采集参数（source/method/onSessionUpdate/onSettingUpdate/onRpcResult/onError）
 * @param filter 当前流的历史回放过滤状态
 * @param pendingSettingUpdates 尚未解析到 sessionId 前暂存的设置/命令类更新
 * @returns 本帧采集到的 `session/update` 数量（0 或 1）
 */
function processAcpSsePayload(
  payload: string,
  sessionIdOut: { value?: string } | undefined,
  options: Pick<
    PipeAcpUpstreamOptions,
    'source' | 'method' | 'onSessionUpdate' | 'onSettingUpdate' | 'onRpcResult' | 'onError'
  >,
  filter: AcpHistoryReplayFilter,
  pendingSettingUpdates?: Array<Record<string, unknown>>,
): number {
  const text = payload.trim()
  if (!text || text === '[DONE]') return 0
  let msg: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    const record = asRecord(parsed)
    if (!record) return 0
    msg = record
  } catch {
    // 心跳注释 / 非 JSON 损坏帧：静默忽略，不影响透传
    return 0
  }
  try {
    const found = extractSessionIdFromMessage(msg)
    if (found && sessionIdOut && !sessionIdOut.value) sessionIdOut.value = found
  } catch (error) {
    options.onError?.(error, { phase: 'parse' })
  }
  if (sessionIdOut?.value && pendingSettingUpdates?.length && options.onSettingUpdate) {
    const resolvedId = sessionIdOut.value
    for (const pendingUpdate of pendingSettingUpdates.splice(0)) {
      try {
        options.onSettingUpdate({
          sessionId: resolvedId,
          update: pendingUpdate,
          event: toReplayEvent(resolvedId, pendingUpdate),
        })
      } catch (error) {
        options.onError?.(error, { phase: 'callback' })
      }
    }
  }
  if (isRecord(msg.result) && options.onRpcResult) {
    try {
      options.onRpcResult({
        ...(sessionIdOut?.value ? { sessionId: sessionIdOut.value } : {}),
        result: msg.result,
      })
    } catch (error) {
      options.onError?.(error, { phase: 'callback' })
    }
  }
  if (msg.method !== 'session/update') return 0
  const params = asRecord(msg.params)
  const update = params ? asRecord(params.update) : undefined
  if (!params || !update) return 0
  // 事件缺少 params.sessionId 时回退到本次流已解析到的会话（请求 params / 流内首条消息）
  const explicitSessionId =
    typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : ''
  const sessionId = explicitSessionId || sessionIdOut?.value
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  if (!sessionId) {
    if (
      options.onSettingUpdate &&
      pendingSettingUpdates &&
      SETTING_UPDATE_KINDS.has(kind) &&
      !asRecord(update._meta)?.['codebuddy.ai/historyReplay']
    ) {
      pendingSettingUpdates.push(update)
    }
    return 0
  }
  const method = options.method ?? ACP_NOTIFICATION_METHOD
  const meta = asRecord(update._meta)
  const isHistoryReplay = meta?.['codebuddy.ai/historyReplay'] !== undefined
  if (
    options.onSettingUpdate &&
    SETTING_UPDATE_KINDS.has(kind) &&
    !isHistoryReplay &&
    !filter.activeSessions.has(sessionId)
  ) {
    try {
      options.onSettingUpdate({
        sessionId,
        update,
        event: toReplayEvent(sessionId, update),
      })
    } catch (error) {
      options.onError?.(error, { phase: 'callback' })
    }
  }
  let drop = false
  try {
    drop = shouldDropReplayUpdate(filter, method, sessionId, update)
  } catch (error) {
    // 过滤逻辑内部异常按保守策略丢弃该条，不中断透传
    options.onError?.(error, { phase: 'parse' })
    return 0
  }
  if (drop) return 0
  if (!options.onSessionUpdate) return 0
  try {
    options.onSessionUpdate({
      source: options.source,
      method,
      sessionId,
      event: toReplayEvent(sessionId, update),
      message: msg,
    })
    return 1
  } catch (error) {
    // 回调异常（如 append 内部抛错）吞掉并记录，不中断透传
    options.onError?.(error, { phase: 'callback' })
    return 0
  }
}

/**
 * 代理上游 SSE 响应流到浏览器客户端；若上游返回非 SSE（如通知类请求返回 JSON/204），则直接透传且不采集。
 * 顺带从 SSE 的 JSON-RPC 消息里提取本次交互涉及的 sessionId（session/new 的 result、session/update 的
 * params、或请求 params 中的 sessionId），写入 `sessionIdOut` 供调用方在流结束后清理缓存。
 * 传入 options 时，逐条解析 SSE data JSON-RPC 消息，对通过 historyReplay 过滤的 `session/update`
 * 调用 `onSessionUpdate`（回调/解析异常被吞掉，不中断透传），并返回采集统计供调用方判定回退。
 * @param upstream 上游响应
 * @param reply Fastify 响应
 * @param sessionIdOut 输出：解析到的 sessionId（可选；不传且提供 options 时仍会观察 SSE）
 * @param options 采集选项（source/method/onSessionUpdate/onError）
 * @returns 采集统计
 */
async function pipeAcpUpstreamResponse(
  upstream: Response,
  reply: FastifyReply,
  sessionIdOut?: { value?: string },
  options?: PipeAcpUpstreamOptions,
): Promise<AcpStreamCollectionResult> {
  const result: AcpStreamCollectionResult = {
    sse: false,
    collected: 0,
    appendedCount: 0,
    droppedCount: 0,
    failed: false,
    aborted: false,
  }
  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    if (upstream.status === 204) {
      reply.code(204).send()
      return result
    }
    const text = await upstream.text()
    if (!text) {
      reply.code(upstream.status).send()
      return result
    }
    if (contentType.includes('application/json')) {
      try {
        const parsedJson = JSON.parse(text) as unknown
        if (isRecord(parsedJson)) {
          const found = extractSessionIdFromMessage(parsedJson)
          if (found && sessionIdOut && !sessionIdOut.value) sessionIdOut.value = found
          if (isRecord(parsedJson.result) && options?.onRpcResult) {
            try {
              options.onRpcResult({
                ...(found || sessionIdOut?.value
                  ? { sessionId: found ?? sessionIdOut?.value }
                  : {}),
                result: parsedJson.result,
              })
            } catch (error) {
              options.onError?.(error, { phase: 'callback' })
            }
          }
        }
        reply.code(upstream.status).send(parsedJson)
        return result
      } catch {
        // 无法解析 JSON 则原样发送文本
      }
    }
    reply
      .code(upstream.status)
      .type(contentType || 'text/plain')
      .send(text)
    return result
  }

  if (!upstream.body) {
    throw new CodeBuddyApiError(502, 'CodeBuddy ACP returned an empty event stream.')
  }
  reply.hijack()
  reply.raw.writeHead(200, {
    'content-type': contentType || 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  reply.raw.flushHeaders()
  result.sse = true
  // 观察流（不改变透传内容）：需要提取 sessionId 或配置了采集回调时，按行解析 SSE data 分帧
  const needsInspect = Boolean(
    sessionIdOut ||
    options?.onSessionUpdate ||
    options?.onSettingUpdate ||
    options?.onRpcResult ||
    options?.onError,
  )
  if (!needsInspect) {
    try {
      await pipeline(Readable.from(upstream.body), reply.raw)
    } catch (error) {
      result.failed = true
      result.aborted = isReplyAborted(reply)
      throw error
    }
    return result
  }

  const filter: AcpHistoryReplayFilter = { activeSessions: new Set<string>() }
  const pendingSettingUpdates: Array<Record<string, unknown>> = []
  const decodeOptions: Pick<
    PipeAcpUpstreamOptions,
    'source' | 'method' | 'onSessionUpdate' | 'onSettingUpdate' | 'onRpcResult' | 'onError'
  > = {
    source: options?.source ?? 'post',
    ...(options?.method !== undefined ? { method: options.method } : {}),
    ...(options?.onSessionUpdate ? { onSessionUpdate: options.onSessionUpdate } : {}),
    ...(options?.onSettingUpdate ? { onSettingUpdate: options.onSettingUpdate } : {}),
    ...(options?.onRpcResult ? { onRpcResult: options.onRpcResult } : {}),
    ...(options?.onError ? { onError: options.onError } : {}),
  }
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let buffer = ''
  const lineState: NotifyLineState = { mode: 'unknown', pending: [] }

  const inspectChunk = (chunk: Uint8Array | string): void => {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      consumeNotifyLine(lineState, line, (payload) => {
        result.collected += processAcpSsePayload(
          payload,
          sessionIdOut,
          decodeOptions,
          filter,
          pendingSettingUpdates,
        )
      })
    }
  }

  const observer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        inspectChunk(chunk)
      } catch (error) {
        // 观察层任何异常都不得影响透传
        try {
          options?.onError?.(error, { phase: 'parse' })
        } catch {
          // 日志回调异常亦忽略
        }
      }
      controller.enqueue(chunk)
    },
    flush() {
      try {
        // 文本解码头：排空残留解码字节（不完整 UTF-8 序列被替换，不影响透传）
        const rest = decoder.decode()
        if (rest) buffer += rest
        if (buffer) {
          const tail = buffer
          buffer = ''
          inspectChunk(tail + '\n')
        }
        if (lineState.pending.length > 0) {
          const joined = lineState.pending.join('\n')
          lineState.pending = []
          result.collected += processAcpSsePayload(
            joined,
            sessionIdOut,
            decodeOptions,
            filter,
            pendingSettingUpdates,
          )
        }
      } catch (error) {
        try {
          options?.onError?.(error, { phase: 'parse' })
        } catch {
          // 忽略
        }
      }
    },
  })
  try {
    await pipeline(Readable.from(upstream.body.pipeThrough(observer)), reply.raw)
  } catch (error) {
    result.failed = true
    result.aborted = isReplyAborted(reply)
    throw error
  }
  return result
}

/**
 * 从一条 JSON-RPC 消息中提取 sessionId：覆盖 session/new 的 result、session/update 的 params、以及 params.sessionId。
 * @param msg JSON-RPC 消息
 * @returns sessionId；无法提取时返回 undefined
 */
function extractSessionIdFromMessage(msg: Record<string, unknown>): string | undefined {
  const params = asRecord(msg.params)
  if (params && typeof params.sessionId === 'string' && params.sessionId) return params.sessionId
  const result = asRecord(msg.result)
  if (result) {
    if (typeof result.sessionId === 'string' && result.sessionId) return result.sessionId
    const data = asRecord(result.data)
    if (data && typeof data.sessionId === 'string' && data.sessionId) return data.sessionId
  }
  return undefined
}

/** 路由内部持有的单次流采集上下文：累计回调结果供 onAcpExchange 使用 */
interface ExchangeCollectionTracker {
  appendedCount: number
  droppedCount: number
  /** 回调成功处理的更新条数（appended + dropped 累计，不含异常） */
  handled: number
  fallback?: string
}

/**
 * 创建单次 ACP 流式交互的采集上下文。
 * 若装配层未注入 `onSessionUpdate`，默认把过滤后的更新按 `appendSessionReplayEvents` 写入该 Story/会话的回放缓存，
 * 并汇总 appended/dropped/fallback 供 finally 中的 `onAcpExchange` 判定是否保留增量；
 * 若注入了 `onSessionUpdate`，则交给自定义 handler 处理并按其成功处理计数（不写入缓存）。
 * 两种路径在一条过滤后的更新成功处理后都会触发只读观察回调 `onReplayUpdateApplied`。
 * @param deps 路由依赖
 * @param storyId 需求 ID
 * @param source 流方向
 * @param method 请求方法（通知流为 notification）
 * @param options.externalPromptWrite 是否为携带显式连接头的外部 prompt 写入（不参与托管轮次归并）
 * @returns 采集上下文与给 `pipeAcpUpstreamResponse` 用的回调
 */
function createExchangeCollector(
  deps: AcpRouteDeps,
  storyId: string,
  source: AcpStreamSource,
  method: string,
  options: { externalPromptWrite?: boolean } = {},
): {
  tracker: ExchangeCollectionTracker
  onSessionUpdate: (input: AcpCollectedSessionUpdate) => void
  onError: (error: unknown, context: { phase: 'parse' | 'callback' }) => void
} {
  const tracker: ExchangeCollectionTracker = {
    appendedCount: 0,
    droppedCount: 0,
    handled: 0,
  }
  const recordError = (error: unknown, context: { phase: 'parse' | 'callback' }): void => {
    try {
      deps.logReplayError?.({
        code: context.phase === 'parse' ? ACP_REPLAY_FRAME_ERROR : ACP_REPLAY_CALLBACK_ERROR,
        storyId,
        method,
        source,
        error,
      })
    } catch {
      // 日志回调异常不影响透传与采集
    }
  }
  /** 只读观察回调：默认 append 与自定义 handler 共用；任何异常都不得影响追加结果与透传 */
  const observeApplied = (
    input: AcpCollectedSessionUpdate,
    outcome: Pick<
      AcpReplayUpdateAppliedInput,
      'outcome' | 'appendedCount' | 'droppedCount' | 'fallback'
    >,
  ): void => {
    try {
      const update = asRecord(input.event.update)
      deps.onReplayUpdateApplied?.({
        ...input,
        ...(update ? { update } : { update: {} }),
        storyId,
        ...outcome,
      })
    } catch {
      // 观察回调异常不影响透传与采集
    }
  }
  const onSessionUpdate = (input: AcpCollectedSessionUpdate): void => {
    // 通知流归属明确时先交给轮次管理器统一归并；由它负责回放写入与页面 SSE 广播。
    if (source === 'get' && deps.onTurnSessionUpdate) {
      const update = asRecord(input.event.update)
      if (update) {
        // 只有确认存在活动托管轮次时才交给管理器统一归并；无法归属的通知或外部显式连接头的
        // prompt 写入（不视为控制台持有）仍按原有采集路径处理，保持轻量回复确认与外部会话行为不变。
        if (
          !options.externalPromptWrite &&
          deps.turnManager?.hasActiveTurn(input.sessionId, storyId)
        ) {
          let handled = false
          try {
            handled = deps.onTurnSessionUpdate({ ...input, update, storyId })
          } catch {
            // 统一归并异常时回退默认采集，避免通知更新丢失
          }
          if (handled) {
            tracker.handled += 1
            return
          }
        }
        // 设置类通知（模型 / 模式 / 可用命令 / 配置项）不依赖活动轮次：刷新实例能力元数据并按归属实时同步到页面设置区
        if (
          !options.externalPromptWrite &&
          typeof update.sessionUpdate === 'string' &&
          SETTING_UPDATE_KINDS.has(update.sessionUpdate)
        ) {
          deps.connectionOwner?.recordSessionUpdateMetadata(storyId, input.sessionId, update)
          if (deps.turnManager?.syncSettingUpdate({ ...input, update, storyId })) {
            tracker.handled += 1
            return
          }
        }
      }
    }
    const customHandler = deps.onSessionUpdate
    if (customHandler) {
      customHandler(input)
      tracker.handled += 1
      tracker.appendedCount += 1
      // 自定义 handler 未走默认追加：按“已处理”上报观察结果，保证轻量回复宽限期内能收到助手确认
      observeApplied(input, { outcome: 'appended', appendedCount: 1, droppedCount: 0 })
      return
    }
    const label =
      deps.replaySource?.({ source, method, sessionId: input.sessionId }) ??
      (source === 'get' ? 'acp-get' : 'acp')
    let appendResult: ReplayAppendResult
    try {
      appendResult = appendSessionReplayEvents(storyId, input.sessionId, [input.event], {
        source: label,
      })
    } catch (error) {
      // 缓存层理论上是同步纯函数，异常时记录但不确定为 fallback：标记 handled 失败以便回退
      tracker.fallback = tracker.fallback ?? 'append_threw'
      recordError(error, { phase: 'callback' })
      throw error
    }
    tracker.handled += 1
    tracker.appendedCount += appendResult.appended
    tracker.droppedCount += appendResult.dropped
    if (appendResult.status === 'fallback') {
      tracker.fallback = appendResult.fallback ?? tracker.fallback ?? 'fallback'
    }
    observeApplied(input, {
      outcome:
        appendResult.status === 'fallback'
          ? 'fallback'
          : appendResult.appended > 0
            ? appendResult.status
            : 'deduplicated',
      appendedCount: appendResult.appended,
      droppedCount: appendResult.dropped,
      ...(appendResult.fallback ? { fallback: appendResult.fallback } : {}),
    })
  }
  return { tracker, onSessionUpdate, onError: recordError }
}

/**
 * 把流采集结果合并进 onAcpExchange 入参。
 * @param base storyId/method/sessionId
 * @param outcome 流代理返回的采集统计或抛错时的降级统计
 * @param tracker 单次交互累计的追加/丢弃/回退信息
 * @returns 完整的 AcpExchangeInput
 */
function buildExchangeInput(
  base: { storyId: string; method: string; sessionId?: string },
  outcome: { failed: boolean; aborted: boolean; collected: number },
  tracker: ExchangeCollectionTracker,
): AcpExchangeInput {
  return {
    ...base,
    collected: outcome.collected > 0,
    appendedCount: tracker.appendedCount,
    droppedCount: tracker.droppedCount,
    ...(tracker.fallback ? { fallback: tracker.fallback } : {}),
    failed: outcome.failed,
    aborted: outcome.aborted,
  }
}

/** 页面级 SSE 默认保活心跳间隔（毫秒）：防止空闲长连接被中间代理或浏览器静默回收 */
const DEFAULT_SSE_HEARTBEAT_MS = 15_000

/**
 * 注册 Story 专属的 CodeBuddy ACP（Agent Client Protocol）代理路由。
 * 支持建立连接、SSE 通知订阅、JSON-RPC 请求转发（含流式输出）与断开连接；
 * POST 响应流与 GET 通知流都采集 `session/update` 并写入会话回放缓存（双流共享去重集合）。
 */
export function registerAcpRoutes(app: FastifyInstance, deps: AcpRouteDeps): void {
  /** 活跃 SSE 连接的清理回调（结束响应并清理心跳定时器，保证 onClose 时统一回收） */
  const sseCleanups = new Set<() => void>()
  app.addHook('onClose', async () => {
    for (const cleanup of [...sseCleanups]) {
      try {
        cleanup()
      } catch {
        // 已关闭的连接忽略
      }
    }
    sseCleanups.clear()
  })

  /** 能力探测：前端据此选择托管发送与页面级 SSE，旧代理行为保持不变 */
  app.get('/api/v1/console-capabilities', () => ({
    managedPrompts: Boolean(deps.turnManager),
    executionState: Boolean(deps.turnManager),
    managedSettings: Boolean(deps.turnManager),
    interactionDecisions: Boolean(deps.turnManager),
    // 当前服务代次：页面据此判断本地缓存/游标是否属于旧代（Node 重启/实例代次变化后失效）
    ...(deps.turnManager ? { generation: deps.turnManager.getGeneration() } : {}),
  }))

  /**
   * 会话执行状态（控制台契约）：返回已跟踪轮次的执行状态与待处理交互，不唤醒已停止实例。
   * 未知值不猜测：未跟踪会话返回 tracked=false，不附带推测阶段。
   */
  app.get('/api/v1/stories/:storyId/sessions/:id/status', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Execution status is unavailable.' } })
    }
    const sessionId = (request.params as { id: string }).id
    // 结果待确认期间读取状态即触发一次幂等后台校准（合并同一轮次在途校准，已收敛后不再访问上游）
    const status = deps.turnManager.getSessionStatus(params.data.storyId, sessionId)
    // 查询参数 `replay=1` 时附带可恢复的历史事件（直接读取当前回放缓存，不触发上游代理、不写缓存），
    // 供历史会话首次打开时与活动轮次状态一起展示，同时避免调用方再走一次完整 /replay 请求。
    const query = (request.query ?? {}) as Record<string, unknown>
    const withReplay = query.replay === '1' || query.replay === 1
    const history = withReplay ? peekSessionReplayEvents(params.data.storyId, sessionId) : undefined
    // 连接只读信息：上游连接状态、唯一激活会话、忙锁占有与缓存能力元数据（不发起上游请求、不唤醒已停止实例）
    const connection = deps.connectionOwner?.getConnectionInfo(params.data.storyId)
    const activeSessionId = connection?.activeSessionId
    const instanceBusy = deps.turnManager.getActiveStoryBusyInfo(params.data.storyId)
    const metadata = deps.connectionOwner?.getSessionMetadata(params.data.storyId, sessionId)
    // 在途轮次的提示词原文仅由 `/status` 按需返回（内存态，不写入会话列表标记或日志），
    // 供浏览器刷新 / 重开后恢复当前轮次的用户消息，不重发提示词。
    const prompt = deps.turnManager.getTrackedTurnPrompt(params.data.storyId, sessionId)
    // 可选 `?includeLive=1`：实例运行中时按需探测 `/sessions/live` 并合并 `writerOwner`，失败静默降级且绝不唤醒已停止实例
    const includeLive =
      query.includeLive === '1' || query.includeLive === 1 || query.includeLive === 'true'
    let liveSession: CodeBuddyLiveSession | undefined
    if (includeLive && !deps.connectionOwner?.isStopped(params.data.storyId)) {
      try {
        const runningService = deps.supervisor
          ? await deps.supervisor.inspect(params.data.storyId)
          : await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
        if (
          runningService &&
          (deps.supervisor
            ? runningService.status === 'running'
            : runningService.status !== 'stopped')
        ) {
          liveSession = await loadLiveSession(params.data.storyId, () =>
            probeLiveSessionWithOwner(
              {
                api: deps.api,
                ...(deps.connectionOwner ? { connectionOwner: deps.connectionOwner } : {}),
                ...(deps.turnManager ? { turnManager: deps.turnManager } : {}),
              },
              params.data.storyId,
              runningService,
              8_000,
            ),
          )
        }
      } catch {
        // 上游 live 探活失败或实例不可用时优雅降级，不破坏 `/status` 主体返回
      }
    }
    return {
      ...status,
      ...(prompt ? { prompt } : {}),
      ...(connection ? { connection } : {}),
      ...(connection ? { instanceGeneration: connection.instanceGeneration } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
      ...(instanceBusy ? { instanceBusy } : {}),
      ...(metadata ? { metadata } : {}),
      ...(liveSession ? { liveSession } : {}),
      ...(history ? { history } : {}),
    }
  })

  /**
   * 提交审批 / 用户提问决策（控制台契约，沿用 `_codebuddy.ai/resolveInterruption` 决策语义）：
   * - 校验所属需求、会话、轮次与待处理项：归属不符 / 待处理项不存在或已失效 / 轮次不匹配返回 409，不访问上游；
   * - 多窗口并发提交同一待处理项只向上游提交一次：首个请求提交，后续返回同一结果（duplicate=true）；
   * - 成功即从待处理项移除并广播 `interaction.resolved` / `turn.interaction` 供所有观察者同步收起；
   * - 已处理项再次提交幂等返回（duplicate=true），不重复访问上游；重连不重发决策。
   * - 请求必须带 turnId（提交时校验轮次所属）；toolCallId 可选（与 interruptionId 对应的工具调用校验）。
   */
  app.post(
    '/api/v1/stories/:storyId/sessions/:id/interactions/:interruptionId/resolve',
    async (request, reply) => {
      const params = storyParamsSchema
        .extend({ id: codeBuddySessionIdSchema, interruptionId: codeBuddySessionIdSchema })
        .safeParse(request.params)
      const body = request.body as
        | { decision?: unknown; turnId?: unknown; toolCallId?: unknown; answers?: unknown }
        | undefined
      const turnId = typeof body?.turnId === 'string' ? body.turnId.trim() : ''
      if (!params.success || !turnId) return invalidParameters(reply)
      if (!deps.turnManager) {
        return reply
          .code(404)
          .send({ error: { message: 'Interaction decisions are unavailable.' } })
      }
      const rawDecision = body?.decision
      const decision =
        rawDecision === undefined
          ? undefined
          : typeof rawDecision === 'string' && isInteractionDecision(rawDecision)
            ? rawDecision
            : null
      if (decision === null) {
        return reply.code(400).send({
          error: { code: 'INTERACTION_DECISION_INVALID', message: 'Invalid interaction decision.' },
        })
      }
      const answers =
        body?.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
          ? (body.answers as Record<string, unknown>)
          : undefined
      const toolCallId =
        typeof body?.toolCallId === 'string' && body.toolCallId ? body.toolCallId : undefined
      try {
        const outcome = await deps.turnManager.submitInteractionDecision(
          params.data.storyId,
          params.data.id,
          {
            interruptionId: params.data.interruptionId,
            ...(decision ? { decision } : {}),
            ...(answers ? { answers } : {}),
            turnId,
            ...(toolCallId ? { toolCallId } : {}),
          },
        )
        return { ...outcome }
      } catch (error) {
        if (error instanceof InteractionDecisionError) {
          return reply.code(error.status).send({
            error: { code: error.code, message: error.message },
          })
        }
        return reply.code(500).send({
          error: {
            code: 'INTERACTION_DECISION_FAILED',
            message: error instanceof Error ? error.message : 'Interaction decision failed.',
          },
        })
      }
    },
  )

  /**
   * 已跟踪会话的执行标记（供会话列表展示执行中 / 待审批 / 等待回答）。
   * 只读内存状态，不访问上游，避免误判或唤醒实例。
   */
  app.get('/api/v1/console/session-status', (_request, reply) => {
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Execution status is unavailable.' } })
    }
    return { sessions: deps.turnManager.listTrackedSessions() }
  })

  /**
   * 页面级 SSE：一条连接承载多需求多会话的轮次事件。
   * 浏览器断开只移除本连接的监听，不中止 Node 侧上游消费。
   * 续传游标：查询参数 `?afterSequence=<n>&generation=<g>`（不读取 `Last-Event-ID`）。
   * 服务端在同一同步边界内决定快照 / 增量 / 缺口，避免「读历史与开始监听之间」漏事件。
   */
  app.get('/api/v1/events', (request, reply) => {
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Console events are unavailable.' } })
    }
    const turnManager = deps.turnManager
    const after = parseEventsCursor(request)
    const heartbeatMs = deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS
    reply.hijack()
    // 显式关闭长连接请求/响应/socket 的空闲超时，避免 Node 默认超时切断空闲 SSE
    request.raw.setTimeout?.(0)
    ;(reply.raw as Writable & { setTimeout?: (ms: number) => void }).setTimeout?.(0)
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    reply.raw.flushHeaders()
    // 关闭 Nagle 与 socket 超时：SSE 帧小块即时下发，长连接不被 idle timeout 断开
    const socket = (
      reply.raw as Writable & {
        socket?: { setNoDelay?: (on: boolean) => void; setTimeout?: (ms: number) => void }
      }
    ).socket
    socket?.setNoDelay?.(true)
    socket?.setTimeout?.(0)
    let streamClosed = false
    let subscription: ConsoleSseSubscription | undefined
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined
    const stopHeartbeat = (): void => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
    }
    const { writeFrame, writeKeepalive } = createSseFrameWriter(reply.raw)
    const cleanupRef = (): void => closeConnection('closed')
    /** 结束该 SSE 连接并清理订阅与心跳定时器（幂等）；reason 为 overflow/client_gone 时记录脱敏诊断日志 */
    const closeConnection = (reason: 'overflow' | 'closed' | 'client_gone'): void => {
      if (streamClosed) return
      streamClosed = true
      stopHeartbeat()
      sseCleanups.delete(cleanupRef)
      subscription?.unsubscribe()
      subscription = undefined
      if (reason === 'overflow' || reason === 'client_gone') {
        // 慢订阅者/写失败：记录脱敏诊断日志并断开该连接（它重连时会收到 resync.required）
        deps.logAcpSubscriber?.({
          code: 'ACP_EVENT_SUBSCRIBER',
          action: 'overflow',
          outcome: 'dropped',
          reason: reason === 'overflow' ? 'write_backpressure' : 'client_gone',
        })
      }
      // 写失败 / 慢订阅者 / 归属清理：主动结束该 SSE 响应（浏览器自动重连并携带游标，必要时重新同步）
      try {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          if (reason === 'overflow') {
            // 慢订阅者被隔离：明确告知该连接需要重新同步（浏览器据此清空本地游标、重新同步并重连）
            const latest = turnManager.readTrace()
            reply.raw.write(
              formatConsoleSseFrame({
                type: 'heartbeat',
                stream: 'resync.required',
                sequence: latest.boundary,
                generation: latest.generation,
                sessionSequence: 0,
                storyId: '',
                sessionId: '',
                turnId: '',
                cursor: { sequence: latest.boundary, generation: latest.generation },
                message: 'subscriber overflow: resync required',
              }),
            )
          }
          reply.raw.end()
        }
      } catch {
        // 已关闭的连接忽略
      }
    }
    sseCleanups.add(cleanupRef)
    const writeEvent = (event: ConsoleEvent): boolean => {
      if (streamClosed) return false
      return writeFrame(event)
    }
    subscription = startConsoleSubscription(turnManager, after, writeEvent, (endReason) => {
      closeConnection(endReason)
    })
    if (streamClosed) {
      subscription?.unsubscribe()
      subscription = undefined
      stopHeartbeat()
    } else {
      // 建连后立即下发注释帧，保证 `?afterSequence=latest` 无新增事件重连时经代理也能毫秒级完成首包握手，
      // 不必等待 15 秒首个心跳才离开「正在恢复连接」状态
      if (!reply.raw.destroyed && !reply.raw.writableEnded && !reply.raw.closed) {
        try {
          reply.raw.write(': connected\n\n')
        } catch {
          closeConnection('client_gone')
        }
      }
      if (!streamClosed && heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (streamClosed) {
            stopHeartbeat()
            return
          }
          const status = writeKeepalive()
          if (status === 'overflow') {
            closeConnection('overflow')
          } else if (status === 'closed') {
            closeConnection('client_gone')
          }
        }, heartbeatMs)
        heartbeatTimer.unref?.()
      }
    }
    reply.raw.once('close', () => closeConnection('closed'))
    reply.raw.once('error', () => closeConnection('client_gone'))
    return reply
  })

  /**
   * 托管发送入口：登记轮次后立刻返回 202，不等待整轮执行完成。
   */
  app.post('/api/v1/stories/:storyId/sessions/:id/prompt', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = request.body as { sendId?: unknown; prompt?: unknown } | undefined
    const sendId = typeof body?.sendId === 'string' ? body.sendId : ''
    const prompt = Array.isArray(body?.prompt) ? body.prompt : undefined
    if (!params.success || !sendId || !prompt) return invalidParameters(reply)
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Managed prompts are unavailable.' } })
    }
    try {
      const acceptance = await deps.turnManager.accept(
        params.data.storyId,
        (request.params as { id: string }).id,
        sendId,
        prompt,
      )
      return reply.code(202).send(acceptance)
    } catch (error) {
      // 冲突细分可区分 error.code：内容冲突 / 轮次重叠 / 实例已停止 / 实例忙锁（未分类冲突保持通用 409）
      return sendPromptConflictReply(reply, error)
    }
  })

  /**
   * 显式激活会话入口：实例空闲时经 Node 串行队列按需懒执行 `session/resume` 并更新当前激活会话；
   * 若目标已是当前有效连接的激活会话则跳过重复 `session/resume`；实例忙时返回 `409 STORY_TURN_BUSY`。
   */
  app.post('/api/v1/stories/:storyId/sessions/:id/activate', async (request, reply) => {
    const params = storyParamsSchema
      .extend({ id: codeBuddySessionIdSchema })
      .safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Session activation is unavailable.' } })
    }
    const body = request.body as { cwd?: unknown } | undefined
    const cwd = typeof body?.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined
    try {
      return await deps.turnManager.activateSession(params.data.storyId, params.data.id, cwd)
    } catch (error) {
      if (error instanceof AcpPromptConflictError) {
        return sendPromptConflictReply(reply, error)
      }
      return acpUpstreamError(request, reply, error)
    }
  })

  /**
   * 托管取消入口：必须指明目标轮次 `turnId`。
   * 仅在目标轮次仍与该会话当前活动轮次匹配时，由 Node 向持有连接转发无 RPC id 的 `session/cancel` 通知；
   * 同一轮次重复取消幂等（不再发上游，`duplicate: true`）；仅当请求显式声明 `retry: true` 且携带同一 `turnId`
   * 且上次未确认时允许重试；不匹配/过期/轮次已结束返回 409，绝不作用于新一轮。
   * 通知已发送仅表示「取消已请求」，上游未确认时返回 `status:'unconfirmed'`，不谎报远端已停止。
   */
  app.post('/api/v1/stories/:storyId/sessions/:id/cancel', async (request, reply) => {
    const paramsSchema = storyParamsSchema.extend({ id: codeBuddySessionIdSchema })
    const params = paramsSchema.safeParse(request.params)
    const body = request.body as { turnId?: unknown; retry?: unknown } | undefined
    const turnId = typeof body?.turnId === 'string' ? body.turnId.trim() : ''
    const retry = body?.retry === true
    if (!params.success || !turnId) return invalidParameters(reply)
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Managed prompts are unavailable.' } })
    }
    try {
      const outcome = await deps.turnManager.cancel(
        params.data.storyId,
        params.data.id,
        turnId,
        retry ? { retry: true } : undefined,
      )
      return outcome
    } catch (error) {
      if (error instanceof TurnCancelMismatchError) {
        return reply.code(409).send({
          error: { code: error.code, message: error.message },
        })
      }
      return reply.code(500).send({
        error: {
          code: 'TURN_CANCEL_FAILED',
          message: error instanceof Error ? error.message : 'Cancel request failed.',
        },
      })
    }
  })

  /**
   * 托管设置入口：模型 / 权限模式 / 会话配置项由 Node 代浏览器调用对应 ACP 方法。
   * 成功返回 `{ ok: true, ... }` 并广播 `turn.settings`；失败返回 `{ ok: false, message }`（HTTP 200，
   * 由浏览器回滚本地值并提示）；参数非法返回 400，无托管能力返回 404。
   * 成功后登记「设置归属」（需求 + 会话），让通知流里的设置类更新可实时同步到页面设置区。
   */
  app.post('/api/v1/stories/:storyId/sessions/:id/settings', async (request, reply) => {
    const paramsSchema = storyParamsSchema.extend({ id: codeBuddySessionIdSchema })
    const params = paramsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const body = request.body as Record<string, unknown> | undefined
    const action = typeof body?.action === 'string' ? body.action : ''
    if (!deps.turnManager) {
      return reply.code(404).send({ error: { message: 'Managed settings are unavailable.' } })
    }
    const storyId = params.data.storyId
    const sessionId = params.data.id
    try {
      let outcome: ManagedSettingResult
      if (action === 'set_model') {
        const modelId = typeof body?.modelId === 'string' ? body.modelId.trim() : ''
        if (!modelId) return invalidParameters(reply)
        deps.turnManager.registerSession(storyId, sessionId)
        outcome = await deps.turnManager.setModel(storyId, sessionId, modelId)
      } else if (action === 'set_mode') {
        const modeId = typeof body?.modeId === 'string' ? body.modeId.trim() : ''
        if (!modeId) return invalidParameters(reply)
        deps.turnManager.registerSession(storyId, sessionId)
        outcome = await deps.turnManager.setMode(storyId, sessionId, modeId)
      } else if (action === 'set_config_option') {
        const configId = typeof body?.configId === 'string' ? body.configId.trim() : ''
        if (!configId || !('value' in (body ?? {}))) return invalidParameters(reply)
        deps.turnManager.registerSession(storyId, sessionId)
        outcome = await deps.turnManager.setConfigOption(storyId, sessionId, configId, body?.value)
      } else {
        return invalidParameters(reply)
      }
      return outcome
    } catch (error) {
      if (error instanceof AcpPromptConflictError) {
        return sendPromptConflictReply(reply, error)
      }
      return acpUpstreamError(request, reply, error)
    }
  })

  /**
   * 解析请求使用的 ACP 连接 ID：有显式头（其他既有调用方）时沿用，否则由 Node 所有者提供。
   * 显式连接头仅代表既有代理调用方直连其自己建立的连接，**不得**作为「控制台托管持有写入」的证据；
   * 仅 Node 管理的轮次（`turnManager`）才判定写入归属。
   * @param storyId 需求 ID
   * @param explicitConnectionId 请求头携带的连接 ID
   * @returns 连接 ID 与是否由 Node 托管
   */
  async function resolveConnection(
    storyId: string,
    explicitConnectionId: string | undefined,
    readOnly = false,
  ): Promise<{ connectionId: string; managed: boolean }> {
    // 显式连接头为既有调用方（含未升级页面）保留原代理行为；托管写入权只由 Node 管理轮次判定。
    if (explicitConnectionId) return { connectionId: explicitConnectionId, managed: false }
    if (!deps.connectionOwner) {
      throw new CodeBuddyApiError(400, 'Missing acp-connection-id header.')
    }
    const connection = await deps.connectionOwner.ensure(storyId, readOnly)
    return { connectionId: connection.connectionId, managed: true }
  }

  /**
   * 判断携带显式 `acp-connection-id` 的 POST /acp 调用方是否为普通 `session/prompt` 写入。
   * 外部客户端自身持有的主会话保留只读与轻量回复路径：不把连接存在当作持有写入权，
   * 不自动接管其轮次，也不因该请求在当前需求下存在活动托管轮次而改写其归属。
   * @param method JSON-RPC method
   * @returns 需要按外部只读写入处理（不进入托管归并）返回 true
   */
  function isExternalPromptWrite(
    method: string,
    explicitConnectionId: string | undefined,
  ): boolean {
    return Boolean(explicitConnectionId) && method === 'session/prompt'
  }

  app.post('/api/v1/stories/:storyId/acp/connect', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      if (deps.connectionOwner) {
        const connection = await deps.connectionOwner.ensure(params.data.storyId)
        // 托管连接已由 Node 完成 connect + initialize：告诉前端无需再重复 initialize（真实实例会回 400）
        return { connectionId: connection.connectionId, managed: true }
      }
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(service.port, '/api/v1/acp/connect', 'POST')
      const parsed = acpConnectResponseSchema.safeParse(unwrapCodeBuddyData(result))
      if (!parsed.success) {
        throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid ACP connect response.')
      }
      return parsed.data
    } catch (error) {
      return acpUpstreamError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    const controller = new AbortController()
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort()
    })
    try {
      const { connectionId, managed } = await resolveConnection(
        params.data.storyId,
        readConnectionId(request),
        true,
      )
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const releaseUse = managed ? deps.connectionOwner?.beginUse(params.data.storyId) : undefined
      controller.signal.addEventListener('abort', () => releaseUse?.(), { once: true })
      const upstream = await deps.api.openStream(service.port, '/api/v1/acp', controller.signal, {
        method: 'GET',
        headers: { 'acp-connection-id': connectionId },
      })
      // 通知流同样采集 session/update：POST/GET 共享同一会话去重集合，外部 writer / 轻量 reply 的增量从此进入回放
      const collector = createExchangeCollector(
        deps,
        params.data.storyId,
        'get',
        ACP_NOTIFICATION_METHOD,
      )
      try {
        await pipeAcpUpstreamResponse(upstream, reply, undefined, {
          source: 'get',
          method: ACP_NOTIFICATION_METHOD,
          onSessionUpdate: collector.onSessionUpdate,
          onError: collector.onError,
        })
      } finally {
        releaseUse?.()
      }
    } catch (error) {
      if (reply.sent) return
      return acpUpstreamError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = acpJsonRpcRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)

    const controller = new AbortController()
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort()
    })
    const storyId = params.data.storyId
    const method = body.data.method
    const sessionIdOut: { value?: string } = {}
    const requestSessionId =
      typeof body.data.params?.sessionId === 'string' ? body.data.params.sessionId : undefined
    const explicitConnectionId = readConnectionId(request)
    // 显式连接头仅代表既有代理调用方；外部客户端自身的 prompt 写入不属于本控制台托管持有，
    // 回放采集时也不改写托管轮次的归属（仅 Node 管理轮次判定写入归属）。
    const externalPromptWrite = isExternalPromptWrite(method, explicitConnectionId)
    const collector = createExchangeCollector(deps, storyId, 'post', method, {
      externalPromptWrite,
    })
    let releaseUse: (() => void) | undefined
    const checkManagedBusy = (): void => {
      if (explicitConnectionId || !MANAGED_ACP_SERIAL_METHODS.has(method)) return
      const busy = deps.connectionOwner?.getBusyOwner(storyId)
      if (busy) throw buildStoryTurnBusyError(busy)
      if (deps.turnManager?.hasActiveStoryTurn(storyId)) {
        throw buildStoryTurnBusyError({
          kind: 'turn',
          storyId,
          sessionId: requestSessionId ?? '',
          turnId: '',
          startedAt: Date.now(),
        })
      }
    }
    try {
      checkManagedBusy()
      const openUpstreamPost = async (): Promise<{ upstream: Response; managed: boolean }> => {
        const { connectionId, managed } = await resolveConnection(storyId, explicitConnectionId)
        const service = await deps.ensureStoryService(storyId)
        releaseUse = managed ? deps.connectionOwner?.beginUse(storyId) : undefined
        controller.signal.addEventListener('abort', () => releaseUse?.(), { once: true })
        const upstream = await deps.api.openStream(service.port, '/api/v1/acp', controller.signal, {
          method: 'POST',
          body: body.data,
          headers: {
            'acp-connection-id': connectionId,
            accept: 'text/event-stream, application/json',
          },
        })
        return { upstream, managed }
      }

      const pipeAndFinalize = async (upstream: Response, managed: boolean): Promise<void> => {
        // 先取请求 params 里的 sessionId（session/prompt、session/resume 等都有），
        // 再补 SSE 响应里解析出的（session/new 的 result）；两者都没有时回调按 method 退化处理
        if (requestSessionId) sessionIdOut.value = requestSessionId
        let outcome: { failed: boolean; aborted: boolean; collected: number } = {
          failed: false,
          aborted: false,
          collected: 0,
        }
        try {
          const result = await pipeAcpUpstreamResponse(upstream, reply, sessionIdOut, {
            source: 'post',
            method,
            onSessionUpdate: collector.onSessionUpdate,
            onSettingUpdate:
              !explicitConnectionId &&
              (method === 'session/new' || method === 'session/resume' || method === 'session/load')
                ? (input) => {
                    deps.connectionOwner?.recordSessionUpdateMetadata(
                      storyId,
                      input.sessionId,
                      input.update,
                    )
                    deps.turnManager?.registerSession(storyId, input.sessionId)
                    deps.turnManager?.syncSettingUpdate({
                      source: 'post',
                      sessionId: input.sessionId,
                      event: input.event,
                      update: input.update,
                      storyId,
                    })
                  }
                : undefined,
            onRpcResult:
              !explicitConnectionId &&
              (method === 'session/new' || method === 'session/resume' || method === 'session/load')
                ? (info) => {
                    const targetSessionId = info.sessionId ?? sessionIdOut.value
                    deps.connectionOwner?.recordSessionInitResult(
                      storyId,
                      targetSessionId,
                      info.result,
                    )
                    if (targetSessionId) {
                      deps.turnManager?.registerSession(storyId, targetSessionId)
                    }
                  }
                : undefined,
            onError: collector.onError,
          })
          outcome = {
            failed: result.failed,
            aborted: result.aborted,
            collected: result.collected,
          }
        } catch (error) {
          // 流异常（上游断开 / 客户端 abort / pipeline 抛错）：标记 failed/aborted 供回调回退清空回放；
          // 已采集到的事件仍计入 collected，由装配层结合 failed 判定回退
          outcome = {
            failed: true,
            aborted: isReplyAborted(reply),
            collected: collector.tracker.handled,
          }
          throw error
        } finally {
          if (
            managed &&
            !outcome.failed &&
            !outcome.aborted &&
            sessionIdOut.value &&
            MANAGED_ACP_SERIAL_METHODS.has(method)
          ) {
            deps.connectionOwner?.setActiveSession(storyId, sessionIdOut.value)
          }
          // 正常完成 / 上游报错 / 客户端 abort（pipeline 抛错）都执行：确保会话缓存不会长期陈旧
          deps.onAcpExchange?.(
            buildExchangeInput(
              {
                storyId,
                method,
                ...(sessionIdOut.value ? { sessionId: sessionIdOut.value } : {}),
              },
              outcome,
              collector.tracker,
            ),
          )
        }
      }

      if (!explicitConnectionId && deps.connectionOwner && MANAGED_ACP_SERIAL_METHODS.has(method)) {
        if (method === 'session/prompt') {
          let busyLease: Extract<BusyLockAcquireResult, { acquired: true }> | undefined
          try {
            const opened = await deps.connectionOwner.runSerialized(storyId, async () => {
              checkManagedBusy()
              const lease = deps.connectionOwner!.tryAcquireBusyOwner({
                kind: 'turn',
                storyId,
                sessionId: requestSessionId ?? '',
                turnId: '',
              })
              if (!lease.acquired) throw buildStoryTurnBusyError(lease.owner)
              busyLease = lease
              try {
                if (requestSessionId) {
                  deps.connectionOwner!.prepareConnectionForSession(storyId, requestSessionId)
                }
                return await openUpstreamPost()
              } catch (err) {
                lease.release()
                busyLease = undefined
                throw err
              }
            })
            await pipeAndFinalize(opened.upstream, opened.managed)
          } finally {
            busyLease?.release()
          }
        } else {
          await deps.connectionOwner.runSerialized(storyId, async () => {
            checkManagedBusy()
            if (method === 'session/new') {
              deps.connectionOwner!.prepareConnectionForSession(storyId, undefined)
            } else if (requestSessionId) {
              deps.connectionOwner!.prepareConnectionForSession(storyId, requestSessionId)
            }
            const opened = await openUpstreamPost()
            await pipeAndFinalize(opened.upstream, opened.managed)
          })
        }
      } else {
        const opened = await openUpstreamPost()
        await pipeAndFinalize(opened.upstream, opened.managed)
      }
    } catch (error) {
      if (error instanceof AcpPromptConflictError && !reply.sent) {
        return sendPromptConflictReply(reply, error)
      }
      if (reply.sent) return
      return acpUpstreamError(request, reply, error)
    } finally {
      releaseUse?.()
    }
  })

  app.delete('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const { connectionId, managed } = await resolveConnection(
        params.data.storyId,
        readConnectionId(request),
        true,
      )
      // 主动断开：先停止该需求下的通知流监听并清理重试计时器（主动断开不重连），再释放连接
      deps.turnManager?.stopNotificationStream(params.data.storyId)
      if (managed) {
        // 主动断开只释放 Node 侧连接，不向已停止实例发送 DELETE（且不标为实例已停止）。
        deps.connectionOwner?.release(params.data.storyId, 'replaced')
        return reply.code(204).send()
      }
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      await deps.api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
        headers: { 'acp-connection-id': connectionId },
      })
      return reply.code(204).send()
    } catch (error) {
      return acpUpstreamError(request, reply, error)
    }
  })
}
