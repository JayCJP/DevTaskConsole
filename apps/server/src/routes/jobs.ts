import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import {
  jobCreateRequestSchema,
  jobDetailSchema,
  jobPinRequestSchema,
  jobPrefsSchema,
  jobReplyRequestSchema,
  jobRenameRequestSchema,
  jobSchema,
  resumableSessionSchema,
} from '@devtask/shared'
import {
  CodeBuddyApi,
  CodeBuddyApiError,
  extractJob,
  extractJobList,
  extractJobPrefs,
  extractResumableSessions,
} from '../services/codebuddy-api.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { codeBuddyError } from './errors.js'
import { jobParamsSchema, jobIdSchema, storyParamsSchema } from './schemas.js'
import { invalidParameters } from './support.js'

/** Job 路由依赖 */
export interface JobRouteDeps {
  /** 服务登记表；列表接口用它查询服务状态而不触发启动 */
  supervisor: StoryServiceSupervisor
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回；工作区未关联时抛 StoryWorkspaceUnavailableError */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
  /** 实例页内存缓存失效回调：写操作成功后调用，保证列表状态及时更新 */
  invalidateInstancesCache?: () => void
}

/** 纯透传类路由允许的 HTTP 方法 */
type RelayMethod = 'GET' | 'POST' | 'DELETE' | 'PATCH'

/**
 * 注册 Story 实例（Job）相关的全部路由。
 * 全部转发到该 Story 对应的 CodeBuddy 服务；服务未运行时按需拉起（列表接口除外）。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerJobRoutes(app: FastifyInstance, deps: JobRouteDeps): void {
  app.get('/api/v1/stories/:storyId/jobs', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.supervisor.inspect(params.data.storyId)
      if (!service) return []
      if (service.status !== 'running') {
        return reply.code(503).send({
          error: {
            code: 'STORY_SERVICE_UNAVAILABLE',
            message: service.error ?? 'Start or recover the Story service before listing jobs.',
          },
        })
      }
      const query = new URLSearchParams({ all: '1', cwd: service.cwd })
      const result = await deps.api.request(service.port, `/api/v1/jobs?${query}`, 'GET')
      const list = extractJobList(result)
      // 上游的 status 是可选字段：只在部分状态下输出。缺省时按 state 推导，
      // 否则整批实例会被判为「响应非法」，页面看不到任何实例。
      const normalized = (list ?? []).map((item) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
        const record = item as Record<string, unknown>
        return {
          ...record,
          status: deriveJobStatus(record),
        }
      })
      const parsed = jobSchema.array().safeParse(normalized)
      if (!parsed.success)
        throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid jobs response.')
      return parsed.data.map((job) => ({ ...job, storyId: params.data.storyId }))
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/jobs', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = jobCreateRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(service.port, '/api/v1/jobs', 'POST', {
        ...body.data,
        cwd: service.cwd,
      })
      deps.invalidateInstancesCache?.()
      return reply.code(201).send(result)
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  // 实例详情：比列表多出当前活动、等待原因与建议回复，用于多实例并排管理时看清每一个在做什么
  app.get('/api/v1/stories/:storyId/jobs/:jobId', async (request, reply) => {
    const params = jobParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const result = await deps.api.request(
        service.port,
        `/api/v1/jobs/${encodeURIComponent(params.data.jobId)}`,
        'GET',
      )
      const job = extractJob(result)
      const parsed = jobDetailSchema.safeParse({
        ...job,
        // 详情响应通常不带列表里的 status 字段，结合 state/tempo/detail 推导 busy/idle 语义
        status: deriveJobStatus(job),
        storyId: params.data.storyId,
      })
      if (!parsed.success)
        throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid job detail response.')
      return parsed.data
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  // 列表偏好（置顶/分组）由 CodeBuddy 自己持久化，本站不另存一份
  app.get('/api/v1/stories/:storyId/jobs/prefs', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const result = await deps.api.request(service.port, '/api/v1/jobs/prefs', 'GET')
      return jobPrefsSchema.parse(extractJobPrefs(result))
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  app.put('/api/v1/stories/:storyId/jobs/prefs', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = z.object({ id: jobIdSchema, ...jobPinRequestSchema.shape }).safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(service.port, '/api/v1/jobs/prefs', 'PUT', [
        { op: 'pin', id: body.data.id, pinned: body.data.pinned },
      ])
      return jobPrefsSchema.parse(extractJobPrefs(result))
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/jobs/:jobId/transcript', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'GET',
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}/transcript`,
    })
  })

  app.get('/api/v1/stories/:storyId/jobs/:jobId/stream', async (request, reply) => {
    const params = jobParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const lastEventIdHeader = request.headers['last-event-id']
    if (
      Array.isArray(lastEventIdHeader) ||
      (lastEventIdHeader !== undefined &&
        (lastEventIdHeader.length > 500 || /[\r\n]/.test(lastEventIdHeader)))
    )
      return invalidParameters(reply)
    const controller = new AbortController()
    reply.raw.once('close', () => controller.abort())
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const upstream = await deps.api.openStream(
        service.port,
        `/api/v1/jobs/${encodeURIComponent(params.data.jobId)}/stream`,
        controller.signal,
        lastEventIdHeader,
      )
      if (!upstream.body)
        throw new CodeBuddyApiError(502, 'CodeBuddy returned an empty event stream.')
      reply.hijack()
      reply.raw.writeHead(200, {
        'content-type': upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })
      await pipeline(Readable.from(upstream.body), reply.raw)
    } catch (error) {
      if (reply.sent) return
      return codeBuddyError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/jobs/:jobId/reply', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'POST',
      bodySchema: jobReplyRequestSchema,
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}/reply`,
    })
  })

  app.post('/api/v1/stories/:storyId/jobs/:jobId/stop', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'POST',
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}/stop`,
    })
  })

  app.post('/api/v1/stories/:storyId/jobs/:jobId/respawn', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'POST',
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}/respawn`,
    })
  })

  app.delete('/api/v1/stories/:storyId/jobs/:jobId', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'DELETE',
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}`,
    })
  })

  app.patch('/api/v1/stories/:storyId/jobs/:jobId/name', async (request, reply) => {
    return relayJob(request, reply, deps, {
      method: 'PATCH',
      bodySchema: jobRenameRequestSchema,
      buildPath: ({ jobId }) => `/api/v1/jobs/${encodeURIComponent(jobId)}/name`,
    })
  })

  app.get('/api/v1/stories/:storyId/jobs/resumable', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
      const query = new URLSearchParams({ cwd: service.cwd })
      const result = await deps.api.request(service.port, `/api/v1/jobs/resumable?${query}`, 'GET')
      // 上游返回 `{ data: { candidates: [...] } }`，需先解包再按数组校验
      const sessions = extractResumableSessions(result)
      const parsed = resumableSessionSchema.array().safeParse(sessions)
      if (!parsed.success)
        throw new CodeBuddyApiError(
          502,
          'CodeBuddy returned an invalid resumable sessions response.',
        )
      return parsed.data
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/jobs/resume', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = z.object({ sessionId: z.string().min(1).max(200) }).safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const query = new URLSearchParams({ cwd: service.cwd })
      const resumableResult = await deps.api.request(
        service.port,
        `/api/v1/jobs/resumable?${query}`,
        'GET',
      )
      const resumable = extractResumableSessions(resumableResult)
      if (!isResumableSession(resumable, body.data.sessionId)) {
        return reply.code(409).send({
          error: {
            code: 'SESSION_NOT_RESUMABLE_FOR_STORY',
            message: 'The requested session is not listed as resumable in this Story workspace.',
          },
        })
      }
      const resumed = await deps.api.request(service.port, '/api/v1/jobs/resume', 'POST', body.data)
      deps.invalidateInstancesCache?.()
      return reply.code(201).send(resumed)
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })
}

/** 纯透传路由的声明：由 params 构造上游路径，可选校验并透传请求体 */
interface RelaySpec {
  /** HTTP 方法 */
  method: RelayMethod
  /** 由已校验的 storyId/jobId 构造上游路径 */
  buildPath: (params: { storyId: string; jobId: string }) => string
  /** 可选请求体 schema；提供时校验通过才透传给上游 */
  bodySchema?: z.ZodType<unknown>
}

/**
 * 转发一次"校验参数 → 拉起服务 → 原样转发"的纯透传 Job 请求。
 * 适用于 stop/respawn/delete/reply/rename/transcript 这类无需加工响应的路由；
 * 需要加工响应（列表、详情、偏好）或控制流（流式、恢复会话）的路由请显式实现。
 * @param request Fastify 请求
 * @param reply Fastify 响应
 * @param deps 路由依赖
 * @param spec 转发声明
 * @returns 上游响应，或校验失败/上游错误时已发送的错误响应
 */
async function relayJob(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: JobRouteDeps,
  spec: RelaySpec,
): Promise<unknown> {
  const params = jobParamsSchema.safeParse(request.params)
  if (!params.success) return invalidParameters(reply)
  let body: unknown
  if (spec.bodySchema) {
    const parsed = spec.bodySchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    body = parsed.data
  }
  try {
    // 只读 GET 转发（如 transcript）不得唤醒已主动停止的服务
    const service =
      spec.method === 'GET'
        ? await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
        : await deps.ensureStoryService(params.data.storyId)
    const result = await deps.api.request(
      service.port,
      spec.buildPath(params.data),
      spec.method,
      body,
    )
    // 写操作（POST/DELETE/PATCH）成功后让 instances 页缓存失效，避免列表状态陈旧；
    // 只读 GET（如 transcript）不影响列表，无需失效。
    if (spec.method !== 'GET') deps.invalidateInstancesCache?.()
    return result
  } catch (error) {
    // 显式 await：若未来在转发外层再包一层异步，漏 await 会让 reject 逃逸出本函数的错误处理
    return await codeBuddyError(request, reply, error)
  }
}

/**
 * 当上游响应未显式携带 status 时，结合 state / tempo / detail 推导与列表一致的 busy/idle 语义。
 * CodeBuddy 重新激活或空闲中的常驻 worker，state 仍为 working，但 tempo 或 detail 会标为 idle。
 */
function deriveJobStatus(record: Record<string, unknown> | undefined): unknown {
  if (!record) return 'idle'
  if (record.status !== undefined) return record.status
  if (record.state !== 'working') return 'idle'
  if (record.tempo === 'idle') return 'idle'
  if (typeof record.detail === 'string' && record.detail.trim().toLowerCase() === 'idle') {
    return 'idle'
  }
  return 'busy'
}

/**
 * 判断某会话是否出现在"可恢复会话"列表中。
 * @param value 上游返回的可恢复会话列表（未校验的 unknown）
 * @param sessionId 目标会话 ID
 * @returns 是否可恢复
 */
function isResumableSession(value: unknown, sessionId: string): boolean {
  return (
    Array.isArray(value) &&
    value.some(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        !Array.isArray(entry) &&
        'sessionId' in entry &&
        entry.sessionId === sessionId,
    )
  )
}
