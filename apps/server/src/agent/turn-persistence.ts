import type { AgentMessage, AgentSessionUsage, AgentSseEvent, AgentTextPart } from '@devtask/shared'
import type { ActiveTurnState, AgentSseEmitter } from './orchestrator.js'
import type { AgentSessionStore } from '../storage/agent-sessions-store.js'
import * as turnFinalizer from './turn-finalizer.js'
import * as turnParts from './turn-part-operations.js'

/** 终态收敛依赖：会话存储、事件发送器与轮次内助手消息占位 */
export interface TurnPersistenceDeps {
  /** 会话与消息 SQLite 存储（仅需要 updateMessage / updateSession / getSession） */
  sessions: Pick<AgentSessionStore, 'updateMessage' | 'updateSession' | 'getSession'>
  /** SSE 事件推送函数 */
  emit: AgentSseEmitter
  /** `prepareTurn` 阶段落盘的流式助手占位消息 */
  assistantMessage: AgentMessage
}

/** 轮次错误终态输入（`turn_error` 事件与落盘的错误码/文案） */
export interface TurnErrorInput {
  /** 机器可读错误码（缺省 `AGENT_EXECUTION_ERROR`） */
  code?: string
  /** 人类可读错误文案 */
  message: string
  /** SDK 上报的最新会话 ID（存在时落库） */
  sdkSessionId?: string
  /** 本轮错误终态应落库的用量（存在时优先于轮次最新用量；调用方负责清除 compacting 标记） */
  usage?: AgentSessionUsage
}

/** 轮次完成终态输入（`turn_done` 事件所需的本轮用户消息、SDK 会话与用量） */
export interface TurnDoneInput {
  /** 本轮用户消息（随 `turn_done` 回传给前端） */
  userMessage: AgentMessage
  /** SDK 上报的最新会话 ID（存在时落库） */
  sdkSessionId?: string
  /** 本轮结束时清除 `compacting` 标记后的用量快照（存在时落库） */
  usage?: AgentSessionUsage
}

/**
 * 统一 `turn_done` / `turn_error` / `turn_aborted` 事件发送入口：终态已置位后不再重复发送，
 * 否则先置位终态（此后任何 `part` / `part_delta` 都会被片段层丢弃）再广播终态事件。
 * @param activeTurn 当前轮次状态
 * @param emit 事件发送器
 * @param kind 目标终态类型
 * @param event 终态事件负载
 */
function emitTerminalEvent(
  activeTurn: ActiveTurnState,
  emit: AgentSseEmitter,
  kind: NonNullable<ActiveTurnState['terminalEvent']>,
  event: AgentSseEvent,
): void {
  if (activeTurn.terminalEvent) return
  activeTurn.terminalEvent = kind
  emit(event)
}

/**
 * 将当前内存片段同步落盘到 SQLite 助手消息（不改变消息 status）。
 * 供流式过程中的 tool 进度/结果等中间快照持久化使用。
 * @param sessions 会话存储（仅需要 updateMessage）
 * @param activeTurn 当前轮次状态
 * @returns 落盘后的消息；消息不存在时为 undefined
 */
export async function persistTurnParts(
  sessions: Pick<AgentSessionStore, 'updateMessage'>,
  activeTurn: ActiveTurnState,
): Promise<AgentMessage | undefined> {
  return sessions.updateMessage(activeTurn.assistantMessageId, {
    parts: activeTurn.parts,
  })
}

/**
 * 组装权威 assistantMessage 快照（DB 更新失败或缺失时兜底，parts 使用内存中的最新闭合结果）。
 * @param activeTurn 当前轮次状态
 * @param assistantMessage 占位助手消息
 * @param status 目标消息状态
 * @returns 基于内存片段组装的消息快照
 */
export function buildAssistantSnapshot(
  activeTurn: ActiveTurnState,
  assistantMessage: AgentMessage,
  status: AgentMessage['status'],
): AgentMessage {
  return {
    ...assistantMessage,
    parts: [...activeTurn.parts],
    status,
  }
}

/**
 * 终态 done：收敛未完成片段（streaming→done、running→done、pending→completed 等），
 * 为空片段兜底 `t:fallback:<n>` 文本片段，落盘 `status: done` 后返回权威 assistantMessage。
 * @param deps 持久化依赖
 * @param activeTurn 当前轮次状态
 * @returns 落盘后的助手消息；落盘缺失时回退到内存快照
 */
export async function finalizeTurnDone(
  deps: TurnPersistenceDeps,
  activeTurn: ActiveTurnState,
): Promise<AgentMessage> {
  const { sessions, assistantMessage, emit } = deps
  const now = new Date().toISOString()
  turnFinalizer.closeAllOpenReasonings(activeTurn, 'done', emit)
  turnFinalizer.finalizeToolParts(activeTurn, 'done', now, emit)
  turnFinalizer.finalizeTaskParts(activeTurn, 'completed')
  turnFinalizer.finalizeOpenUiParts(activeTurn, 'done')

  // 未收到任何片段的极端情况：给一个空文本片段，保证 assistantMessage.parts 仍合法
  if (activeTurn.parts.length === 0) {
    const fallback: AgentTextPart = {
      type: 'text',
      id: `t:fallback:${turnParts.nextAuxTextSeq()}`,
      text: '',
    }
    turnParts.upsertTurnPart(activeTurn, fallback, emit)
  }

  const persisted = await sessions.updateMessage(assistantMessage.id, {
    parts: activeTurn.parts,
    status: 'done',
  })
  return persisted ?? buildAssistantSnapshot(activeTurn, assistantMessage, 'done')
}

/**
 * 终态 done 的完整收敛：先闭合片段并落盘助手消息，再把会话置回 `idle`（写入 SDK 会话 ID 与用量），
 * 最后置位终态并发送 `turn_done`。会话更新缺失时按原语义不发终态事件。
 * @param deps 持久化依赖
 * @param activeTurn 当前轮次状态
 * @param input 本轮用户消息、SDK 会话 ID 与用量
 */
export async function completeTurnDone(
  deps: TurnPersistenceDeps,
  activeTurn: ActiveTurnState,
  input: TurnDoneInput,
): Promise<void> {
  const { sessions, emit } = deps
  const finalAssistantMessage = await finalizeTurnDone(deps, activeTurn)
  const finalSession =
    (await sessions.updateSession(activeTurn.sessionId, {
      status: 'idle',
      ...(input.sdkSessionId ? { sdkSessionId: input.sdkSessionId } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
    })) ?? (await sessions.getSession(activeTurn.sessionId))

  if (!finalSession) return
  emitTerminalEvent(activeTurn, emit, 'turn_done', {
    type: 'turn_done',
    sessionId: activeTurn.sessionId,
    userMessage: input.userMessage,
    assistantMessage: finalAssistantMessage,
    session: finalSession,
  })
}

/**
 * 终态 error：未完成片段统一收敛为 error/aborted 后落盘助手消息为 `aborted`、会话置回 `idle`，
 * 最后置位终态并发送 `turn_error`（助手消息落盘缺失时回退内存快照）。
 * @param deps 持久化依赖
 * @param activeTurn 当前轮次状态
 * @param error 错误码、文案与可选 SDK 会话 ID
 */
export async function finalizeTurnError(
  deps: TurnPersistenceDeps,
  activeTurn: ActiveTurnState,
  error: TurnErrorInput,
): Promise<void> {
  const { sessions, emit, assistantMessage } = deps
  turnFinalizer.finalizeTurnPartsError(activeTurn)
  const finalAssistantMessage = await sessions.updateMessage(assistantMessage.id, {
    parts: activeTurn.parts,
    status: 'aborted',
  })
  const persistedUsage = error.usage ?? activeTurn.latestUsage
  const finalSession = await sessions.updateSession(activeTurn.sessionId, {
    status: 'idle',
    ...(error.sdkSessionId ? { sdkSessionId: error.sdkSessionId } : {}),
    ...(persistedUsage ? { usage: persistedUsage } : {}),
  })
  const finalizedAssistant =
    finalAssistantMessage ?? buildAssistantSnapshot(activeTurn, assistantMessage, 'aborted')
  emitTerminalEvent(activeTurn, emit, 'turn_error', {
    type: 'turn_error',
    sessionId: activeTurn.sessionId,
    messageId: assistantMessage.id,
    code: error.code ?? 'AGENT_EXECUTION_ERROR',
    message: error.message,
    assistantMessage: finalizedAssistant,
    ...(finalSession ? { session: finalSession } : {}),
  })
}

/**
 * 将被主动中断的轮次统一落盘为 `aborted` 并推送 `turn_aborted` 事件（终态已置位时幂等跳过）。
 * 取消挂起审批由编排器在调用前完成，本函数只负责片段收敛、落盘与终态事件。
 * @param deps 持久化依赖
 * @param activeTurn 当前轮次状态
 */
export async function finalizeAbortedTurn(
  deps: TurnPersistenceDeps,
  activeTurn: ActiveTurnState,
): Promise<void> {
  if (activeTurn.terminalEvent) return
  const { sessions, emit } = deps
  const now = new Date().toISOString()
  const reason = activeTurn.abortReason ?? '用户已停止生成'

  // BUG-03：中途停止的回合，本轮所有 reasoning 均视为「被中断」——包括已先于停止通过
  // `content_block_stop`/`message_stop` 闭合为 `done` 的片段（否则前端仍显示「已深度思考 N 秒」）。
  turnFinalizer.abortTurnReasonings(activeTurn, now)
  turnFinalizer.finalizeToolParts(activeTurn, 'aborted', now)
  turnFinalizer.finalizeTaskParts(activeTurn, 'stopped')
  turnFinalizer.finalizeOpenUiParts(activeTurn, 'aborted')

  const updatedMsg = await sessions.updateMessage(activeTurn.assistantMessageId, {
    parts: activeTurn.parts,
    status: 'aborted',
  })
  const updatedSession = await sessions.updateSession(activeTurn.sessionId, {
    status: 'aborted',
    ...(activeTurn.latestUsage ? { usage: activeTurn.latestUsage } : {}),
  })

  const fallbackMsg: AgentMessage = {
    id: activeTurn.assistantMessageId,
    sessionId: activeTurn.sessionId,
    role: 'assistant',
    parts: activeTurn.parts,
    citedCards: [],
    status: 'aborted',
    createdAt: now,
  }

  emitTerminalEvent(activeTurn, emit, 'turn_aborted', {
    type: 'turn_aborted',
    sessionId: activeTurn.sessionId,
    messageId: activeTurn.assistantMessageId,
    reason,
    assistantMessage: updatedMsg ?? fallbackMsg,
    ...(updatedSession ? { session: updatedSession } : {}),
  })
}

/**
 * 追加文本到当前「主文本片段」（用于 compact 摘要、result 文本兜底等无 partId 场景）。
 * 复用消息内最后一个 text 片段；不存在时新建 `t:aux:<n>` 片段并创建后发 delta。
 * @param activeTurn 当前轮次状态
 * @param text 待追加文本
 * @param emit 事件发送器
 */
export function appendAuxTextPart(
  activeTurn: ActiveTurnState,
  text: string,
  emit: AgentSseEmitter,
): void {
  if (!text) return
  // 找到最后一个 text 片段
  let targetId: string | undefined
  for (let idx = activeTurn.parts.length - 1; idx >= 0; idx -= 1) {
    const part = activeTurn.parts[idx]
    if (part && part.type === 'text') {
      targetId = part.id
      break
    }
  }
  if (!targetId) {
    const seq = turnParts.nextAuxTextSeq()
    targetId = `t:aux:${seq}`
    turnParts.upsertTurnPart(activeTurn, { type: 'text', id: targetId, text: '' }, emit)
  }
  turnParts.emitTurnPartDelta(activeTurn, targetId, text, emit)
}
