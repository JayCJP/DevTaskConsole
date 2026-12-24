import { randomUUID } from 'node:crypto'
import { consoleSessionKey, consoleStoryKeyPrefix } from '@devtask/shared'
import type { InstanceBusyOwner } from './acp-turn-types.js'

/** 尝试获取实例忙锁的结果 */
export type BusyLockAcquireResult =
  | {
      acquired: true
      leaseId: string
      release: () => void
      setSessionId: (sessionId: string) => void
    }
  | { acquired: false; owner: InstanceBusyOwner }

/**
 * 维护单实例 ACP 连接的串行队列、统一忙锁（主会话轮次与定时巡检互斥）、
 * 主会话控制操作计数以及定时巡检会话引用计数。
 */
export class AcpBusyLockRegistry {
  /** 每实例唯一串行调度队列尾（`storyId` → Promise） */
  private readonly serialQueues = new Map<string, Promise<void>>()
  /** 每实例统一忙锁（主会话轮次或定时巡检互斥共用） */
  private readonly busyOwners = new Map<string, { owner: InstanceBusyOwner; leaseId: string }>()
  /** 正在执行的主会话控制/设置操作计数（保护激活/改设置在途期间不被定时巡检抢占） */
  private readonly controlActiveCounts = new Map<string, number>()
  /** 正在执行定时巡检预热或派发的会话引用计数（`storyId \0 sessionId` → count） */
  private readonly cronActiveSessions = new Map<string, number>()

  /**
   * 按 `storyId` 串行化所有 ACP 连接操作，避免同实例单连接上并发交错。
   */
  runSerialized<T>(storyId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.serialQueues.get(storyId) ?? Promise.resolve()
    let releaseQueue!: () => void
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    this.serialQueues.set(storyId, current)
    return previous.then(async () => {
      try {
        return await operation()
      } finally {
        if (this.serialQueues.get(storyId) === current) {
          this.serialQueues.delete(storyId)
        }
        releaseQueue()
      }
    })
  }

  /**
   * 读取某实例当前持有忙锁的归属方（不发起上游请求）。
   */
  getBusyOwner(storyId: string): InstanceBusyOwner | undefined {
    return this.busyOwners.get(storyId)?.owner
  }

  /**
   * 判断某实例此刻是否处于忙锁占用态。
   */
  isInstanceBusy(storyId: string): boolean {
    return this.busyOwners.has(storyId)
  }

  /**
   * 判断某实例此刻是否处于主会话控制/设置操作在途态。
   */
  isControlBusy(storyId: string): boolean {
    return (this.controlActiveCounts.get(storyId) ?? 0) > 0
  }

  /**
   * 登记主会话控制/设置操作进入/退出在途态（支持嵌套计数）。
   */
  beginControl(storyId: string): () => void {
    this.controlActiveCounts.set(storyId, (this.controlActiveCounts.get(storyId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.controlActiveCounts.get(storyId) ?? 0
      if (current <= 1) this.controlActiveCounts.delete(storyId)
      else this.controlActiveCounts.set(storyId, current - 1)
    }
  }

  /**
   * 尝试获取某实例的统一忙锁；携带同一 `leaseId` 时允许复合流程可重入复用。
   */
  tryAcquireBusyOwner(
    input:
      | { kind: 'turn'; storyId: string; sessionId: string; turnId: string }
      | {
          kind: 'cron'
          storyId: string
          sessionId: string
          taskId?: string
          operation?: 'create' | 'prime' | 'dispatch' | 'rebuild'
        },
    options: { leaseId?: string } = {},
  ): BusyLockAcquireResult {
    const existing = this.busyOwners.get(input.storyId)
    if (existing) {
      if (options.leaseId && existing.leaseId === options.leaseId) {
        return {
          acquired: true,
          leaseId: existing.leaseId,
          release: () => undefined,
          setSessionId: (sessionId: string) => {
            const current = this.busyOwners.get(input.storyId)
            if (current?.leaseId === existing.leaseId) {
              current.owner = { ...current.owner, sessionId }
            }
          },
        }
      }
      return { acquired: false, owner: existing.owner }
    }
    const leaseId = randomUUID()
    const owner: InstanceBusyOwner = { ...input, startedAt: Date.now() }
    this.busyOwners.set(input.storyId, { owner, leaseId })
    let released = false
    return {
      acquired: true,
      leaseId,
      release: () => {
        if (released) return
        released = true
        if (this.busyOwners.get(input.storyId)?.leaseId === leaseId) {
          this.busyOwners.delete(input.storyId)
        }
      },
      setSessionId: (sessionId: string) => {
        const current = this.busyOwners.get(input.storyId)
        if (current?.leaseId === leaseId) {
          current.owner = { ...current.owner, sessionId }
        }
      },
    }
  }

  /**
   * 登记某会话正在执行定时巡检的预热或派发（支持引用计数），返回幂等释放函数。
   */
  beginCronSession(storyId: string, sessionId: string): () => void {
    const key = consoleSessionKey(storyId, sessionId)
    this.cronActiveSessions.set(key, (this.cronActiveSessions.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.cronActiveSessions.get(key) ?? 0
      if (current <= 1) this.cronActiveSessions.delete(key)
      else this.cronActiveSessions.set(key, current - 1)
    }
  }

  /**
   * 判断指定会话此刻是否有定时巡检正在执行预热或派发。
   */
  isCronSessionBusy(storyId: string, sessionId: string): boolean {
    return (this.cronActiveSessions.get(consoleSessionKey(storyId, sessionId)) ?? 0) > 0
  }

  /**
   * 清除指定实例的忙锁、控制计数与定时巡检占用记录（实例停止时调用）。
   */
  clearStory(storyId: string): void {
    this.busyOwners.delete(storyId)
    this.controlActiveCounts.delete(storyId)
    const prefix = consoleStoryKeyPrefix(storyId)
    for (const key of [...this.cronActiveSessions.keys()]) {
      if (key.startsWith(prefix)) this.cronActiveSessions.delete(key)
    }
  }

  /**
   * 清除所有实例的忙锁与占用记录（服务关闭时调用）。
   */
  clearAll(): void {
    this.busyOwners.clear()
    this.controlActiveCounts.clear()
    this.cronActiveSessions.clear()
  }
}
