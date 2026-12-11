import { randomUUID } from 'node:crypto'
import {
  agentSessionUsageSchema,
  defaultAgentSessionTitle,
  type AgentCitedCard,
  type AgentMessage,
  type AgentMessageRole,
  type AgentMessageStatus,
  type AgentSession,
  type AgentSessionDetail,
  type AgentSessionStatus,
  type AgentSessionUsage,
  type AgentToolCall,
} from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase, withTransaction } from './database.js'

/** 会话不存在时抛出的领域错误 */
export class AgentSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Agent session not found: ${sessionId}`)
    this.name = 'AgentSessionNotFoundError'
  }
}

/** `agent_sessions` 表的数据库行 */
interface AgentSessionRow {
  id: string
  title: string
  model: string
  sdk_session_id: string | null
  pinned_card_ids_json: string
  status: AgentSessionStatus
  usage_json: string | null
  created_at: string
  updated_at: string
}

/** `agent_messages` 表的数据库行 */
interface AgentMessageRow {
  id: string
  session_id: string
  role: AgentMessageRole
  content: string
  cited_cards_json: string
  tool_calls_json: string
  status: AgentMessageStatus
  created_at: string
}

/** 服务重启恢复扫描时追加给未完成消息与挂起审批的可追溯原因 */
const RESTART_INTERRUPTED_REASON = '因服务重启已中断'

/** 重启恢复扫描的结果摘要 */
export interface AgentSessionRecoveryResult {
  /** 被标记为 aborted 的会话 ID 列表 */
  recoveredSessionIds: string[]
  /** 被标记为 aborted 的未完成消息 ID 列表 */
  recoveredMessageIds: string[]
}

/** 创建小熊 Agent 会话的写入输入 */
export interface CreateAgentSessionInput {
  id?: string
  title?: string
  model: string
  sdkSessionId?: string
  pinnedCardIds?: string[]
  status?: AgentSessionStatus
}

/** 更新小熊 Agent 会话的可选字段 */
export interface UpdateAgentSessionPatch {
  title?: string
  model?: string
  sdkSessionId?: string | null
  pinnedCardIds?: string[]
  status?: AgentSessionStatus
  usage?: AgentSessionUsage | null
}

/** 更新小熊 Agent 消息的可选字段 */
export interface UpdateAgentMessagePatch {
  content?: string
  citedCards?: AgentCitedCard[]
  toolCalls?: AgentToolCall[]
  status?: AgentMessageStatus
}

/** 追加小熊 Agent 消息的写入输入 */
export interface AppendAgentMessageInput {
  id?: string
  role: AgentMessageRole
  content: string
  citedCards?: AgentCitedCard[]
  toolCalls?: AgentToolCall[]
  status?: AgentMessageStatus
  createdAt?: string
}

/**
 * 安全反序列化 JSON 数组列；损坏内容回退为空数组，避免单条脏数据拖垮整个查询。
 * @param raw 数据库 JSON 文本
 * @returns 解析出的数组
 */
function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

/**
 * 安全反序列化并校验会话用量 JSON 列；格式异常或未写入时返回 undefined。
 * @param raw 数据库 JSON 文本
 * @returns 校验通过的用量快照或 undefined
 */
function parseSessionUsage(raw: string | null): AgentSessionUsage | undefined {
  if (!raw) return undefined
  try {
    const parsed = agentSessionUsageSchema.safeParse(JSON.parse(raw) as unknown)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/**
 * 把 `agent_sessions` 数据库行映射为领域对象。
 * @param row 数据库行
 * @returns 小熊 Agent 会话对象
 */
function rowToSession(row: AgentSessionRow): AgentSession {
  const usage = parseSessionUsage(row.usage_json)
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    ...(row.sdk_session_id === null ? {} : { sdkSessionId: row.sdk_session_id }),
    pinnedCardIds: parseJsonArray<string>(row.pinned_card_ids_json),
    status: row.status,
    ...(usage ? { usage } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 为因服务重启被中断的未完成消息附加可追溯说明，同时完整保留已生成的正文。
 * @param content 原有消息文本
 * @returns 带重启中断说明的文本
 */
function appendRestartInterruptionNote(content: string): string {
  if (content.includes(RESTART_INTERRUPTED_REASON)) return content
  const trimmed = content.trimEnd()
  return trimmed ? `${trimmed}\n\n[${RESTART_INTERRUPTED_REASON}]` : RESTART_INTERRUPTED_REASON
}

/**
 * 将消息中仍处于运行中或待审批的工具调用与审批记录标记为 aborted。
 * @param toolCalls 原始工具调用数组
 * @param now 当前 ISO 时间
 * @returns 清理挂起状态后的工具调用数组
 */
function abortPendingToolCalls(toolCalls: AgentToolCall[], now: string): AgentToolCall[] {
  return toolCalls.map((toolCall) => {
    const isPendingCall = toolCall.status === 'running' || toolCall.status === 'awaiting_approval'
    const nextApproval =
      toolCall.approval && toolCall.approval.status === 'pending'
        ? {
            ...toolCall.approval,
            status: 'aborted' as const,
            decidedAt: now,
            reason: RESTART_INTERRUPTED_REASON,
          }
        : toolCall.approval

    if (!isPendingCall && nextApproval === toolCall.approval) return toolCall
    return {
      ...toolCall,
      ...(isPendingCall ? { status: 'aborted' as const, finishedAt: now } : {}),
      ...(nextApproval ? { approval: nextApproval } : {}),
    }
  })
}

/**
 * 把 `agent_messages` 数据库行映射为领域对象。
 * @param row 数据库行
 * @returns 小熊 Agent 消息对象
 */
function rowToMessage(row: AgentMessageRow): AgentMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    citedCards: parseJsonArray<AgentCitedCard>(row.cited_cards_json),
    toolCalls: parseJsonArray<AgentToolCall>(row.tool_calls_json),
    status: row.status,
    createdAt: row.created_at,
  }
}

/**
 * 小熊 Agent 会话与消息的 SQLite 持久化层。
 *
 * 依托共享 `devtask.db` 的 `agent_sessions` 与 `agent_messages` 两张表；
 * 所有写操作均走 `withTransaction`，通过注入 `dataDirectory` 支持测试隔离。
 */
export class AgentSessionStore {
  private readonly dataDirectory: string

  /** @param dataDirectory 数据目录，默认控制台数据目录；测试可注入临时目录 */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 按更新时间倒序列出全部会话。
   * @returns 会话列表
   */
  async listSessions(): Promise<AgentSession[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT id, title, model, sdk_session_id, pinned_card_ids_json, status, usage_json, created_at, updated_at
         FROM agent_sessions
         ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
      )
      .all() as unknown as AgentSessionRow[]
    return rows.map(rowToSession)
  }

  /**
   * 新建一个会话并落库。
   * @param input 会话初始字段
   * @returns 新建后的会话对象
   */
  async createSession(input: CreateAgentSessionInput): Promise<AgentSession> {
    const id = input.id?.trim() || randomUUID()
    const title = input.title?.trim() || defaultAgentSessionTitle
    const model = input.model.trim()
    const pinnedCardIds = input.pinnedCardIds ? [...new Set(input.pinnedCardIds)] : []
    const status: AgentSessionStatus = input.status ?? 'idle'
    const now = new Date().toISOString()

    withTransaction((database) => {
      database
        .prepare(
          `INSERT INTO agent_sessions (
             id, title, model, sdk_session_id, pinned_card_ids_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          model,
          input.sdkSessionId ?? null,
          JSON.stringify(pinnedCardIds),
          status,
          now,
          now,
        )
    }, this.dataDirectory)

    return {
      id,
      title,
      model,
      ...(input.sdkSessionId ? { sdkSessionId: input.sdkSessionId } : {}),
      pinnedCardIds,
      status,
      createdAt: now,
      updatedAt: now,
    }
  }

  /**
   * 按 ID 查询单个会话元信息。
   * @param sessionId 会话 ID
   * @returns 会话对象；不存在时返回 undefined
   */
  async getSession(sessionId: string): Promise<AgentSession | undefined> {
    const row = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT id, title, model, sdk_session_id, pinned_card_ids_json, status, usage_json, created_at, updated_at
         FROM agent_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as unknown as AgentSessionRow | undefined
    return row ? rowToSession(row) : undefined
  }

  /**
   * 按 ID 查询会话详情及按时间升序排列的完整消息历史。
   * @param sessionId 会话 ID
   * @returns 会话详情；不存在时返回 undefined
   */
  async getSessionDetail(sessionId: string): Promise<AgentSessionDetail | undefined> {
    const session = await this.getSession(sessionId)
    if (!session) return undefined

    const messageRows = getDatabase(this.dataDirectory)
      .prepare(
        `SELECT id, session_id, role, content, cited_cards_json, tool_calls_json, status, created_at
         FROM agent_messages
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId) as unknown as AgentMessageRow[]

    return {
      ...session,
      messages: messageRows.map(rowToMessage),
    }
  }

  /**
   * 向指定会话追加一条消息，并同步刷新会话 `updated_at`。
   * @param sessionId 会话 ID
   * @param input 消息内容、固化卡片快照与工具调用记录
   * @returns 落库后的消息对象
   * @throws AgentSessionNotFoundError 会话不存在
   */
  async appendMessage(sessionId: string, input: AppendAgentMessageInput): Promise<AgentMessage> {
    const id = input.id?.trim() || randomUUID()
    const citedCards = input.citedCards ?? []
    const toolCalls = input.toolCalls ?? []
    const status: AgentMessageStatus = input.status ?? 'done'
    const createdAt = input.createdAt ?? new Date().toISOString()
    const now = new Date().toISOString()

    withTransaction((database) => {
      const exists = database
        .prepare('SELECT 1 FROM agent_sessions WHERE id = ?')
        .get(sessionId) as { 1: number } | undefined
      if (!exists) throw new AgentSessionNotFoundError(sessionId)

      database
        .prepare(
          `INSERT INTO agent_messages (
             id, session_id, role, content, cited_cards_json, tool_calls_json, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sessionId,
          input.role,
          input.content,
          JSON.stringify(citedCards),
          JSON.stringify(toolCalls),
          status,
          createdAt,
        )

      database.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
    }, this.dataDirectory)

    return {
      id,
      sessionId,
      role: input.role,
      content: input.content,
      citedCards,
      toolCalls,
      status,
      createdAt,
    }
  }

  /**
   * 更新指定会话的元信息（重命名、切换模型、更新钉住卡片或状态等）。
   * @param sessionId 会话 ID
   * @param patch 待更新字段
   * @returns 更新后的会话；不存在时返回 undefined
   */
  async updateSession(
    sessionId: string,
    patch: UpdateAgentSessionPatch,
  ): Promise<AgentSession | undefined> {
    const now = new Date().toISOString()
    return withTransaction((database) => {
      const existing = database
        .prepare(
          `SELECT id, title, model, sdk_session_id, pinned_card_ids_json, status, usage_json, created_at, updated_at
           FROM agent_sessions
           WHERE id = ?`,
        )
        .get(sessionId) as unknown as AgentSessionRow | undefined
      if (!existing) return undefined

      const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title
      const nextModel = patch.model !== undefined ? patch.model.trim() : existing.model
      const nextSdkSessionId =
        patch.sdkSessionId === undefined ? existing.sdk_session_id : patch.sdkSessionId
      const nextPinnedCardIdsJson =
        patch.pinnedCardIds !== undefined
          ? JSON.stringify([...new Set(patch.pinnedCardIds)])
          : existing.pinned_card_ids_json
      const nextStatus = patch.status ?? existing.status
      const nextUsageJson =
        patch.usage === undefined
          ? existing.usage_json
          : patch.usage === null
            ? null
            : JSON.stringify(patch.usage)

      database
        .prepare(
          `UPDATE agent_sessions
           SET title = ?, model = ?, sdk_session_id = ?, pinned_card_ids_json = ?, status = ?, usage_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextModel,
          nextSdkSessionId,
          nextPinnedCardIdsJson,
          nextStatus,
          nextUsageJson,
          now,
          sessionId,
        )

      return rowToSession({
        id: existing.id,
        title: nextTitle,
        model: nextModel,
        sdk_session_id: nextSdkSessionId,
        pinned_card_ids_json: nextPinnedCardIdsJson,
        status: nextStatus,
        usage_json: nextUsageJson,
        created_at: existing.created_at,
        updated_at: now,
      })
    }, this.dataDirectory)
  }

  /**
   * 更新指定消息的内容、工具调用或状态，并刷新所属会话 `updated_at`。
   * @param messageId 消息 ID
   * @param patch 待更新字段
   * @returns 更新后的消息；不存在时返回 undefined
   */
  async updateMessage(
    messageId: string,
    patch: UpdateAgentMessagePatch,
  ): Promise<AgentMessage | undefined> {
    const now = new Date().toISOString()
    return withTransaction((database) => {
      const existing = database
        .prepare(
          `SELECT id, session_id, role, content, cited_cards_json, tool_calls_json, status, created_at
           FROM agent_messages
           WHERE id = ?`,
        )
        .get(messageId) as unknown as AgentMessageRow | undefined
      if (!existing) return undefined

      const nextContent = patch.content ?? existing.content
      const nextCitedCardsJson =
        patch.citedCards !== undefined
          ? JSON.stringify(patch.citedCards)
          : existing.cited_cards_json
      const nextToolCallsJson =
        patch.toolCalls !== undefined ? JSON.stringify(patch.toolCalls) : existing.tool_calls_json
      const nextStatus = patch.status ?? existing.status

      database
        .prepare(
          `UPDATE agent_messages
           SET content = ?, cited_cards_json = ?, tool_calls_json = ?, status = ?
           WHERE id = ?`,
        )
        .run(nextContent, nextCitedCardsJson, nextToolCallsJson, nextStatus, messageId)

      database
        .prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?')
        .run(now, existing.session_id)

      return rowToMessage({
        ...existing,
        content: nextContent,
        cited_cards_json: nextCitedCardsJson,
        tool_calls_json: nextToolCallsJson,
        status: nextStatus,
      })
    }, this.dataDirectory)
  }

  /**
   * 删除指定会话及其全部从属消息。
   * 因全局连接关闭了物理外键（ADR-0004），此处在同一事务内显式级联删除消息与会话。
   * @param sessionId 会话 ID
   * @returns 会话存在并已删除返回 true；不存在返回 false
   */
  async deleteSession(sessionId: string): Promise<boolean> {
    return withTransaction((database) => {
      const existing = database
        .prepare('SELECT 1 FROM agent_sessions WHERE id = ?')
        .get(sessionId) as { 1: number } | undefined
      if (!existing) return false

      database.prepare('DELETE FROM agent_messages WHERE session_id = ?').run(sessionId)
      database.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sessionId)
      return true
    }, this.dataDirectory)
  }

  /**
   * 清空指定会话的对话上下文：删除其全部历史消息并重置 `sdk_session_id` 与 `usage_json`，
   * 保留会话 ID、标题、模型与已钉住卡片配置，使下一轮对话从全新上下文开始。
   * @param sessionId 会话 ID
   * @returns 更新后的会话摘要；不存在时返回 undefined
   */
  async clearSessionContext(sessionId: string): Promise<AgentSession | undefined> {
    const now = new Date().toISOString()
    return withTransaction((database) => {
      const existing = database
        .prepare(
          `SELECT id, title, model, sdk_session_id, pinned_card_ids_json, status, usage_json, created_at, updated_at
           FROM agent_sessions
           WHERE id = ?`,
        )
        .get(sessionId) as unknown as AgentSessionRow | undefined
      if (!existing) return undefined

      database.prepare('DELETE FROM agent_messages WHERE session_id = ?').run(sessionId)
      database
        .prepare(
          `UPDATE agent_sessions
           SET sdk_session_id = NULL, usage_json = NULL, status = 'idle', updated_at = ?
           WHERE id = ?`,
        )
        .run(now, sessionId)

      return rowToSession({
        id: existing.id,
        title: existing.title,
        model: existing.model,
        sdk_session_id: null,
        pinned_card_ids_json: existing.pinned_card_ids_json,
        status: 'idle',
        usage_json: null,
        created_at: existing.created_at,
        updated_at: now,
      })
    }, this.dataDirectory)
  }

  /**
   * 服务端启动恢复扫描：将上次重启遗留为 `streaming` 或 `awaiting_approval` 的会话、
   * 未完成消息以及其中的运行中/挂起审批工具调用统一标记为 `aborted`，释放幽灵锁并保留追溯记录。
   * 幂等：没有残留记录时不做任何写入。
   * @returns 本次恢复的会话 ID 与消息 ID 列表
   */
  recoverInterruptedSessions(): AgentSessionRecoveryResult {
    const now = new Date().toISOString()
    return withTransaction((database) => {
      const pendingSessions = database
        .prepare(`SELECT id FROM agent_sessions WHERE status IN ('streaming', 'awaiting_approval')`)
        .all() as unknown as Array<{ id: string }>

      const pendingMessages = database
        .prepare(
          `SELECT id, session_id, role, content, cited_cards_json, tool_calls_json, status, created_at
           FROM agent_messages
           WHERE status IN ('streaming', 'awaiting_approval')`,
        )
        .all() as unknown as AgentMessageRow[]

      if (pendingSessions.length === 0 && pendingMessages.length === 0) {
        return { recoveredSessionIds: [], recoveredMessageIds: [] }
      }

      const updateSessionStmt = database.prepare(
        `UPDATE agent_sessions SET status = 'aborted', updated_at = ? WHERE id = ?`,
      )
      for (const session of pendingSessions) {
        updateSessionStmt.run(now, session.id)
      }

      const updateMessageStmt = database.prepare(
        `UPDATE agent_messages SET content = ?, tool_calls_json = ?, status = 'aborted' WHERE id = ?`,
      )
      for (const message of pendingMessages) {
        const nextContent = appendRestartInterruptionNote(message.content)
        const nextToolCalls = abortPendingToolCalls(
          parseJsonArray<AgentToolCall>(message.tool_calls_json),
          now,
        )
        updateMessageStmt.run(nextContent, JSON.stringify(nextToolCalls), message.id)
      }

      return {
        recoveredSessionIds: pendingSessions.map((item) => item.id),
        recoveredMessageIds: pendingMessages.map((item) => item.id),
      }
    }, this.dataDirectory)
  }
}
