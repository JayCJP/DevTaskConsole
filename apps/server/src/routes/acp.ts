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
  /**
   * 一次 ACP 交互结束后的回调（正常结束 / 上游报错 / 客户端 abort 都会调用，放在 finally 里）。
   * 用于失效会话相关缓存：sessionId 能拿到时精确清，拿不到时由回调按 method 退化处理。
   * @param input storyId、JSON-RPC method 与解析出的 sessionId（可能为空）
   * @returns 无返回值
   */
  onAcpExchange?: (input: { storyId: string; method: string; sessionId?: string }) => void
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
 * 顺带从 SSE 的 JSON-RPC 消息里提取本次交互涉及的 sessionId（session/new 的 result、session/update 的
 * params、或请求 params 中的 sessionId），写入 `sessionIdOut` 供调用方在流结束后清理缓存。
 * @param upstream 上游响应
 * @param reply Fastify 响应
 * @param sessionIdOut 输出：解析到的 sessionId（可选）
 * @returns 无返回值
 */
async function pipeAcpUpstreamResponse(
  upstream: Response,
  reply: FastifyReply,
  sessionIdOut?: { value?: string },
): Promise<void> {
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
  // 观察流（不改变透传内容）：按行解析 SSE data 提取 sessionId，由 sessionIdOut 带回给调用方
  let buffer = ''
  const inspectChunk = (chunk: Uint8Array | string): void => {
    if (!sessionIdOut) return
    buffer += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) continue
      const text = line.slice('data:'.length).trim()
      if (!text || text === '[DONE]') continue
      try {
        const msg = JSON.parse(text) as Record<string, unknown>
        const found = extractSessionIdFromMessage(msg)
        if (found && !sessionIdOut.value) sessionIdOut.value = found
      } catch {
        // 心跳或非 JSON 注释块忽略
      }
    }
  }
  if (!sessionIdOut) {
    await pipeline(Readable.from(upstream.body), reply.raw)
    return
  }
  const observer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      inspectChunk(chunk)
      controller.enqueue(chunk)
    },
    flush() {
      if (buffer) inspectChunk('\n')
    },
  })
  await pipeline(Readable.from(upstream.body.pipeThrough(observer)), reply.raw)
}

/**
 * 从一条 JSON-RPC 消息中提取 sessionId：覆盖 session/new 的 result、session/update 的 params、以及 params.sessionId。
 * @param msg JSON-RPC 消息
 * @returns sessionId；无法提取时返回 undefined
 */
function extractSessionIdFromMessage(msg: Record<string, unknown>): string | undefined {
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined
  const params = asRecord(msg.params)
  if (params && typeof params.sessionId === 'string' && params.sessionId) return params.sessionId
  const result = asRecord(msg.result)
  if (result) {
    if (typeof result.sessionId === 'string' && result.sessionId) return result.sessionId
    const data = asRecord(result.data)
    if (data && typeof data.sessionId === 'string' && data.sessionId) return data.sessionId
  }
  return undefined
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
      // 先取请求 params 里的 sessionId（session/prompt、session/resume 等都有），
      // 再补 SSE 响应里解析出的（session/new 的 result）；两者都没有时回调按 method 退化处理
      const sessionIdOut: { value?: string } = {}
      const requestSessionId =
        typeof body.data.params?.sessionId === 'string' ? body.data.params.sessionId : undefined
      if (requestSessionId) sessionIdOut.value = requestSessionId
      try {
        await pipeAcpUpstreamResponse(upstream, reply, sessionIdOut)
      } finally {
        // 正常完成 / 上游报错 / 客户端 abort（pipeline 抛错）都执行：确保会话缓存不会长期陈旧
        deps.onAcpExchange?.({
          storyId: params.data.storyId,
          method: body.data.method,
          ...(sessionIdOut.value ? { sessionId: sessionIdOut.value } : {}),
        })
      }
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
