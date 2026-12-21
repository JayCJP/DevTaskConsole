import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  workspaceBindingRequestSchema,
  workspaceDeleteRequestSchema,
  workspaceInitializationResumeRequestSchema,
  workspaceMergeRequestCreateRequestSchema,
  workspaceProjectRemoveRequestSchema,
  type RepositoryCandidate,
} from '@devtask/shared'
import type { TapdAdapter } from '../integrations/tapd.js'
import type { ApplicationMappingStore } from '../integrations/application-mappings.js'
import type { GitLabAdapter } from '../integrations/gitlab.js'
import type { ConsoleSettingsView } from '../settings/console-settings-adapter.js'
import type { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import {
  deleteWorkspace,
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
import {
  captureWorkspaceCleanup,
  cleanupCapturedWorkspaceService,
  type WorkspaceCleanupDeps,
} from '../workspaces/ownership-cleanup.js'
import { resolveSourceRoot } from '../workspaces/repository-candidates.js'
import { syncWorkspaceRegistry } from '../workspaces/scan-sync.js'
import { invalidParameters } from './support.js'

/** 工作区路由依赖 */
export interface WorkspaceRouteDeps {
  /** 工作区根目录 */
  workspacesRoot: string
  /** 控制台配置视图（底层为 app_settings）；候选项目扫描根目录从此读取 */
  settings: ConsoleSettingsView
  /** 候选项目 provider（始终实时扫描；单飞只做并发去重，不接受无效的 force 参数） */
  candidateProvider: (sourceRoot: string) => Promise<RepositoryCandidate[]>
  /** 工作区绑定存储 */
  bindings: WorkspaceBindingStore
  /** TAPD 适配器；候选需求列表从此处读取 */
  tapd: Pick<TapdAdapter, 'listOwnedStories'>
  /** 工作区初始化器 */
  initializer: WorkspaceInitializer
  /** GitLab 适配器；创建合并请求时使用 */
  gitLab: GitLabAdapter
  /** 应用映射；创建合并请求时解析项目 */
  applicationMappings: ApplicationMappingStore
  /** Story 服务监督器；删除工作区/解绑时联动停止并删除关联服务注册 */
  supervisor: Pick<StoryServiceSupervisor, 'get' | 'stop' | 'remove'>
  /** 工作区写操作成功后回调（失效收件箱/实例页页面缓存） */
  onWorkspaceChanged?: () => void
}

/**
 * 构造工作区实例清理依赖：HTTP 与 MCP 共用同一归属核验与清理实现。
 * @param deps 工作区路由依赖
 * @returns 清理依赖
 */
function cleanupDepsOf(deps: WorkspaceRouteDeps): WorkspaceCleanupDeps {
  return {
    workspacesRoot: deps.workspacesRoot,
    bindings: deps.bindings,
    supervisor: deps.supervisor,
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
      // 候选仓库本身始终实时扫描；refresh 参数保留仅为兼容既有调用方，不影响扫描行为
      const query = z.object({ refresh: z.enum(['0', '1']).optional() }).safeParse(request.query)
      if (!query.success) return invalidParameters(reply)
      const sourceRoot = await resolveSourceRoot(await deps.settings.get())
      return await deps.candidateProvider(sourceRoot)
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
    const query = z.object({ refresh: z.enum(['0', '1']).optional() }).safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    try {
      if (query.data.refresh === '1') {
        // 手动刷新：重扫磁盘并同步写 DB；不完整或写库失败显式返回 503，不返回部分结果
        return await syncWorkspaceRegistry(
          deps.workspacesRoot,
          deps.bindings,
          (message) => request.log.warn(message),
          {
            entry: 'HTTP 手动刷新',
            ...(deps.onWorkspaceChanged ? { onChanged: deps.onWorkspaceChanged } : {}),
          },
        )
      }
      // 常规读：直接读 DB 派生数据，不扫盘、不写库
      return await deps.bindings.listWorkspaceSummaries()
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
      // 主操作前捕获绑定、工作区路径/项目、本地需求身份与实例登记：
      // 预取失败不阻断删除，只产生告警；归属不明时保留注册。
      const captureWarnings: string[] = []
      const captureLogs: string[] = []
      const captured = await captureWorkspaceCleanup(
        cleanupDepsOf(deps),
        { workspaceName: params.data.name },
        captureWarnings,
        captureLogs,
      )
      const result = await deleteWorkspace(deps.workspacesRoot, params.data.name)
      result.warnings.push(...captureWarnings)
      result.logs.push(...captureLogs)
      // 目录已删除，定点清理 DB 行，避免工作区列表残留
      await deps.bindings.deleteWorkspaceByName(params.data.name)
      // 主操作完成后按捕获目标清理实例；失败只告警，不回滚已删的工作区
      await cleanupCapturedWorkspaceService(
        cleanupDepsOf(deps),
        captured,
        result.warnings,
        result.logs,
      )
      // 工作区已变化：失效收件箱/实例页页面缓存
      deps.onWorkspaceChanged?.()
      return result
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
      // 绑定按用户提供的 ID 原样记录：不做远程父子解析，也不改写为父需求 ID。
      // 子需求到父需求的归并由看板聚合层负责，绑定关系始终指向用户实际粘贴的需求。
      const tapdStoryId = normalizeTapdStoryId(body.data.tapdStoryId)
      const tapdUrl = body.data.tapdUrl
      // 绑定目标必须是 DB 中已登记的工作区（启动/刷新时同步），避免保存指向空目录的映射；
      // 绑定写入不再触发磁盘扫描
      let workspaces = await deps.bindings.listWorkspaceSummaries()
      let target = workspaces.find((workspace) => workspace.name === body.data.workspaceName)
      if (!target) {
        // DB 未命中时兜底扫盘再查：工作区刚创建、派生表尚未同步时仍可绑定；
        // 扫盘异常吞掉并保持原有 404 WORKSPACE_NOT_FOUND 契约。
        try {
          await syncWorkspaceRegistry(
            deps.workspacesRoot,
            deps.bindings,
            (message) => request.log.warn(message),
            {
              entry: 'HTTP 绑定补扫',
              ...(deps.onWorkspaceChanged ? { onChanged: deps.onWorkspaceChanged } : {}),
            },
          )
          workspaces = await deps.bindings.listWorkspaceSummaries()
          target = workspaces.find((workspace) => workspace.name === body.data.workspaceName)
        } catch {
          // 保持原 404 返回
        }
      }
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
      // 绑定变化可能影响收件箱需求与流水线上下文：失效页面缓存
      deps.onWorkspaceChanged?.()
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
      // 重复解绑已不存在的绑定属于无变化操作，不触发页面失效
      let hadBinding = true
      try {
        hadBinding = (await deps.bindings.list()).some(
          (item) => item.tapdStoryId === params.data.tapdStoryId,
        )
      } catch {
        // 读取失败时保持保守：主操作若成功仍失效
      }
      // 解绑前捕获绑定、工作区路径/项目、本地需求与实例登记，再执行解绑主操作
      const warnings: string[] = []
      const logs: string[] = []
      const captured = await captureWorkspaceCleanup(
        cleanupDepsOf(deps),
        { tapdStoryId: params.data.tapdStoryId },
        warnings,
        logs,
      )
      const bindings = await deps.bindings.remove(params.data.tapdStoryId)
      await cleanupCapturedWorkspaceService(cleanupDepsOf(deps), captured, warnings, logs)
      if (hadBinding) deps.onWorkspaceChanged?.()
      return { bindings, warnings, logs }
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
      // 初始化任务仅已提交（202，尚未落盘）：不提前失效页面缓存；
      // 由任务成功后的异步同步在派生数据变化提交后触发失效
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
    // 仅返回任务状态；页面失效由初始化成功后的异步同步在内容变化提交后触发
    // （返回 202 接受或仅任务终态不提前失效）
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
        workspaces: () => deps.bindings.listWorkspaceSummaries(),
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
