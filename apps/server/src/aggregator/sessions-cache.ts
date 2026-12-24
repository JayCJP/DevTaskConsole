import { createHash } from 'node:crypto'
import type { CodeBuddySession, CodeBuddySessionListResponse } from '@devtask/shared'

/** session 列表内存缓存有效期：3 小时；写操作成功后按 Story 主动更新或失效 */
export const SESSIONS_CACHE_TTL_MS = 3 * 60 * 60 * 1000

/** 实时活会话缓存有效期：0（取消 3 小时长期缓存，改为实时探测 + 并发单飞合并） */
export const LIVE_SESSION_CACHE_TTL_MS = 0
/** 历史会话回放缓存有效期：3 小时 */
export const SESSION_REPLAY_CACHE_TTL_MS = 3 * 60 * 60 * 1000
/** 会话用量缓存有效期：3 小时 */
export const SESSION_COST_CACHE_TTL_MS = 3 * 60 * 60 * 1000

/** 单个会话回放事件数上限：超限回退清空，不做头部静默截断 */
export const REPLAY_MAX_EVENTS = 5000
/** 单个会话回放估算字节上限（2MB）：按逐条事件的 JSON 字节数累计 */
export const REPLAY_MAX_BYTES = 2 * 1024 * 1024
/** 全局回放会话数上限：超出按 LRU 淘汰最久未访问的会话 */
export const REPLAY_MAX_SESSIONS = 50
/** 会话级去重集合时间窗口：30 分钟（同一事件身份在窗口内只追加一次） */
export const REPLAY_SEEN_TTL_MS = 30 * 60 * 1000
/** 会话级去重集合条数上限：2000 条，超出淘汰最旧条目 */
export const REPLAY_SEEN_MAX = 2000
/** 缓存未命中期间增量事件的待合并队列有效期：60 秒 */
export const PENDING_REPLAY_TTL_MS = 60 * 1000

/** 回放追加相关结构化日志码（供路由层/可观测性统一引用） */
export const REPLAY_APPEND_LOG = {
  /** 缓存命中并追加成功 */
  ok: 'REPLAY_APPEND_OK',
  /** 缓存未命中，事件写入待合并队列 */
  pending: 'REPLAY_APPEND_PENDING',
  /** 命中去重集合，事件被丢弃 */
  dedupDropped: 'REPLAY_APPEND_DEDUP_DROPPED',
  /** 归一化失败或超限，回退清空该会话回放 */
  fallback: 'REPLAY_APPEND_FALLBACK',
  /** 在途读取期间版本已变化，本次读取跳过写回 */
  loaderSkippedWrite: 'REPLAY_APPEND_LOADER_SKIPPED_WRITE',
  /** 轻量回复宽限窗口内未收到助手事件，回退清空该会话回放 */
  replyConfirmTimeout: 'REPLAY_REPLY_CONFIRM_TIMEOUT',
} as const

/** 回放日志码类型 */
export type ReplayLogCode = (typeof REPLAY_APPEND_LOG)[keyof typeof REPLAY_APPEND_LOG]

/**
 * 回放日志回调载荷：只记录元信息，不记录消息正文或凭据。
 * 所有字段可选：按日志码选择携带范围。
 */
export interface ReplayLogPayload {
  /** 需求（Story）ID */
  storyId?: string
  /** 会话 ID */
  sessionId?: string
  /** 事件来源（如 `acp` / `acp-get` / `light-reply`） */
  source?: string
  /** 本次处理的输入事件数 */
  count?: number
  /** 本次去重丢弃数 */
  dropped?: number
  /** 本次涉及事件的估算字节数 */
  bytes?: number
  /** 回退原因（归一化失败 / 超限类型） */
  fallback?: string
}

/** 回放日志回调：由装配层注入（例如桥接 Fastify request.log），缓存模块不直接依赖日志器 */
export type ReplayLogSink = (code: ReplayLogCode, payload: ReplayLogPayload) => void

/** 事件来源名称：ACP 请求响应流、通知流、轻量回复合成事件、回放读取合并等；调用方可传任意短标签 */
export type ReplayAppendSource = string

/**
 * 单次回放追加结果：
 * - `status`：`appended` 已写入缓存 / `pending` 已写入待合并队列 / `fallback` 已回退清空
 * - `appended`：实际写入的事件数（命中缓存或待合并队列暂存）
 * - `dropped`：按事件身份去重丢弃的事件数
 * - `fallback`：回退原因；仅 `status === 'fallback'` 时有值
 *   （`missing_update` / `missing_session_update` / `max_events` / `max_bytes` 等）
 */
export interface ReplayAppendResult {
  status: 'appended' | 'pending' | 'fallback'
  appended: number
  dropped: number
  fallback?: string
}

/** 回放缓存统计快照 */
export interface ReplayCacheStats {
  /** 回放缓存条目数 */
  entries: number
  /** 所有回放条目的估算字节总数 */
  bytes: number
  /** 待合并队列中的会话数 */
  pendingSessions: number
  /** 待合并队列中的事件总数 */
  pendingEvents: number
  /** 追加成功次数（每次 append 命中缓存计数一次） */
  appended: number
  /** 追加成功写入的事件总数 */
  appendedEvents: number
  /** 追加到待合并队列的调用次数 */
  pendingAppends: number
  /** 追加到待合并队列的事件总数 */
  pendingEventsAdded: number
  /** 去重丢弃事件总数 */
  dropped: number
  /** 回退次数 */
  fallback: number
  /** 在途读取跳过写回次数 */
  loaderSkippedWrites: number
  /** LRU 淘汰的回放会话数 */
  evicted: number
  /** 待合并队列过期清理的会话数 */
  pendingExpired: number
}

/** 按 Story 分区的缓存值：只缓存列表响应，服务不可达时由调用方直接返回错误 */
interface SessionListCache {
  at: number
  value: CodeBuddySessionListResponse
}

/**
 * 回放缓存条目：全量快照 + 追加事件 + 跨流去重集合 + 估算字节数。
 * 事件数组即缓存的 `CodeBuddySessionReplay` 响应对象（含 `events` 与可选 `sessionId`/`cwd`）。
 */
interface ReplayCacheEntry {
  /** 最近写入/追加/读取命中时间，用于 TTL 与 LRU */
  at: number
  /** 回放响应对象（`events` 按到达顺序追加） */
  value: CodeBuddySessionReplayValue
  /** 事件身份（eventId）→ 首次出现时间戳，用于跨 POST/GET/重连去重 */
  seenKeys: Map<string, number>
  /** 回放全部事件估算字节数（逐条 `Buffer.byteLength(JSON.stringify(event))`） */
  bytes: number
}

/** 待合并队列条目：缓存未命中期间收到的增量事件 */
interface PendingReplayEntry {
  events: Record<string, unknown>[]
  expiresAt: number
}

/** 回放响应值（上游全量回放或合并后的形态，`events` 为未知形态记录数组） */
interface CodeBuddySessionReplayValue {
  sessionId?: string
  cwd?: string
  events: Record<string, unknown>[]
  snapshot?: { busy?: boolean; activeGoal?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

/** 归一化后的事件：用于去重与追加写入 */
interface NormalizedReplayEvent {
  /** 归一化后的回放事件对象 */
  event: Record<string, unknown>
  /** 稳定事件身份（eventId）：有稳定 ID 时基于 ID+内容；无稳定 ID 时为 `内容身份#出现序号` */
  eventId?: string
  /** 稳定身份键（toolCallId / messageId）；无稳定 ID 时为 undefined（需要按内容+出现序号去重） */
  stableKey?: string
  /** 内容身份（仅无稳定 ID 时用于计算出现序号） */
  contentIdentity?: string
  /** 无稳定 ID 事件分配到的窗口内出现序号（从 1 开始） */
  occurrence?: number
  /** 归一化失败原因 */
  error?: string
  /** 估算字节数 */
  bytes: number
}

/** `storyId|sessionId` → 回放缓存 */
const replayBySession = new Map<string, ReplayCacheEntry>()
/** `storyId|sessionId` → 缓存未命中期间的待合并增量事件 */
const pendingReplayEvents = new Map<string, PendingReplayEntry>()
/** LRU 访问顺序：删除后再 set 即移到队尾（最近访问），队首为最久未访问 */
const replayLruOrder = new Map<string, true>()
/** 由调用方显式指定单流出现序号的事件映射（仅内存去重使用，不污染事件对象序列化） */
const eventDedupeOccurrence = new WeakMap<object, number>()

/** Story ID → 会话列表缓存 */
const cacheByStory = new Map<string, SessionListCache>()
/** Story ID → 实时活会话缓存 */
const liveByStory = new Map<string, { at: number; value: unknown }>()
/** `storyId|sessionId` → 会话用量缓存 */
const costBySession = new Map<string, { at: number; value: unknown }>()
/** 回放读取的按版本单飞在途表（同一会话同一回放版本并发 miss 合并为一次上游请求） */
const replayInFlight = new Map<string, { before: string; promise: Promise<unknown> }>()
/** 通用 TTL 缓存的在途单飞表（按缓存 Map 分区） */
const readThroughInFlight = new WeakMap<
  Map<string, { at: number; value: unknown }>,
  Map<string, { before: string; promise: Promise<unknown> }>
>()

/**
 * 每个 Story 的写版本号：写操作（失效/删除/新增会话）递增，loader 写回前校验，
 * 避免写前启动的并发列表请求把旧值写回缓存（写后读回滚）。
 */
const genByStory = new Map<string, number>()
/**
 * 每个会话回放的独立版本号：`storyId|sessionId` → gen。
 * 与 Story 级 gen 隔离，只由回放清空/追加推进，避免在途回放 loader 把失效前的旧值写回缓存。
 * 版本号在回放读取/清空时按需登记（首次读取即登记 0），保证后续单个会话失效或按需求清空都能命中并推进。
 */
const replayGenBySession = new Map<string, number>()

/**
 * 每个 Story 的回放代次：按需求清空回放时递增，
 * genOfReplay 会把它的值叠加到该需求每个会话的版本号上，一次推进全部会话（含正在途、尚未登记过的会话）。
 */
const replayStoryGen = new Map<string, number>()

/** 全局清空版本：invalidateSessionsCache() 不传 storyId 时递增，用于拦截全部在途写回 */
let globalGen = 0

/** 当前注入的回放日志回调；undefined 时静默（测试默认不注入） */
let replayLogSink: ReplayLogSink | undefined

/** 累计统计（供 getReplayCacheStats 导出，resetReplayCacheStats 重置） */
const replayStats = {
  appended: 0,
  appendedEvents: 0,
  pendingAppends: 0,
  pendingEventsAdded: 0,
  dropped: 0,
  fallback: 0,
  loaderSkippedWrites: 0,
  evicted: 0,
  pendingExpired: 0,
}

/**
 * 读取某 Story 当前的写版本号。
 * @param storyId Story ID
 * @returns 版本号
 */
function genOf(storyId: string): string {
  return `${globalGen}:${genByStory.get(storyId) ?? 0}`
}

/**
 * 读取某会话回放当前的写版本号（全局代次 + Story 回放代次 + 会话回放版本）。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 版本号
 */
function genOfReplay(key: string): string {
  const separator = key.indexOf('|')
  const storyId = separator < 0 ? key : key.slice(0, separator)
  return `${globalGen}:${replayStoryGen.get(storyId) ?? 0}:${replayGenBySession.get(key) ?? 0}`
}

/**
 * 登记某会话的回放版本（不存在时记为 0），确保后续单会话失效能命中对应版本记录。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 无返回值
 */
function registerReplayGen(key: string): void {
  if (!replayGenBySession.has(key)) replayGenBySession.set(key, 0)
}

/**
 * 递增某会话回放的写版本号（清空或追加回放后调用，让在途回放 loader 不回写旧值）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
function bumpReplayGen(storyId: string, sessionId: string): void {
  const key = replayKeyOf(storyId, sessionId)
  replayGenBySession.set(key, (replayGenBySession.get(key) ?? 0) + 1)
}

/**
 * 递增某 Story 的回放代次（按需求清空回放时调用），让该需求全部会话版本一起前进。
 * @param storyId Story ID
 * @returns 无返回值
 */
function bumpStoryReplayGen(storyId: string): void {
  replayStoryGen.set(storyId, (replayStoryGen.get(storyId) ?? 0) + 1)
}

/**
 * 递增某 Story 的写版本号（写操作后调用，让在途 loader 不回写旧值）。
 * @param storyId Story ID
 * @returns 无返回值
 */
function bumpGen(storyId: string): void {
  genByStory.set(storyId, (genByStory.get(storyId) ?? 0) + 1)
}

/**
 * 某个 `storyId|sessionId` 键的 Story 前缀。
 * @param storyId Story ID
 * @returns 键前缀
 */
function replayKeyPrefix(storyId: string): string {
  return `${storyId}|`
}

/**
 * 删除某回放键的全部数据：缓存条目、LRU 记录、待合并队列与去重集合（不清版本号）。
 * 用于失效入口与 LRU 淘汰；版本推进由调用方负责。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 无返回值
 */
function dropReplaySession(key: string): void {
  deleteReplayEntry(key)
  pendingReplayEvents.delete(key)
}

/**
 * 由需求 ID 与会话 ID 拼出回放缓存键。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @returns 回放缓存键 `storyId|sessionId`
 */
function replayKeyOf(storyId: string, sessionId: string): string {
  return `${storyId}|${sessionId}`
}

/**
 * 由回放缓存键拆出会话 ID（键格式 `storyId|sessionId`）。
 * @param key 回放缓存键
 * @returns 会话 ID；键中无分隔符时返回 undefined
 */
function sessionIdOfReplayKey(key: string): string | undefined {
  const separator = key.indexOf('|')
  return separator >= 0 ? key.slice(separator + 1) : undefined
}

/**
 * 删除某回放键在 LRU 顺序表与回放缓存中的记录（不清版本号与待合并队列）。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 无返回值
 */
function deleteReplayEntry(key: string): void {
  replayBySession.delete(key)
  replayLruOrder.delete(key)
}

/**
 * 按需求清掉该 Story 下全部会话的回放缓存条目、LRU 记录与待合并队列（不清用量缓存与版本号，版本推进由调用方负责）。
 * 待合并队列中可能还有尚未写入回放缓存的会话，也要一并清掉。
 * @param storyId 需求（Story）ID
 * @returns 无返回值
 */
function dropStoryReplayEntries(storyId: string): void {
  const prefix = replayKeyPrefix(storyId)
  for (const key of [...replayBySession.keys()]) {
    if (key.startsWith(prefix)) dropReplaySession(key)
  }
  for (const key of [...pendingReplayEvents.keys()]) {
    if (key.startsWith(prefix)) pendingReplayEvents.delete(key)
  }
}

/**
 * 读取一个 TTL 内存缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入。
 * 写入前校验版本号：期间发生过失效/更新的（gen 变化）不回写旧值，返回本次 loader 结果。
 * @param map 缓存表
 * @param key 缓存键
 * @param loader 未命中时拉取上游的函数
 * @param ttlMs 有效期（毫秒）
 * @param genKey 版本号键（通常为 storyId；回放缓存传 `storyId|sessionId` 合成键）
 * @param genResolver 版本号解析器；缺省按 Story 级版本 genOf(genKey)，回放缓存传入 genOfReplay
 * @returns 缓存值
 */
async function readThrough<T>(
  map: Map<string, { at: number; value: unknown }>,
  key: string,
  loader: () => Promise<T>,
  ttlMs: number,
  genKey: string,
  genResolver: (genKey: string) => string = genOf,
): Promise<T> {
  const cached = ttlMs > 0 ? map.get(key) : undefined
  if (cached && Date.now() - cached.at < ttlMs) return cached.value as T
  const before = genResolver(genKey)
  let inFlightByKey = readThroughInFlight.get(map)
  if (!inFlightByKey) {
    inFlightByKey = new Map()
    readThroughInFlight.set(map, inFlightByKey)
  }
  const existing = inFlightByKey.get(key)
  if (existing && existing.before === before) {
    return (await existing.promise) as T
  }
  const promise = (async () => {
    const fresh = await loader()
    // 版本号在 loader 期间变化（写操作/失效）或 TTL=0（仅单飞不落缓存）：不写入长期缓存
    if (ttlMs > 0 && genResolver(genKey) === before) {
      map.set(key, { at: Date.now(), value: fresh })
    }
    return fresh
  })()
  inFlightByKey.set(key, { before, promise })
  try {
    return await promise
  } finally {
    if (inFlightByKey.get(key)?.promise === promise) inFlightByKey.delete(key)
  }
}

// ---------------------------------------------------------------------------
// 回放事件归一化与去重身份
// ---------------------------------------------------------------------------

/**
 * 判断值是否为普通对象（非 null、非数组）。
 * @param value 待判断值
 * @returns 是否为记录对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 规范化内容：递归按键排序序列化，去除仅由对象键顺序造成的差异。
 * 数组保序（分片顺序有意义），非有限数/undefined/函数按 JSON 语义忽略。
 * @param value 任意事件内容
 * @returns 规范 JSON 字符串
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'undefined' : text
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalize(item))
    return `[${items.join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined && typeof record[key] !== 'function')
    .sort()
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
  return `{${entries.join(',')}}`
}

/** 回放事件更新体（已归一化为 sessionUpdate 记录） */
type ReplayUpdate = Record<string, unknown>

/**
 * 提取事件的可选稳定身份：工具调用类优先 toolCallId，消息分片兼容三种 messageId 读取位置
 * （update.messageId、_meta.messageId、_meta['codebuddy.ai/messageId']）。
 * @param update 归一化后的 session update 对象
 * @returns 稳定身份；类型不匹配或缺失时返回 undefined
 */
function stableEventKey(update: ReplayUpdate): string | undefined {
  if (!isRecord(update)) return undefined
  const sessionUpdate = update.sessionUpdate
  if (typeof sessionUpdate !== 'string' || !sessionUpdate) return undefined
  const meta = isRecord(update._meta) ? update._meta : undefined
  const pickString = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined
  const toolCallId =
    pickString(update.toolCallId) ??
    pickString(meta?.toolCallId) ??
    pickString(meta?.['codebuddy.ai/toolCallId'])
  const messageId =
    pickString(update.messageId) ??
    pickString(meta?.messageId) ??
    pickString(meta?.['codebuddy.ai/messageId'])
  const isToolUpdate = sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update'
  const prior = isToolUpdate ? toolCallId : messageId
  const fallback = isToolUpdate ? messageId : toolCallId
  // 工具调用优先 toolCallId；消息分片优先 messageId（兼容裸 key 与命名空间 key 的读取位置）
  return prior ?? fallback
}

/**
 * 计算内容身份：会话更新类型 + 规范化内容。无稳定 ID 的事件据此区分「相同文本的合法重复发送」，
 * 但不会只凭内容就丢弃后续合法出现（由窗口内 occurrence 区分）。
 * @param update 归一化后的 session update 对象
 * @returns 内容身份字符串；缺少更新类型时返回 undefined
 */
function contentIdentity(update: ReplayUpdate): string | undefined {
  const sessionUpdate = update.sessionUpdate
  if (typeof sessionUpdate !== 'string' || !sessionUpdate) return undefined
  // 规范化整个 update（统一 messageId/toolCallId 的读取位置，键顺序无关）
  const canonical = canonicalize(canonicalUpdate(update))
  const hash = createHash('sha1')
  hash.update(`${sessionUpdate}|${canonical}`)
  return hash.digest('hex')
}

/**
 * 规范化事件更新体用于身份计算：统一消息/工具调用 ID 的读取位置
 * （`messageId` 与 `_meta['codebuddy.ai/messageId']`、`_meta.messageId` 视为同一身份；
 * `toolCallId` 三种位置同理），去除对身份无意义的空 `_meta`。
 * @param update 归一化后的 session update 对象
 * @returns 规范化后的记录（不修改入参）
 */
function canonicalUpdate(update: ReplayUpdate): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...update }
  const meta = isRecord(update._meta) ? { ...update._meta } : undefined
  if (meta) {
    if (!('messageId' in copy)) {
      const metaMessageId = meta['codebuddy.ai/messageId'] ?? meta.messageId
      if (typeof metaMessageId === 'string') copy.messageId = metaMessageId
    }
    if (!('toolCallId' in copy)) {
      const metaToolCallId = meta['codebuddy.ai/toolCallId'] ?? meta.toolCallId
      if (typeof metaToolCallId === 'string') copy.toolCallId = metaToolCallId
    }
    delete meta['codebuddy.ai/messageId']
    delete meta['codebuddy.ai/toolCallId']
    delete meta.messageId
    delete meta.toolCallId
    if (Object.keys(meta).length > 0) copy._meta = meta
    else delete copy._meta
  }
  return copy
}

/**
 * 计算稳定事件身份（eventId）：
 * - 有稳定 ID（toolCallId / messageId）：单一身份，重复出现一律丢弃；
 * - 无稳定 ID：`内容身份#窗口内第 N 次出现`，窗口内连续相同文本的合法重复发送按出现序号区分，
 *   不因内容相同而被误删；同一出现序号再次出现（跨流重复）仍会被丢弃。
 * @param update 归一化后的 session update 对象
 * @param occurrence 无稳定 ID 事件的窗口内出现序号（从 1 开始）；有稳定 ID 时忽略
 * @returns 事件身份字符串；缺少更新类型时返回 undefined
 */
function computeEventId(
  update: ReplayUpdate,
  occurrence = 1,
  keyedOccurrence?: number,
): string | undefined {
  if (!isRecord(update)) return undefined
  const stableKey = stableEventKey(update)
  const sessionUpdate = update.sessionUpdate
  if (typeof sessionUpdate !== 'string' || !sessionUpdate) return undefined
  if (stableKey) {
    // 稳定 ID 事件：同一 ID 的不同内容（如 tool_call_update 的状态/输出变化）是不同的合法事件；
    // 只有 ID、类型与规范化内容完全一致才算重复（跨流重复推送）。
    // 若单流明确携带分片出现序号（如同一 messageId 下连续输出的合法重复分片），按序号区分后仍可跨双流对齐去重。
    const content = canonicalize(canonicalUpdate(update))
    const hash = createHash('sha1')
    const suffix = keyedOccurrence !== undefined && keyedOccurrence > 1 ? `#${keyedOccurrence}` : ''
    hash.update(`${sessionUpdate}|${stableKey}|${content}${suffix}`)
    return hash.digest('hex')
  }
  const identity = contentIdentity(update)
  if (!identity) return undefined
  return `${identity}#${occurrence}`
}

/**
 * 计算无稳定 ID 事件在窗口内的下一出现序号：`内容身份` → 已出现次数。
 * 以去重集合（缓存条目或待合并队列）中 `内容身份#N` 的最大 N 为基准，取 N+1。
 * @param contentId 内容身份
 * @param existingIds 已有事件身份集合（窗口内）
 * @returns 下一个出现序号（从 1 开始）
 */
function nextOccurrence(contentId: string, existingIds: Iterable<string>): number {
  let max = 0
  const prefix = `${contentId}#`
  for (const id of existingIds) {
    if (!id.startsWith(prefix)) continue
    const parsed = Number(id.slice(prefix.length))
    if (Number.isInteger(parsed) && parsed > max) max = parsed
  }
  return max + 1
}

/**
 * 归一化一条原始回放/增量事件。
 * 支持三种输入形态：已规范的 `{ type:'sessionUpdate', update }`、`{ update }`、以及 ACP 的
 * `{ params: { sessionId, update } }`（ACP 双流采集层会传入已归一化形态；这里仍兜底兼容）。
 * @param raw 原始事件（未知形态）
 * @returns 事件对象、更新体、稳定身份键（若有）、内容身份与估算字节数；无法归一化时带 error
 */
function normalizeReplayEvent(raw: unknown, keyedOccurrence?: number): NormalizedReplayEvent {
  if (!isRecord(raw)) {
    return { event: {}, bytes: 0, error: 'event_not_object' }
  }
  const resolvedKeyedOccurrence = keyedOccurrence ?? eventDedupeOccurrence.get(raw)
  const build = (
    event: Record<string, unknown>,
    update: Record<string, unknown>,
  ): NormalizedReplayEvent => {
    if (typeof update.sessionUpdate !== 'string' || !update.sessionUpdate) {
      return { event, bytes: byteSize(event), error: 'missing_session_update' }
    }
    const stable = stableEventKey(update)
    const eventOccurrence = resolvedKeyedOccurrence ?? eventDedupeOccurrence.get(event)
    return {
      event,
      // 无稳定 ID 时 eventId 先占位为出现序号 1，最终序号由 resolveEventId 按已有身份分配
      eventId: computeEventId(update, 1, eventOccurrence),
      stableKey: stable,
      contentIdentity: contentIdentity(update),
      bytes: byteSize(event),
    }
  }
  // 归一化形态：{ type:'sessionUpdate', sessionId?, update:{ sessionUpdate, ... }, _meta? }
  if (raw.type === 'sessionUpdate' && isRecord(raw.update)) {
    return build(raw, raw.update)
  }
  // ACP JSON-RPC 形态兜底：{ params: { sessionId, update } }
  if (isRecord(raw.params) && isRecord(raw.params.update)) {
    const update = raw.params.update
    const sessionId =
      typeof raw.params.sessionId === 'string' && raw.params.sessionId
        ? raw.params.sessionId
        : undefined
    const event: Record<string, unknown> = {
      type: 'sessionUpdate',
      ...(sessionId ? { sessionId } : {}),
      update,
      ...(isRecord(update._meta) ? { _meta: update._meta } : {}),
    }
    return build(event, update)
  }
  // { update } 包装形态
  if (isRecord(raw.update)) {
    return normalizeReplayEvent({ ...raw, type: 'sessionUpdate' })
  }
  return { event: raw, bytes: byteSize(raw), error: 'missing_update' }
}

/**
 * 估算单条事件的字节数（JSON 序列化后 UTF-8 字节数）。
 * @param value 任意事件
 * @returns 估算字节数
 */
function byteSize(value: unknown): number {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? 0 : Buffer.byteLength(text)
  } catch {
    return 0
  }
}

/**
 * 计算一组事件的总估算字节数。
 * @param events 事件数组
 * @returns 字节数
 */
function eventsByteSize(events: readonly Record<string, unknown>[]): number {
  let total = 0
  for (const event of events) total += byteSize(event)
  return total
}

// ---------------------------------------------------------------------------
// 回放 LRU、去重集合、上限
// ---------------------------------------------------------------------------

/**
 * 标记某回放键为最近访问（LRU 队尾）。
 * @param key 回放缓存键 `storyId|sessionId`
 * @returns 无返回值
 */
function touchReplayAccess(key: string): void {
  replayLruOrder.delete(key)
  replayLruOrder.set(key, true)
}

/**
 * 在回放缓存条目超过全局会话上限时，淘汰最久未访问（LRU 队首）的条目。
 * 淘汰只移除缓存与去重集合，不推进版本号：淘汰不该拦截在途读取写回（被淘汰的键已不在缓存）。
 * @param storyId Story ID（用于日志载荷）
 * @returns 无返回值
 */
function evictOverflowReplayEntries(storyId: string): void {
  while (replayBySession.size > REPLAY_MAX_SESSIONS) {
    const oldest = replayLruOrder.keys().next()
    if (oldest.done) break
    const key = oldest.value
    if (!replayBySession.has(key)) {
      replayLruOrder.delete(key)
      continue
    }
    dropReplaySession(key)
    replayStats.evicted += 1
    emitReplayLog(REPLAY_APPEND_LOG.fallback, {
      storyId,
      sessionId: sessionIdOfReplayKey(key),
      fallback: 'lru_evicted',
    })
  }
}

/**
 * 淘汰会话级去重集合中的过期项（超过 30 分钟窗口）与超上限的最旧条目。
 * @param seenKeys 会话级去重集合（Map 迭代顺序即插入顺序）
 * @param now 当前时间戳
 * @returns 无返回值
 */
function pruneSeenKeys(seenKeys: Map<string, number>, now: number): void {
  for (const [eventId, seenAt] of seenKeys) {
    if (now - seenAt >= REPLAY_SEEN_TTL_MS) seenKeys.delete(eventId)
  }
  while (seenKeys.size > REPLAY_SEEN_MAX) {
    const oldest = seenKeys.keys().next()
    if (oldest.done) break
    seenKeys.delete(oldest.value)
  }
}

/**
 * 写入去重集合（已存在的身份刷新时间但不再增长）。
 * @param seenKeys 会话级去重集合
 * @param eventId 事件身份
 * @param now 当前时间戳
 * @returns 无返回值
 */
function markSeen(seenKeys: Map<string, number>, eventId: string, now: number): void {
  if (!seenKeys.has(eventId)) seenKeys.set(eventId, now)
}

/**
 * 判断回放条目是否已超过 TTL。
 * @param entry 回放缓存条目
 * @param now 当前时间戳
 * @returns 是否过期
 */
function isReplayEntryExpired(entry: ReplayCacheEntry, now: number): boolean {
  return now - entry.at >= SESSION_REPLAY_CACHE_TTL_MS
}

/**
 * 取出某键尚未过期的待合并事件数组（过期则清理并返回空数组）。
 * @param key 回放缓存键 `storyId|sessionId`
 * @param now 当前时间戳
 * @returns 待合并事件数组（只读副本）
 */
function takeFreshPendingEvents(key: string, now: number): Record<string, unknown>[] {
  const pending = pendingReplayEvents.get(key)
  if (!pending) return []
  if (now >= pending.expiresAt) {
    pendingReplayEvents.delete(key)
    replayStats.pendingExpired += 1
    return []
  }
  return pending.events.slice()
}

/**
 * 清理待合并队列：淘汰已过期条目，并在会话数超过全局上限时淘汰最早到期的条目，
 * 避免缓存未命中的会话长期高频追加导致待合并队列无界增长。
 * @param now 当前时间戳
 * @returns 无返回值
 */
function prunePendingReplayEntries(now: number): void {
  for (const [key, pending] of pendingReplayEvents) {
    if (now >= pending.expiresAt) {
      pendingReplayEvents.delete(key)
      replayStats.pendingExpired += 1
    }
  }
  while (pendingReplayEvents.size > REPLAY_MAX_SESSIONS) {
    let oldestKey: string | undefined
    let oldestExpiry = Number.POSITIVE_INFINITY
    for (const [key, pending] of pendingReplayEvents) {
      if (pending.expiresAt < oldestExpiry) {
        oldestExpiry = pending.expiresAt
        oldestKey = key
      }
    }
    if (oldestKey === undefined) break
    pendingReplayEvents.delete(oldestKey)
  }
}

/**
 * 按事件身份合并待合并事件到回放事件数组末尾：已存在于快照中的事件跳过，其余按序追加。
 * 没有稳定身份的事件无法与全量快照比对，直接追加（不与快照冲突）。
 * 归一化失败或无法解析事件身份的待合并事件不能静默跳过（否则写回的缓存会永久丢失该事件），
 * 报告合并失败并返回原因 `invalid_pending_event`，由调用方走回退清空路径。
 * @param events 回放事件数组（原地追加）
 * @param seenKeys 会话级去重集合（合并过程中按事件身份登记）
 * @param pendingEvents 待合并事件数组
 * @param now 当前时间戳
 * @returns 实际并入的事件数与字节数；合并失败时带 `error` 原因
 */
function mergePendingIntoEvents(
  events: Record<string, unknown>[],
  seenKeys: Map<string, number>,
  pendingEvents: Record<string, unknown>[],
  now: number,
): { merged: number; bytes: number; error?: string } {
  let merged = 0
  let bytes = 0
  // 快照已有身份（含窗口内出现的无稳定 ID 事件序号）作为出现序号的基准
  const knownIds = new Set<string>(seenKeys.keys())
  for (const pending of pendingEvents) {
    const normalized = normalizeReplayEvent(pending)
    const eventId = normalized.error ? undefined : resolveEventId(normalized, knownIds)
    if (eventId === undefined) return { merged: 0, bytes: 0, error: 'invalid_pending_event' }
    pruneSeenKeys(seenKeys, now)
    markSeen(seenKeys, eventId, now)
    events.push(normalized.event)
    bytes += normalized.bytes
    merged += 1
  }
  return { merged, bytes }
}

/**
 * 为单条归一化事件解析最终 eventId：
 * - 有稳定键：直接使用其 eventId；
 * - 无稳定键：按已知身份集合分配下一个出现序号（不因内容相同而丢弃合法重复；仅同一序号重复才算重复）。
 * 解析出的身份会加入已知集合（除稳定键重复外），返回 undefined 表示该条为重复事件应跳过。
 * @param normalized 已归一化事件（缺少稳定键时会分配 occurrence 并回写 eventId）
 * @param knownIds 已知身份集合（会追加本次分配的新身份）
 * @returns 最终 eventId；重复事件返回 undefined
 */
function resolveEventId(
  normalized: NormalizedReplayEvent,
  knownIds: Set<string>,
): string | undefined {
  if (normalized.stableKey) {
    const eventId = normalized.eventId as string
    if (knownIds.has(eventId)) return undefined
    knownIds.add(eventId)
    return eventId
  }
  const base = normalized.contentIdentity
  if (!base) return undefined
  const occurrence = nextOccurrence(base, knownIds)
  const eventId = `${base}#${occurrence}`
  normalized.eventId = eventId
  normalized.occurrence = occurrence
  knownIds.add(eventId)
  return eventId
}

// ---------------------------------------------------------------------------
// 日志与统计
// ---------------------------------------------------------------------------

/**
 * 输出一条回放日志：可通过 setReplayLogSink 注入回调；回调异常不影响主流程。
 * 载荷只含元信息（ID、来源、数量、字节、原因），调用方不得传入消息正文。
 * 导出供业务模块（如轻量回复确认超时）在不依赖日志器的前提下发出回放日志码。
 * @param code 日志码
 * @param payload 元信息载荷
 * @returns 无返回值
 */
export function emitReplayLog(code: ReplayLogCode, payload: ReplayLogPayload): void {
  if (!replayLogSink) return
  try {
    replayLogSink(code, payload)
  } catch {
    // 日志回调异常不影响缓存主流程
  }
}

/**
 * 读取当前注入的回放日志回调。
 * 供装配层在关闭时做“仅当当前 sink 仍是本实例安装的那个才清空”的守卫，避免多实例关闭时误清其它实例的 sink。
 * @returns 当前日志回调；未注入时为 undefined
 */
export function getReplayLogSink(): ReplayLogSink | undefined {
  return replayLogSink
}

/**
 * 注入回放日志回调（传 undefined 取消注入）。
 * @param sink 日志回调
 * @returns 无返回值
 */
export function setReplayLogSink(sink?: ReplayLogSink): void {
  replayLogSink = sink
}

/**
 * 导出回放缓存统计快照（当前条目的实时值与累计计数）。
 * @returns 统计快照副本
 */
export function getReplayCacheStats(): ReplayCacheStats {
  let bytes = 0
  for (const entry of replayBySession.values()) bytes += entry.bytes
  let pendingEvents = 0
  for (const pending of pendingReplayEvents.values()) pendingEvents += pending.events.length
  return {
    entries: replayBySession.size,
    bytes,
    pendingSessions: pendingReplayEvents.size,
    pendingEvents,
    appended: replayStats.appended,
    appendedEvents: replayStats.appendedEvents,
    pendingAppends: replayStats.pendingAppends,
    pendingEventsAdded: replayStats.pendingEventsAdded,
    dropped: replayStats.dropped,
    fallback: replayStats.fallback,
    loaderSkippedWrites: replayStats.loaderSkippedWrites,
    evicted: replayStats.evicted,
    pendingExpired: replayStats.pendingExpired,
  }
}

/**
 * 重置回放累计统计（不清理缓存条目；测试隔离或运行期重置计数用）。
 * @returns 无返回值
 */
export function resetReplayCacheStats(): void {
  replayStats.appended = 0
  replayStats.appendedEvents = 0
  replayStats.pendingAppends = 0
  replayStats.pendingEventsAdded = 0
  replayStats.dropped = 0
  replayStats.fallback = 0
  replayStats.loaderSkippedWrites = 0
  replayStats.evicted = 0
  replayStats.pendingExpired = 0
}

/**
 * 只失效某 Story 的会话列表缓存（不触碰回放 / 实时活会话 / 用量缓存与待合并队列）。
 * 用于托管轮次受理 / 落定：会话进入列表或名称、消息数、更新时间变化，下次读取重新拉取上游；
 * 同步推进该 Story 的列表版本，拦截失效前启动的在途列表读取把旧值写回缓存。
 * @param storyId Story ID
 * @returns 无返回值
 */
export function invalidateSessionList(storyId: string): void {
  cacheByStory.delete(storyId)
  bumpGen(storyId)
}

/**
 * 失效某 Story 的会话缓存（列表、实时、回放、用量一起清）。
 * @param storyId Story ID；不传时清空全部（服务关闭等场景）
 * @returns 无返回值
 */
export function invalidateSessionsCache(storyId?: string): void {
  if (!storyId) {
    cacheByStory.clear()
    liveByStory.clear()
    replayBySession.clear()
    replayInFlight.clear()
    pendingReplayEvents.clear()
    replayLruOrder.clear()
    costBySession.clear()
    readThroughInFlight.get(liveByStory)?.clear()
    readThroughInFlight.get(costBySession)?.clear()
    genByStory.clear()
    replayGenBySession.clear()
    replayStoryGen.clear()
    globalGen += 1
    return
  }
  cacheByStory.delete(storyId)
  liveByStory.delete(storyId)
  readThroughInFlight.get(liveByStory)?.delete(storyId)
  dropStoryReplayEntries(storyId)
  const prefix = replayKeyPrefix(storyId)
  for (const key of replayInFlight.keys()) if (key.startsWith(prefix)) replayInFlight.delete(key)
  // 推进该需求全部会话的回放版本；注意不能直接清空版本记录：清空等于版本回到 0，
  // 可能恰好等于失效前在途读取记下的版本号，导致旧值仍被写回。
  bumpStoryReplayGen(storyId)
  const costInFlight = readThroughInFlight.get(costBySession)
  for (const key of costBySession.keys()) if (key.startsWith(prefix)) costBySession.delete(key)
  if (costInFlight) {
    for (const key of costInFlight.keys()) if (key.startsWith(prefix)) costInFlight.delete(key)
  }
  bumpGen(storyId)
}

/**
 * 只清某会话的历史回放缓存（reply / ACP 对话后调用；缓存不存在时 no-op）。
 * 同步推进该会话的回放版本，确保失效前启动的在途回放读取不会把旧值写回缓存。
 * 同时清空该会话的待合并队列与去重集合。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
export function invalidateSessionReplay(storyId: string, sessionId: string): void {
  const key = replayKeyOf(storyId, sessionId)
  replayInFlight.delete(key)
  dropReplaySession(key)
  // 即使该会话从未被读取过（版本未登记），也先登记再递增，确保后续读取能看到版本变化
  registerReplayGen(key)
  bumpReplayGen(storyId, sessionId)
}

/**
 * 清除某会话回放缓存条目上陈旧的顶层 `snapshot` 字段（保留已缓冲事件与去重集合）。
 * 若存在在途回放读取，推进版本以拦截旧快照写回。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 */
export function clearCachedReplaySnapshot(storyId: string, sessionId: string): void {
  const key = replayKeyOf(storyId, sessionId)
  const cached = replayBySession.get(key)
  if (cached && 'snapshot' in cached.value) {
    delete cached.value.snapshot
  }
  if (replayInFlight.has(key)) {
    registerReplayGen(key)
    bumpReplayGen(storyId, sessionId)
  }
}

/**
 * 只清某会话的用量缓存（reply / ACP 对话后调用；缓存不存在时 no-op）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
export function invalidateSessionCost(storyId: string, sessionId: string): void {
  const key = replayKeyOf(storyId, sessionId)
  costBySession.delete(key)
  readThroughInFlight.get(costBySession)?.delete(key)
}

/**
 * 清某 Story 实时活会话缓存（ACP 会话结束/删除后调用；缓存不存在时 no-op）。
 * @param storyId Story ID
 * @returns 无返回值
 */
export function invalidateLiveSession(storyId: string): void {
  liveByStory.delete(storyId)
  readThroughInFlight.get(liveByStory)?.delete(storyId)
}

/**
 * 清某 Story 的全部历史回放与用量缓存（拿不到具体 sessionId 时兜底，如 ACP SSE 未解析出 sessionId）。
 * 同时清空该需求所有会话的待合并队列。
 * @param storyId Story ID
 * @returns 无返回值
 */
export function invalidateStorySessionDetails(storyId: string): void {
  dropStoryReplayEntries(storyId)
  const prefix = replayKeyPrefix(storyId)
  for (const key of replayInFlight.keys()) if (key.startsWith(prefix)) replayInFlight.delete(key)
  // 统一推进该需求下全部会话的回放版本（含在途、尚未拉取过的会话），拦截失效前启动的回放写回
  bumpStoryReplayGen(storyId)
  const costInFlight = readThroughInFlight.get(costBySession)
  for (const key of costBySession.keys()) if (key.startsWith(prefix)) costBySession.delete(key)
  if (costInFlight) {
    for (const key of costInFlight.keys()) if (key.startsWith(prefix)) costInFlight.delete(key)
  }
}

/**
 * 会话列表排序比较器（与 loader 保持一致）：置顶优先，其次 updatedAt 倒序。
 * @param left 左侧会话
 * @param right 右侧会话
 * @returns 排序结果
 */
export function compareSessions(left: CodeBuddySession, right: CodeBuddySession): number {
  if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1
  return right.updatedAt - left.updatedAt
}

/**
 * 就地更新缓存里的会话名（rename 成功后调用；缓存不存在时 no-op，不触发重拉）。
 * 只改字段不重新 parse，也不触发重排（rename 不影响排序）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param name 新名称
 * @returns 无返回值
 */
export function renameCachedSession(storyId: string, sessionId: string, name: string): void {
  const cached = cacheByStory.get(storyId)
  if (!cached) return
  const target = cached.value.sessions.find((session) => session.id === sessionId)
  if (!target) return
  cached.value = {
    ...cached.value,
    sessions: cached.value.sessions.map((session) =>
      session.id === sessionId ? { ...session, name } : session,
    ),
  }
  cacheByStory.set(storyId, { at: cached.at, value: cached.value })
}

/**
 * 就地更新缓存里的置顶列表（pins 成功后调用；缓存不存在时 no-op，不触发重拉）。
 * 保留上游返回的 pinned 顺序，并按置顶优先 + updatedAt 倒序重排 sessions。
 * @param storyId Story ID
 * @param pinned 新的置顶会话 ID 数组（上游顺序）
 * @returns 无返回值
 */
export function updateCachedPins(storyId: string, pinned: string[]): void {
  const cached = cacheByStory.get(storyId)
  if (!cached) return
  const pinnedSet = new Set(pinned)
  const sessions = cached.value.sessions
    .map((session) => ({ ...session, pinned: pinnedSet.has(session.id) }))
    .sort(compareSessions)
  cacheByStory.set(storyId, { at: cached.at, value: { pinned, sessions } })
}

/**
 * 读取会话列表缓存：命中且未过期时直接返回，否则调用 loader 重新加载并写入缓存。
 * 写入前校验版本号，避免并发写操作（rename/pins/删除）被在途 loader 的结果回滚。
 * @param storyId Story ID，作为缓存分区键
 * @param loader 缓存未命中时拉取上游列表的函数
 * @param force 为 true 时绕开缓存并刷新缓存值
 * @returns 会话列表响应
 */
export async function loadSessionsPage(
  storyId: string,
  loader: () => Promise<CodeBuddySessionListResponse>,
  force = false,
): Promise<CodeBuddySessionListResponse> {
  const now = Date.now()
  const cached = cacheByStory.get(storyId)
  if (!force && cached && now - cached.at < SESSIONS_CACHE_TTL_MS) return cached.value
  const before = genOf(storyId)
  const fresh = await loader()
  if (genOf(storyId) === before) cacheByStory.set(storyId, { at: Date.now(), value: fresh })
  return fresh
}

/**
 * 实时探测活会话（并发请求单飞合并，不保留长期缓存）。
 * @param storyId Story ID
 * @param loader 未命中在途单飞时拉取上游的函数
 * @returns 实时活会话响应
 */
export async function loadLiveSession<T>(storyId: string, loader: () => Promise<T>): Promise<T> {
  return readThrough(liveByStory, storyId, loader, LIVE_SESSION_CACHE_TTL_MS, storyId)
}

/**
 * 读取历史回放缓存（3 小时 TTL）：
 * 1. 缓存命中且未过期：直接返回，刷新 LRU（每次命中视为访问）；
 * 2. 未命中/过期：记录读取前回放版本 → 取该会话待合并事件快照 → 调用 loader 拉上游全量 →
 *    按事件身份把待合并事件并入快照（待合并事件归一化失败/无法解析身份也算归并失败）→ 再次比对回放版本：
 *    - 一致：写回缓存（含去重集合/字节/LRU）并直接清除该会话的待合并队列；
 *    - 不一致（加载期间发生追加/失效）：不写回、不清队列，本次合并结果仍返回给调用方；
 *    - 归并失败或合并后超上限：清空该会话回放与待合并队列、推进版本并记录回退日志，返回 loader 原结果。
 * 注意：并发回放请求不做单飞合并；每个 loader 各自校验版本，最多一个写回。
 * @param storyId Story ID
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param loader 未命中时拉取上游的函数
 * @param options.force 为 true 时绕过 3 小时回放缓存与既有非强制单飞，直接拉取新鲜上游数据
 * @returns 回放响应
 */
export async function loadSessionReplay<T>(
  storyId: string,
  sessionId: string,
  loader: () => Promise<T>,
  options: { force?: boolean } = {},
): Promise<T> {
  const replayKey = replayKeyOf(storyId, sessionId)
  // 懒登记回放版本：首次读取即登记 0，之后的单会话失效（bump）与按需求清空（Story 偏移）都能拦住本次在途读取
  registerReplayGen(replayKey)
  const now = Date.now()
  const force = options.force === true
  const cached = replayBySession.get(replayKey)
  // 命中：刷新 LRU 访问顺序但不刷新 at（TTL 从写入/追加算起，避免热点会话被反复读取无限延长寿命）
  if (!force && cached && !isReplayEntryExpired(cached, now)) {
    touchReplayAccess(replayKey)
    return cached.value as T
  }

  if (force) {
    // 强制穿透缓存：推进版本使任何更早启动的在途非强制读取不再写回旧快照
    bumpReplayGen(storyId, sessionId)
    replayInFlight.delete(replayKey)
  }

  const before = genOfReplay(replayKey)
  const existingFlight = replayInFlight.get(replayKey)
  if (!force && existingFlight && existingFlight.before === before) {
    return (await existingFlight.promise) as T
  }

  const flightPromise = (async (): Promise<T> => {
    // 过期条目先移除，避免过期内容参与后续合并；不做刷新
    const currentCached = replayBySession.get(replayKey)
    if (currentCached) deleteReplayEntry(replayKey)

    // 待合并队列快照：加载期间新到的待合并事件不在本次快照内（版本会变化，本次不写回）
    const pending = takeFreshPendingEvents(replayKey, now)
    const fresh = await loader()
    const merged = mergeIntoReplayValue(fresh, pending, now)

    // 归并失败：不把不完整/冲突内容写入缓存，回退清空该会话并返回原 upstream 结果
    if (merged.kind === 'unmergeable') {
      replayStats.fallback += 1
      dropReplaySession(replayKey)
      bumpReplayGen(storyId, sessionId)
      emitReplayLog(REPLAY_APPEND_LOG.fallback, {
        storyId,
        sessionId,
        count: pending.length,
        fallback: merged.reason,
      })
      return fresh
    }

    // 版本在 loader 期间变化（追加/失效）：不写回旧值、不清待合并队列，本次合并结果仍返回调用方
    if (genOfReplay(replayKey) !== before) {
      replayStats.loaderSkippedWrites += 1
      emitReplayLog(REPLAY_APPEND_LOG.loaderSkippedWrite, {
        storyId,
        sessionId,
        count: pending.length,
        fallback: 'gen_changed',
      })
      return merged.value as T
    }

    // 版本一致：写回缓存（刷新 at/去重集合/字节/LRU），并清除该会话的待合并队列。
    // 回放版本相等已保证加载期间没有任何因本次写入而丢失的追加：期间若有新追加/失效会推进版本，走上面的跳过写回分支。
    const mergedEventCount = merged.events.length
    const nextEntry: ReplayCacheEntry = {
      at: Date.now(),
      value: merged.value,
      seenKeys: merged.seenKeys,
      bytes: merged.bytes,
    }
    const oversized = mergedEventCount > REPLAY_MAX_EVENTS || nextEntry.bytes > REPLAY_MAX_BYTES
    if (oversized) {
      // 全量快照自身（含待合并事件）已超上限：不写回（不做头部截断），回退清空该会话并记录原因
      replayStats.fallback += 1
      dropReplaySession(replayKey)
      bumpReplayGen(storyId, sessionId)
      emitReplayLog(REPLAY_APPEND_LOG.fallback, {
        storyId,
        sessionId,
        count: mergedEventCount,
        bytes: nextEntry.bytes,
        fallback: mergedEventCount > REPLAY_MAX_EVENTS ? 'max_events' : 'max_bytes',
      })
      return fresh
    }
    replayBySession.set(replayKey, nextEntry)
    touchReplayAccess(replayKey)
    // 写回成功后直接清除该 key 的待合并队列：版本一致说明队列仍是本次快照对应的队列，没有未合并的新增事件
    pendingReplayEvents.delete(replayKey)
    if (merged.mergedCount > 0) {
      emitReplayLog(REPLAY_APPEND_LOG.ok, {
        storyId,
        sessionId,
        source: 'replay-load',
        count: merged.mergedCount,
        bytes: merged.mergedBytes,
      })
    }
    evictOverflowReplayEntries(storyId)
    return merged.value as T
  })()

  replayInFlight.set(replayKey, { before, promise: flightPromise })
  try {
    return await flightPromise
  } finally {
    if (replayInFlight.get(replayKey)?.promise === flightPromise) {
      replayInFlight.delete(replayKey)
    }
  }
}

/**
 * 把待合并事件并入全量回放快照（不修改入参对象）：
 * 返回新的响应对象、事件数组、去重集合与估算字节；快照形态不符合回放结构、
 * 或存在归一化失败 / 无法解析身份的待合并事件时归并失败（不静默跳过，避免写回的缓存永久丢失事件）。
 * @param fresh loader 返回的全量回放响应
 * @param pending 待合并事件数组
 * @param now 当前时间戳
 * @returns 归并结果（unmergeable 时带原因：`invalid_replay_shape` / `invalid_pending_event`）
 */
function mergeIntoReplayValue(
  fresh: unknown,
  pending: Record<string, unknown>[],
  now: number,
): {
  kind: 'ok' | 'unmergeable'
  value: CodeBuddySessionReplayValue
  events: Record<string, unknown>[]
  seenKeys: Map<string, number>
  bytes: number
  mergedCount: number
  mergedBytes: number
  reason?: string
} {
  const fallbackValue: CodeBuddySessionReplayValue = { events: [] }
  if (!isRecord(fresh) || !Array.isArray(fresh.events)) {
    return {
      kind: 'unmergeable',
      value: fallbackValue,
      events: [],
      seenKeys: new Map(),
      bytes: 0,
      mergedCount: 0,
      mergedBytes: 0,
      reason: 'invalid_replay_shape',
    }
  }
  const events = fresh.events.slice() as Record<string, unknown>[]
  const seenKeys = new Map<string, number>()
  // 全量快照来自上游（经 Zod 校验）或既有缓存，事件数组可能是任意记录数组（测试里也有字符串数组形态）；
  // 非对象项原样保留、不参与身份去重，只是跳过归一化与字节统计之外的处理
  let bytes = 0
  for (const event of events) bytes += byteSize(event)
  seedSeenKeysFromEvents(events, seenKeys, now)
  const merged = mergePendingIntoEvents(events, seenKeys, pending, now)
  if (merged.error) {
    return {
      kind: 'unmergeable',
      value: fallbackValue,
      events: [],
      seenKeys: new Map(),
      bytes: 0,
      mergedCount: 0,
      mergedBytes: 0,
      reason: merged.error,
    }
  }
  pruneSeenKeys(seenKeys, now)
  return {
    kind: 'ok',
    value: { ...(fresh as Record<string, unknown>), events } as CodeBuddySessionReplayValue,
    events,
    seenKeys,
    bytes: bytes + merged.bytes,
    mergedCount: merged.merged,
    mergedBytes: merged.bytes,
  }
}

/**
 * 由快照事件初始化去重集合：稳定 ID 事件记其身份；无稳定 ID 事件按内容身份分配递增出现序号，
 * 与之后追加时的 occurrence 计算保持一致（快照内已有 N 次，下一次从 N+1 开始）。
 * @param events 快照事件数组
 * @param seenKeys 输出：去重集合（身份 → 时间戳）
 * @param now 当前时间戳
 * @returns 无返回值
 */
function seedSeenKeysFromEvents(
  events: readonly unknown[],
  seenKeys: Map<string, number>,
  now: number,
): void {
  const knownIds = seedKnownIdsFromEvents(events)
  for (const eventId of knownIds) markSeen(seenKeys, eventId, now)
}

/**
 * 由既有事件数组构建已知身份集合：稳定 ID 事件记其身份；无稳定 ID 事件按内容身份分配递增出现序号，
 * 与之后 resolveEventId 的分配保持一致（已有 N 次 → 下一次序号为 N+1）。
 * @param events 事件数组（可为任意混合形态）
 * @returns 已知身份集合
 */
function seedKnownIdsFromEvents(events: readonly unknown[]): Set<string> {
  const knownIds = new Set<string>()
  for (const event of events) {
    if (!isRecord(event)) continue
    const normalized = normalizeReplayEvent(event)
    if (normalized.error) continue
    resolveEventId(normalized, knownIds)
  }
  return knownIds
}

/**
 * 追加增量事件到某会话回放缓存（命中追加 / 未命中写待合并 / 超限回退清空）。
 * 行为：
 * 1. 清理该键的过期缓存/待合并/去重项；缓存条目超过 TTL 按未命中处理，不刷新过期条目；
 * 2. 逐条归一化并计算稳定事件身份，命中会话去重集合（30 分钟窗口内）的丢弃；
 * 3. 命中缓存：按序追加到 `events`，刷新 at 与 LRU，更新去重集合与估算字节，推进回放版本；
 * 4. 未命中：写入待合并队列（60 秒 TTL），不创建回放缓存，同样推进回放版本；
 * 5. 归一化失败 / 任一上限（事件数 5000、字节 2MB、全局会话 50）触发：回退清空该会话回放、
 *    待合并队列与去重集合，返回 fallback 原因；不做头部静默截断。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param events 原始增量事件（规范形态 / ACP JSON-RPC 形态 / `{update}` 包装形态）
 * @param opts 可选参数：source 来源（日志用）
 * @returns 追加结果（appended/dropped/fallback）
 */
export function appendSessionReplayEvents(
  storyId: string,
  sessionId: string,
  events: readonly unknown[],
  opts?: { source?: ReplayAppendSource; dedupeOccurrence?: number },
): ReplayAppendResult {
  const source = opts?.source ?? 'unknown'
  const key = replayKeyOf(storyId, sessionId)
  const now = Date.now()
  registerReplayGen(key)

  // 清理过期项：过期回放按未命中处理（不刷新过期条目）；过期 pending 清理
  const cached = replayBySession.get(key)
  const cacheExpired = cached !== undefined && isReplayEntryExpired(cached, now)
  const freshPending = takeFreshPendingEvents(key, now)

  // 归一化全部输入事件；归一化失败整批回退（不做部分写入，避免顺序缺失）
  const normalized: NormalizedReplayEvent[] = []
  for (const raw of events) {
    const item = normalizeReplayEvent(raw, opts?.dedupeOccurrence)
    if (item.error || !item.eventId) {
      return fallbackReplayAppend(
        storyId,
        sessionId,
        source,
        events.length,
        item.error ?? 'invalid_event',
      )
    }
    if (opts?.dedupeOccurrence !== undefined) {
      eventDedupeOccurrence.set(item.event, opts.dedupeOccurrence)
    }
    normalized.push(item)
  }

  if (normalized.length === 0) {
    return { status: 'appended', appended: 0, dropped: 0 }
  }

  // 命中缓存且未过期：追加实时事件时清除条目上陈旧的顶层 snapshot，防止后续误读旧空闲快照
  if (cached && !cacheExpired) {
    const entry = cached
    if ('snapshot' in entry.value) {
      delete entry.value.snapshot
    }
    pruneSeenKeys(entry.seenKeys, now)
    // 既有事件身份（窗口内）作为出现序号基准；新分配的身份暂存到 commitSeen，超限回退时不会污染
    const knownIds = new Set<string>(entry.seenKeys.keys())
    const commitSeen: string[] = []
    const existingCount = entry.value.events.length
    const appendedEvents: Record<string, unknown>[] = []
    let dropped = 0
    let addedBytes = 0
    for (const item of normalized) {
      const eventId = resolveEventId(item, knownIds)
      if (!eventId) {
        dropped += 1
        continue
      }
      commitSeen.push(eventId)
      appendedEvents.push(item.event)
      addedBytes += item.bytes
    }
    if (appendedEvents.length === 0) {
      // 全部被去重：只记丢弃日志，不推进版本（缓存内容未变化），刷新 LRU 访问
      replayStats.dropped += dropped
      emitReplayLog(REPLAY_APPEND_LOG.dedupDropped, {
        storyId,
        sessionId,
        source,
        count: normalized.length,
        dropped,
        bytes: 0,
      })
      touchReplayAccess(key)
      return { status: 'appended', appended: 0, dropped }
    }
    const nextEvents = existingCount + appendedEvents.length
    const nextBytes = entry.bytes + addedBytes
    if (nextEvents > REPLAY_MAX_EVENTS || nextBytes > REPLAY_MAX_BYTES) {
      return fallbackReplayAppend(
        storyId,
        sessionId,
        source,
        normalized.length,
        nextEvents > REPLAY_MAX_EVENTS ? 'max_events' : 'max_bytes',
        dropped,
      )
    }
    // 全部通过：一次性提交（事件数组、最近写入时间、估算字节、去重集合、LRU、版本）
    entry.value.events.push(...appendedEvents)
    entry.at = now
    entry.bytes = nextBytes
    for (const eventId of commitSeen) markSeen(entry.seenKeys, eventId, now)
    pruneSeenKeys(entry.seenKeys, now)
    touchReplayAccess(key)
    bumpReplayGen(storyId, sessionId)
    replayStats.appended += 1
    replayStats.appendedEvents += appendedEvents.length
    replayStats.dropped += dropped
    emitReplayLog(REPLAY_APPEND_LOG.ok, {
      storyId,
      sessionId,
      source,
      count: appendedEvents.length,
      dropped,
      bytes: addedBytes,
    })
    if (dropped > 0) {
      emitReplayLog(REPLAY_APPEND_LOG.dedupDropped, {
        storyId,
        sessionId,
        source,
        count: normalized.length,
        dropped,
        bytes: addedBytes,
      })
    }
    return { status: 'appended', appended: appendedEvents.length, dropped }
  }

  // 未命中（或已过期）：写待合并队列，不创建回放缓存
  if (cached && cacheExpired) deleteReplayEntry(key)
  // 待合并队列已有事件的已知身份（60 秒窗口内跨多次追加）：稳定键重复丢弃，无稳定键按出现序号顺延
  const pendingKnownIds = seedKnownIdsFromEvents(freshPending)
  const accepted: Record<string, unknown>[] = []
  let dropped = 0
  for (const item of normalized) {
    const eventId = resolveEventId(item, pendingKnownIds)
    if (!eventId) {
      dropped += 1
      continue
    }
    accepted.push(item.event)
  }
  if (accepted.length > 0) {
    pendingReplayEvents.set(key, {
      events: [...freshPending, ...accepted],
      expiresAt: now + PENDING_REPLAY_TTL_MS,
    })
    prunePendingReplayEntries(now)
    bumpReplayGen(storyId, sessionId)
    replayStats.pendingAppends += 1
    replayStats.pendingEventsAdded += accepted.length
    replayStats.dropped += dropped
    emitReplayLog(REPLAY_APPEND_LOG.pending, {
      storyId,
      sessionId,
      source,
      count: accepted.length,
      dropped,
      bytes: eventsByteSize(accepted),
    })
  } else {
    replayStats.dropped += dropped
  }
  if (dropped > 0) {
    emitReplayLog(REPLAY_APPEND_LOG.dedupDropped, {
      storyId,
      sessionId,
      source,
      count: normalized.length,
      dropped,
      bytes: eventsByteSize(accepted),
    })
  }
  return { status: 'pending', appended: accepted.length, dropped }
}

/**
 * 回退：清空该会话的回放缓存、待合并队列、去重集合并推进回放版本，记录回退统计与日志。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param source 事件来源
 * @param count 本次输入事件数
 * @param reason 回退原因
 * @param dropped 本次已判定丢弃数（可选）
 * @returns 追加结果（status 为 fallback）
 */
function fallbackReplayAppend(
  storyId: string,
  sessionId: string,
  source: ReplayAppendSource,
  count: number,
  reason: string,
  dropped = 0,
): ReplayAppendResult {
  invalidateSessionReplay(storyId, sessionId)
  replayStats.fallback += 1
  replayStats.dropped += dropped
  emitReplayLog(REPLAY_APPEND_LOG.fallback, {
    storyId,
    sessionId,
    source,
    count,
    dropped,
    fallback: reason,
  })
  return { status: 'fallback', appended: 0, dropped, fallback: reason }
}

/**
 * 读取某会话当前回放缓存的只读副本（不访问上游、不写回、不推进版本）。
 * 缓存过期或无缓存时返回 undefined，供状态接口在不触发代理请求的情况下附带已知历史。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @returns 回放事件数组的浅拷贝；无可用缓存返回 undefined
 */
export function peekSessionReplayEvents(
  storyId: string,
  sessionId: string,
): Array<Record<string, unknown>> | undefined {
  const key = replayKeyOf(storyId, sessionId)
  const cached = replayBySession.get(key)
  if (!cached || isReplayEntryExpired(cached, Date.now())) return undefined
  const events = (cached.value as { events?: unknown } | undefined)?.events
  if (!Array.isArray(events)) return undefined
  return events.filter(
    (event): event is Record<string, unknown> =>
      typeof event === 'object' && event !== null && !Array.isArray(event),
  )
}

/**
 * 读取会话用量缓存（3 小时 TTL）。
 * @param storyId Story ID
 * @param sessionId 会话 ID
 * @param loader 未命中时拉取上游的函数
 * @returns 用量响应
 */
export async function loadSessionCost<T>(
  storyId: string,
  sessionId: string,
  loader: () => Promise<T>,
): Promise<T> {
  const key = replayKeyOf(storyId, sessionId)
  return readThrough(costBySession, key, loader, SESSION_COST_CACHE_TTL_MS, key)
}
