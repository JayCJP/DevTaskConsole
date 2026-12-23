/**
 * ACP 页面级 SSE 订阅者登记与隔离投递：
 * - 维护订阅者集合，按订阅者独立的有界队列与排空计时器隔离慢连接（单个慢订阅者不阻塞生产循环与其他订阅者）；
 * - 快路径保持同步回调；回调抛错（写背压）时转入慢状态并排队，由宏任务排空；
 * - 队列满时丢弃最旧事件并通知观察者（路由层据此要求重新同步）；
 * - 记录订阅者已看到的需求集合，供实例停止/服务关闭时按归属结束订阅。
 */
import { isResumableCursor } from './acp-turn-helpers.js'
import type { ConsoleEventTrace } from './acp-event-trace.js'
import type {
  AcpCacheOverflowLog,
  AcpSubscriberLog,
  ConsoleEvent,
  ConsoleSubscriberObserver,
  SubscribeOptions,
} from './acp-turn-types.js'

/** 页面级 SSE 订阅者：各自独占同步边界、有界队列与排空计时器（慢订阅者只影响自己） */
interface Subscriber {
  /** 下层事件监听器（路由层负责写 SSE 帧） */
  listener: (event: ConsoleEvent) => void
  /** 有界实时队列（仅在下层回调抛错/背压时使用） */
  queue: ConsoleEvent[]
  /** 是否处于慢状态（队列非空或排空计时器挂起） */
  active: boolean
  /** 是否已解除订阅（之后不再接收任何事件） */
  closed: boolean
  /** 是否已安排排空计时器 */
  draining: boolean
  /** 排空计时器（解除订阅时清理，不残留） */
  drainTimer: NodeJS.Timeout | undefined
  /** 观察回调：溢出时通知路由层要求重新同步 */
  observer?: ConsoleSubscriberObserver
  /** 该订阅者当前看到的事件归属的需求集合（用于实例停止时按归属结束订阅） */
  stories: Set<string>
}

/** 订阅者中心依赖：增量缓冲（同步边界与缓冲事件）、日志与事件构造 */
export interface ConsoleSubscriberHubDeps {
  /** 增量事件缓冲：读取当前边界之后 / 快照时补发的缓冲事件 */
  trace: ConsoleEventTrace
  /** 当前事件流代次（进程代次 × 实例代次） */
  getStreamGeneration: () => number
  /** 构造订阅控制事件（快照 / 需要重新同步） */
  controlEvent: (
    stream: 'snapshot' | 'resync.required',
    boundarySequence: number,
    extra?: Record<string, unknown>,
  ) => ConsoleEvent
  /** 可选：增量缓存/订阅者溢出日志（脱敏，不含正文） */
  logOverflow?: (entry: AcpCacheOverflowLog) => void
  /** 可选：页面级 SSE 订阅者诊断日志（慢/溢出/断开，不含正文） */
  logSubscriber?: (entry: AcpSubscriberLog) => void
  /** 订阅者队列容量上限（随增量缓存条数上限缩放，慢订阅者不能无限排队） */
  maxQueueSize: () => number
}

/**
 * 页面级 SSE 订阅者中心：负责订阅建立（快照/增量/缺口同一同步边界）、慢订阅者隔离投递与退订清理。
 * 不持有轮次状态，也不发起任何上游请求。
 */
export class ConsoleSubscriberHub {
  private readonly subscribers = new Set<Subscriber>()
  private readonly deps: ConsoleSubscriberHubDeps

  /**
   * @param deps 订阅者中心依赖
   */
  constructor(deps: ConsoleSubscriberHubDeps) {
    this.deps = deps
  }

  /**
   * 订阅页面级事件（在同一同步边界内确定「快照 / 增量 / 缺口」，不漏不重）。
   * - 无游标：先发 `snapshot` 控制事件（携带边界游标），再发缓冲内事件（晚订阅者的既有内容）；
   * - 携带当前代次且仍在缓冲内的游标：跳过已应用事件，只补发游标之后的增量，不发快照；
   * - 代次不符、游标领先或早于缓冲起点：先发 `resync.required` 控制事件（说明缺口），再按无游标发快照与缓冲。
   * 发送与登记监听处于同一同步块，中间无 await，因此边界之后的新事件只会以增量送达一次。
   * 实时段对每个订阅者独立隔离：单个订阅者的回调阻塞/缓慢不会阻塞事件生产循环与其他订阅者。
   * @param boundary 当前订阅边界序号（调用方已按保留时间淘汰过期事件）
   * @param listener 事件监听器
   * @param options 续传游标、是否发送快照与订阅者观察回调
   * @returns 取消订阅函数
   */
  subscribe(
    boundary: number,
    listener: (event: ConsoleEvent) => void,
    options: SubscribeOptions = {},
  ): () => void {
    const subscriber: Subscriber = {
      listener,
      queue: [],
      active: false,
      closed: false,
      draining: false,
      drainTimer: undefined,
      observer: options.observer,
      stories: new Set<string>(),
    }
    const after = options.after
    const sendSnapshot = options.snapshot ?? true
    const deliverBoundary = (event: ConsoleEvent): void => {
      try {
        listener(event)
      } catch {
        // 边界包回调异常不影响订阅建立
      }
    }
    if (after) {
      const resumable = isResumableCursor(after, {
        generation: this.deps.getStreamGeneration(),
        boundary,
        oldest: this.deps.trace.oldestSequence(boundary),
      })
      if (resumable) {
        for (const event of this.deps.trace.list()) {
          if (event.sequence > after.sequence) deliverBoundary(event)
        }
        this.subscribers.add(subscriber)
        return () => this.remove(subscriber)
      }
      // 游标过旧、已过期或代次变化：明确通知缺口，随后以同一边界快照自动重新同步
      if (sendSnapshot) {
        deliverBoundary(
          this.deps.controlEvent('resync.required', boundary, {
            requestedCursor: {
              sequence: after.sequence,
              ...(after.generation !== undefined ? { generation: after.generation } : {}),
            },
          }),
        )
      }
    }
    if (sendSnapshot) {
      deliverBoundary(this.deps.controlEvent('snapshot', boundary))
    }
    // 与发送快照处于同一同步块：边界之后的新事件尚未发出，交给下方监听按增量送达一次
    this.subscribers.add(subscriber)
    for (const event of this.deps.trace.list()) {
      if (event.storyId) subscriber.stories.add(event.storyId)
    }
    return () => this.remove(subscriber)
  }

  /**
   * 广播一条事件到全部订阅者：每个订阅者独立隔离，单个慢订阅者不阻塞生产循环与其他订阅者。
   * @param event 已分配序号并写入缓冲的事件
   */
  broadcast(event: ConsoleEvent): void {
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.closed) continue
      if (event.storyId) subscriber.stories.add(event.storyId)
      this.deliverToSubscriber(subscriber, event)
    }
  }

  /**
   * 按需求结束看到该实例的全部订阅：解除订阅并通知观察者（实例停止时调用）。
   * 不触发重连；浏览器重连时会得到 resync.required。
   * @param storyId 需求 ID
   */
  closeStorySubscribers(storyId: string): void {
    for (const subscriber of [...this.subscribers]) {
      if (!subscriber.stories.has(storyId)) continue
      this.remove(subscriber)
      try {
        subscriber.observer?.onClosed?.({ reason: 'story_stopped' })
      } catch {
        // 观察回调异常不影响清理
      }
    }
  }

  /** 结束全部订阅并清理队列与计时器（服务关闭时调用） */
  closeAll(): void {
    for (const subscriber of this.subscribers) this.remove(subscriber)
  }

  /**
   * 解除订阅并清理该订阅者的队列与计时器（主动退订/连接关闭，不触发重连）。
   * @param subscriber 订阅者
   */
  private remove(subscriber: Subscriber): void {
    if (subscriber.closed) return
    subscriber.closed = true
    this.subscribers.delete(subscriber)
    this.clearTimers(subscriber)
    subscriber.queue.length = 0
  }

  /**
   * 清空订阅者队列对应的计时器。
   * @param subscriber 订阅者
   */
  private clearTimers(subscriber: Subscriber): void {
    if (subscriber.drainTimer) clearTimeout(subscriber.drainTimer)
    subscriber.drainTimer = undefined
  }

  /**
   * 把事件投递给某个订阅者：
   * - 快路径（队列为空且未暂停）：尝试同步回调，保持既有即时行为；
   * - 回调抛错（典型：慢浏览器导致写背压）或已处于慢状态：进入该订阅者有界队列，
   *   由排空计时器异步重试，队列满时丢弃最旧事件并标记需重新同步（不阻塞上游消费与其他订阅者）。
   * @param subscriber 订阅者
   * @param event 事件
   */
  private deliverToSubscriber(subscriber: Subscriber, event: ConsoleEvent): void {
    if (subscriber.closed) return
    if (!subscriber.active && subscriber.queue.length === 0) {
      try {
        subscriber.listener(event)
        return
      } catch {
        // 转换到慢订阅者：本次事件入队；标记慢并通知观察者，不向生产循环抛错
        this.markSlow(subscriber)
      }
    }
    this.enqueue(subscriber, event)
  }

  /**
   * 标记订阅者为「慢」并记录脱敏诊断日志（只发生一次过渡，避免刷屏）。
   * @param subscriber 订阅者
   */
  private markSlow(subscriber: Subscriber): void {
    if (subscriber.active) return
    subscriber.active = true
    this.deps.logSubscriber?.({
      code: 'ACP_EVENT_SUBSCRIBER',
      action: 'slow',
      outcome: 'dropped',
      reason: 'write_backpressure',
    })
    try {
      subscriber.observer?.onSlow?.({ reason: 'write_backpressure' })
    } catch {
      // 观察回调异常不影响投递
    }
  }

  /**
   * 把事件放入订阅者的有界队列；队列满时丢弃最旧事件并要求该订阅者重新同步。
   * 队列容量随增量缓存条数上限缩放（慢订阅者不能无限排队）。
   * @param subscriber 订阅者
   * @param event 事件
   */
  private enqueue(subscriber: Subscriber, event: ConsoleEvent): void {
    const maxQueue = Math.max(1, this.deps.maxQueueSize())
    subscriber.queue.push(event)
    if (subscriber.queue.length > maxQueue) {
      const dropped = subscriber.queue.length - maxQueue
      subscriber.queue.splice(0, dropped)
      this.logOverflow({
        storyId: event.storyId,
        reason: 'subscriber_overflow',
        retainedCount: subscriber.queue.length,
        droppedCount: dropped,
      })
      this.deps.logSubscriber?.({
        code: 'ACP_EVENT_SUBSCRIBER',
        action: 'overflow',
        outcome: 'dropped',
        reason: 'queue_full',
      })
      try {
        subscriber.observer?.onOverflow?.({ droppedCount: dropped, reason: 'subscriber_overflow' })
      } catch {
        // 观察回调异常不影响其他订阅者
      }
    }
    this.scheduleDrain(subscriber)
  }

  /**
   * 安排订阅者队列排空：按宏任务节奏重试，写缓冲恢复后继续投递；
   * 队列清空后恢复快路径（重新变为同步投递）。
   * @param subscriber 订阅者
   */
  private scheduleDrain(subscriber: Subscriber): void {
    if (subscriber.closed || subscriber.draining) return
    subscriber.draining = true
    subscriber.drainTimer = setTimeout(() => {
      subscriber.drainTimer = undefined
      subscriber.draining = false
      if (subscriber.closed) return
      while (subscriber.queue.length > 0) {
        const next = subscriber.queue[0]!
        try {
          subscriber.listener(next)
        } catch {
          // 仍处于慢状态：稍后重试（有界队列，不会无限增长）
          this.scheduleDrain(subscriber)
          return
        }
        subscriber.queue.shift()
      }
      subscriber.active = false
    }, 5)
    subscriber.drainTimer.unref?.()
  }

  /**
   * 记录订阅者队列溢出（脱敏日志：只含实例、原因、保留/丢弃条数）。
   * @param entry 日志字段
   */
  private logOverflow(entry: Omit<AcpCacheOverflowLog, 'code'>): void {
    try {
      this.deps.logOverflow?.({ code: 'ACP_CACHE_OVERFLOW', ...entry })
    } catch {
      // 日志异常不影响主流程
    }
  }
}
