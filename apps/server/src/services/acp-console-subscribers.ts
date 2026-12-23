/**
 * ACP 页面级 SSE 订阅者中心：
 * - 在同一同步边界内计算「快照 / 增量 / 缺口（resync.required）」并登记实时监听；
 * - 写入失败 / 写背压（监听器返回 `false`）时立即移除该订阅并通知上层断开该连接（浏览器携带游标重连并按需同步），
 *   绝不阻塞生产循环与其他订阅者，不维护不可达的慢队列；
 * - 记录订阅者看到的需求集合，供实例停止/服务关闭时按归属清理。
 */
import { isResumableCursor } from './acp-turn-helpers.js'
import type { ConsoleEventTrace } from './acp-event-trace.js'
import type { ConsoleEvent, ConsoleSubscriberObserver, SubscribeOptions } from './acp-turn-types.js'

/** 订阅监听器：返回 `false` 表示底层连接已关闭或持续背压，订阅中心将立即摘除该订阅者 */
export type ConsoleSubscriberListener = (event: ConsoleEvent) => boolean | void

/** 页面级 SSE 订阅者 */
interface Subscriber {
  listener: ConsoleSubscriberListener
  closed: boolean
  observer?: ConsoleSubscriberObserver
  stories: Set<string>
}

/** 订阅者中心依赖 */
export interface ConsoleSubscriberHubDeps {
  /** 增量事件缓冲：读取同步边界与缓冲事件 */
  trace: ConsoleEventTrace
  /** 当前事件流代次（进程代次 × 实例代次） */
  getStreamGeneration: () => number
  /** 构造订阅控制事件（快照 / 需要重新同步） */
  controlEvent: (
    stream: 'snapshot' | 'resync.required',
    boundarySequence: number,
    extra?: Record<string, unknown>,
  ) => ConsoleEvent
}

/**
 * 页面级 SSE 订阅者中心：统一在同一同步边界完成快照/增量续传与实时监听，
 * 慢连接或已断开连接由返回值即时摘除并交由路由层关闭，由客户端按游标重连同步。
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
   * 在同一同步块内订阅页面级事件（无 await，不漏不重）。
   * - 无游标：先发 `snapshot`（携带边界游标与代次）及缓冲内既有事件，再接入实时事件；
   * - 有效游标（代次一致且未落后于缓冲起点）：跳过快照，只补发游标之后的增量；
   * - 过期游标 / 代次不符 / 游标领先：先发 `resync.required` 提示缺口，再发 `snapshot` 与缓冲事件。
   */
  subscribe(
    boundary: number,
    listener: ConsoleSubscriberListener,
    options: SubscribeOptions = {},
  ): () => void {
    const subscriber: Subscriber = {
      listener,
      closed: false,
      observer: options.observer,
      stories: new Set<string>(),
    }
    const deliverBoundary = (event: ConsoleEvent): boolean => {
      if (subscriber.closed) return false
      if (event.storyId) subscriber.stories.add(event.storyId)
      try {
        if (listener(event) === false) {
          this.dropSlow(subscriber)
          return false
        }
        return true
      } catch {
        this.dropSlow(subscriber)
        return false
      }
    }

    const after = options.after
    const sendSnapshot = options.snapshot ?? true
    if (after) {
      const resumable = isResumableCursor(after, {
        generation: this.deps.getStreamGeneration(),
        boundary,
        oldest: this.deps.trace.oldestSequence(boundary),
      })
      if (resumable) {
        for (const event of this.deps.trace.list()) {
          if (event.sequence > after.sequence && !deliverBoundary(event)) {
            return () => this.remove(subscriber)
          }
        }
        this.subscribers.add(subscriber)
        return () => this.remove(subscriber)
      }
      if (
        sendSnapshot &&
        !deliverBoundary(
          this.deps.controlEvent('resync.required', boundary, {
            requestedCursor: {
              sequence: after.sequence,
              ...(after.generation !== undefined ? { generation: after.generation } : {}),
            },
          }),
        )
      ) {
        return () => this.remove(subscriber)
      }
    }

    if (sendSnapshot && !deliverBoundary(this.deps.controlEvent('snapshot', boundary))) {
      return () => this.remove(subscriber)
    }
    for (const event of this.deps.trace.list()) {
      if (!deliverBoundary(event)) return () => this.remove(subscriber)
    }
    if (!subscriber.closed) this.subscribers.add(subscriber)
    return () => this.remove(subscriber)
  }

  /**
   * 广播一条事件到全部订阅者；写入失败 / 背压的慢订阅者被立即摘除并通知上层断开。
   * @param event 已分配序号并写入缓冲的事件
   */
  broadcast(event: ConsoleEvent): void {
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.closed) continue
      if (event.storyId) subscriber.stories.add(event.storyId)
      try {
        if (subscriber.listener(event) === false) this.dropSlow(subscriber)
      } catch {
        this.dropSlow(subscriber)
      }
    }
  }

  /**
   * 按需求结束看到该实例的全部订阅（实例停止时调用）。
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

  /** 结束全部订阅（服务关闭时调用） */
  closeAll(): void {
    for (const subscriber of [...this.subscribers]) this.remove(subscriber)
  }

  private remove(subscriber: Subscriber): void {
    if (subscriber.closed) return
    subscriber.closed = true
    this.subscribers.delete(subscriber)
  }

  private dropSlow(subscriber: Subscriber): void {
    if (subscriber.closed) return
    this.remove(subscriber)
    try {
      subscriber.observer?.onOverflow?.({ droppedCount: 1, reason: 'subscriber_overflow' })
    } catch {
      // 观察回调异常不影响主流程
    }
  }
}
