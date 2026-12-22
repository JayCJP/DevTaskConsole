import { randomUUID } from 'node:crypto'
import type { AcpConnectionOwner } from './acp-connection-owner.js'
import type { CodeBuddyApi } from './codebuddy-api.js'
import type { StoryService } from './story-service-supervisor.js'

/** 页面级 SSE 事件类型；后续工单可在此扩展状态、审批与终态事件 */
export type ConsoleEventType = 'session.update' | 'turn.accepted' | 'turn.finished' | 'heartbeat'

/** 页面级事件负载：带需求、会话、轮次与全局单调事件序号 */
export interface ConsoleEvent {
  type: ConsoleEventType
  sequence: number
  storyId: string
  sessionId: string
  turnId: string
  update?: Record<string, unknown>
  status?: string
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

/** 一次已受理的轮次 */
interface ManagedTurn {
  turnId: string
  key: TurnKey
}

/**
 * 在 Node 侧登记轮次并持续消费上游 POST 流；浏览器订阅只接收事件，不参与上游生命周期。
 * 本工单只做有序广播与受理去重，双流去重、游标恢复、取消等留给后续工单。
 */
/** 页面级 SSE 首次快照保留的事件数（供晚订阅者了解已受理轮次与最新更新） */
const SNAPSHOT_LIMIT = 200

export class AcpTurnManager {
  private readonly listeners = new Set<(event: ConsoleEvent) => void>()
  private readonly turns = new Map<string, ManagedTurn>()
  private readonly recentEvents: ConsoleEvent[] = []
  private sequence = 0

  /** @param deps 轮次管理器依赖 */
  constructor(private readonly deps: TurnManagerDeps) {}

  /**
   * 订阅页面级事件。
   * @param listener 事件监听器
   * @returns 取消订阅函数
   */
  subscribe(listener: (event: ConsoleEvent) => void): () => void {
    // 先同步快照再登记监听：两次写入在同一事件循环 tick，浏览器不会漏掉边界后的增量。
    for (const event of this.recentEvents) listener(event)
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * 受理一次发送，立即返回轮次标识。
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
    const turn: ManagedTurn = {
      turnId,
      key: { storyId, sessionId, sendId, content },
    }
    this.turns.set(dedupeKey, turn)
    this.emit('turn.accepted', storyId, sessionId, turnId, { status: 'accepted' })

    // 上游消费在后台进行：浏览器断开与订阅数量均不影响本轮次。
    void this.consume(turn, prompt).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'unknown upstream error'
      this.emit('turn.finished', storyId, sessionId, turnId, {
        status: 'error',
        message,
      })
    })
    return { turnId, status: 'accepted', duplicate: false }
  }

  /**
   * 消费上游 POST 响应流，逐条转换并广播 ACP session/update。
   * @param turn 已登记轮次
   * @param prompt 消息内容
   */
  private async consume(turn: ManagedTurn, prompt: unknown[]): Promise<void> {
    const { storyId, sessionId } = turn.key
    const { turnId } = turn
    const controller = new AbortController()
    const releaseUse = this.deps.connectionOwner.beginUse(storyId)
    try {
      const connection = await this.deps.connectionOwner.ensure(storyId)
      const service = await this.deps.ensureStoryService(storyId)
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
      if (!upstream.body) return
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      for await (const chunk of upstream.body) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const frame = this.parseFrame(line)
          if (!frame) continue
          this.emit('session.update', storyId, sessionId, turnId, { update: frame })
        }
      }
      const tail = buffer + decoder.decode()
      const tailFrame = this.parseFrame(tail)
      if (tailFrame) this.emit('session.update', storyId, sessionId, turnId, { update: tailFrame })
      this.emit('turn.finished', storyId, sessionId, turnId, { status: 'completed' })
    } finally {
      releaseUse()
    }
  }

  /**
   * 解析一条 SSE data 帧，提取 session/update 的 update 体。
   * @param rawLine 原始行
   * @returns update 对象；非 session/update 返回 undefined
   */
  private parseFrame(rawLine: string): Record<string, unknown> | undefined {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return undefined
    try {
      const message = JSON.parse(line.slice(5).trim()) as Record<string, unknown>
      if (message.method !== 'session/update') return undefined
      const params =
        typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : undefined
      const update =
        params && typeof params.update === 'object' && params.update !== null
          ? (params.update as Record<string, unknown>)
          : undefined
      return update
    } catch {
      return undefined
    }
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
    const event: ConsoleEvent = {
      type,
      sequence: this.sequence,
      storyId,
      sessionId,
      turnId,
      ...payload,
    }
    this.recentEvents.push(event)
    if (this.recentEvents.length > SNAPSHOT_LIMIT) this.recentEvents.shift()
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个慢订阅者/异常订阅者不影响其他观察者与上游消费
      }
    }
  }
}
