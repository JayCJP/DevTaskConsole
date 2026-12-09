import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { snapshotSchema } from '@devtask/shared'
import { invalidParameters } from './support.js'

/** 快照路由依赖 */
export interface SnapshotRouteDeps {
  /** 快照 provider（单飞去重，实时组装，无缓存） */
  snapshotProvider: (force?: boolean) => Promise<unknown>
}

/** 快照查询参数 */
const snapshotQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
})

/**
 * 注册快照路由。
 *
 * - `refresh=1|true`：强制重建全部段并刷新连通性（兼容聚合器，无缓存）
 *
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerSnapshotRoutes(app: FastifyInstance, deps: SnapshotRouteDeps): void {
  /**
   * 兼容聚合器：保留供后端写操作与既有调用方使用。
   * @deprecated 首屏与各页面已改走 `/api/v1/pages/*` 页面级接口，新代码不要依赖本路由。
   */
  app.get('/api/v1/snapshot', async (request, reply) => {
    const query = snapshotQuerySchema.safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    const force = query.data.refresh === '1' || query.data.refresh === 'true'
    const snapshot = await deps.snapshotProvider(force)
    const parsed = snapshotSchema.safeParse(snapshot)
    if (!parsed.success) {
      request.log.error({ issues: parsed.error.issues }, 'Snapshot validation failed')
      // 只回传字段路径，便于定位上游格式问题，不回传任何字段值
      const fieldPaths = [
        ...new Set(
          parsed.error.issues
            .map((issue) => issue.path.join('.'))
            .filter((path) => path.length > 0),
        ),
      ].slice(0, 8)
      return reply.code(500).send({
        error: {
          code: 'INVALID_SNAPSHOT',
          message: fieldPaths.length
            ? `The data aggregator returned an invalid snapshot. Fields: ${fieldPaths.join(', ')}`
            : 'The data aggregator returned an invalid snapshot.',
        },
      })
    }
    return parsed.data
  })
}
