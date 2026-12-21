import type {
  AgentImagePart,
  AgentMessagePart,
  AgentNoticePart,
  AgentReasoningPart,
  AgentTaskPart,
  AgentTaskPartStatus,
  AgentToolCall,
  AgentToolPart,
  AgentSseEvent,
} from '@devtask/shared'
import type { ActiveTurnState, AgentSseEmitter } from './orchestrator.js'

/** 后台任务片段合法状态集合（用于纠偏 SDK 上报的非法状态） */
export const TASK_PART_STATUSES: ReadonlySet<string> = new Set<AgentTaskPartStatus>([
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'stopped',
  'killed',
])

/** 后台任务片段终态集合 */
export const TASK_PART_TERMINAL_STATUSES: ReadonlySet<AgentTaskPartStatus> =
  new Set<AgentTaskPartStatus>(['completed', 'failed', 'stopped', 'killed'])

/** 上下文压缩提示片段的固定 id（同 id 复用，避免重复插入） */
export const COMPACTING_NOTICE_ID = 'notice:compacting'

/** 上下文压缩提示文案：进行中 */
export const COMPACTING_TEXT_RUNNING = '正在压缩上下文…'

/** 上下文压缩提示文案：完成 */
export const COMPACTING_TEXT_DONE = '已完成上下文压缩'

/** `system/task_*` 消息的宽松结构 */
export interface SystemTaskMessage {
  task_id?: string
  description?: string
  status?: unknown
  summary?: string
  patch?: Record<string, unknown>
  usage?: { tool_uses?: number; total_tokens?: number }
  workflow_progress?: unknown[]
  last_tool_name?: string
  [key: string]: unknown
}

/**
 * 规范化 SDK 上报的后台任务状态：非法值回退到指定的兜底状态。
 * @param raw SDK 原始状态
 * @param fallback 无法识别时使用的状态
 * @returns 合法任务片段状态
 */
export function normalizeTaskStatus(
  raw: unknown,
  fallback: AgentTaskPartStatus = 'failed',
): AgentTaskPartStatus {
  return typeof raw === 'string' && TASK_PART_STATUSES.has(raw)
    ? (raw as AgentTaskPartStatus)
    : fallback
}

/**
 * 解析流式 step 的消息 id：SDK 提供非空 id 时原样使用，否则按序号生成稳定 id。
 * @param raw SDK message.id
 * @param nextSeq 本地自增序号生成器
 * @returns step 消息 id
 */
export function resolveStepMessageId(raw: unknown, nextSeq: () => number): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : `step-${nextSeq()}`
}

/**
 * 全量 upsert 片段：按 `part.id` 命中则原位替换（保持原 index，不重排）；否则追加并分配新 index。
 * 仅当 `emit` 传入且轮次未进入终态时发出 `part` 事件。
 * @param activeTurn 当前轮次状态
 * @param part 待写入片段
 * @param emit 可选事件发送器；传入时发出 part 事件
 * @returns 片段在 parts 数组中的下标
 */
export function upsertTurnPart(
  activeTurn: ActiveTurnState,
  part: AgentMessagePart,
  emit?: AgentSseEmitter,
): number {
  const existingIndex = activeTurn.partIndexById.get(part.id)
  let index: number
  if (existingIndex !== undefined) {
    activeTurn.parts[existingIndex] = part
    index = existingIndex
  } else {
    index = activeTurn.nextPartIndex
    activeTurn.nextPartIndex += 1
    activeTurn.partIndexById.set(part.id, index)
    activeTurn.parts.push(part)
  }
  if (emit && !activeTurn.terminalEvent) {
    emit({
      type: 'part',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      index,
      part,
    })
  }
  return index
}

/**
 * 发送 `part_delta` 事件并同步更新内存 `part.text`；终态后不发送任何增量。
 * @param activeTurn 当前轮次状态
 * @param partId 目标片段 id
 * @param delta 新增文本
 * @param emit 事件发送器
 */
export function emitTurnPartDelta(
  activeTurn: ActiveTurnState,
  partId: string,
  delta: string,
  emit: AgentSseEmitter,
): void {
  if (!delta) return
  if (activeTurn.terminalEvent) return
  const index = activeTurn.partIndexById.get(partId)
  if (index !== undefined) {
    const part = activeTurn.parts[index]
    if (part && 'text' in part && typeof part.text === 'string') {
      activeTurn.parts[index] = { ...part, text: part.text + delta } as AgentMessagePart
    }
  }
  emit({
    type: 'part_delta',
    sessionId: activeTurn.sessionId,
    messageId: activeTurn.assistantMessageId,
    partId,
    delta,
  })
}

/**
 * 关闭一个 reasoning 片段：写 `status` / `finishedAt` / `durationMs` 并 upsert + emit。
 * @param activeTurn 当前轮次状态
 * @param partId 片段 id
 * @param status 终态：done / error / aborted
 * @param emit 事件发送器
 */
export function closeReasoningPart(
  activeTurn: ActiveTurnState,
  partId: string,
  status: AgentReasoningPart['status'],
  emit: AgentSseEmitter,
): void {
  const index = activeTurn.partIndexById.get(partId)
  if (index === undefined) return
  const existing = activeTurn.parts[index]
  if (!existing || existing.type !== 'reasoning') return
  if (existing.status !== 'streaming') {
    activeTurn.openReasonings.delete(partId)
    return
  }
  const openInfo = activeTurn.openReasonings.get(partId)
  const now = Date.now()
  const startedAtMs = openInfo?.startedAt ?? Date.parse(existing.startedAt)
  const durationMs = Number.isFinite(startedAtMs) ? Math.max(0, now - startedAtMs) : undefined
  const finishedAt = new Date(now).toISOString()
  const closed: AgentReasoningPart = {
    ...existing,
    status,
    finishedAt,
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
  activeTurn.openReasonings.delete(partId)
  upsertTurnPart(activeTurn, closed, emit)
}

/**
 * 更新上下文压缩提示片段（同 id 复用）。
 * @param activeTurn 当前轮次状态
 * @param running 是否正在压缩
 * @param emit 事件发送器
 * @param text 可选完成文案
 */
export function setCompactingNoticePart(
  activeTurn: ActiveTurnState,
  running: boolean,
  emit: AgentSseEmitter,
  text?: string,
): void {
  const existingIndex = activeTurn.partIndexById.get(COMPACTING_NOTICE_ID)
  if (!running && existingIndex === undefined) return
  const notice: AgentNoticePart = {
    type: 'notice',
    id: COMPACTING_NOTICE_ID,
    kind: 'compacting',
    text: running ? COMPACTING_TEXT_RUNNING : (text ?? COMPACTING_TEXT_DONE),
    status: running ? 'running' : 'done',
  }
  upsertTurnPart(activeTurn, notice, emit)
}

/**
 * 在 parts 中查找指定 taskId 的 task 片段。
 * @param activeTurn 当前轮次状态
 * @param taskId 任务 ID
 * @returns task 片段或 undefined
 */
export function findTaskPart(
  activeTurn: ActiveTurnState,
  taskId: string,
): AgentTaskPart | undefined {
  const index = activeTurn.partIndexById.get(`task:${taskId}`)
  if (index === undefined) return undefined
  const part = activeTurn.parts[index]
  return part && part.type === 'task' ? part : undefined
}

/**
 * 从 task_updated 的 patch 中提取可展示的 detail 文本。
 * @param patch SDK patch
 * @returns detail 文本或 undefined
 */
export function extractTaskDetailFromPatch(patch: { status?: unknown }): string | undefined {
  const detailParts: string[] = []
  const status = (patch as { status?: unknown }).status
  if (typeof status === 'string' && status) detailParts.push(`状态：${status}`)
  const error = (patch as { error?: unknown }).error
  if (typeof error === 'string' && error) detailParts.push(`错误：${error}`)
  return detailParts.length > 0 ? detailParts.join(' | ') : undefined
}

/**
 * 处理 `system/task_started`：创建 running 的 task 片段。
 * @param activeTurn 当前轮次状态
 * @param msg 任务消息
 * @param emit 事件发送器
 */
export function applyTaskStarted(
  activeTurn: ActiveTurnState,
  msg: SystemTaskMessage,
  emit: AgentSseEmitter,
): void {
  const taskId =
    typeof msg.task_id === 'string' && msg.task_id
      ? msg.task_id
      : `task-${activeTurn.nextPartIndex + 1}`
  const part: AgentTaskPart = {
    type: 'task',
    id: `task:${taskId}`,
    taskId,
    title: typeof msg.description === 'string' && msg.description ? msg.description : taskId,
    status: 'running',
  }
  upsertTurnPart(activeTurn, part, emit)
}

/**
 * 处理 `system/task_progress`：更新 task 片段的运行详情，保持 running。
 * @param activeTurn 当前轮次状态
 * @param msg 任务消息
 * @param emit 事件发送器
 */
export function applyTaskProgress(
  activeTurn: ActiveTurnState,
  msg: SystemTaskMessage,
  emit: AgentSseEmitter,
): void {
  const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
  if (!taskId) return
  const existing = findTaskPart(activeTurn, taskId)
  const detailParts: string[] = []
  const lastTool = typeof msg.last_tool_name === 'string' ? msg.last_tool_name : undefined
  if (lastTool) detailParts.push(`最近工具：${lastTool}`)
  const usage = msg.usage as { tool_uses?: number; total_tokens?: number } | undefined
  if (usage && typeof usage.tool_uses === 'number')
    detailParts.push(`工具调用 ${usage.tool_uses} 次`)
  if (usage && typeof usage.total_tokens === 'number')
    detailParts.push(`已用 ${usage.total_tokens} tokens`)
  const workflowProgress = msg.workflow_progress
  if (Array.isArray(workflowProgress) && workflowProgress.length > 0) {
    detailParts.push(`工作流阶段 ${workflowProgress.length} 项`)
  }
  const detail = detailParts.join(' | ')
  if (existing) {
    if (existing.status !== 'running' && TASK_PART_TERMINAL_STATUSES.has(existing.status)) {
      // 已终态不再回退
      return
    }
    const updated: AgentTaskPart = {
      ...existing,
      status: 'running',
      ...(detail ? { detail } : {}),
    }
    upsertTurnPart(activeTurn, updated, emit)
  } else {
    const title = typeof msg.description === 'string' && msg.description ? msg.description : taskId
    upsertTurnPart(
      activeTurn,
      {
        type: 'task',
        id: `task:${taskId}`,
        taskId,
        title,
        status: 'running',
        ...(detail ? { detail } : {}),
      },
      emit,
    )
  }
}

/**
 * 处理 `system/task_updated`：更新 task 状态（非法 patch.status 兜底 failed）。
 * @param activeTurn 当前轮次状态
 * @param msg 任务消息
 * @param emit 事件发送器
 */
export function applyTaskUpdated(
  activeTurn: ActiveTurnState,
  msg: SystemTaskMessage,
  emit: AgentSseEmitter,
): void {
  const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
  if (!taskId) return
  const patch = (msg.patch ?? {}) as { status?: unknown }
  const rawStatus = msg.status ?? patch.status
  const status = normalizeTaskStatus(rawStatus, 'failed')
  const existing = findTaskPart(activeTurn, taskId)
  const detail = extractTaskDetailFromPatch(patch)
  const updated: AgentTaskPart = existing
    ? { ...existing, status, ...(detail ? { detail } : {}) }
    : {
        type: 'task',
        id: `task:${taskId}`,
        taskId,
        title: taskId,
        status,
        ...(detail ? { detail } : {}),
      }
  upsertTurnPart(activeTurn, updated, emit)
}

/**
 * 处理 `system/task_notification`：更新 task 终态并记录 summary。
 * @param activeTurn 当前轮次状态
 * @param msg 任务消息
 * @param emit 事件发送器
 */
export function applyTaskNotification(
  activeTurn: ActiveTurnState,
  msg: SystemTaskMessage,
  emit: AgentSseEmitter,
): void {
  const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
  if (!taskId) return
  const status = normalizeTaskStatus(msg.status, 'completed')
  const summary = typeof msg.summary === 'string' ? msg.summary : undefined
  const existing = findTaskPart(activeTurn, taskId)
  const updated: AgentTaskPart = existing
    ? { ...existing, status, ...(summary ? { detail: summary } : {}) }
    : {
        type: 'task',
        id: `task:${taskId}`,
        taskId,
        title: taskId,
        status,
        ...(summary ? { detail: summary } : {}),
      }
  upsertTurnPart(activeTurn, updated, emit)
}

/**
 * 追加图片片段（base64 / url）并 emit `part`。
 * @param activeTurn 当前轮次状态
 * @param partId 片段 id
 * @param mediaType 图片 MIME 类型
 * @param source 图片来源
 * @param emit 事件发送器
 */
export function appendImageTurnPart(
  activeTurn: ActiveTurnState,
  partId: string,
  mediaType: AgentImagePart['mediaType'],
  source: AgentImagePart['source'],
  emit: AgentSseEmitter,
): void {
  const imagePart: AgentImagePart = { type: 'image', id: partId, mediaType, source }
  upsertTurnPart(activeTurn, imagePart, emit)
}

/**
 * 新增或原位更新 tool 片段（id = toolCall.id）并 emit `part`。
 * @param activeTurn 当前轮次状态
 * @param toolCall 工具调用快照
 * @param emit 事件发送器
 */
export function upsertToolCallPart(
  activeTurn: ActiveTurnState,
  toolCall: AgentToolCall,
  emit: AgentSseEmitter,
): void {
  const part: AgentToolPart = {
    type: 'tool',
    id: toolCall.id,
    toolCall: { ...toolCall },
  }
  upsertTurnPart(activeTurn, part, emit)
}

/** 辅助文本片段（`t:aux:<n>` / `t:fallback:<n>`）的自增序号状态 */
let auxTextSequence = 0

/**
 * 分配下一个辅助文本片段序号：供 `t:aux:<n>` 与空文本兜底 `t:fallback:<n>` 使用，
 * 保证同一进程内生成的片段 id 稳定唯一。
 * @returns 自增序号（从 1 开始）
 */
export function nextAuxTextSeq(): number {
  auxTextSequence += 1
  return auxTextSequence
}

export type { AgentSseEvent }
