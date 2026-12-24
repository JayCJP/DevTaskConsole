import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  codeBuddyLiveSessionSchema,
  codeBuddySessionCostSchema,
  codeBuddySessionListResponseSchema,
  codeBuddySessionPinRequestSchema,
  codeBuddySessionRenameRequestSchema,
  codeBuddySessionReplaySchema,
  codeBuddySessionReplyRequestSchema,
  codeBuddySessionSchema,
  type CodeBuddySessionListResponse,
  type WriterOwner,
} from '@devtask/shared'
import type { AcpConnectionOwner } from '../services/acp-connection-owner.js'
import type { AcpTurnManager } from '../services/acp-turn-manager.js'
import {
  CodeBuddyApi,
  CodeBuddyApiError,
  extractSessionList,
  sameWorkspacePath,
  extractSessionPins,
  unwrapCodeBuddyData,
} from '../services/codebuddy-api.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { codeBuddyError, StoryWorkspaceUnavailableError } from './errors.js'
import { codeBuddySessionParamsSchema, storyParamsSchema } from './schemas.js'
import { invalidParameters } from './support.js'
import { findCronOwnerTasksForSession } from '../services/cron/cron-owner.js'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import {
  clearCachedReplaySnapshot,
  invalidateLiveSession,
  invalidateSessionCost,
  invalidateSessionReplay,
  loadLiveSession,
  loadSessionCost,
  loadSessionReplay,
  loadSessionsPage,
  renameCachedSession,
  updateCachedPins,
} from '../aggregator/sessions-cache.js'
import {
  clearReplyConfirmation,
  clearStoryReplyConfirmations,
  recordLightReply,
} from '../aggregator/reply-confirm.js'

/** 会话子接口（live/cost）单次上游超时：8 秒；超时由 sessionUpstreamError 映射为 504 */
const SESSION_SUB_TIMEOUT_MS = 8_000
/** 历史回放单次上游超时：20 秒（实测慢回放 13.4 秒，留出余量） */
const SESSION_REPLAY_TIMEOUT_MS = 20_000

const replayQuerySchema = z.object({
  fresh: z.enum(['0', '1', 'true', 'false']).optional(),
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
})

/** CodeBuddy 会话路由依赖 */
export interface CodeBuddySessionRouteDeps {
  /** 服务登记表；列表接口用它查询服务状态而不触发启动 */
  supervisor: StoryServiceSupervisor
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回 */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
  /** 定时巡检归属映射存储（可选；提供时删除会话前会反查专属会话并需显式确认） */
  mappings?: Pick<CronMappingStore, 'list'>
  /** 可选会话删除器（定时巡检客户端提供时优先使用；缺省回退 api.request DELETE） */
  deleteSession?: (port: number, sessionId: string, cwd?: string) => Promise<void>
  /** 会话列表缓存失效回调：仅删除会话成功后按 Story 失效（其余写操作不清缓存） */
  invalidateSessionsCache?: (storyId: string) => void
  /** 可选：会话删除成功后的通知（供 ACP 通知流清理该会话监听，不重连） */
  onSessionDeleted?: (input: { storyId: string; sessionId: string }) => void
  /** 可选：检查某会话当前是否存在未终结活动轮次（存在时清除陈旧 snapshot 字段） */
  hasActiveTurn?: (storyId: string, sessionId: string) => boolean
  /** 连接所有者（用于裁决写入归属：最后激活会话匹配且连接仍有效时判为 self） */
  connectionOwner?: AcpConnectionOwner
  /** 轮次管理器（用于裁决写入归属：存在托管活动轮次时判为 self） */
  turnManager?: Pick<AcpTurnManager, 'hasActiveSessionTurn'>
  /** 定时巡检会话忙查询（可选；缺省从 connectionOwner 读取） */
  isCronSessionBusy?: (storyId: string, sessionId: string) => boolean
}

/**
 * 判断错误是否为上游请求超时（AbortSignal.timeout 抛出的 TimeoutError / AbortError）。
 * @param error 原始错误
 * @returns 超时返回 true
 */
function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

/**
 * 保留上游语义明确的 4xx 错误码（400/404/409），超时映射为 504 + CODEBUDDY_TIMEOUT，
 * 其余仍委托 `codeBuddyError` 映射为 502/503。
 */
function sessionUpstreamError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (reply.raw.destroyed) return undefined
  if (error instanceof StoryWorkspaceUnavailableError) {
    return codeBuddyError(request, reply, error)
  }
  if (isTimeoutError(error)) {
    request.log.error({ code: 'CODEBUDDY_TIMEOUT' }, 'CodeBuddy session request timed out')
    return reply.code(504).send({
      error: {
        code: 'CODEBUDDY_TIMEOUT',
        message: error instanceof Error ? error.message : 'CodeBuddy request timed out.',
      },
    })
  }
  if (error instanceof CodeBuddyApiError && [400, 404, 409].includes(error.status)) {
    return reply.code(error.status).send({
      error: { code: 'CODEBUDDY_CLIENT_ERROR', message: error.message },
    })
  }
  return codeBuddyError(request, reply, error)
}

/**
 * 注册 Story 绑定的 CodeBuddy 原生会话管理路由（`/api/v1/stories/:storyId/sessions*`）。
 * 只读接口绝不拉起已主动停止的服务；写操作按需确保服务在运行。
 */
export function registerCodeBuddySessionRoutes(
  app: FastifyInstance,
  deps: CodeBuddySessionRouteDeps,
): void {
  app.get('/api/v1/stories/:storyId/sessions', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.supervisor.inspect(params.data.storyId)
      if (!service) return codeBuddySessionListResponseSchema.parse({ sessions: [], pinned: [] })
      if (service.status !== 'running') {
        return reply.code(503).send({
          error: {
            code: 'STORY_SERVICE_UNAVAILABLE',
            message: service.error ?? 'Start or recover the Story service before listing sessions.',
          },
        })
      }
      // 会话列表走 3 小时 TTL 内存缓存：刷新页面时命中缓存可跳过上游两次请求；仅删除会话时主动失效。
      const load: () => Promise<CodeBuddySessionListResponse> = async () => {
        const query = new URLSearchParams({ cwd: service.cwd })
        // 用 cwd=* 拉全量再本地按归一化路径过滤：上游按 cwd 精确匹配，
        // ACP session/new 建的会话 cwd 在 Windows 上可能是小写盘符，按 cwd= 直查会漏掉新会话。
        const allQuery = new URLSearchParams({ cwd: '*' })
        const [sessionsRaw, pinsRaw] = await Promise.all([
          deps.api.request(service.port, `/api/v1/sessions?${allQuery}`, 'GET'),
          deps.api.request(service.port, `/api/v1/sessions/pins?${query}`, 'GET').catch(() => []),
        ])
        const list = extractSessionList(sessionsRaw)
        if (!list) {
          throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid sessions response.')
        }
        const pinnedIds = extractSessionPins(pinsRaw)
        const pinnedSet = new Set(pinnedIds)
        const parsed = codeBuddySessionSchema.array().safeParse(list)
        if (!parsed.success) {
          throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid sessions response.')
        }
        const sessions = parsed.data
          .filter((session) => !session.cwd || sameWorkspacePath(session.cwd, service.cwd))
          .map((session) => ({
            ...session,
            pinned: pinnedSet.has(session.id),
            storyId: params.data.storyId,
          }))
          .sort((left, right) => {
            if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1
            return right.updatedAt - left.updatedAt
          })
        return codeBuddySessionListResponseSchema.parse({ sessions, pinned: pinnedIds })
      }
      return await loadSessionsPage(params.data.storyId, load)
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.put('/api/v1/stories/:storyId/sessions/pins', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    const body = codeBuddySessionPinRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const query = new URLSearchParams({ cwd: service.cwd })
      const result = await deps.api.request(
        service.port,
        `/api/v1/sessions/pins?${query}`,
        'PUT',
        body.data,
      )
      const pinned = extractSessionPins(result)
      // 就地更新缓存里的置顶列表并重排（缓存存在时）；不存在时 no-op
      updateCachedPins(params.data.storyId, pinned)
      return { pinned }
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/sessions/live', async (request, reply) => {
    const params = storyParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const storyId = params.data.storyId
    try {
      const data = await loadLiveSession(storyId, async () => {
        const service = await deps.ensureStoryService(storyId, { allowStopped: false })
        const result = await deps.api.request(
          service.port,
          '/api/v1/sessions/live',
          'GET',
          undefined,
          SESSION_SUB_TIMEOUT_MS,
        )
        const parsed = codeBuddyLiveSessionSchema.safeParse(unwrapCodeBuddyData(result))
        if (!parsed.success) {
          throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid live session response.')
        }
        const writerOwner = await resolveWriterOwner(deps, storyId, service, parsed.data)
        return { ...parsed.data, writerOwner }
      })
      return data
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/sessions/:sessionId/replay', async (request, reply) => {
    const params = codeBuddySessionParamsSchema.safeParse(request.params)
    const query = replayQuerySchema.safeParse(request.query)
    if (!params.success || !query.success) return invalidParameters(reply)
    const force =
      query.data.fresh === '1' ||
      query.data.fresh === 'true' ||
      query.data.refresh === '1' ||
      query.data.refresh === 'true'
    try {
      const data = await loadSessionReplay(
        params.data.storyId,
        params.data.sessionId,
        async () => {
          const service = await deps.ensureStoryService(params.data.storyId, {
            allowStopped: false,
          })
          const result = await deps.api.request(
            service.port,
            `/api/v1/sessions/${encodeURIComponent(params.data.sessionId)}/replay`,
            'GET',
            undefined,
            SESSION_REPLAY_TIMEOUT_MS,
          )
          const parsed = codeBuddySessionReplaySchema.safeParse(unwrapCodeBuddyData(result))
          if (!parsed.success) {
            throw new CodeBuddyApiError(
              502,
              'CodeBuddy returned an invalid session replay response.',
            )
          }
          return parsed.data
        },
        { force },
      )
      if (deps.hasActiveTurn?.(params.data.storyId, params.data.sessionId)) {
        clearCachedReplaySnapshot(params.data.storyId, params.data.sessionId)
        if ('snapshot' in data) {
          const { snapshot: _stale, ...rest } = data
          return rest
        }
      }
      return data
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/sessions/:sessionId/cost', async (request, reply) => {
    const params = codeBuddySessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const data = await loadSessionCost(params.data.storyId, params.data.sessionId, async () => {
        const service = await deps.ensureStoryService(params.data.storyId, { allowStopped: false })
        const result = await deps.api.request(
          service.port,
          `/api/v1/sessions/${encodeURIComponent(params.data.sessionId)}/cost`,
          'GET',
          undefined,
          SESSION_SUB_TIMEOUT_MS,
        )
        const parsed = codeBuddySessionCostSchema.safeParse(unwrapCodeBuddyData(result))
        if (!parsed.success) {
          throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid session cost response.')
        }
        return parsed.data
      })
      return data
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/sessions/:sessionId/rename', async (request, reply) => {
    const params = codeBuddySessionParamsSchema.safeParse(request.params)
    const body = codeBuddySessionRenameRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(
        service.port,
        `/api/v1/sessions/${encodeURIComponent(params.data.sessionId)}/rename`,
        'POST',
        body.data,
      )
      // 就地更新缓存里的会话名（缓存存在时）；回放可能含旧会话摘要，一并清掉（失效会推进该会话回放版本）
      renameCachedSession(params.data.storyId, params.data.sessionId, body.data.name)
      invalidateSessionReplay(params.data.storyId, params.data.sessionId)
      // 回放已被清空：该会话若仍有轻量回复待确认标记，一并清理，避免超时后重复回退/误记日志
      clearReplyConfirmation(params.data.storyId, params.data.sessionId)
      return unwrapCodeBuddyData(result) ?? { ok: true }
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.post('/api/v1/stories/:storyId/sessions/:sessionId/reply', async (request, reply) => {
    const params = codeBuddySessionParamsSchema.safeParse(request.params)
    const body = codeBuddySessionReplyRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const service = await deps.ensureStoryService(params.data.storyId)
      const result = await deps.api.request(
        service.port,
        `/api/v1/sessions/${encodeURIComponent(params.data.sessionId)}/reply`,
        'POST',
        body.data,
      )
      // 轻量回复上游成功：向该会话回放追加合成的规范用户消息事件（带 light: 稳定消息 ID 与 light-reply 来源），
      // 并设置/重置 30 秒助手确认宽限（窗口内收到助手消息分片或会话结束事件即确认；超时回退清空该会话回放）。
      // 回放缓存不存在时事件进入待合并队列；追加 fallback 时缓存层已回退清空，不再重复清空。
      recordLightReply({
        storyId: params.data.storyId,
        sessionId: params.data.sessionId,
        text: body.data.text,
      })
      // 对话回复产生新用量/新消息：用量与实时缓存继续按原逻辑失效（不纳入增量）；列表不重拉（高频读，等自然过期或下次写）
      invalidateSessionCost(params.data.storyId, params.data.sessionId)
      invalidateLiveSession(params.data.storyId)
      return unwrapCodeBuddyData(result) ?? { delivered: true }
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })

  app.delete('/api/v1/stories/:storyId/sessions/:sessionId', async (request, reply) => {
    const params = codeBuddySessionParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const { storyId, sessionId } = params.data
    try {
      const service = await deps.supervisor.inspect(storyId)
      if (!service || service.status !== 'running') {
        return reply.code(service ? 409 : 404).send({
          error: {
            code: service ? 'STORY_SERVICE_UNAVAILABLE' : 'STORY_SERVICE_NOT_FOUND',
            message: service
              ? `Story ${storyId} 的 CodeBuddy 服务当前不可用（状态 ${service.status}）。`
              : `Story ${storyId} 尚未登记 CodeBuddy 服务。`,
          },
        })
      }
      // 删除前反查定时巡检归属映射：命中专属会话且未显式确认时返回 409 与受影响任务列表
      const mappings = deps.mappings
      const affected = mappings
        ? findCronOwnerTasksForSession(await mappings.list(), sessionId, storyId)
        : []
      const confirmed = isConfirmQuery(request.query)
      if (affected.length > 0 && !confirmed) {
        return reply.code(409).send({
          error: {
            code: 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED',
            message: `该会话是 ${affected.length} 个定时任务的专属会话，删除后这些任务将在下次操作时自动重建专属会话。`,
          },
          affectedTasks: affected.map((mapping) => mapping.taskId),
          requiresConfirm: true,
        })
      }
      if (deps.deleteSession) {
        await deps.deleteSession(service.port, sessionId, service.cwd)
      } else {
        const query = new URLSearchParams({ cwd: service.cwd })
        await deps.api.request(
          service.port,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}?${query}`,
          'DELETE',
        )
      }
      deps.invalidateSessionsCache?.(storyId)
      // 会话已删除：停止该会话的 ACP 通知流监听（主动清理不重连）
      deps.onSessionDeleted?.({ storyId, sessionId })
      // 删除会话会全量清空该需求缓存：同时清理该会话与该需求的轻量回复待确认标记与定时器，避免超时后误回退/记日志
      clearReplyConfirmation(storyId, sessionId)
      clearStoryReplyConfirmations(storyId)
      return { deleted: true, sessionId, affectedTasks: affected.map((mapping) => mapping.taskId) }
    } catch (error) {
      return sessionUpstreamError(request, reply, error)
    }
  })
}

/**
 * 判断查询参数是否显式确认删除。
 * @param raw Fastify 解析后的查询串
 * @returns 已确认返回 true
 */
function isConfirmQuery(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const value = (raw as Record<string, unknown>).confirm
  return value === true || value === 'true' || value === '1'
}

/**
 * 结合上游活会话状态、定时巡检占用、托管轮次与连接有效性裁决写入归属：
 * - 上游未占锁 → 'none'
 * - 定时巡检正在该会话预热或派发 → 'cron'
 * - 存在托管活动轮次 → 'self'
 * - 连接空闲持锁、最后激活会话一致且校验连接仍有效 → 'self'
 * - 其余占锁场景（无托管连接、会话不一致、或连接已被外部抢占踢掉）→ 'external'
 * @param deps 路由依赖
 * @param storyId 需求 ID
 * @param service 运行中的服务信息
 * @param live 上游 `/api/v1/sessions/live` 响应
 * @returns 裁决后的写入归属
 */
async function resolveWriterOwner(
  deps: CodeBuddySessionRouteDeps,
  storyId: string,
  service: StoryService,
  live: { sessionId: string | null; writerOccupied: boolean },
): Promise<WriterOwner> {
  if (!live.writerOccupied) return 'none'
  const sessionId = live.sessionId
  if (
    sessionId &&
    (deps.isCronSessionBusy?.(storyId, sessionId) ||
      deps.connectionOwner?.isCronSessionBusy(storyId, sessionId))
  ) {
    return 'cron'
  }
  if (sessionId && deps.turnManager?.hasActiveSessionTurn(storyId, sessionId)) {
    return 'self'
  }
  if (
    sessionId &&
    deps.connectionOwner &&
    deps.connectionOwner.getActiveSessionId(storyId) === sessionId
  ) {
    const valid = await deps.connectionOwner.verifyConnection(storyId, service)
    if (valid) return 'self'
  }
  return 'external'
}
