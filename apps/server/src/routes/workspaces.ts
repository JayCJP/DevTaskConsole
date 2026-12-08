import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  defaultTapdWorkspaceId,
  workspaceBindingRequestSchema,
  workspaceDeleteRequestSchema,
  workspaceInitializationResumeRequestSchema,
  workspaceMergeRequestCreateRequestSchema,
  workspaceProjectRemoveRequestSchema,
  type RepositoryCandidate,
} from '@devtask/shared'
import type { BoardCacheLike } from '../aggregator/board-cache.js'
import type { TapdAdapter } from '../integrations/tapd.js'
import type { ApplicationMappingStore } from '../integrations/application-mappings.js'
import type { GitLabAdapter } from '../integrations/gitlab.js'
import type { SettingsStore } from '../settings/settings-store.js'
import {
  deleteWorkspace,
  listWorkspaces,
  WorkspaceNotFoundError,
  WorkspaceRegistryInputError,
} from '../workspaces/registry.js'
import {
  WorkspaceConflictError,
  WorkspaceDependencyError,
  WorkspaceInitializer,
  WorkspaceInputError,
  WorkspaceJobNotFoundError,
} from '../workspaces/initializer.js'
import { createWorkspaceMergeRequests } from '../workspaces/merge-requests.js'
import {
  normalizeTapdStoryId,
  WorkspaceBindingConflictError,
  WorkspaceBindingInputError,
  WorkspaceBindingStore,
} from '../workspaces/bindings.js'
import { resolveSourceRoot } from '../workspaces/repository-candidates.js'
import { invalidParameters } from './support.js'

/** 工作区路由依赖 */
export interface WorkspaceRouteDeps {
  /** 工作区根目录 */
  workspacesRoot: string
  /** 控制台配置；候选项目扫描根目录从此读取 */
  settings: SettingsStore
  /** 候选项目 provider（已套缓存与单飞） */
  candidateProvider: (sourceRoot: string, force?: boolean) => Promise<RepositoryCandidate[]>
  /** 工作区绑定存储 */
  bindings: WorkspaceBindingStore
  /** TAPD 适配器；绑定时把子需求解析为父需求 */
  tapd: Pick<TapdAdapter, 'listOwnedStories' | 'resolveParentStoryId'>
  /** 工作区初始化器 */
  initializer: WorkspaceInitializer
  /** GitLab 适配器；创建合并请求时使用 */
  gitLab: GitLabAdapter
  /** 应用映射；创建合并请求时解析项目 */
  applicationMappings: ApplicationMappingStore
  /** 看板缓存；绑定增删后递增代数，使普通刷新不再命中旧绑定数据 */
  boardCache: BoardCacheLike
}

/**
 * 绑定变更后让看板缓存失效。
 * 缓存失只是加速手段，失败时只记日志、不影响已成功的绑定写入。
 * @param boardCache 看板缓存失效器
 * @param request Fastify 请求，用于写错误日志
 * @returns Promise<void>
 */
async function invalidateBoardCache(
  boardCache: BoardCacheLike,
  request: FastifyRequest,
): Promise<void> {
  try {
    await boardCache.invalidate()
  } catch (error) {
    request.log.error(
      { code: 'BOARD_CACHE_INVALIDATE_FAILED', error },
      'Unable to invalidate board cache after workspace binding change',
    )
  }
}

/** 工作区名参数 */
const workspaceNameParamsSchema = z.object({ name: z.string().min(1).max(200) })

/** 初始化任务 ID 参数（UUID） */
const initJobParamsSchema = z.object({ jobId: z.string().uuid() })

/**
 * 注册工作区全生命周期路由：候选、列表、删除、绑定、初始化与合并请求。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerWorkspaceRoutes(app: FastifyInstance, deps: WorkspaceRouteDeps): void {
  app.get('/api/v1/workspaces/candidates', async (request, reply) => {
    try {
      const query = z.object({ refresh: z.enum(['0', '1']).optional() }).safeParse(request.query)
      if (!query.success) return invalidParameters(reply)
      const sourceRoot = await resolveSourceRoot(await deps.settings.get())
      return await deps.candidateProvider(sourceRoot, query.data.refresh === '1')
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'UNKNOWN'
      request.log.error({ code }, 'Unable to list repository candidates')
      return reply.code(503).send({
        error: {
          code: 'SOURCE_ROOT_UNAVAILABLE',
          message: 'The configured source repository root is unavailable.',
        },
      })
    }
  })

  app.get('/api/v1/workspaces', async (request, reply) => {
    try {
      return await listWorkspaces(deps.workspacesRoot)
    } catch (error) {
      request.log.error({ code: 'WORKSPACE_LIST_FAILED' }, 'Unable to list workspaces')
      return reply.code(503).send({
        error: {
          code: 'WORKSPACE_LIST_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Unable to list workspaces.',
        },
      })
    }
  })

  app.delete('/api/v1/workspaces/:name', async (request, reply) => {
    const params = workspaceNameParamsSchema.safeParse(request.params)
    const body = workspaceDeleteRequestSchema.safeParse(request.body)
    if (!params.success) return invalidParameters(reply)
    if (!body.success) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_CONFIRMATION',
          message: '请输入“确认删除”后才允许删除工作区。',
        },
      })
    }
    try {
      return await deleteWorkspace(deps.workspacesRoot, params.data.name)
    } catch (error) {
      if (error instanceof WorkspaceNotFoundError) {
        return reply.code(404).send({
          error: { code: 'WORKSPACE_NOT_FOUND', message: error.message },
        })
      }
      if (error instanceof WorkspaceRegistryInputError) {
        return reply.code(400).send({
          error: { code: 'INVALID_WORKSPACE_REQUEST', message: error.message },
        })
      }
      request.log.error({ code: 'WORKSPACE_DELETE_FAILED' }, 'Unable to delete workspace')
      return reply.code(503).send({
        error: {
          code: 'WORKSPACE_DELETE_FAILED',
          message: error instanceof Error ? error.message : 'Unable to delete workspace.',
        },
      })
    }
  })

  // 从工作区移除指定项目：返回 202 + 初始化任务，前端轮询 /initialize/:jobId
  app.post('/api/v1/workspaces/:name/remove', async (request, reply) => {
    const params = workspaceNameParamsSchema.safeParse(request.params)
    const body = workspaceProjectRemoveRequestSchema.safeParse(request.body)
    if (!params.success) return invalidParameters(reply)
    if (!body.success) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_CONFIRMATION',
          message: '请输入“确认移除”后才允许移除项目。',
        },
      })
    }
    try {
      const job = await deps.initializer.startRemoval({
        workspaceName: params.data.name,
        repositoryNames: body.data.repositoryNames,
        confirmText: body.data.confirmText,
      })
      return reply.code(202).send(job)
    } catch (error) {
      return workspaceInitializationError(request, reply, error)
    }
  })

  app.get('/api/v1/workspace-bindings', async (request, reply) => {
    try {
      return await deps.bindings.list()
    } catch (error) {
      request.log.error(
        { code: 'WORKSPACE_BINDING_LIST_FAILED' },
        'Unable to list workspace bindings',
      )
      return reply.code(503).send({
        error: {
          code: 'WORKSPACE_BINDING_LIST_FAILED',
          message: error instanceof Error ? error.message : 'Unable to list workspace bindings.',
        },
      })
    }
  })

  app.put('/api/v1/workspace-bindings', async (request, reply) => {
    const body = workspaceBindingRequestSchema.safeParse(request.body)
    if (!body.success) return invalidParameters(reply)
    try {
      const normalizedId = normalizeTapdStoryId(body.data.tapdStoryId)
      // 工作区绑定统一挂在父需求上：粘贴子需求链接时解析为其父需求 ID
      const tapdStoryId = await deps.tapd.resolveParentStoryId(normalizedId)
      const tapdUrl =
        tapdStoryId === normalizedId
          ? body.data.tapdUrl
          : `https://www.tapd.cn/${defaultTapdWorkspaceId}/prong/stories/view/${tapdStoryId}`
      // 绑定目标必须是一个真实存在的工作区，避免保存指向空目录的映射
      const workspaces = await listWorkspaces(deps.workspacesRoot)
      const target = workspaces.find((workspace) => workspace.name === body.data.workspaceName)
      if (!target) {
        return reply.code(404).send({
          error: {
            code: 'WORKSPACE_NOT_FOUND',
            message: `工作区不存在或未被 *.code-workspace 声明：${body.data.workspaceName}`,
          },
        })
      }
      const bindings = await deps.bindings.upsert({
        tapdStoryId,
        workspaceName: target.name,
        ...(body.data.storyTitle ? { storyTitle: body.data.storyTitle } : {}),
        ...(tapdUrl ? { tapdUrl } : {}),
      })
      // 绑定关系已落盘，让看板缓存失效：下一次普通刷新即可拿到新绑定，
      // 不依赖前端 force 或就地更新，避免其它标签页仍看到旧数据。
      await invalidateBoardCache(deps.boardCache, request)
      return bindings
    } catch (error) {
      if (error instanceof WorkspaceBindingConflictError) {
        return reply.code(409).send({
          error: { code: 'WORKSPACE_BINDING_CONFLICT', message: error.message },
        })
      }
      if (error instanceof WorkspaceBindingInputError) {
        return reply.code(400).send({
          error: { code: 'INVALID_WORKSPACE_BINDING', message: error.message },
        })
      }
      if (error instanceof WorkspaceRegistryInputError) {
        return reply.code(503).send({
          error: { code: 'WORKSPACE_LIST_UNAVAILABLE', message: error.message },
        })
      }
      request.log.error(
        { code: 'WORKSPACE_BINDING_SAVE_FAILED' },
        'Unable to save workspace binding',
      )
      return reply.code(503).send({
        error: {
          code: 'WORKSPACE_BINDING_SAVE_FAILED',
          message: error instanceof Error ? error.message : 'Unable to save workspace binding.',
        },
      })
    }
  })

  app.delete('/api/v1/workspace-bindings/:tapdStoryId', async (request, reply) => {
    const params = z.object({ tapdStoryId: z.string().min(1).max(200) }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    try {
      const bindings = await deps.bindings.remove(params.data.tapdStoryId)
      // 解绑同样改变看板派生数据，失效缓存保证普通刷新不再显示旧绑定
      await invalidateBoardCache(deps.boardCache, request)
      return bindings
    } catch (error) {
      request.log.error(
        { code: 'WORKSPACE_BINDING_DELETE_FAILED' },
        'Unable to remove workspace binding',
      )
      return reply.code(503).send({
        error: {
          code: 'WORKSPACE_BINDING_DELETE_FAILED',
          message: error instanceof Error ? error.message : 'Unable to remove workspace binding.',
        },
      })
    }
  })

  app.post('/api/v1/workspaces/initialize/preview', async (request, reply) => {
    try {
      return await deps.initializer.preview(request.body)
    } catch (error) {
      return workspaceInitializationError(request, reply, error)
    }
  })

  app.post('/api/v1/workspaces/initialize', async (request, reply) => {
    try {
      const job = await deps.initializer.start(request.body)
      return reply.code(202).send(job)
    } catch (error) {
      return workspaceInitializationError(request, reply, error)
    }
  })

  app.get('/api/v1/workspaces/initialize/:jobId', async (request, reply) => {
    const params = initJobParamsSchema.safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const job = await deps.initializer.getJob(params.data.jobId)
    if (!job)
      return reply.code(404).send({
        error: {
          code: 'WORKSPACE_JOB_NOT_FOUND',
          message: 'Workspace initialization job was not found.',
        },
      })
    return job
  })

  app.post('/api/v1/workspaces/initialize/:jobId/resume', async (request, reply) => {
    const params = initJobParamsSchema.safeParse(request.params)
    const body = workspaceInitializationResumeRequestSchema.safeParse(request.body)
    if (!params.success) return invalidParameters(reply)
    if (!body.success) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_CONFIRMATION',
          message: '续跑会以同一参数重新执行脚本，需要明确确认后才允许发起。',
        },
      })
    }
    try {
      return await deps.initializer.resume(params.data.jobId)
    } catch (error) {
      if (error instanceof WorkspaceJobNotFoundError) {
        return reply
          .code(404)
          .send({ error: { code: 'WORKSPACE_JOB_NOT_FOUND', message: error.message } })
      }
      return workspaceInitializationError(request, reply, error)
    }
  })

  // 工作区创建合并请求：源分支取各项目当前检出分支，目标分支限定为约定的基线分支；
  // 不传 projects 时对工作区全部项目创建，传了则只处理指定项目（一键创建即不传）
  app.post('/api/v1/workspaces/:name/merge-requests', async (request, reply) => {
    const params = workspaceNameParamsSchema.safeParse(request.params)
    const body = workspaceMergeRequestCreateRequestSchema.safeParse(request.body)
    if (!params.success || !body.success) return invalidParameters(reply)
    try {
      return await createWorkspaceMergeRequests(deps.workspacesRoot, params.data.name, body.data, {
        gitlab: deps.gitLab,
        mappings: deps.applicationMappings,
      })
    } catch (error) {
      if (error instanceof WorkspaceNotFoundError) {
        return reply
          .code(404)
          .send({ error: { code: 'WORKSPACE_NOT_FOUND', message: error.message } })
      }
      request.log.error(
        { code: 'WORKSPACE_MERGE_REQUEST_FAILED' },
        'Unable to create workspace merge requests',
      )
      return reply.code(502).send({
        error: {
          code: 'WORKSPACE_MERGE_REQUEST_UNAVAILABLE',
          message: error instanceof Error ? error.message : '创建工作区合并请求失败。',
        },
      })
    }
  })
}

/**
 * 映射工作区初始化相关错误。
 * 入参非法 → 400；任务冲突 → 409；依赖缺失与其它 → 503。
 * @param request Fastify 请求
 * @param reply Fastify 响应
 * @param error 原始错误
 * @returns 已发送的响应
 */
function workspaceInitializationError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof WorkspaceInputError) {
    return reply
      .code(400)
      .send({ error: { code: 'INVALID_WORKSPACE_REQUEST', message: error.message } })
  }
  if (error instanceof WorkspaceConflictError) {
    return reply
      .code(409)
      .send({ error: { code: 'WORKSPACE_JOB_CONFLICT', message: error.message } })
  }
  const dependency = error instanceof WorkspaceDependencyError
  const code = dependency
    ? 'WORKSPACE_DEPENDENCY_UNAVAILABLE'
    : 'WORKSPACE_INITIALIZATION_UNAVAILABLE'
  const message = error instanceof Error ? error.message : 'Workspace initialization failed.'
  request.log.error({ code }, 'Workspace initialization request failed')
  return reply.code(503).send({ error: { code, message } })
}
