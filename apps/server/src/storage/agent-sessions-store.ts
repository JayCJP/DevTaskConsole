import { randomUUID } from 'node:crypto'
import {
  agentMessagePartSchema,
  agentSessionUsageSchema,
  collectMessageToolCalls,
  defaultAgentSessionTitle,
  type AgentCitedCard,
  type AgentImagePart,
  type AgentMessage,
  type AgentMessagePart,
  type AgentMessageRole,
  type AgentMessageStatus,
  type AgentNoticePart,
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

/** `agent_messages` 表的数据库行（parts_json 单一内容载体） */
interface AgentMessageRow {
  id: string
  session_id: string
  role: AgentMessageRole
  parts_json: string
  cited_cards_json: string
  status: AgentMessageStatus
  created_at: string
}

/** 服务重启恢复扫描时追加给未完成消息与挂起审批的可追溯原因 */
const RESTART_INTERRUPTED_REASON = '因服务重启已中断'

/** `persistParts` 单条消息 parts JSON 的体积上限（字节，按 UTF-8） */
export const MAX_PARTS_JSON_BYTES = 512 * 1024

/** `persistParts` 截断过长的 reasoning 文本时，单个 reasoning 允许保留的最大字符数 */
const MAX_REASONING_TEXT_CHARS = 8_000

/** `persistParts` 截断 reasoning 时保留的首部与尾部字符数（中间插入省略标记） */
const REASONING_HEAD_CHARS = 4_000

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

/** 更新小熊 Agent 消息的可选字段（parts 为唯一有序内容载体） */
export interface UpdateAgentMessagePatch {
  parts?: AgentMessagePart[]
  citedCards?: AgentCitedCard[]
  status?: AgentMessageStatus
}

/** 追加小熊 Agent 消息的写入输入 */
export interface AppendAgentMessageInput {
  id?: string
  role: AgentMessageRole
  parts: AgentMessagePart[]
  citedCards?: AgentCitedCard[]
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
 * 反序列化并校验 `parts_json` 列：逐项走 `agentMessagePartSchema` 过滤非法片段。
 * @param raw 数据库 JSON 文本
 * @returns 合法的片段数组
 */
function parsePartsJson(raw: string): AgentMessagePart[] {
  const rawArray = parseJsonArray<unknown>(raw)
  const parts: AgentMessagePart[] = []
  for (const item of rawArray) {
    const parsed = agentMessagePartSchema.safeParse(item)
    if (parsed.success) parts.push(parsed.data)
  }
  return parts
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
 * 为因服务重启被中断的未完成消息追加可追溯说明（消息级 notice 片段），同时完整保留已生成内容。
 * 若已存在重启中断说明则原样返回（幂等）。
 * @param parts 原有序片段
 * @returns 带重启中断提示的片段数组
 */
function appendRestartInterruptionNote(parts: readonly AgentMessagePart[]): AgentMessagePart[] {
  const alreadyNoted = parts.some(
    (part) => part.type === 'notice' && part.text.includes(RESTART_INTERRUPTED_REASON),
  )
  if (alreadyNoted) return [...parts]
  const notice: AgentNoticePart = {
    type: 'notice',
    id: `notice:restart-interrupted`,
    kind: 'info',
    text: `[${RESTART_INTERRUPTED_REASON}]`,
  }
  return [...parts, notice]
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
 * 恢复扫描时把消息中未完成的 tool / task / reasoning / openui 片段统一收敛为终态，
 * 同时为挂起审批的工具调用回写 aborted 状态与审批记录。
 * @param parts 原始有序片段
 * @param now 当前 ISO 时间
 * @param pendingToolIds 需要按「运行中/待审批」收敛的 toolCall id 集合（来自 `collectMessageToolCalls`）
 * @returns 清理后的片段数组
 */
function abortPendingParts(
  parts: readonly AgentMessagePart[],
  now: string,
  pendingToolIds: ReadonlySet<string>,
): AgentMessagePart[] {
  return parts.map((part) => {
    if (part.type === 'tool') {
      if (!pendingToolIds.has(part.toolCall.id) && part.toolCall.approval?.status !== 'pending') {
        return part
      }
      const [nextTool] = abortPendingToolCalls([part.toolCall], now)
      if (!nextTool) return part
      return { ...part, toolCall: nextTool }
    }
    if (part.type === 'reasoning' && part.status === 'streaming') {
      return { ...part, status: 'aborted' as const, finishedAt: part.finishedAt ?? now }
    }
    if (part.type === 'task') {
      if (part.status === 'pending' || part.status === 'running' || part.status === 'paused') {
        return { ...part, status: 'stopped' as const }
      }
      return part
    }
    if (part.type === 'openui' && part.status === 'streaming') {
      return { ...part, status: 'aborted' as const }
    }
    return part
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
    parts: parsePartsJson(row.parts_json),
    citedCards: parseJsonArray<AgentCitedCard>(row.cited_cards_json),
    status: row.status,
    createdAt: row.created_at,
  }
}

/**
 * 估算字符串按 UTF-8 编码后的字节数。
 * @param value 文本
 * @returns 字节数
 */
function byteLengthOf(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * 构造超长 reasoning 的截断文本：保留首尾并插入省略标记。
 * @param text 原始思考文本
 * @returns 截断后的文本
 */
function truncateReasoningText(text: string): string {
  if (text.length <= MAX_REASONING_TEXT_CHARS) return text
  const head = text.slice(0, REASONING_HEAD_CHARS)
  const tail = text.slice(-(MAX_REASONING_TEXT_CHARS - REASONING_HEAD_CHARS))
  const omitted = text.length - head.length - tail.length
  return `${head}\n…(已截断 ${omitted} 字符)…\n${tail}`
}

/**
 * 将超大的 base64 图片片段替换为低强调的 notice 提示片段，保证消息仍可回放且不撑爆存储。
 * @param part 原始 image 片段
 * @param seq 序号（用于生成稳定的 notice id）
 * @returns 替换后的 notice 片段
 */
function replaceOmittedImagePart(part: AgentImagePart, seq: number): AgentNoticePart {
  return {
    type: 'notice',
    id: `notice:image-omitted:${seq}`,
    kind: 'info',
    text: `图片过大已省略（${part.mediaType}）`,
  }
}

/**
 * `persistParts` 体积保护：
 * 1. 优先截断过长的 reasoning.text（保留首尾 + 省略标记）；
 * 2. 仍超限时依次丢弃超大 base64 图片片段并替换为 notice（`notice:image-omitted:<seq>`）；
 * 3. 仍超限时继续丢弃低优先级 notice 片段。
 * `tool` / `openui` / `task` 等结构化数据优先保留，不被丢弃。
 * @param parts 原始片段数组
 * @returns 受体积保护后的片段数组（保证 JSON 体积尽量不超过上限）
 */
export function protectPartsForPersistence(parts: readonly AgentMessagePart[]): AgentMessagePart[] {
  const serializedSize = (value: readonly AgentMessagePart[]): number =>
    byteLengthOf(JSON.stringify(value))

  let working: AgentMessagePart[] = parts.map((part) => {
    if (part.type === 'reasoning' && part.text.length > MAX_REASONING_TEXT_CHARS) {
      return { ...part, text: truncateReasoningText(part.text) }
    }
    return part
  })
  if (serializedSize(working) <= MAX_PARTS_JSON_BYTES) return working

  // 丢弃超大 base64 图片：逐个判定，若该片段本身字节数超过上限的 1/8 即视为“超大”
  let omittedSeq = 0
  const replacedImages = new Set<number>()
  working = working.map((part, idx) => {
    if (part.type === 'image' && part.source.type === 'base64') {
      const imageSize = byteLengthOf(JSON.stringify(part))
      if (imageSize > MAX_PARTS_JSON_BYTES / 8) {
        omittedSeq += 1
        replacedImages.add(idx)
        return replaceOmittedImagePart(part, omittedSeq)
      }
    }
    return part
  })
  // 兜底：即使单个片段未超阈值，整体仍超限时继续丢弃 base64 图片（从最大者优先）
  while (serializedSize(working) > MAX_PARTS_JSON_BYTES) {
    let largestIdx = -1
    let largestSize = -1
    for (let idx = 0; idx < working.length; idx += 1) {
      const part = working[idx]
      if (!part || part.type !== 'image' || part.source.type !== 'base64') continue
      if (replacedImages.has(idx)) continue
      const size = byteLengthOf(JSON.stringify(part))
      if (size > largestSize) {
        largestSize = size
        largestIdx = idx
      }
    }
    if (largestIdx === -1) break
    omittedSeq += 1
    replacedImages.add(largestIdx)
    working[largestIdx] = replaceOmittedImagePart(working[largestIdx] as AgentImagePart, omittedSeq)
  }
  if (serializedSize(working) <= MAX_PARTS_JSON_BYTES) return working

  // 仍超限：丢弃低优先级的 notice 片段（保留 tool / openui / task / reasoning / text / image）
  working = working.filter((part) => part.type !== 'notice')
  return working
}

/**
 * 小熊 Agent 会话与消息的 SQLite 持久化层。
 *
 * 依托共享 `devtask.db` 的 `agent_sessions` 与 `agent_messages` 两张表；
 * `agent_messages` 以 `parts_json` 作为消息内容的唯一有序载体。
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
   * 新建一个会话并落库。若传入标题包含 Unicode 替换字符（非法 UTF-8 解码产物），
   * 说明请求体编码已损坏，回退为默认标题以避免乱码标题写入数据库。
   * @param input 会话初始字段
   * @returns 新建后的会话对象
   */
  async createSession(input: CreateAgentSessionInput): Promise<AgentSession> {
    const id = input.id?.trim() || randomUUID()
    const requestedTitle = input.title?.trim()
    const title =
      requestedTitle && !requestedTitle.includes('\uFFFD')
        ? requestedTitle
        : defaultAgentSessionTitle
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
        `SELECT id, session_id, role, parts_json, cited_cards_json, status, created_at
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
   * 写入前执行 `persistParts` 体积保护。
   * @param sessionId 会话 ID
   * @param input 消息片段、固化卡片快照与状态
   * @returns 落库后的消息对象
   * @throws AgentSessionNotFoundError 会话不存在
   */
  async appendMessage(sessionId: string, input: AppendAgentMessageInput): Promise<AgentMessage> {
    const id = input.id?.trim() || randomUUID()
    const citedCards = input.citedCards ?? []
    const parts = protectPartsForPersistence(input.parts ?? [])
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
             id, session_id, role, parts_json, cited_cards_json, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sessionId,
          input.role,
          JSON.stringify(parts),
          JSON.stringify(citedCards),
          status,
          createdAt,
        )

      database.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
    }, this.dataDirectory)

    return {
      id,
      sessionId,
      role: input.role,
      parts,
      citedCards,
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

      const nextTitle =
        patch.title !== undefined && !patch.title.includes('\uFFFD')
          ? patch.title.trim()
          : existing.title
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
   * 更新指定消息的片段、卡片或状态，并刷新所属会话 `updated_at`。
   * 写入 `parts` 时执行 `persistParts` 体积保护。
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
          `SELECT id, session_id, role, parts_json, cited_cards_json, status, created_at
           FROM agent_messages
           WHERE id = ?`,
        )
        .get(messageId) as unknown as AgentMessageRow | undefined
      if (!existing) return undefined

      const nextPartsJson =
        patch.parts !== undefined
          ? JSON.stringify(protectPartsForPersistence(patch.parts))
          : existing.parts_json
      const nextCitedCardsJson =
        patch.citedCards !== undefined
          ? JSON.stringify(patch.citedCards)
          : existing.cited_cards_json
      const nextStatus = patch.status ?? existing.status

      database
        .prepare(
          `UPDATE agent_messages
           SET parts_json = ?, cited_cards_json = ?, status = ?
           WHERE id = ?`,
        )
        .run(nextPartsJson, nextCitedCardsJson, nextStatus, messageId)

      database
        .prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?')
        .run(now, existing.session_id)

      return rowToMessage({
        ...existing,
        parts_json: nextPartsJson,
        cited_cards_json: nextCitedCardsJson,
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
   * 从指定消息起截断会话历史：删除该消息及其之后的所有消息，并重置会话的
   * `sdk_session_id`、`usage_json` 与状态，供「编辑用户消息后重新发送」使用。
   *
   * 排序口径与 `getSessionDetail` 一致（`created_at ASC, rowid ASC`），确保截断点
   * 与页面展示顺序一致。消息不存在或不属于该会话时不修改任何数据。
   *
   * @param sessionId 会话 ID
   * @param messageId 作为截断起点的消息 ID（包含该消息本身）
   * @returns 截断成功返回 true；目标消息不存在或不属于该会话返回 false
   */
  async truncateMessagesFrom(sessionId: string, messageId: string): Promise<boolean> {
    const now = new Date().toISOString()
    return withTransaction((database) => {
      const target = database
        .prepare(
          `SELECT rowid AS target_rowid, created_at
           FROM agent_messages
           WHERE id = ? AND session_id = ?`,
        )
        .get(messageId, sessionId) as { target_rowid: number; created_at: string } | undefined
      if (!target) return false

      database
        .prepare(
          `DELETE FROM agent_messages
           WHERE session_id = ?
             AND (created_at > ? OR (created_at = ? AND rowid >= ?))`,
        )
        .run(sessionId, target.created_at, target.created_at, target.target_rowid)

      database
        .prepare(
          `UPDATE agent_sessions
           SET sdk_session_id = NULL, usage_json = NULL, status = 'idle', updated_at = ?
           WHERE id = ?`,
        )
        .run(now, sessionId)
      return true
    }, this.dataDirectory)
  }

  /**
   * 服务端启动恢复扫描：将上次重启遗留为 `streaming` 或 `awaiting_approval` 的会话、
   * 未完成消息以及其中的运行中/挂起审批工具调用统一标记为 `aborted`，释放幽灵锁并保留追溯记录。
   * 恢复扫描基于 `collectMessageToolCalls` 识别运行中工具调用并写回 `parts_json`。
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
          `SELECT id, session_id, role, parts_json, cited_cards_json, status, created_at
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
        `UPDATE agent_messages SET parts_json = ?, status = 'aborted' WHERE id = ?`,
      )
      for (const message of pendingMessages) {
        const msg = rowToMessage(message)
        // 基于 collectMessageToolCalls 判定运行中/待审批工具，并统一收敛 tool/reasoning/task/openui 片段
        const hasPendingTools = collectMessageToolCalls(msg).some(
          (toolCall) => toolCall.status === 'running' || toolCall.status === 'awaiting_approval',
        )
        const pendingToolIds = new Set(
          hasPendingTools
            ? collectMessageToolCalls(msg)
                .filter((tc) => tc.status === 'running' || tc.status === 'awaiting_approval')
                .map((tc) => tc.id)
            : [],
        )
        let parts = abortPendingParts(msg.parts, now, pendingToolIds)
        parts = appendRestartInterruptionNote(parts)
        updateMessageStmt.run(JSON.stringify(protectPartsForPersistence(parts)), message.id)
      }

      return {
        recoveredSessionIds: pendingSessions.map((item) => item.id),
        recoveredMessageIds: pendingMessages.map((item) => item.id),
      }
    }, this.dataDirectory)
  }
}
