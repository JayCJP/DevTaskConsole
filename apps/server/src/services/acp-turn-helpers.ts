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
  type ReplayBaseline,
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

/** 从文本 SSE / NDJSON 响应提取到的 `session/update` 帧 */
export interface AcpReplyStreamUpdate {
  sessionId?: string
  update: Record<string, unknown>
}

/**
 * 从 SSE / NDJSON 字符串响应中解析最后一条带 `result` 或 `error` 的 JSON-RPC 包络，
 * 同时采集流内的 `session/update` 通知（如 `available_commands_update` / `config_option_update`）。
 * @param text 原始 SSE / NDJSON 响应文本
 * @returns 命中的 JSON-RPC 响应对象与流内更新列表
 */
function parseJsonRpcFromTextStream(text: string): {
  reply?: Record<string, unknown>
  updates: AcpReplyStreamUpdate[]
} {
  let matched: Record<string, unknown> | undefined
  const updates: AcpReplyStreamUpdate[] = []
  const collectFrame = (parsed: unknown): void => {
    if (!isRecord(parsed)) return
    if (parsed.method === 'session/update' && isRecord(parsed.params)) {
      const update = isRecord(parsed.params.update) ? parsed.params.update : undefined
      if (update) {
        const sessionId =
          typeof parsed.params.sessionId === 'string' && parsed.params.sessionId
            ? parsed.params.sessionId
            : undefined
        updates.push({ ...(sessionId ? { sessionId } : {}), update })
      }
    }
    if ('error' in parsed || 'result' in parsed) {
      matched = parsed
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(':') || line === 'data: [DONE]' || line === '[DONE]') continue
    const payload = line.startsWith('data:') ? line.slice('data:'.length).trimStart() : line
    if (!payload || payload === '[DONE]') continue
    try {
      collectFrame(JSON.parse(payload) as unknown)
    } catch {
      // 忽略 SSE 注释/控制行与跨行分片无法独立解析的文本
    }
  }
  if (matched) return { reply: matched, updates }
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice('data:'.length).trimStart())
      .join('\n')
      .trim()
    if (!data || data === '[DONE]') continue
    try {
      collectFrame(JSON.parse(data) as unknown)
    } catch {
      // 忽略非 JSON SSE 块
    }
  }
  return { ...(matched ? { reply: matched } : {}), updates }
}

/**
 * 解析上游 ACP JSON-RPC 响应：兼容 data 包装、JSON-RPC 包络、SSE/NDJSON 文本与裸 result；
 * 提取 error 文本、result 与流内 `session/update` 通知。
 * @param raw 上游响应（`CodeBuddyApi.request` 的返回）
 * @returns 解析出的 JSON-RPC 错误消息、result 与可选 updates
 */
export function readAcpRpcReply(raw: unknown): {
  result?: unknown
  error?: string
  errorCode?: number
  updates?: AcpReplyStreamUpdate[]
} {
  const streamed = typeof raw === 'string' ? parseJsonRpcFromTextStream(raw) : undefined
  const source = streamed?.reply ?? raw
  const updates = streamed?.updates.length ? streamed.updates : undefined
  const root = isRecord(source) && isRecord(source.data) ? source.data : source
  if (!isRecord(root)) return { result: raw, ...(updates ? { updates } : {}) }
  const hasRpcShape = root.jsonrpc === '2.0' || 'result' in root || 'error' in root
  if (!hasRpcShape) return { result: root, ...(updates ? { updates } : {}) }
  if (isRecord(root.error)) {
    const message =
      typeof root.error.message === 'string' && root.error.message
        ? root.error.message
        : 'ACP request failed'
    const errorCode = typeof root.error.code === 'number' ? root.error.code : undefined
    return {
      error: message,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(updates ? { updates } : {}),
    }
  }
  return { result: root.result, ...(updates ? { updates } : {}) }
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

/** 回放响应附带的顶层空闲快照 */
export interface ReplaySnapshotInfo {
  busy?: boolean
  activeGoal?: unknown
}

/** 提取后的规范化回放载荷 */
export interface ExtractedReplayPayload {
  events: Array<Record<string, unknown>>
  snapshot?: ReplaySnapshotInfo
}

/**
 * 归一化单条回放事件，提取核心 sessionUpdate 对象。
 * @param raw 原始事件记录
 * @returns sessionUpdate 对象；无法识别时返回 undefined
 */
export function extractReplayUpdate(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  // 回放事件可能是 { sessionUpdate, ... } 直接形状或 { type:'sessionUpdate', update }
  const update = isRecord(raw.update) ? raw.update : raw
  return typeof update.sessionUpdate === 'string' ? update : undefined
}

/**
 * 从回放响应中同时取出事件数组与可选顶层 `snapshot`。
 * @param rawReplay 上游响应
 * @returns 事件数组与可选 snapshot；无法识别时返回 undefined
 */
export function extractReplayPayload(rawReplay: unknown): ExtractedReplayPayload | undefined {
  const root = isRecord(rawReplay) ? rawReplay : undefined
  const data = root && isRecord(root.data) ? root.data : root
  if (!data || !Array.isArray(data.events)) return undefined
  const events: Array<Record<string, unknown>> = []
  for (const raw of data.events) {
    const update = extractReplayUpdate(raw)
    if (update) events.push(update)
  }
  let snapshot: ReplaySnapshotInfo | undefined
  if (isRecord(data.snapshot)) {
    snapshot = {
      ...(typeof data.snapshot.busy === 'boolean' ? { busy: data.snapshot.busy } : {}),
      ...('activeGoal' in data.snapshot ? { activeGoal: data.snapshot.activeGoal } : {}),
    }
  }
  return { events, ...(snapshot !== undefined ? { snapshot } : {}) }
}

/**
 * 从回放响应中取出事件数组。
 * @param rawReplay 上游响应
 * @returns 规范化后的 ReplayUpdate 数组；无法识别时返回 undefined
 */
export function extractReplayEvents(
  rawReplay: unknown,
): Array<Record<string, unknown>> | undefined {
  return extractReplayPayload(rawReplay)?.events
}

/**
 * 从序列化的 prompt 内容块数组中提取纯文本（用于回放用户消息对齐）。
 * @param promptJson `JSON.stringify(prompt)` 字符串
 * @returns 拼接后的文本
 */
export function extractPromptText(promptJson: string): string {
  let blocks: unknown
  try {
    blocks = JSON.parse(promptJson)
  } catch {
    return ''
  }
  if (!Array.isArray(blocks)) return ''
  const texts: string[] = []
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text) {
      texts.push(block.text)
    }
  }
  return texts.join('\n')
}

/**
 * 读取回放更新携带的稳定 `messageId`。
 * @param update 回放事件
 * @returns 消息标识（缺省返回 undefined）
 */
export function extractUpdateMessageId(update: Record<string, unknown>): string | undefined {
  if (typeof update.messageId === 'string' && update.messageId) return update.messageId
  const meta = isRecord(update._meta) ? update._meta : undefined
  const metaId = meta?.['codebuddy.ai/messageId']
  return typeof metaId === 'string' && metaId ? metaId : undefined
}

function extractChunkText(update: Record<string, unknown>): string {
  if (isRecord(update.content)) {
    if (update.content.type === 'text' && typeof update.content.text === 'string') {
      return update.content.text
    }
  } else if (Array.isArray(update.content)) {
    const parts: string[] = []
    for (const block of update.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('')
  }
  return typeof update.text === 'string' ? update.text : ''
}

function isAssistantOutputOrCompletedTool(update: Record<string, unknown>): boolean {
  const kind = update.sessionUpdate
  if (kind === 'agent_message_chunk') {
    const meta = isRecord(update._meta) ? update._meta : undefined
    if (meta?.['codebuddy.ai/isCompactSummary'] === true) return false
    return extractChunkText(update).trim().length > 0
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    return update.status === 'completed' || update.status === 'failed'
  }
  return false
}

/**
 * 在回放事件中定位本轮用户消息并评估其后的助手输出：
 * - 先跳过最后一个 `session_end` 及轮次受理前已存在的基线前缀（防止同文历史轮次串台）；
 * - 优先按已采集的 `userMessageId` 精准定位；否则在基线之后按提示词文本匹配最近一次用户消息；
 * - 判定是否已见本轮用户消息，以及其后（或基线之后）是否存在非空助手输出或已完结工具调用。
 */
export function evaluateIdleSnapshotTail(input: {
  replayEvents: Array<Record<string, unknown>>
  promptText: string
  userMessageId?: string
  baseline?: ReplayBaseline
}): { seenTurnUserMessage: boolean; hasAssistantOutput: boolean } {
  const { replayEvents, promptText, userMessageId, baseline } = input
  const baselineLength = baseline?.length
  const baselineTailKey = baseline?.tailKey
  const priorUserMessageIds = baseline?.priorUserMessageIds
  let minStart = 0
  for (let i = replayEvents.length - 1; i >= 0; i -= 1) {
    if (replayEvents[i]!.sessionUpdate === 'session_end') {
      minStart = i + 1
      break
    }
  }
  if (baselineLength && baselineLength > minStart) {
    if (baselineTailKey) {
      if (
        replayEvents.length >= baselineLength &&
        canonicalUpdateKey(replayEvents[baselineLength - 1]) === baselineTailKey
      ) {
        minStart = baselineLength
      } else {
        for (let i = replayEvents.length - 1; i >= minStart; i -= 1) {
          if (canonicalUpdateKey(replayEvents[i]) === baselineTailKey) {
            minStart = i + 1
            break
          }
        }
      }
    } else if (replayEvents.length >= baselineLength) {
      minStart = baselineLength
    }
  }

  const tail = replayEvents.slice(minStart)
  interface UserGroup {
    startIndex: number
    endIndex: number
    messageId?: string
    text: string
  }
  const userGroups: UserGroup[] = []
  let current: UserGroup | undefined
  for (let i = 0; i < tail.length; i += 1) {
    const update = tail[i]!
    if (update.sessionUpdate === 'user_message_chunk') {
      const msgId = extractUpdateMessageId(update)
      const chunkText = extractChunkText(update)
      if (current && ((msgId && current.messageId === msgId) || (!msgId && !current.messageId))) {
        current.endIndex = i
        current.text += chunkText
      } else {
        current = {
          startIndex: i,
          endIndex: i,
          ...(msgId ? { messageId: msgId } : {}),
          text: chunkText,
        }
        userGroups.push(current)
      }
    } else {
      current = undefined
    }
  }

  let matchedGroup: UserGroup | undefined
  if (userMessageId) {
    matchedGroup = userGroups.find((g) => g.messageId === userMessageId)
  }
  if (!matchedGroup) {
    const normalizedPrompt = promptText.trim()
    for (let i = userGroups.length - 1; i >= 0; i -= 1) {
      const group = userGroups[i]!
      if (group.messageId && priorUserMessageIds?.has(group.messageId)) continue
      if (!normalizedPrompt || group.text.trim() === normalizedPrompt) {
        matchedGroup = group
        break
      }
    }
  }

  const seenTurnUserMessage = matchedGroup !== undefined
  const outputSlice = matchedGroup ? tail.slice(matchedGroup.endIndex + 1) : tail
  const hasAssistantOutput = outputSlice.some(isAssistantOutputOrCompletedTool)
  return { seenTurnUserMessage, hasAssistantOutput }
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
