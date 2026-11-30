import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { applicationMappingSchema } from '@devtask/shared'
import type { ApplicationMappingStore } from '../integrations/application-mappings.js'
import { invalidParameters } from './support.js'

/** 应用映射路由依赖 */
export interface ApplicationMappingRouteDeps {
  /** 应用映射存储 */
  mappings: ApplicationMappingStore
}

/** 仓库名参数 */
const repoNameParamsSchema = z.object({ repoName: z.string().min(1).max(200) })

/**
 * 把应用映射读写失败映射为 503 响应。
 * @param request Fastify 请求
 * @param reply Fastify 响应
 * @param error 原始错误
 * @param code 错误码
 * @param logMessage 日志文案
 * @param fallbackMessage 非 Error 实例时的兜底文案
 * @returns 已发送的 503 响应
 */
function mappingError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
  code: string,
  logMessage: string,
  fallbackMessage: string,
): FastifyReply {
  request.log.error({ code }, logMessage)
  return reply.code(503).send({
    error: { code, message: error instanceof Error ? error.message : fallbackMessage },
  })
}

/**
 * 注册应用映射路由：列表、新增/更新、删除。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerApplicationMappingRoutes(
  app: FastifyInstance,
  deps: ApplicationMappingRouteDeps,
): void {
  app.get('/api/v1/application-mappings', async (request, reply) => {
    try {
      return await deps.mappings.list()
    } catch (error) {
      return mappingError(
        request,
        reply,
        error,
        'APPLICATION_MAPPING_READ_FAILED',
        'Unable to read application mappings',
        'Unable to read application mappings.',
      )
    }
  })

  app.put('/api/v1/application-mappings', async (request, reply) => {
    const parsed = applicationMappingSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    try {
      return await deps.mappings.upsert(parsed.data)
    } catch (error) {
      return mappingError(
        request,
        reply,
        error,
        'APPLICATION_MAPPING_WRITE_FAILED',
        'Unable to save application mapping',
        'Unable to save application mapping.',
      )
    }
  })

  app.delete('/api/v1/application-mappings/:repoName', async (request, reply) => {
    const params = repoNameParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      return await deps.mappings.remove(params.data.repoName)
    } catch (error) {
      return mappingError(
        request,
        reply,
        error,
        'APPLICATION_MAPPING_DELETE_FAILED',
        'Unable to remove application mapping',
        'Unable to remove application mapping.',
      )
    }
  })
}
