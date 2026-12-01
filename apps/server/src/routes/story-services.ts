import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { ServiceEvent, Snapshot } from '@devtask/shared'
import { resolve } from 'node:path'
import type { CronMappingStore } from '../aggregator/cron-data.js'
import type { AuditLog } from '../services/audit-log.js'
import type { CronDispatchStore } from '../services/cron-dispatch.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'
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
  /** 站点派发轮次登记 */
  dispatches: CronDispatchStore
  /** 审计流水 */
  audit: AuditLog
  /** 工作区根目录；启动服务时用于解析 Story 工作区绝对路径 */
  workspacesRoot: string
  /** 快照获取函数；启动服务前用于确认 Story 已关联工作区 */
  snapshotProvider: (force?: boolean) => Promise<Snapshot>
}

/**
 * 注册 Story 服务全生命周期路由：查询、启动、停止、删除与监督事件。
 * 原先查询/启动在 server.ts、停止/删除在 services.ts，现统一归入本文件。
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
      const pause = await pauseOwnedTasks(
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
        const restored = await resumePausedTasks(deps, service.port, pause.paused)
        throw new RouteError(
          409,
          'STORY_SERVICE_STOP_FAILED',
          `${messageOf(error)}（已尝试恢复 ${restored}/${pause.paused.length} 个被暂停的定时任务，请确认后再重试。）`,
        )
      }
      await deps.audit.record({
        action: 'service.stop',
        target: params.data.storyId,
        storyId: params.data.storyId,
        before: { status: service.status, port: service.port },
        after: { status: stopped.status, pausedTasks: pause.paused },
        reversible: false,
      })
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
      const openRounds = (await deps.dispatches.list()).filter(
        (dispatch) => dispatch.storyId === params.data.storyId && dispatch.state === 'open',
      )
      if (openRounds.length > 0) {
        throw new RouteError(
          409,
          'CRON_DISPATCH_OPEN',
          `该 Story 还有 ${openRounds.length} 个未归档派发轮次，请先归档再删除服务映射。`,
        )
      }
      const removed = await deps.supervisor.remove(params.data.storyId)
      const mappings = (await deps.mappings.list()).filter(
        (mapping) => mapping.storyId === params.data.storyId,
      )
      await deps.audit.record({
        action: 'service.remove',
        target: params.data.storyId,
        storyId: params.data.storyId,
        before: { port: removed.port, status: removed.status },
        reversible: false,
      })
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
 * 停服前暂停该 Story 名下所有可识别的定时任务。
 * 服务不可用时无法调用上游，只能保留映射并给出告警，不谎报「已暂停」。
 * @param deps 路由依赖
 * @param storyId Story 标识
 * @param port 服务端口
 * @param reachable 上游是否可达
 * @returns 已暂停的任务 ID 与告警
 */
async function pauseOwnedTasks(
  deps: StoryServiceRouteDeps,
  storyId: string,
  port: number,
  reachable: boolean,
): Promise<{ paused: string[]; warnings: string[] }> {
  const mappings = (await deps.mappings.list()).filter((mapping) => mapping.storyId === storyId)
  if (mappings.length === 0) return { paused: [], warnings: [] }
  if (!reachable) {
    return {
      paused: [],
      warnings: ['服务不在运行态，无法暂停其定时任务；这些任务可能仍会按原计划触发。'],
    }
  }

  const paused: string[] = []
  const warnings: string[] = []
  for (const mapping of mappings) {
    try {
      const tasks = await deps.client.list(port, { sessionId: mapping.ownerSessionId })
      const task = tasks.find((item) => item.id === mapping.taskId)
      if (!task) continue
      // 已经是暂停状态时不做任何标记：无法区分「用户手动暂停」与「上次停服暂停」，
      // 一旦打标就会在服务恢复时把手动暂停的任务重新启用。
      if (task.enabled === false) continue
      await deps.client.update(port, mapping.taskId, {
        enabled: false,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.mappings.update(mapping.taskId, { pausedByServiceStop: true })
      paused.push(mapping.taskId)
    } catch (error) {
      warnings.push(`暂停任务 ${mapping.taskId} 失败：${messageOf(error)}`)
    }
  }
  return { paused, warnings }
}

/**
 * 恢复本次停服流程中已暂停的任务（停服失败时用于补偿）。
 * 单个任务恢复失败不影响其它任务，只计数返回，由调用方在错误文案中透出。
 * @param deps 路由依赖
 * @param port 服务端口
 * @param taskIds 需要恢复的任务 ID
 * @returns 成功恢复的任务数量
 */
async function resumePausedTasks(
  deps: StoryServiceRouteDeps,
  port: number,
  taskIds: string[],
): Promise<number> {
  let restored = 0
  for (const taskId of taskIds) {
    try {
      const mapping = await deps.mappings.find(taskId)
      if (!mapping) continue
      await deps.client.update(port, taskId, {
        enabled: true,
        ownerSessionId: mapping.ownerSessionId,
      })
      await deps.mappings.update(taskId, { pausedByServiceStop: false })
      restored += 1
    } catch {
      // 补偿失败不覆盖原始错误，错误文案里会给出成功率供用户判断
    }
  }
  return restored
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
