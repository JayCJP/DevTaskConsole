import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  agentSessionCreateRequestSchema,
  agentSessionUpdateRequestSchema,
  defaultAgentModel,
} from '@devtask/shared'
import type { AppSettingsStore } from '../settings/app-settings-store.js'
import type { AgentSessionStore } from '../storage/agent-sessions-store.js'
import { invalidParameters } from './support.js'

/**
 * 判断字符串是否含 ASCII 控制字符或空白字符。
 * @param value 待校验字符串
 * @returns 合法会话 ID 返回 true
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

/** 小熊 Agent 会话管理路由依赖 */
export interface AgentSessionRouteDeps {
  /** 会话与消息 SQLite 存储 */
  sessions: AgentSessionStore
  /** 全局配置表，用于读取默认模型 agentModel */
  appSettings: AppSettingsStore
}

/**
 * 解析新建会话的默认模型：优先读取 `app_settings.agentModel`，为空时回退内置默认模型。
 * @param appSettings 全局配置表存储
 * @returns 生效的默认模型名称
 */
async function resolveDefaultAgentModel(appSettings: AppSettingsStore): Promise<string> {
  const configured = (await appSettings.get('agentModel'))?.trim()
  return configured || defaultAgentModel
}

/**
 * 注册小熊 Agent 会话管理接口。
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

    const model = parsed.data.model ?? (await resolveDefaultAgentModel(deps.appSettings))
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
    return updated
  })

  app.delete('/api/v1/agent/sessions/:sessionId', async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)

    const deleted = await deps.sessions.deleteSession(params.data.sessionId)
    if (!deleted) return sessionNotFound(reply)
    return { deleted: true, sessionId: params.data.sessionId }
  })
}
