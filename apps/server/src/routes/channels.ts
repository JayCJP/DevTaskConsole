import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { invalidParameters } from './support.js'

/** 通道状态路由依赖 */
export interface ChannelsRouteDeps {
  /** 通道状态 provider：force=true 时强制重测 6 通道并刷新缓存 */
  channelStatusProvider: (force?: boolean) => Promise<{
    channels: Record<string, unknown>
    fetchedAt: string
    stale: boolean
  }>
}

/** 通道查询参数：仅接受 0/1/true/false，避免把任意值当作 force */
const channelsQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
})

/**
 * 注册通道状态路由。
 *
 * - `GET /api/v1/channels`：返回缓存的 6 通道状态（8 小时内复用）
 * - `?refresh=1|true`：用户点击「重新检测」，强制重测并刷新缓存
 *
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerChannelsRoutes(app: FastifyInstance, deps: ChannelsRouteDeps): void {
  app.get('/api/v1/channels', async (request, reply) => {
    const query = channelsQuerySchema.safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    const force = query.data.refresh === '1' || query.data.refresh === 'true'
    return deps.channelStatusProvider(force)
  })
}
