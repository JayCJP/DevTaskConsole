/**
 * ACP 轮次管理器的增量事件缓冲（trace 缓存）：维护全局有序缓冲、按会话最近事件与估算字节数，
 * 并按条数 / 字节 / 保留时间上限淘汰最旧事件（淘汰时记录脱敏溢出日志）。
 * 只负责缓存本身，不涉及订阅者投递与 SSE 事件组装。
 */
import { consoleSessionKey, consoleStoryKeyPrefix } from '@devtask/shared'
import { eventByteSize } from './acp-turn-helpers.js'
import {
  ACP_TRACE_LIMITS,
  SNAPSHOT_LIMIT,
  type AcpCacheOverflowLog,
  type AcpTraceLimits,
  type ConsoleEvent,
} from './acp-turn-types.js'

/** 增量事件缓冲依赖 */
export interface ConsoleEventTraceDeps {
  /** 可选：增量缓存/订阅者溢出日志（脱敏，不含正文） */
  logOverflow?: (entry: AcpCacheOverflowLog) => void
}

/**
 * 增量事件缓冲：保存最近广播的页面级事件（全局 + 按会话），供晚订阅者快照、
 * 游标续传与过期判定；超出上限时按最旧优先淘汰并记录脱敏溢出日志。
 */
export class ConsoleEventTrace {
  /** 全局有序事件缓冲（序号单调递增） */
  private readonly events: ConsoleEvent[] = []
  /** 按会话键（`consoleSessionKey`）保留的最近事件（每会话上限 SNAPSHOT_LIMIT） */
  private readonly eventsBySession = new Map<string, ConsoleEvent[]>()
  /** 增量缓存当前占用字节（粗粒度估算；用于字节上限判定与淘汰） */
  private traceBytes = 0
  /** 增量缓存上限（条数 / 字节 / 保留时间），三者任一超限即淘汰并显式要求重新同步 */
  private readonly limits: AcpTraceLimits
  private readonly deps: ConsoleEventTraceDeps
  /** 单条事件估算字节数缓存：避免 append / 淘汰 / 按会话清理时对同一事件重复 JSON.stringify */
  private readonly sizeCache = new WeakMap<ConsoleEvent, number>()

  /**
   * @param deps 日志依赖（溢出日志回调）
   * @param options.trace 增量缓存上限覆盖（条数 / 字节 / 保留时间；测试可注入短值）
   */
  constructor(deps: ConsoleEventTraceDeps, options: { trace?: Partial<AcpTraceLimits> } = {}) {
    const trace = options.trace
    const traceLimit = Math.max(1, trace?.maxEvents ?? ACP_TRACE_LIMITS.maxEvents)
    this.limits = {
      maxEvents: Math.max(1, trace?.maxEvents ?? traceLimit),
      maxBytes: Math.max(64, trace?.maxBytes ?? ACP_TRACE_LIMITS.maxBytes),
      retentionMs: Math.max(1, trace?.retentionMs ?? ACP_TRACE_LIMITS.retentionMs),
    }
    this.deps = deps
  }

  /**
   * 记录增量缓存溢出（脱敏日志：只含实例、原因、保留/丢弃条数与字节）。
   * @param entry 日志字段
   */
  logOverflow(entry: Omit<AcpCacheOverflowLog, 'code'>): void {
    try {
      this.deps.logOverflow?.({ code: 'ACP_CACHE_OVERFLOW', ...entry })
    } catch {
      // 日志异常不影响主流程
    }
  }

  /**
   * 返回缓冲内最早事件的序号；无缓冲时返回 `boundary + 1`（供续传游标判定）。
   * @param boundary 当前边界序号（调用方已分配的最新序号）
   * @returns 缓冲起点序号
   */
  oldestSequence(boundary: number): number {
    return this.events[0]?.sequence ?? boundary + 1
  }

  /**
   * 返回缓冲内全部事件（内部数组引用，只读遍历使用，不暴露给调用方修改）。
   * @returns 全局事件缓冲
   */
  list(): readonly ConsoleEvent[] {
    return this.events
  }

  /**
   * 读取某会话最近事件（用于计算会话最新事件序号）。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   * @returns 该会话的最近事件数组；无记录返回 undefined
   */
  getSessionEvents(storyId: string, sessionId: string): readonly ConsoleEvent[] | undefined {
    return this.eventsBySession.get(consoleSessionKey(storyId, sessionId))
  }

  /**
   * 读取最近事件缓冲的副本（供页面 SSE 在同一序列边界发送快照与增量）。
   * 读取前先按保留时间淘汰过期事件，保证过期游标被判定为失效（要求重新同步）而非静默续传。
   * @param minSequenceExclusive 仅返回序号大于该值的事件；缺省返回全部缓冲
   * @returns 过滤后的事件副本
   */
  readEvents(minSequenceExclusive?: number): ConsoleEvent[] {
    this.pruneByRetention()
    return this.events.filter(
      (event) => minSequenceExclusive === undefined || event.sequence > minSequenceExclusive,
    )
  }

  /**
   * 按保留时间淘汰过期事件；被淘汰时记录脱敏溢出日志（retention）。
   * 只要发生过淘汰，早先的游标即失效，后续订阅会得到 resync.required。
   * @param currentSequence 当前边界序号（无剩余事件时用于同步按会话缓冲）
   * @returns 无返回值
   */
  pruneByRetention(currentSequence?: number): void {
    const cutoff = Date.now() - this.limits.retentionMs
    let removed = 0
    let removedBytes = 0
    while (this.events.length > 0) {
      const oldest = this.events[0]!
      if (oldest.emittedAt === undefined || oldest.emittedAt >= cutoff) break
      removedBytes += this.sizeOf(oldest)
      this.events.shift()
      removed += 1
    }
    if (removed === 0) return
    this.traceBytes = Math.max(0, this.traceBytes - removedBytes)
    // 无剩余事件时以边界序号（+1）为起点同步按会话缓冲；未提供边界时按 0 处理
    const oldest = this.events[0]?.sequence ?? (currentSequence ?? 0) + 1
    this.trimSessionEventsBefore(oldest)
    this.logOverflow({
      storyId: '',
      reason: 'retention',
      retainedCount: this.events.length,
      retainedBytes: this.traceBytes,
      droppedCount: removed,
    })
  }

  /**
   * 追加一条新事件并执行上限淘汰（条数 / 字节 / 保留时间）；返回本次是否发生裁剪，
   * 由调用方决定是否继续同步按会话缓冲（保持与原有调用顺序一致）。
   * @param event 新广播的事件（已分配序号与发出时间）
   * @param currentSequence 当前边界序号（无剩余事件时用于同步按会话缓冲）
   * @returns 是否因条数或字节上限淘汰过最旧事件
   */
  append(event: ConsoleEvent, currentSequence: number): boolean {
    const size = this.sizeOf(event)
    const sessionKey = consoleSessionKey(event.storyId, event.sessionId)
    const recent = this.eventsBySession.get(sessionKey) ?? []
    recent.push(event)
    if (recent.length > SNAPSHOT_LIMIT) recent.shift()
    this.eventsBySession.set(sessionKey, recent)
    this.events.push(event)
    this.traceBytes += size
    // 增量缓存设限：条数 / 字节 / 保留时间任一超限即淘汰最旧事件并记录脱敏日志；
    // 被淘汰的事件不再可恢复，旧游标将在订阅时得到 resync.required（要求重新同步）
    this.pruneByRetention(currentSequence)
    let trimmed = 0
    if (this.events.length > this.limits.maxEvents) {
      trimmed += this.events.length - this.limits.maxEvents
      const evicted = this.events.splice(0, trimmed)
      let trimmedBytes = 0
      for (const item of evicted) trimmedBytes += this.sizeOf(item)
      this.traceBytes = Math.max(0, this.traceBytes - trimmedBytes)
      this.logOverflow({
        storyId: event.storyId,
        reason: 'count_limit',
        retainedCount: this.events.length,
        retainedBytes: this.traceBytes,
        droppedCount: trimmed,
      })
    }
    let byteTrimmed = 0
    while (this.traceBytes > this.limits.maxBytes && this.events.length > 1) {
      // 至少保留最新一条（单条超大事件仍对实时订阅者可见，但不作为可恢复历史无限保留）
      const oldest = this.events.shift()!
      this.traceBytes = Math.max(0, this.traceBytes - this.sizeOf(oldest))
      byteTrimmed += 1
    }
    if (byteTrimmed > 0) {
      this.logOverflow({
        storyId: event.storyId,
        reason: 'byte_limit',
        retainedCount: this.events.length,
        retainedBytes: this.traceBytes,
        droppedCount: byteTrimmed,
      })
    }
    if (trimmed > 0 || byteTrimmed > 0) {
      // 按会话的最近事件与全局缓冲保持同步裁剪
      this.trimSessionEventsBefore(this.events[0]?.sequence ?? currentSequence + 1)
    }
    return trimmed > 0 || byteTrimmed > 0
  }

  /**
   * 按全局缓冲当前最旧序号裁剪各会话的最近事件，保持按会话缓冲与全局缓冲同步。
   * @param oldest 全局缓冲内最早事件的序号（无缓冲时为边界 + 1）
   */
  private trimSessionEventsBefore(oldest: number): void {
    for (const events of this.eventsBySession.values()) {
      while (events.length > 0 && events[0]!.sequence < oldest) events.shift()
    }
  }

  /**
   * 按会话清理：删除该会话的最近事件，并从全局缓冲中移除该会话事件（同步扣减字节估算）。
   * 不影响同一需求下的其他会话与全局序号。
   * @param storyId 需求 ID
   * @param sessionId 会话 ID
   */
  dropSession(storyId: string, sessionId: string): void {
    this.eventsBySession.delete(consoleSessionKey(storyId, sessionId))
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      const event = this.events[index]!
      if (event.storyId === storyId && event.sessionId === sessionId) {
        this.traceBytes = Math.max(0, this.traceBytes - this.sizeOf(event))
        this.events.splice(index, 1)
      }
    }
  }

  /** 读取或缓存单条事件的估算字节数，避免同一事件在入队和淘汰阶段重复序列化 */
  private sizeOf(event: ConsoleEvent): number {
    const cached = this.sizeCache.get(event)
    if (cached !== undefined) return cached
    const size = eventByteSize(event)
    this.sizeCache.set(event, size)
    return size
  }

  /**
   * 按需求清理：删除该需求下所有会话的最近事件。
   * @param storyId 需求 ID
   */
  dropStory(storyId: string): void {
    const prefix = consoleStoryKeyPrefix(storyId)
    for (const key of [...this.eventsBySession.keys()]) {
      if (key.startsWith(prefix)) this.eventsBySession.delete(key)
    }
  }

  /** 清空全部缓冲与字节估算（服务关闭时调用） */
  clear(): void {
    this.events.length = 0
    this.traceBytes = 0
    this.eventsBySession.clear()
  }
}
