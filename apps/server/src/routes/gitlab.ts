import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { GitLabAdapter } from '../integrations/gitlab.js'
import { relayUpstreamRead } from './errors.js'
import { invalidParameters } from './support.js'

/** GitLab 路由依赖 */
export interface GitLabRouteDeps {
  /** GitLab 适配器 */
  gitLab: GitLabAdapter
}

/** GitLab 项目 ID 参数 */
const projectParamsSchema = z.object({ projectId: z.coerce.number().int().positive() })

/** GitLab MR 标识参数（项目 ID + MR iid） */
const mergeRequestParamsSchema = z.object({
  projectId: z.coerce.number().int().positive(),
  iid: z.string().min(1).max(100),
})

/**
 * 注册 GitLab 只读路由：项目搜索与 MR 查询。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerGitLabRoutes(app: FastifyInstance, deps: GitLabRouteDeps): void {
  app.get('/api/v1/gitlab/projects', async (request, reply) => {
    const query = z.object({ search: z.string().min(1).max(200) }).safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'GitLab', () =>
      deps.gitLab.findProjects(query.data.search),
    )
  })

  app.get('/api/v1/gitlab/projects/:projectId/merge-requests', async (request, reply) => {
    const params = projectParamsSchema.safeParse(request.params)
    const query = z.object({ sourceBranch: z.string().min(1).max(250) }).safeParse(request.query)
    if (!params.success || !query.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'GitLab', () =>
      deps.gitLab.listMergeRequests(params.data.projectId, query.data.sourceBranch),
    )
  })

  app.get('/api/v1/gitlab/projects/:projectId/merge-requests/:iid', async (request, reply) => {
    const params = mergeRequestParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'GitLab', () =>
      deps.gitLab.getMergeRequestDetails(params.data.projectId, params.data.iid),
    )
  })

  app.get(
    '/api/v1/gitlab/projects/:projectId/merge-requests/:iid/diff-summary',
    async (request, reply) => {
      const params = mergeRequestParamsSchema.safeParse(request.params)
      if (!params.success) return invalidParameters(reply)
      return relayUpstreamRead(request, reply, 'GitLab', () =>
        deps.gitLab.getMergeRequestDiffSummary(params.data.projectId, params.data.iid),
      )
    },
  )
}
