/**
 * ACP 轮次管理器的纯辅助函数：游标续传判定、断线退避、流读取、事件大小估算、
 * 执行状态补丁/判定与回放锚点规范化。全部为无状态纯函数，不持有轮次管理器状态。
 */
import { isRecord } from '@devtask/shared'
import { CodeBuddyApiError } from './codebuddy-api.js'
import {
  ACP_RECONNECT_BACKOFF_MS,
  AGENT_PHASES,
  type ConsoleEvent,
  type TurnAgentPhase,
  type TurnCancelOutcome,
  type TurnExecutionSnapshot,
} from './acp-turn-types.js'

/** 执行状态补丁：键限定为快照字段名，undefined 表示清除该字段（由 `applyExecutionPatch` 落定） */
export type ExecutionPatch = Partial<Record<keyof TurnExecutionSnapshot, unknown>>

/**
 * 判断浏览器携带的续传游标是否仍可按增量续传（页面 SSE 订阅与轮次管理器共用同一口径）：
 * 代次一致（未携带代次视为一致）、游标不领先于当前边界、且不早于缓冲起点。
 * @param after 浏览器携带的续传游标
 * @param stream 当前流状态：代次 / 边界序号 / 缓冲内最早事件序号（无缓冲时为边界 + 1）
 * @returns 可增量续传返回 true；否则应发 `resync.required` 并重新同步
 */
export function isResumableCursor(
  after: { sequence: number; generation?: number },
  stream: { generation: number; boundary: number; oldest: number },
): boolean {
  const generationMatches = after.generation === undefined || after.generation === stream.generation
  // 游标不能领先于当前边界（伪造或来自其它实例）：按过期处理，强制快照重新同步
  const sequenceValid = after.sequence >= 0 && after.sequence <= stream.boundary
  return generationMatches && sequenceValid && after.sequence >= stream.oldest - 1
}

/**
 * 一次断线后等待的退避时长（超出序列取封顶值）。
 * @param attempt 连续失败次数（从 0 起）
 * @returns 等待毫秒数
 */
export function reconnectDelayMs(attempt: number): number {
  const index = Math.max(0, Math.min(attempt, ACP_RECONNECT_BACKOFF_MS.length - 1))
  return ACP_RECONNECT_BACKOFF_MS[index] ?? 30000
}

/**
 * 估算单条事件的字节数（JSON 序列化长度，用于字节上限判定）。
 * @param event 页面级事件
 * @returns 字节数；序列化异常时返回 0
 */
export function eventByteSize(event: ConsoleEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event), 'utf8')
  } catch {
    return 0
  }
}

/**
 * 错误是否表明「请求目标已冲突/失效」：轮次冲突（409）、参数/上游错误（400）、连接或会话不存在（404）。
 * 这类 HTTP 错误说明上游按协议拒绝了请求，流读取层应按读取失败收敛，而不是当作网络抖动抛出。
 * @param error 捕获的错误
 * @returns 需要按上游 HTTP 错误处理返回 true
 */
export function isUpstreamHttpFailure(error: unknown): boolean {
  return error instanceof CodeBuddyApiError && [400, 404, 409].includes(error.status)
}

/**
 * 读取标准 ReadableStream（Web Streams）的异步分片迭代器；用于读取上游响应体。
 * @param body 响应体
 * @param signal 中止信号（abort 时取消读取）
 * @returns 分片异步迭代器
 */
export async function* iterateStreamBody(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void, void> {
  const reader = body.getReader()
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

/**
 * 判断执行状态是否为「已落定的明确终态」（不含结果待确认）。
 * @param state 执行状态
 * @returns 明确终态（completed / cancelled / refusal / error）返回 true
 */
export function isExplicitTerminalState(
  state: TurnExecutionSnapshot['state'],
): state is 'completed' | 'cancelled' | 'refusal' | 'error' {
  return state === 'completed' || state === 'cancelled' || state === 'refusal' || state === 'error'
}

/**
 * 判断字符串是否为上游 session_end 的明确 stopReason。
 * @param value 待判定值
 * @returns 是 end_turn / cancelled / refusal 返回 true
 */
export function isExplicitStopReason(
  value: unknown,
): value is 'end_turn' | 'cancelled' | 'refusal' {
  return value === 'end_turn' || value === 'cancelled' || value === 'refusal'
}

/**
 * 读取更新显式声明的轮次归属（扩展字段）；上游通常不提供，存在时用于校验，不依赖它决定归属。
 * @param update 归一化后的 SessionUpdate
 * @returns 显式轮次 ID；未声明返回 undefined
 */
export function readUpdateTurnId(update: Record<string, unknown>): string | undefined {
  if (typeof update.turnId === 'string' && update.turnId) return update.turnId
  const meta = isRecord(update._meta) ? update._meta : undefined
  const fromMeta = meta?.['codebuddy.ai/turnId']
  return typeof fromMeta === 'string' && fromMeta ? fromMeta : undefined
}

/**
 * 生成对外返回的取消观察结果（去除仅内部使用的 `inFlight` 标记）。
 * @param outcome 内部取消观察记录
 * @returns 可对外序列化的取消观察结果
 */
export function cloneCancelOutcome(outcome: TurnCancelOutcome): TurnCancelOutcome {
  const { inFlight: _inFlight, ...rest } = outcome
  return rest
}

/**
 * 从 SSE / NDJSON 字符串响应中解析最后一条带 `result` 或 `error` 的 JSON-RPC 包络。
 * @param text 原始 SSE / NDJSON 响应文本
 * @returns 命中的 JSON-RPC 响应对象；未命中返回 undefined
 */
function parseJsonRpcFromTextStream(text: string): Record<string, unknown> | undefined {
  let matched: Record<string, unknown> | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(':') || line === 'data: [DONE]' || line === '[DONE]') continue
    const payload = line.startsWith('data:') ? line.slice('data:'.length).trimStart() : line
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload) as unknown
      if (isRecord(parsed) && ('error' in parsed || 'result' in parsed)) {
        matched = parsed
      }
    } catch {
      // 忽略 SSE 注释/控制行与跨行分片无法独立解析的文本
    }
  }
  if (matched) return matched
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice('data:'.length).trimStart())
      .join('\n')
      .trim()
    if (!data || data === '[DONE]') continue
    try {
      const parsed = JSON.parse(data) as unknown
      if (isRecord(parsed) && ('error' in parsed || 'result' in parsed)) {
        matched = parsed
      }
    } catch {
      // 忽略非 JSON SSE 块
    }
  }
  return matched
}

/**
 * 解析上游 ACP JSON-RPC 响应：兼容 data 包装、JSON-RPC 包络、SSE/NDJSON 文本与裸 result；提取 error 文本与 result。
 * @param raw 上游响应（`CodeBuddyApi.request` 的返回）
 * @returns 解析出的 JSON-RPC 错误消息与 result
 */
export function readAcpRpcReply(raw: unknown): { result?: unknown; error?: string } {
  const fromStream = typeof raw === 'string' ? parseJsonRpcFromTextStream(raw) : undefined
  const source = fromStream ?? raw
  const root = isRecord(source) && isRecord(source.data) ? source.data : source
  if (!isRecord(root)) return { result: raw }
  const hasRpcShape = root.jsonrpc === '2.0' || 'result' in root || 'error' in root
  if (!hasRpcShape) return { result: root }
  if (isRecord(root.error)) {
    const message =
      typeof root.error.message === 'string' && root.error.message
        ? root.error.message
        : 'ACP request failed'
    return { error: message }
  }
  return { result: root.result }
}

/**
 * 把执行状态补丁写回轮次快照：`undefined` 值表示清除该字段，其余按原类型覆盖；
 * 键被约束为快照字段名（`ExecutionPatch`），无需双重断言。
 * @param current 当前执行快照
 * @param patch 需覆盖的字段
 * @returns 新快照（不修改原对象）
 */
export function applyExecutionPatch(
  current: TurnExecutionSnapshot,
  patch: ExecutionPatch,
): TurnExecutionSnapshot {
  const next: TurnExecutionSnapshot = { ...current }
  for (const key of Object.keys(patch) as Array<keyof TurnExecutionSnapshot>) {
    const value = patch[key]
    if (value === undefined) delete next[key]
    else Object.assign(next, { [key]: value })
  }
  return next
}

/**
 * 判断字符串是否为已知 agentPhase。
 * @param value 待判定值
 * @returns 是已知阶段返回 true
 */
export function isAgentPhase(value: unknown): value is TurnAgentPhase {
  return typeof value === 'string' && AGENT_PHASES.has(value as TurnAgentPhase)
}

/**
 * 把更新对象规范化为可比较的稳定字符串（键排序），用于回放锚点定位。
 * @param value 任意值
 * @returns 规范化字符串
 */
export function canonicalUpdateKey(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/**
 * 递归按字典序排序对象键，生成稳定结构。
 * @param value 任意值
 * @returns 键排序后的结构
 */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = sortKeys(value[key])
    }
    return sorted
  }
  return value
}

/**
 * 从回放响应中取出事件数组。
 * @param rawReplay 上游响应
 * @returns 规范化后的 ReplayUpdate 数组；无法识别时返回 undefined
 */
export function extractReplayEvents(
  rawReplay: unknown,
): Array<Record<string, unknown>> | undefined {
  const root = isRecord(rawReplay) ? rawReplay : undefined
  const data = root && isRecord(root.data) ? root.data : root
  if (!data || !Array.isArray(data.events)) return undefined
  const events: Array<Record<string, unknown>> = []
  for (const raw of data.events) {
    if (!isRecord(raw)) continue
    // 回放事件可能是 { sessionUpdate, ... } 直接形状或 { type:'sessionUpdate', update }
    const update = isRecord(raw.update) ? raw.update : raw
    if (typeof update.sessionUpdate !== 'string') continue
    events.push(update)
  }
  return events
}

/**
 * 从 JSON-RPC session/update 消息中提取 update 体。
 * @param message JSON-RPC 消息
 * @returns update 对象；非 session/update 返回 undefined
 */
export function parseSessionUpdateMessage(
  message: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (message.method !== 'session/update') return undefined
  const params = isRecord(message.params) ? message.params : undefined
  return params && isRecord(params.update) ? params.update : undefined
}
