import type { FastifyInstance } from 'fastify'
import { consoleSettingsUpdateSchema } from '@devtask/shared'
import type { SettingsStore } from '../settings/settings-store.js'
import { invalidParameters } from './support.js'

/** 设置路由依赖 */
export interface SettingsRouteDeps {
  /** 控制台配置存储 */
  settings: SettingsStore
}

/**
 * 注册健康检查与控制台配置路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerSettingsRoutes(app: FastifyInstance, deps: SettingsRouteDeps): void {
  app.get('/api/v1/health', async () => ({
    status: 'ok',
    service: 'devtask-console',
    timestamp: new Date().toISOString(),
  }))

  // 控制台可编辑配置：GET 读取、PUT 合并更新。配置文件固定留在数据目录，
  // 缓存目录等配置只影响下一次相关请求；cacheDirectory 变更需重启服务生效。
  app.get('/api/v1/settings', async (request, reply) => {
    try {
      return await deps.settings.get()
    } catch (error) {
      request.log.error(
        { code: 'SETTINGS_READ_FAILED' },
        `Unable to read console settings: ${error instanceof Error ? error.message : String(error)}`,
      )
      return reply.code(500).send({
        error: { code: 'SETTINGS_READ_FAILED', message: 'Unable to read console settings.' },
      })
    }
  })

  app.put('/api/v1/settings', async (request, reply) => {
    const parsed = consoleSettingsUpdateSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    try {
      return await deps.settings.update(parsed.data)
    } catch (error) {
      request.log.error(
        { code: 'SETTINGS_WRITE_FAILED' },
        `Unable to write console settings: ${error instanceof Error ? error.message : String(error)}`,
      )
      return reply.code(500).send({
        error: { code: 'SETTINGS_WRITE_FAILED', message: 'Unable to write console settings.' },
      })
    }
  })
}
