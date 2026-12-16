import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import { findCronOwnerTasksForSession } from '../services/cron/cron-owner.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
import type { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { RouteError, controlError, invalidParameters } from './support.js'

/** 删除会话守卫路由依赖 */
export interface SessionDeleteGuardRouteDeps {
  /** Story 服务监督器（定位运行中服务端口与 cwd） */
  supervisor: StoryServiceSupervisor
  /** CodeBuddy 定时任务客户端（会话删除透传上游） */
  client: Pick<ScheduledTaskClient, 'deleteSession'>
  /** 定时任务归属映射存储（反查专属会话） */
  mappings: Pick<CronMappingStore, 'list'>
}

/** 路径参数：Story 与待删除会话 */
const sessionParamsSchema = z.object({
  storyId: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(200),
})

/** 查询参数：显式确认 */
const confirmQuerySchema = z.object({
  confirm: z.union([z.literal('true'), z.literal('1'), z.literal(true)]).optional(),
})

/**
 * 判断查询参数是否显式确认（confirm=true / confirm=1）。
 * @param raw Fastify 解析后的查询串
 * @returns 已确认返回 true
 */
function isConfirmed(raw: unknown): boolean {
  const parsed = confirmQuerySchema.safeParse(raw)
  return parsed.success && parsed.data.confirm !== undefined
}

/**
 * 注册删除 CodeBuddy 会话前的定时巡检归属守卫路由。
 *
 * 删除前先反查 cron_mappings：若该会话仍是某些任务的专属会话，默认拒绝并返回受影响任务列表
 * 与 requiresConfirm（409 CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED）；带 ?confirm=true 后
 * 才透传删除。删除成功后不改绑任何任务的归属（由写路径惰性重建），也不兜底主会话。
 * 会话代理路由（routes/codebuddy-sessions.ts）合入后，其 DELETE 处理器应改为先调用同一守卫：
 * findCronOwnerTasksForSession(mappings.list(), sessionId, storyId)。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerSessionDeleteGuardRoutes(
  app: FastifyInstance,
  deps: SessionDeleteGuardRouteDeps,
): void {
  app.delete(
    '/api/v1/stories/:storyId/sessions/:sessionId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = sessionParamsSchema.safeParse(request.params)
      const query = (request.query ?? {}) as unknown
      if (!params.success) return invalidParameters(reply)
      const { storyId, sessionId } = params.data
      try {
        const service = await deps.supervisor.inspect(storyId)
        if (!service || service.status !== 'running') {
          throw new RouteError(
            service ? 409 : 404,
            service ? 'STORY_SERVICE_UNAVAILABLE' : 'STORY_SERVICE_NOT_FOUND',
            service
              ? `Story ${storyId} 的 CodeBuddy 服务当前不可用（状态 ${service.status}）。`
              : `Story ${storyId} 尚未登记 CodeBuddy 服务。`,
          )
        }
        const mappings = await deps.mappings.list()
        const affected = findCronOwnerTasksForSession(mappings, sessionId, storyId)
        if (affected.length > 0 && !isConfirmed(query)) {
          return reply.code(409).send({
            error: {
              code: 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED',
              message: `该会话是 ${affected.length} 个定时任务的专属会话，删除后这些任务将在下次操作时自动重建专属会话。`,
            },
            affectedTasks: affected.map((mapping) => mapping.taskId),
            requiresConfirm: true,
          })
        }
        await deps.client.deleteSession(service.port, sessionId, service.cwd)
        return {
          deleted: true,
          sessionId,
          affectedTasks: affected.map((mapping) => mapping.taskId),
        }
      } catch (error) {
        return controlError(request, reply, error)
      }
    },
  )
}
