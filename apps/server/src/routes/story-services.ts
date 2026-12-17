import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { ServiceEvent, Snapshot } from '@devtask/shared'
import { resolve } from 'node:path'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
import { pauseOwnedCronTasks, resumePausedCronTasks } from '../services/cron/cron-lifecycle.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { storyIdSchema } from './schemas.js'
import { RouteError, controlError, invalidParameters } from './support.js'

/** Story 服务路由依赖 */
export interface StoryServiceRouteDeps {
  /** 服务登记表 */
  supervisor: StoryServiceSupervisor
  /** 运行期监督事件来源；未启用监督时缺省 */
  monitor?: { list(limit?: number): ServiceEvent[]; dismiss(id: string): boolean }
  /** 定时任务 owner/模式映射 */
  mappings: CronMappingStore
  /** CodeBuddy 定时任务客户端，用于停服前暂停任务 */
  client: ScheduledTaskClient
  /** 工作区根目录；启动服务时用于解析 Story 工作区绝对路径 */
  workspacesRoot: string
  /** 快照获取函数；启动服务前用于确认 Story 已关联工作区 */
  snapshotProvider: (force?: boolean) => Promise<Snapshot>
  /** 服务启动/停止/删除成功后回调（失效实例页与定时页页面缓存） */
  onServiceChanged?: () => void
}

/**
 * 注册 Story 服务全生命周期路由：查询、启动、停止、删除与监督事件。
 * 停服暂停/恢复启用委托给 cron-lifecycle（与 MCP 工具共用同一实现）。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerStoryServiceRoutes(
  app: FastifyInstance,
  deps: StoryServiceRouteDeps,
): void {
  app.get('/api/v1/services/events', async (request, reply) => {
    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(200).optional() })
      .safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    try {
      return { events: deps.monitor?.list(query.data.limit) ?? [] }
    } catch (error) {
      return controlError(request, reply, error)
    }
  })

  app.delete('/api/v1/services/events/:eventId', async (request, reply) => {
    const params = z.object({ eventId: z.string().min(1) }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    if (!deps.monitor) {
      return reply.code(404).send({
        error: { code: 'SERVICE_MONITOR_DISABLED', message: 'Service event monitor is disabled.' },
      })
    }
    try {
      const removed = deps.monitor.dismiss(params.data.eventId)
      if (!removed) {
        return reply.code(404).send({
          error: { code: 'SERVICE_EVENT_NOT_FOUND', message: 'Service event not found.' },
        })
      }
      return { ok: true }
    } catch (error) {
      return controlError(request, reply, error)
    }
  })

  app.get('/api/v1/stories/:storyId/service', async (request, reply) => {
    const params = z.object({ storyId: storyIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const service = await deps.supervisor.inspect(params.data.storyId)
    if (!service)
      return reply.code(404).send({
        error: {
          code: 'STORY_SERVICE_NOT_FOUND',
          message: 'No CodeBuddy service has been assigned to this Story.',
        },
      })
    return publicStoryService(service)
  })

  app.get('/api/v1/stories/services', async () => {
    const services = await deps.supervisor.inspectAll()
    return services.map(publicStoryService)
  })

  app.post('/api/v1/stories/:storyId/service', async (request, reply) => {
    const params = z.object({ storyId: storyIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const snapshot = await deps.snapshotProvider(false)
      const requirement = snapshot.requirements.find((item) => item.storyId === params.data.storyId)
      if (!requirement?.workspacePath) {
        return reply.code(409).send({
          error: {
            code: 'STORY_WORKSPACE_UNAVAILABLE',
            message:
              'This Story has no associated workspace; initialize and associate its workspace first.',
          },
        })
      }
      const service = await deps.supervisor.ensureRunning(
        requirement.storyId,
        resolve(deps.workspacesRoot, requirement.workspacePath),
        deps.workspacesRoot,
      )
      deps.onServiceChanged?.()
      return reply.code(200).send(publicStoryService(service))
    } catch (error) {
      request.log.error(
        { code: 'STORY_SERVICE_START_FAILED' },
        'Unable to start Story CodeBuddy service',
      )
      return reply.code(503).send({
        error: {
          code: 'STORY_SERVICE_START_FAILED',
          message:
            error instanceof Error ? error.message : 'Unable to start the Story CodeBuddy service.',
        },
      })
    }
  })

  app.post('/api/v1/stories/:storyId/service/stop', async (request, reply) => {
    const params = z.object({ storyId: storyIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const service = await deps.supervisor.inspect(params.data.storyId)
      if (!service) {
        throw new RouteError(
          404,
          'STORY_SERVICE_NOT_FOUND',
          'No CodeBuddy service has been assigned to this Story.',
        )
      }
      const pause = await pauseOwnedCronTasks(
        deps,
        params.data.storyId,
        service.port,
        service.status === 'running',
      )
      let stopped
      try {
        stopped = await deps.supervisor.stop(params.data.storyId)
      } catch (error) {
        // 停服失败时把刚暂停的任务恢复回去，避免出现「提示停止失败、任务却已被暂停」的错位状态
        const restored = await resumePausedCronTasks(deps, service.port, pause.paused)
        throw new RouteError(
          409,
          'STORY_SERVICE_STOP_FAILED',
          `${messageOf(error)}（已尝试恢复 ${restored}/${pause.paused.length} 个被暂停的定时任务，请确认后再重试。）`,
        )
      }
      deps.onServiceChanged?.()
      return {
        storyId: stopped.storyId,
        status: stopped.status,
        pausedTasks: pause.paused,
        warnings: pause.warnings,
      }
    } catch (error) {
      return controlError(request, reply, error)
    }
  })

  app.delete('/api/v1/stories/:storyId/service', async (request, reply) => {
    const params = z.object({ storyId: storyIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      // 派发轮次不再入库：删除映射只依赖 supervisor 的 stopped / 端口释放校验
      const removed = await deps.supervisor.remove(params.data.storyId)
      const mappings = (await deps.mappings.list()).filter(
        (mapping) => mapping.storyId === params.data.storyId,
      )
      deps.onServiceChanged?.()
      return {
        storyId: removed.storyId,
        removed: true,
        // 任务本身属于 CodeBuddy，不在删映射时连带删除；如实提示仍绑定的任务数量
        boundTasks: mappings.map((mapping) => mapping.taskId),
      }
    } catch (error) {
      return controlError(request, reply, error)
    }
  })
}

/**
 * 把内部 Story 服务记录裁剪为对外暴露的公开字段（不泄露 pid 等内部信息）。
 * @param service 内部服务记录
 * @returns 公开字段；error 仅在存在时输出
 */
function publicStoryService(service: StoryService): {
  storyId: string
  port: number
  cwd: string
  status: StoryService['status']
  updatedAt: string
  error?: string
} {
  return {
    storyId: service.storyId,
    port: service.port,
    cwd: service.cwd,
    status: service.status,
    updatedAt: service.updatedAt,
    ...(service.error ? { error: service.error } : {}),
  }
}

/**
 * 提取错误文案。
 * @param error 原始错误
 * @returns 错误消息，非 Error 时返回 unknown error
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}
