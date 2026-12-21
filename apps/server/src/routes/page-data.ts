import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Snapshot } from '@devtask/shared'
import type { PageDataCacheContext } from '../aggregator/page-data-cache.js'
import type { PageKind } from '../aggregator/snapshot.js'
import { invalidParameters } from './support.js'

/** 页面级路由依赖 */
export interface PageDataRouteDeps {
  /**
   * 页面级快照 provider（内部按页只构建必要段并处理缓存/同参去重）。
   * 页面接口只从结果中挑选本页字段，不重复实现聚合逻辑。
   */
  pageDataProvider: (
    page: PageKind,
    force?: boolean,
    context?: PageDataCacheContext,
  ) => Promise<Snapshot>
}

/** 手动刷新查询参数 */
const refreshQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
})

/** 需求详情路径参数 */
const storyDetailParamsSchema = z.object({ id: z.string().min(1) })

/**
 * 解析手动刷新参数。
 * @param query 原始查询参数
 * @returns 是否为强制刷新；参数非法时返回 undefined
 */
function parseRefresh(query: unknown): boolean | undefined {
  const parsed = refreshQuerySchema.safeParse(query)
  if (!parsed.success) return undefined
  return parsed.data.refresh === '1' || parsed.data.refresh === 'true'
}

/**
 * 注册页面级数据接口。
 * 各接口通过页面级 provider 只构建当前页所需段，仍复用同一批段构建函数，
 * 避免首屏等待与展示无关页面的数据。`/api/v1/snapshot` 保持兼容不动。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerPageDataRoutes(app: FastifyInstance, deps: PageDataRouteDeps): void {
  /**
   * 收件箱页：返回收件事项、需求、工作区流水线与快照时间。
   */
  app.get('/api/v1/pages/inbox', async (request, reply) => {
    const force = parseRefresh(request.query)
    if (force === undefined) return invalidParameters(reply)
    try {
      const snapshot = await deps.pageDataProvider('inbox', force)
      return {
        inbox: snapshot.inbox,
        requirements: snapshot.requirements,
        workspacePipelines: snapshot.workspacePipelines,
        openQuestions: snapshot.openQuestions,
        snapshotAt: snapshot.snapshotAt,
      }
    } catch (error) {
      request.log.error({ error }, 'Failed to build inbox page data')
      return reply.code(500).send({
        error: { code: 'PAGE_DATA_FAILED', message: 'Failed to build inbox page data.' },
      })
    }
  })

  /**
   * 定时页：返回定时任务、工作区流水线（归属分组所需）、需求（归属分组/编辑弹层所需）与快照时间。
   */
  app.get('/api/v1/pages/crons', async (request, reply) => {
    const force = parseRefresh(request.query)
    if (force === undefined) return invalidParameters(reply)
    try {
      const snapshot = await deps.pageDataProvider('crons', force)
      return {
        crons: snapshot.crons,
        workspacePipelines: snapshot.workspacePipelines,
        requirements: snapshot.requirements,
        snapshotAt: snapshot.snapshotAt,
      }
    } catch (error) {
      request.log.error({ error }, 'Failed to build crons page data')
      return reply.code(500).send({
        error: { code: 'PAGE_DATA_FAILED', message: 'Failed to build crons page data.' },
      })
    }
  })

  /**
   * 实例页：返回工作区流水线、需求与快照时间（实例页与看板共用的轻量上下文，不跑 runtime 段）。
   */
  app.get('/api/v1/pages/instances', async (request, reply) => {
    const force = parseRefresh(request.query)
    if (force === undefined) return invalidParameters(reply)
    try {
      const snapshot = await deps.pageDataProvider('instances', force)
      return {
        workspacePipelines: snapshot.workspacePipelines,
        requirements: snapshot.requirements,
        snapshotAt: snapshot.snapshotAt,
      }
    } catch (error) {
      request.log.error({ error }, 'Failed to build instances page data')
      return reply.code(500).send({
        error: { code: 'PAGE_DATA_FAILED', message: 'Failed to build instances page data.' },
      })
    }
  })

  /**
   * 发布门控页：返回 Harness 活跃流程、DevOps 通道状态与快照时间。
   * 通道对象只保留 devops，避免暴露其它通道的探测结果。
   */
  app.get('/api/v1/pages/release-gate', async (request, reply) => {
    const force = parseRefresh(request.query)
    if (force === undefined) return invalidParameters(reply)
    try {
      const snapshot = await deps.pageDataProvider('release-gate', force)
      const devops = snapshot.channels.devops
      return {
        harnessActive: snapshot.harnessActive,
        channels: devops ? { devops } : {},
        snapshotAt: snapshot.snapshotAt,
      }
    } catch (error) {
      request.log.error({ error }, 'Failed to build release-gate page data')
      return reply.code(500).send({
        error: { code: 'PAGE_DATA_FAILED', message: 'Failed to build release-gate page data.' },
      })
    }
  })

  /**
   * 需求详情抽屉：按需求 ID 返回该需求的缺陷、Harness 缺陷、待确认问题、需求子集与快照时间。
   */
  app.get('/api/v1/pages/stories/:id/detail', async (request, reply) => {
    const params = storyDetailParamsSchema.safeParse(request.params)
    const force = parseRefresh(request.query)
    if (!params.success || force === undefined) return invalidParameters(reply)
    const storyId = params.data.id
    try {
      const snapshot = await deps.pageDataProvider('detail', force, { storyId })
      return {
        bugs: snapshot.bugs.filter((item) => item.storyId === storyId),
        harnessBugs: snapshot.harnessBugs.filter((item) => item.storyId === storyId),
        openQuestions: snapshot.openQuestions.filter((item) => item.storyId === storyId),
        requirements: snapshot.requirements.filter((item) => item.storyId === storyId),
        snapshotAt: snapshot.snapshotAt,
      }
    } catch (error) {
      request.log.error({ error }, 'Failed to build story detail page data')
      return reply.code(500).send({
        error: { code: 'PAGE_DATA_FAILED', message: 'Failed to build story detail page data.' },
      })
    }
  })
}
