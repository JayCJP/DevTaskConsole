import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { acpConnectResponseSchema, acpJsonRpcRequestSchema } from '@devtask/shared'
import { CodeBuddyApi, CodeBuddyApiError, unwrapCodeBuddyData } from '../services/codebuddy-api.js'
import type { StoryService } from '../services/story-service-supervisor.js'
import { codeBuddyError, StoryWorkspaceUnavailableError } from './errors.js'
import { acpConnectionIdSchema, storyParamsSchema } from './schemas.js'
import { invalidParameters } from './support.js'

/** ACP 路由依赖 */
export interface AcpRouteDeps {
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回 */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
  /** 会话列表缓存失效回调：ACP 会话写操作后按 Story 失效，保证列表状态及时更新 */
  invalidateSessionsCache?: (storyId: string) => void
}

function readConnectionId(request: FastifyRequest): string | undefined {
  const header = request.headers['acp-connection-id']
  if (typeof header !== 'string') return undefined
  const parsed = acpConnectionIdSchema.safeParse(header)
  return parsed.success ? parsed.data : undefined
}

function acpUpstreamError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (reply.raw.destroyed) return undefined
  if (error instanceof StoryWorkspaceUnavailableError) {
    return codeBuddyError(request, reply, error)
  }
  if (error instanceof CodeBuddyApiError && [400, 404, 409, 503].includes(error.status)) {
    return reply.code(error.status).send({
      error: { code: 'CODEBUDDY_ACP_ERROR', message: error.message },
    })
  }
  return codeBuddyError(request, reply, error)
}

/**
 * 代理上游 SSE 响应流到浏览器客户端；若上游返回非 SSE（如通知类请求返回 JSON/204），则直接透传。
 */
async function pipeAcpUpstreamResponse(upstream: Response, reply: FastifyReply): Promise<void> {
  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    if (upstream.status === 204) {
      reply.code(204).send()
      return
    }
    const text = await upstream.text()
    if (!text) {
      reply.code(upstream.status).send()
      return
    }
    if (contentType.includes('application/json')) {
      try {
        reply.code(upstream.status).send(JSON.parse(text) as unknown)
        return
      } catch {
        // 无法解析 JSON 则原样发送文本
      }
    }
    reply
      .code(upstream.status)
      .type(contentType || 'text/plain')
      .send(text)
    return
  }

  if (!upstream.body) {
    throw new CodeBuddyApiError(502, 'CodeBuddy ACP returned an empty event stream.')
  }
  reply.hijack()
  reply.raw.writeHead(200, {
    'content-type': contentType || 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  reply.raw.flushHeaders()
  await pipeline(Readable.from(upstream.body), reply.raw)
}

/**
 * 注册 Story 专属的 CodeBuddy ACP（Agent Client Protocol）代理路由。
 * 支持建立连接、SSE 通知订阅、JSON-RPC 请求转发（含流式输出）与断开连接。
 */
export function registerAcpRoutes(app: FastifyInstance, deps: AcpRouteDeps): void {
  app.post('/api/v1/stories/:storyId/acp/connect', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(service.port, '/api/v1/acp/connect', 'POST')
      const parsed = acpConnectResponseSchema.safeParse(unwrapCodeBuddyData(result))
      if (!parsed.success) {
        throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid ACP connect response.')
      }
      return parsed.data
    } catch (error) {
      return acpUpstreamError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const connectionId = readConnectionId(request)
    if (!params.success || !connectionId) return invalidParameters(reply)

    const controller = new AbortController()
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort()
    })
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const upstream = await deps.api.openStream(service.port, '/api/v1/acp', controller.signal, {
        method: 'GET',
        headers: { 'acp-connection-id': connectionId },
      })
      await pipeAcpUpstreamResponse(upstream, reply)
    } catch (error) {
      if (reply.sent) return
      return acpUpstreamError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const connectionId = readConnectionId(request)
    const body = acpJsonRpcRequestSchema.safeParse(request.body)
    if (!params.success || !connectionId || !body.success) return invalidParameters(reply)

    const controller = new AbortController()
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort()
    })
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const upstream = await deps.api.openStream(service.port, '/api/v1/acp', controller.signal, {
        method: 'POST',
        body: body.data,
        headers: {
          'acp-connection-id': connectionId,
          accept: 'text/event-stream, application/json',
        },
      })
      await pipeAcpUpstreamResponse(upstream, reply)
      deps.invalidateSessionsCache?.(params.data.storyId)
    } catch (error) {
      if (reply.sent) return
      return acpUpstreamError(request, reply, error)
    }
  })

  app.delete('/api/v1/stories/:storyId/acp', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const connectionId = readConnectionId(request)
    if (!params.success || !connectionId) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      await deps.api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
        headers: { 'acp-connection-id': connectionId },
      })
      return reply.code(204).send()
    } catch (error) {
      return acpUpstreamError(request, reply, error)
    }
  })
}
