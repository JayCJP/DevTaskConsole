import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { snapshotSchema } from '@devtask/shared'
import type { SnapshotSegment } from '../aggregator/snapshot.js'
import { invalidParameters } from './support.js'

/** 快照路由依赖 */
export interface SnapshotRouteDeps {
  /** 快照 provider（已套磁盘缓存与单飞） */
  snapshotProvider: (force?: boolean, segments?: SnapshotSegment[]) => Promise<unknown>
}

/** 快照查询参数 */
const snapshotQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
  segments: z.string().trim().optional(),
})

/**
 * 注册快照路由。
 *
 * - `refresh=1|true`：用户手动刷新，重建全部缓存段并刷新连通性
 * - `segments=local[,tapd]`：按段定向失效，仅重建指定段、其余复用缓存；
 *   pipeline/inbox 的数据只依赖 local+runtime，刷新它们时传 segments=local 即可避开 TAPD 远端请求
 *
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerSnapshotRoutes(app: FastifyInstance, deps: SnapshotRouteDeps): void {
  app.get('/api/v1/snapshot', async (request, reply) => {
    const query = snapshotQuerySchema.safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    // segments 白名单校验：仅接受 local/tapd，去重后传入 provider
    const segments = query.data.segments
      ? [...new Set(query.data.segments.split(',').map((s) => s.trim()))]
      : undefined
    if (segments && segments.some((s) => s !== 'local' && s !== 'tapd'))
      return invalidParameters(reply)
    const force = query.data.refresh === '1' || query.data.refresh === 'true'
    // 仅在按段刷新时传第二参数，保持普通刷新调用形态不变（兼容注入的 provider 测试替身）
    const snapshot = segments
      ? await deps.snapshotProvider(force, segments as SnapshotSegment[])
      : await deps.snapshotProvider(force)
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
