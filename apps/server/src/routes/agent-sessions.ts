import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  agentApprovalDecisionRequestSchema,
  agentMessageSendRequestSchema,
  agentSessionCompactRequestSchema,
  agentSessionCreateRequestSchema,
  agentSessionUpdateRequestSchema,
  defaultAgentModel,
  type AgentSseEvent,
} from '@devtask/shared'
import {
  AgentApiKeyMissingError,
  AgentApprovalConflictError,
  AgentApprovalInvalidAnswersError,
  AgentApprovalNotFoundError,
  AgentCompactEmptyError,
  AgentMessageNotEditableError,
  AgentMessageNotFoundError,
  AgentSessionBusyError,
  type AgentOrchestrator,
  type PreparedAgentTurn,
} from '../agent/orchestrator.js'
import { resolveAgentConfig } from '../settings/agent-config.js'
import type { AppSettingsStore } from '../settings/app-settings-store.js'
import {
  AgentSessionNotFoundError,
  type AgentSessionStore,
} from '../storage/agent-sessions-store.js'
import { invalidParameters } from './support.js'

/**
 * 判断字符串是否含 ASCII 控制字符或空白字符。
 * @param value 待校验字符串
 * @returns 合法标识返回 true
 */
function isValidSessionId(value: string): boolean {
  if (!value || /\s/.test(value)) return false
  return !Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0
    return code < 0x20 || code === 0x7f
  })
}

/** 路径参数 sessionId 校验：非空且不含空白或控制字符 */
const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(120).refine(isValidSessionId, 'Invalid sessionId.'),
})

/** 路径参数 sessionId + messageId 校验（编辑重发等按消息定位的路由） */
const sessionMessageParamsSchema = z.object({
  sessionId: z.string().min(1).max(120).refine(isValidSessionId, 'Invalid sessionId.'),
  messageId: z.string().min(1).max(120).refine(isValidSessionId, 'Invalid messageId.'),
})

/** 路径参数 approvalId 校验：非空且不含空白或控制字符 */
const approvalParamsSchema = z.object({
  approvalId: z.string().min(1).max(120).refine(isValidSessionId, 'Invalid approvalId.'),
})

/**
 * 统一的会话不存在 404 响应。
 * @param reply Fastify 响应对象
 * @returns 已发送的 404 响应
 */
function sessionNotFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({
    error: { code: 'AGENT_SESSION_NOT_FOUND', message: '小熊 Agent 会话不存在。' },
  })
}

function handleTurnPrepareError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AgentSessionNotFoundError) return sessionNotFound(reply)
  if (error instanceof AgentApiKeyMissingError) {
    return reply.code(503).send({
      error: { code: 'AGENT_API_KEY_MISSING', message: error.message },
    })
  }
  if (error instanceof AgentSessionBusyError) {
    return reply.code(409).send({
      error: { code: 'AGENT_SESSION_BUSY', message: error.message },
    })
  }
  if (error instanceof AgentCompactEmptyError) {
    return reply.code(400).send({
      error: { code: 'AGENT_COMPACT_EMPTY', message: error.message },
    })
  }
  if (error instanceof AgentMessageNotFoundError) {
    return reply.code(404).send({
      error: { code: 'AGENT_MESSAGE_NOT_FOUND', message: error.message },
    })
  }
  if (error instanceof AgentMessageNotEditableError) {
    return reply.code(400).send({
      error: { code: 'AGENT_MESSAGE_NOT_EDITABLE', message: error.message },
    })
  }
  throw error
}

async function streamPreparedTurnSse(
  reply: FastifyReply,
  sessionId: string,
  orchestrator: AgentOrchestrator,
  prepared: PreparedAgentTurn,
): Promise<void> {
  reply.hijack()
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  reply.raw.flushHeaders()

  let clientClosed = false
  const onClientClose = (): void => {
    clientClosed = true
    orchestrator.detachStream(sessionId)
  }
  reply.raw.once('close', onClientClose)

  try {
    await orchestrator.runTurn(prepared, (event) => {
      if (clientClosed) return
      if (!writeSseEvent(reply, event)) {
        clientClosed = true
        orchestrator.detachStream(sessionId)
      }
    })
  } finally {
    reply.raw.off('close', onClientClose)
    if (!clientClosed && !reply.raw.writableEnded && !reply.raw.destroyed) {
      reply.raw.end()
    }
  }
}

/** 小熊 Agent 会话与对话流路由依赖 */
export interface AgentSessionRouteDeps {
  /** 会话与消息 SQLite 存储 */
  sessions: AgentSessionStore
  /** 全局配置表，用于读取默认模型 agentModel */
  appSettings: AppSettingsStore
  /** 小熊 Agent 对话流、审批与中断编排器 */
  orchestrator: AgentOrchestrator
}

/**
 * 将单条 SSE 事件按标准 `event` + `data` 帧写入已劫持的响应流。
 * @param reply Fastify 响应对象
 * @param event 强类型 SSE 事件
 * @returns 写入成功返回 true；流已结束或写入异常返回 false
 */
function writeSseEvent(reply: FastifyReply, event: AgentSseEvent): boolean {
  if (reply.raw.writableEnded || reply.raw.destroyed) return false
  try {
    reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    return true
  } catch {
    return false
  }
}

/**
 * 注册小熊 Agent 会话管理、SSE 对话流、审批与中断接口。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerAgentSessionRoutes(
  app: FastifyInstance,
  deps: AgentSessionRouteDeps,
): void {
  app.get('/api/v1/agent/sessions', async () => {
    const sessions = await deps.sessions.listSessions()
    return { sessions }
  })

  app.post('/api/v1/agent/sessions', async (request, reply) => {
    const rawBody = request.body === undefined ? {} : request.body
    const parsed = agentSessionCreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) return invalidParameters(reply)

    const model =
      parsed.data.model ?? (await resolveAgentConfig(deps.appSettings)).model ?? defaultAgentModel
    const session = await deps.sessions.createSession({
      ...(parsed.data.title ? { title: parsed.data.title } : {}),
      model,
      ...(parsed.data.pinnedCardIds ? { pinnedCardIds: parsed.data.pinnedCardIds } : {}),
    })
    return reply.code(201).send(session)
  })

  app.get('/api/v1/agent/sessions/:sessionId', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    const detail = await deps.sessions.getSessionDetail(params.data.sessionId)
    if (!detail) return sessionNotFound(reply)
    return detail
  })

  app.patch('/api/v1/agent/sessions/:sessionId', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    const body = agentSessionUpdateRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)

    const updated = await deps.sessions.updateSession(params.data.sessionId, {
      ...(body.data.title !== undefined ? { title: body.data.title } : {}),
      ...(body.data.model !== undefined ? { model: body.data.model } : {}),
      ...(body.data.pinnedCardIds !== undefined ? { pinnedCardIds: body.data.pinnedCardIds } : {}),
    })
    if (!updated) return sessionNotFound(reply)

    if (body.data.model !== undefined) {
      await deps.orchestrator.setActiveModel(params.data.sessionId, updated.model)
    }
    return updated
  })

  app.delete('/api/v1/agent/sessions/:sessionId', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    try {
      await deps.orchestrator.abortSession(params.data.sessionId, '会话已删除')
    } catch (error) {
      if (error instanceof AgentSessionNotFoundError) return sessionNotFound(reply)
      throw error
    }

    const deleted = await deps.sessions.deleteSession(params.data.sessionId)
    if (!deleted) return sessionNotFound(reply)
    return { deleted: true, sessionId: params.data.sessionId }
  })

  app.post('/api/v1/agent/sessions/:sessionId/messages', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    const body = agentMessageSendRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)

    let prepared: PreparedAgentTurn
    try {
      prepared = await deps.orchestrator.prepareTurn(params.data.sessionId, body.data)
    } catch (error) {
      return handleTurnPrepareError(reply, error)
    }

    await streamPreparedTurnSse(reply, params.data.sessionId, deps.orchestrator, prepared)
  })

  app.post('/api/v1/agent/sessions/:sessionId/messages/:messageId/edit', async (request, reply) => {
    const params = sessionMessageParamsSchema.safeParse(request.params)
    const body = agentMessageSendRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)

    let prepared: PreparedAgentTurn
    try {
      prepared = await deps.orchestrator.prepareEditedTurn(
        params.data.sessionId,
        params.data.messageId,
        body.data,
      )
    } catch (error) {
      return handleTurnPrepareError(reply, error)
    }

    await streamPreparedTurnSse(reply, params.data.sessionId, deps.orchestrator, prepared)
  })

  app.post('/api/v1/agent/sessions/:sessionId/clear', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    try {
      const session = await deps.orchestrator.clearSession(params.data.sessionId)
      return { cleared: true, session }
    } catch (error) {
      return handleTurnPrepareError(reply, error)
    }
  })

  app.post('/api/v1/agent/sessions/:sessionId/compact', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    const body = agentSessionCompactRequestSchema.safeParse(request.body ?? {})
    if (!params.success || !body.success) return invalidParameters(reply)

    let prepared: PreparedAgentTurn
    try {
      prepared = await deps.orchestrator.prepareCompactTurn(
        params.data.sessionId,
        body.data.instructions,
      )
    } catch (error) {
      return handleTurnPrepareError(reply, error)
    }

    await streamPreparedTurnSse(reply, params.data.sessionId, deps.orchestrator, prepared)
  })

  app.post('/api/v1/agent/approvals/:approvalId', async (request, reply) => {
    const params = approvalParamsSchema.safeParse(request.params)
    const body = agentApprovalDecisionRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)

    try {
      return await deps.orchestrator.submitApproval(
        params.data.approvalId,
        body.data.decision,
        body.data.reason,
        body.data.answers,
      )
    } catch (error) {
      if (error instanceof AgentApprovalInvalidAnswersError) {
        return reply.code(400).send({
          error: { code: 'AGENT_APPROVAL_ANSWERS_REQUIRED', message: error.message },
        })
      }
      if (error instanceof AgentApprovalNotFoundError) {
        return reply.code(404).send({
          error: { code: 'AGENT_APPROVAL_NOT_FOUND', message: error.message },
        })
      }
      if (error instanceof AgentApprovalConflictError) {
        return reply.code(409).send({
          error: { code: 'AGENT_APPROVAL_ALREADY_RESOLVED', message: error.message },
        })
      }
      throw error
    }
  })

  app.post('/api/v1/agent/sessions/:sessionId/abort', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    try {
      return await deps.orchestrator.abortSession(params.data.sessionId)
    } catch (error) {
      if (error instanceof AgentSessionNotFoundError) return sessionNotFound(reply)
      throw error
    }
  })
}
