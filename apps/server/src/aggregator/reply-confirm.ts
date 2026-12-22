import {
  REPLAY_APPEND_LOG,
  appendSessionReplayEvents,
  emitReplayLog,
  invalidateSessionReplay,
  type ReplayAppendResult,
} from './sessions-cache.js'

/** 轻量回复合成事件的来源标签（写入回放事件 `_meta.source` 与日志载荷 `source`） */
export const LIGHT_REPLY_SOURCE = 'light-reply'
/** 轻量回复合成事件的稳定消息 ID 前缀：`light:需求ID:会话ID:时间戳` */
export const LIGHT_REPLY_MESSAGE_ID_PREFIX = 'light:'
/** 助手确认宽限窗口：默认 30 秒；窗口内收到助手消息分片或会话结束事件即确认，超时回退清空该会话回放 */
export const REPLY_CONFIRM_GRACE_MS = 30_000

/** 轻量回复确认结果：已确认 / 超时回退 / 被外部失效（删除、清空、回退）而作废 */
export type ReplyConfirmOutcome = 'confirmed' | 'timeout' | 'invalidated'

/** 合成用户消息事件的输入 */
export interface LightReplyEventInput {
  /** 需求（Story）ID */
  storyId: string
  /** 会话 ID */
  sessionId: string
  /** 轻量回复正文（由路由层校验为非空文本；日志不会记录正文） */
  text: string
  /** 消息 ID 时间戳（毫秒）；缺省取当前时间 */
  timestamp?: number
}

/** 轻量回复确认宽限的定时器实现（默认用 Node 定时器；测试可注入假定时器） */
export interface ReplyConfirmTimers {
  /** 安排一次延迟回调，返回用于取消的句柄 */
  setTimeout: (callback: () => void, ms: number) => unknown
  /** 取消尚未触发的延迟回调 */
  clearTimeout: (handle: unknown) => void
}

/** 单条待确认记录：定时器句柄（作为本次设置的唯一标识，防止重置后的旧回调误清） */
interface ReplyConfirmEntry {
  handle: unknown
}

/**
 * 判断更新体是否为“助手确认信号”：助手消息分片（`agent_message_chunk`）或会话结束（`session_end`）。
 * 其它事件（用户分片、工具调用、会话信息等）不确认，避免误清宽限标记导致缺失助手回复时无法回退。
 * @param update 归一化后的 session update 对象
 * @returns 属于确认信号返回 true
 */
export function isReplyConfirmUpdate(update: unknown): boolean {
  if (typeof update !== 'object' || update === null || Array.isArray(update)) return false
  const kind = (update as Record<string, unknown>).sessionUpdate
  return kind === 'agent_message_chunk' || kind === 'session_end'
}

/**
 * 为轻量回复构造规范回放用户消息事件：
 * `{ type:'sessionUpdate', sessionId, update:{ sessionUpdate:'user_message_chunk', content:{ type:'text', text },
 *   _meta:{ 'codebuddy.ai/messageId': 'light:需求ID:会话ID:时间戳', source:'light-reply' } } }`。
 * 事件同时带外层 `_meta`（与 ACP 采集写入回放的规范事件形态一致）；稳定 messageId 让前端
 * `light-user-` 本地气泡与回放/通知流回显按同一消息对齐，不出现两条用户消息。
 * @param input 需求 ID、会话 ID、回复正文与可选时间戳
 * @returns 规范回放事件对象
 */
export function buildLightReplyUserEvent(input: LightReplyEventInput): Record<string, unknown> {
  const timestamp = input.timestamp ?? Date.now()
  const messageId = `${LIGHT_REPLY_MESSAGE_ID_PREFIX}${input.storyId}:${input.sessionId}:${timestamp}`
  const meta = { 'codebuddy.ai/messageId': messageId, source: LIGHT_REPLY_SOURCE }
  return {
    type: 'sessionUpdate',
    sessionId: input.sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: input.text },
      _meta: { ...meta },
    },
    _meta: { ...meta },
  }
}

/** 确认跟踪器构造选项 */
export interface ReplyConfirmTrackerOptions {
  /** 宽限毫秒数；缺省 30 秒 */
  graceMs?: number
  /** 定时器实现；缺省 Node 定时器（`unref()` 不阻止进程退出） */
  timers?: ReplyConfirmTimers
  /** 超时回退回调；缺省 `invalidateSessionReplay(storyId, sessionId)` */
  onTimeout?: (storyId: string, sessionId: string) => void
  /** 确认结果观察回调（测试可断言 confirmed / timeout / invalidated） */
  onOutcome?: (info: { storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }) => void
}

/**
 * 轻量回复确认宽限模块（会话级状态机，按 `storyId|sessionId` 维护）：
 * - `arm`：轻量回复上游成功后设置/重置宽限标记与定时器（再次回复会重置窗口，旧定时器被取消）；
 * - `confirmFromUpdate`：ACP 通知流/响应流采集到该会话的助手消息分片或会话结束事件时清除标记与定时器，不触发回退；
 * - 超时仍未确认：调用 `onTimeout`（缺省失效清空该会话回放，含待合并/去重集合）并发出确认超时日志。
 */
export class ReplyConfirmTracker {
  /** 会话级确认表：`storyId|sessionId` → 待确认记录 */
  private readonly pending = new Map<string, ReplyConfirmEntry>()
  /** 定时器实现（默认 Node 定时器，测试可注入） */
  private readonly timers: ReplyConfirmTimers
  /** 宽限窗口毫秒数 */
  private readonly graceMs: number
  /** 超时回退回调 */
  private readonly onTimeout: (storyId: string, sessionId: string) => void
  /** 确认结果观察回调 */
  private readonly onOutcome:
    | ((info: { storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }) => void)
    | undefined

  /**
   * @param options 可选依赖：graceMs 宽限毫秒数（默认 30 秒）、timers 定时器实现、onTimeout 超时回退、onOutcome 结果观察
   */
  constructor(options: ReplyConfirmTrackerOptions = {}) {
    this.graceMs = options.graceMs ?? REPLY_CONFIRM_GRACE_MS
    this.timers = options.timers ?? createDefaultTimers()
    this.onTimeout =
      options.onTimeout ??
      ((storyId, sessionId) => {
        invalidateSessionReplay(storyId, sessionId)
      })
    this.onOutcome = options.onOutcome
  }

  /**
   * 设置/重置某会话的助手确认宽限：已有定时器先取消，再按宽限窗口安排新的超时回退。
   * @param storyId 需求（Story）ID
   * @param sessionId 会话 ID
   * @returns 无返回值
   */
  arm(storyId: string, sessionId: string): void {
    const key = confirmKey(storyId, sessionId)
    const existing = this.pending.get(key)
    if (existing) this.timers.clearTimeout(existing.handle)
    const entry: ReplyConfirmEntry = { handle: undefined }
    this.pending.set(key, entry)
    entry.handle = this.timers.setTimeout(() => {
      // 定时器触发时只处理仍属于本次设置的记录（重复回复重置后旧回调即使晚到也不会误清）
      if (this.pending.get(key) !== entry) return
      this.pending.delete(key)
      this.handleTimeout(storyId, sessionId)
    }, this.graceMs)
  }

  /**
   * 由采集到的会话更新触发确认：仅助手消息分片（`agent_message_chunk`）或会话结束（`session_end`）确认，
   * 且必须存在该会话的待确认标记；其它更新忽略。
   * @param storyId 需求（Story）ID
   * @param sessionId 事件所属会话 ID
   * @param update 归一化后的 session update 对象
   * @returns 本次调用是否清除了待确认标记
   */
  confirmFromUpdate(storyId: string, sessionId: string, update: unknown): boolean {
    if (!isReplyConfirmUpdate(update)) return false
    return this.settle(storyId, sessionId, 'confirmed')
  }

  /**
   * 清除某会话的待确认标记与定时器（会话删除 / 清空 / 回退时调用）；无标记时 no-op。
   * 结果记为 `invalidated`（与助手确认 `confirmed` 区分）。
   * @param storyId 需求（Story）ID
   * @param sessionId 会话 ID
   * @returns 是否清除了待确认标记
   */
  clear(storyId: string, sessionId: string): boolean {
    return this.settle(storyId, sessionId, 'invalidated')
  }

  /**
   * 判断某会话是否仍有待确认的宽限标记。
   * @param storyId 需求（Story）ID
   * @param sessionId 会话 ID
   * @returns 存在待确认标记返回 true
   */
  isPending(storyId: string, sessionId: string): boolean {
    return this.pending.has(confirmKey(storyId, sessionId))
  }

  /** 当前待确认的会话数 */
  get size(): number {
    return this.pending.size
  }

  /**
   * 列出当前待确认的会话键（`storyId|sessionId` 副本）。
   * @returns 键数组
   */
  keys(): string[] {
    return [...this.pending.keys()]
  }

  /**
   * 释放全部定时器并清空确认表（服务关闭 / 测试清理时调用）。
   * @returns 无返回值
   */
  clearAll(): void {
    for (const entry of this.pending.values()) this.timers.clearTimeout(entry.handle)
    this.pending.clear()
  }

  /**
   * 移除待确认标记与定时器并通知结果（确认 / 外部失效）。
   * @param storyId 需求（Story）ID
   * @param sessionId 会话 ID
   * @param outcome 结果：`confirmed` 或 `invalidated`
   * @returns 是否存在待确认标记被移除
   */
  private settle(
    storyId: string,
    sessionId: string,
    outcome: Exclude<ReplyConfirmOutcome, 'timeout'>,
  ): boolean {
    const key = confirmKey(storyId, sessionId)
    const entry = this.pending.get(key)
    if (!entry) return false
    this.pending.delete(key)
    this.timers.clearTimeout(entry.handle)
    this.onOutcome?.({ storyId, sessionId, outcome })
    return true
  }

  /**
   * 宽限超时：回退清空该会话回放并发出确认超时日志（载荷只含元信息，不含消息正文）。
   * @param storyId 需求（Story）ID
   * @param sessionId 会话 ID
   * @returns 无返回值
   */
  private handleTimeout(storyId: string, sessionId: string): void {
    this.onTimeout(storyId, sessionId)
    emitReplayLog(REPLAY_APPEND_LOG.replyConfirmTimeout, {
      storyId,
      sessionId,
      source: LIGHT_REPLY_SOURCE,
      fallback: 'reply_confirm_timeout',
    })
    this.onOutcome?.({ storyId, sessionId, outcome: 'timeout' })
  }
}

/**
 * 会话级确认表键：`storyId|sessionId`。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @returns 确认表键
 */
function confirmKey(storyId: string, sessionId: string): string {
  return `${storyId}|${sessionId}`
}

/**
 * 创建默认定时器实现：回调通过 Node 定时器安排并 `unref()`（不阻止进程退出）；取消调用 `clearTimeout`。
 * @returns 定时器实现
 */
function createDefaultTimers(): ReplyConfirmTimers {
  return {
    setTimeout: (callback, ms) => {
      const handle = setTimeout(callback, ms)
      handle.unref?.()
      return handle
    },
    clearTimeout: (handle) => {
      if (handle !== undefined) clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  }
}

/**
 * 创建应用级默认确认跟踪器（30 秒真实定时器，超时回退 `invalidateSessionReplay`）。
 * @returns 确认跟踪器
 */
function createAppReplyConfirmTracker(): ReplyConfirmTracker {
  return new ReplyConfirmTracker({
    onTimeout: (storyId, sessionId) => {
      invalidateSessionReplay(storyId, sessionId)
    },
  })
}

/** 应用级确认跟踪器：路由层与装配层共用；测试可通过 clearReplyConfirmations / setReplyConfirmTracker 清理或替换 */
let appReplyConfirmTracker = createAppReplyConfirmTracker()

/**
 * 取当前应用级确认跟踪器（路由层用它设置/清除宽限标记）。
 * @returns 确认跟踪器
 */
export function getReplyConfirmTracker(): ReplyConfirmTracker {
  return appReplyConfirmTracker
}

/**
 * 轻量回复上游成功后：向该会话回放追加合成的规范用户消息事件（带 `light:` 稳定消息 ID 与 `light-reply` 来源），
 * 并设置/重置 30 秒助手确认宽限（窗口内收到助手消息分片或会话结束事件即确认；超时回退清空该会话回放）。
 * 追加返回 fallback 时回放已被缓存层清空，不再重复清空；宽限标记仍按成功回复设置（与追加结果无关，超时回退为幂等失效）。
 * @param input 需求 ID、会话 ID、回复正文与可选时间戳
 * @returns 回放追加结果（appended/pending/fallback）
 */
export function recordLightReply(input: LightReplyEventInput): ReplayAppendResult {
  const event = buildLightReplyUserEvent(input)
  const result = appendSessionReplayEvents(input.storyId, input.sessionId, [event], {
    source: LIGHT_REPLY_SOURCE,
  })
  appReplyConfirmTracker.arm(input.storyId, input.sessionId)
  return result
}

/**
 * 记录一条“轻量回复合成事件被助手事件确认”的判定（只读观察）：仅助手消息分片（`agent_message_chunk`）
 * 或会话结束（`session_end`）视为确认，且必须存在该会话的待确认宽限标记；其它事件忽略。
 * @param storyId 需求（Story）ID
 * @param sessionId 事件所属会话 ID
 * @param update 归一化后的 session update 对象
 * @returns 本次调用是否清除了待确认标记
 */
export function confirmFromUpdate(storyId: string, sessionId: string, update: unknown): boolean {
  return appReplyConfirmTracker.confirmFromUpdate(storyId, sessionId, update)
}

/**
 * 会话被删除或单会话清空时清理该会话的确认标记与定时器（避免已删除会话的定时器到期后误回退/记日志）。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @returns 无返回值
 */
export function clearReplyConfirmation(storyId: string, sessionId: string): void {
  appReplyConfirmTracker.clear(storyId, sessionId)
}

/**
 * 按需求清空（删除会话 / 清空该需求全部会话明细 / 清空全部缓存）时清理该需求下全部会话的确认标记与定时器。
 * @param storyId 需求（Story）ID
 * @returns 无返回值
 */
export function clearStoryReplyConfirmations(storyId: string): void {
  const prefix = `${storyId}|`
  for (const key of appReplyConfirmTracker.keys()) {
    if (!key.startsWith(prefix)) continue
    appReplyConfirmTracker.clear(storyId, key.slice(prefix.length))
  }
}

/**
 * 清空全部确认标记与定时器（服务关闭 / 测试清理时调用）。
 * @returns 无返回值
 */
export function clearReplyConfirmations(): void {
  appReplyConfirmTracker.clearAll()
}

/**
 * 替换应用级确认跟踪器（测试可注入假定时器 / 观察回调；传 undefined 恢复默认 30 秒真实定时器）。
 * @param tracker 新跟踪器或 undefined
 * @returns 无返回值
 */
export function setReplyConfirmTracker(tracker?: ReplyConfirmTracker): void {
  appReplyConfirmTracker?.clearAll()
  appReplyConfirmTracker = tracker ?? createAppReplyConfirmTracker()
}
