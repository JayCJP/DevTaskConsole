import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  cronCreateRequestSchema,
  cronDispatchRequestSchema,
  cronOwnerRequestSchema,
  cronUpdateRequestSchema,
  validateCronExpression,
} from '@devtask/shared'
import type { CronService } from '../services/cron/cron-service.js'
import { CronError } from '../services/cron/cron-service.js'
import { RouteError, controlError, invalidParameters } from './support.js'

/** 定时巡检路由依赖 */
export interface CronRouteDeps {
  /** 定时巡检用例服务（HTTP 与 MCP 共用） */
  cronService: CronService
  /** 定时任务写操作成功后回调（失效定时页页面缓存；收件箱不读 crons） */
  onCronsChanged?: () => void
}

/** 任务 ID 路径参数 */
const taskIdSchema = z.string().min(1).max(200)

/** 执行记录查询参数 */
const executionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']).optional(),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().nonnegative().optional(),
  query: z.string().max(200).optional(),
  cursor: z.string().max(500).optional(),
  sessionId: z.string().max(200).optional(),
})

/** 批量删除执行记录请求体 */
const deleteExecutionsSchema = z.object({
  executionIds: z.array(z.string().min(1).max(200)).min(1).max(100),
  sessionId: z.string().max(200).optional(),
})

/** 派发回执等待后台 resume 冲突判定的最长时间（毫秒）；无冲突时 resume 通常几毫秒完成，超时即按已受理返回 */
const DISPATCH_CONFLICT_WAIT_MS = 120

/**
 * 短暂等待后台直发的 resume 阶段完成，以便并发占用窗口返回 409 而非 202。
 *
 * 后台 dispatch 会异步执行 connect → initialize → session/resume → session/prompt；
 * 这里只等待 resume 冲突出现的最短窗口（通常几毫秒，无冲突时尽快返回），不等待整次生成。
 * @param service 定时巡检用例服务
 * @param dispatchId 派发回执里的派生标识
 * @returns 无返回值
 */
async function waitForDispatchConflict(
  service: CronService,
  dispatchId: string,
): Promise<CronError | undefined> {
  const deadline = Date.now() + DISPATCH_CONFLICT_WAIT_MS
  while (Date.now() < deadline) {
    const conflict = service.consumeDispatchConflict(dispatchId)
    if (conflict) return conflict
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return undefined
}

/**
 * 将用例服务领域错误映射为路由错误（保留 HTTP 状态与错误码）。
 * @param error 捕获到的异常
 * @returns 供 controlError 识别的错误
 */
function mapCronError(error: unknown): unknown {
  if (error instanceof CronError) {
    return new RouteError(error.status, error.code, error.message)
  }
  return error
}

/**
 * 注册定时巡检相关的全部写读路由。
 * 路由只做参数校验与错误映射，业务由 CronService 承载。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerCronRoutes(app: FastifyInstance, deps: CronRouteDeps): void {
  const service = deps.cronService
  /** 写操作成功后失效定时页缓存 */
  const notifyChanged = (): void => deps.onCronsChanged?.()

  app.get('/api/v1/crons', async (request, reply) => {
    const query = z
      .object({ storyId: z.string().min(1).max(200).optional() })
      .safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    try {
      return await service.listTasks(query.data.storyId)
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.post('/api/v1/crons', async (request, reply) => {
    const body = cronCreateRequestSchema.safeParse(request.body)
    if (!body.success) return invalidParameters(reply)
    const validation = validateCronExpression(body.data.cron)
    if (!validation.ok) {
      return reply
        .code(400)
        .send({ error: { code: 'CRON_EXPRESSION_INVALID', message: validation.message } })
    }
    try {
      const result = await service.createTask(body.data)
      notifyChanged()
      return reply.code(201).send(result)
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.patch('/api/v1/crons/:taskId', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    const body = cronUpdateRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    if (body.data.cron !== undefined) {
      const validation = validateCronExpression(body.data.cron)
      if (!validation.ok) {
        return reply
          .code(400)
          .send({ error: { code: 'CRON_EXPRESSION_INVALID', message: validation.message } })
      }
    }
    try {
      const result = await service.updateTask(params.data.taskId, body.data)
      notifyChanged()
      return result
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.delete('/api/v1/crons/:taskId', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      await service.deleteTask(params.data.taskId)
      notifyChanged()
      return reply.code(204).send()
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.post('/api/v1/crons/:taskId/renew', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const result = await service.renewTask(params.data.taskId)
      notifyChanged()
      return result
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.get('/api/v1/crons/:taskId/executions', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    const query = executionQuerySchema.safeParse(request.query)
    if (!params.success || !query.success) return invalidParameters(reply)
    try {
      return await service.listExecutions(params.data.taskId, query.data)
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.post('/api/v1/crons/:taskId/executions/delete', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    const body = deleteExecutionsSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      return await service.deleteExecutions(
        params.data.taskId,
        body.data.executionIds,
        body.data.sessionId,
      )
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.post('/api/v1/crons/:taskId/dispatch', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    const body = cronDispatchRequestSchema.safeParse(request.body ?? {})
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      // 派发是异步 ACP 直发：立即返回 202 + dispatchId，后台执行进度通过会话回看查看
      const result = await service.dispatchTask(params.data.taskId, body.data.prompt)
      // 并发窗口兜底：后台 resume 若判定专属会话被占用（409），把本次回执改写为 409 CRON_OWNER_BUSY
      const conflict = await waitForDispatchConflict(service, result.dispatchId)
      if (conflict) throw conflict
      // 派发可能重建专属会话/改绑任务：后台 ACP 结束会自行失效会话缓存；这里失效定时页缓存
      notifyChanged()
      return reply.code(202).send(result)
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })

  app.put('/api/v1/crons/:taskId/mapping', async (request, reply) => {
    const params = z.object({ taskId: taskIdSchema }).safeParse(request.params)
    const body = cronOwnerRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      const result = await service.saveMapping(params.data.taskId, body.data)
      notifyChanged()
      return result
    } catch (error) {
      return controlError(request, reply, mapCronError(error))
    }
  })
}
