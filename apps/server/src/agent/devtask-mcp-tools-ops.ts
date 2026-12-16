import { resolve } from 'node:path'
import { tool } from '@tencent-ai/agent-sdk'
import { z } from 'zod'
import {
  buildEnvironmentSchema,
  buildEnvironmentSpecs,
  buildTriggerResultSchema,
  cronCreateRequestSchema,
  cronExecutionStatusSchema,
  cronModeSchema,
  deployEnvironments,
  deployMultipleRequestSchema,
  deployMultipleResultSchema,
  mergeRequestTargetBranchSchema,
  validateCronExpression,
} from '@devtask/shared'
import { mergeCronFacts } from '../aggregator/cron-merge.js'
import { isDevOpsSessionExpired } from '../integrations/devops.js'
import { checkHarnessGate } from '../routes/gate.js'
import { storyIdSchema } from '../routes/schemas.js'
import { extractJob } from '../services/codebuddy-api.js'
import { createWorkspaceMergeRequests } from '../workspaces/merge-requests.js'
import { WorkspaceNotFoundError } from '../workspaces/registry.js'
import {
  extractBuildNumber,
  extractTaskId,
  locateCronTask,
  mcpError,
  mcpOk,
  McpToolDomainError,
  messageOf,
  publicStoryService,
  requireCronStory,
  requireRunningService,
  type DevtaskMcpDeps,
} from './devtask-mcp-helpers.js'
import { pauseOwnedCronTasks, resumePausedCronTasks } from '../services/cron/cron-lifecycle.js'
import type { DevtaskToolList } from './devtask-mcp-tools-core.js'

/**
 * 统一转换领域错误与普通异常为 MCP 结构化错误。
 * @param error 捕获到的异常
 * @param fallbackCode 默认错误码
 * @param fallbackMessage 默认错误文案
 * @returns MCP 错误结果
 */
function handleToolError(error: unknown, fallbackCode: string, fallbackMessage: string) {
  if (error instanceof McpToolDomainError) {
    return mcpError(error.code, error.message, error.details)
  }
  return mcpError(fallbackCode, messageOf(error, fallbackMessage))
}

/**
 * 构造实例生命周期、定时巡检、GitLab 与 DevOps（含安全闸门）相关的 `devtask` MCP 工具集。
 *
 * 严格遵守 Out of Scope 边界：
 * - 不暴露单需求实例内部 Job（创建/回复/停止/transcript）工具；
 * - 不暴露超出既有适配器的 GitLab 写接口（合并/审批/评论/Pipeline/分支）；
 * - DevOps 构建与批量部署严格复用 `checkHarnessGate`（`HARNESS_PHASE_GATE`）与 `deployEnvironments` 白名单。
 *
 * @param deps 进程内业务依赖
 * @returns 工具定义数组
 */
export function buildOpsDevtaskTools(deps: DevtaskMcpDeps): DevtaskToolList {
  // === 1. 实例生命周期与健康事件（不含实例内部 Job） ===

  const listInstancesTool = tool(
    'list_instances',
    '查询所有已登记需求实例的当前运行状态、端口与工作区路径（不包含实例内部 Job 列表）。',
    {},
    async () => {
      try {
        const services = await deps.storyServiceSupervisor.inspectAll()
        return mcpOk({
          instances: services.map(publicStoryService),
          total: services.length,
        })
      } catch (error) {
        return mcpError('INSTANCE_LIST_FAILED', messageOf(error, '读取实例列表失败。'))
      }
    },
  )

  const getInstanceStatusTool = tool(
    'get_instance_status',
    '查询单个需求的 CodeBuddy 实例实时状态与端口。',
    {
      storyId: storyIdSchema.describe('需求 storyId'),
    },
    async (args) => {
      try {
        const service = await deps.storyServiceSupervisor.inspect(args.storyId)
        if (!service) {
          return mcpError('STORY_SERVICE_NOT_FOUND', `需求 ${args.storyId} 尚未登记实例。`)
        }
        return mcpOk(publicStoryService(service))
      } catch (error) {
        return mcpError('INSTANCE_STATUS_FAILED', messageOf(error, '查询实例状态失败。'))
      }
    },
  )

  const listServiceEventsTool = tool(
    'list_service_events',
    '查询实例运行期健康监督事件（自动重启、故障告警、恢复记录）。',
    {
      limit: z.number().int().min(1).max(200).optional().describe('最多返回条数，默认 50'),
    },
    async (args) => {
      try {
        const events = deps.serviceMonitor?.list(args.limit) ?? []
        return mcpOk({ events, total: events.length })
      } catch (error) {
        return mcpError('SERVICE_EVENTS_FAILED', messageOf(error, '查询实例健康事件失败。'))
      }
    },
  )

  const startInstanceTool = tool(
    'start_instance',
    '启动指定需求的本地 CodeBuddy 实例（低风险本地动作，自动放行；要求需求已关联本地工作区）。',
    {
      storyId: storyIdSchema.describe('需求 storyId'),
    },
    async (args) => {
      try {
        const snapshot = await deps.snapshotProvider(false)
        const requirement = snapshot.requirements.find((item) => item.storyId === args.storyId)
        if (!requirement?.workspacePath) {
          return mcpError(
            'STORY_WORKSPACE_UNAVAILABLE',
            `需求 ${args.storyId} 尚未关联本地工作区，请先初始化并关联工作区。`,
          )
        }
        const service = await deps.storyServiceSupervisor.ensureRunning(
          requirement.storyId,
          resolve(deps.workspacesRoot, requirement.workspacePath),
          deps.workspacesRoot,
        )
        return mcpOk(publicStoryService(service))
      } catch (error) {
        return mcpError('STORY_SERVICE_START_FAILED', messageOf(error, '启动实例失败。'))
      }
    },
  )

  const stopInstanceTool = tool(
    'stop_instance',
    '停止指定需求的本地 CodeBuddy 实例（停服前自动暂停其归属的定时巡检，失败自动补偿恢复）。需经人工审批后执行。',
    {
      storyId: storyIdSchema.describe('需求 storyId'),
    },
    async (args) => {
      try {
        const service = await deps.storyServiceSupervisor.inspect(args.storyId)
        if (!service) {
          return mcpError('STORY_SERVICE_NOT_FOUND', `需求 ${args.storyId} 尚未登记实例。`)
        }
        const lifecycle = { mappings: deps.cronMappings, client: deps.scheduledTasks }
        const pause = await pauseOwnedCronTasks(
          lifecycle,
          args.storyId,
          service.port,
          service.status === 'running',
          '实例不在运行态，无法暂停其定时巡检；这些定时巡检可能仍会按原计划触发。',
        )
        let stopped
        try {
          stopped = await deps.storyServiceSupervisor.stop(args.storyId)
        } catch (error) {
          const restored = await resumePausedCronTasks(lifecycle, service.port, pause.paused)
          return mcpError(
            'STORY_SERVICE_STOP_FAILED',
            `${messageOf(error)}（已尝试恢复 ${restored}/${pause.paused.length} 个被暂停的定时巡检，请确认后再重试。）`,
          )
        }
        return mcpOk({
          storyId: stopped.storyId,
          status: stopped.status,
          pausedTasks: pause.paused,
          warnings: pause.warnings,
        })
      } catch (error) {
        return mcpError('STORY_SERVICE_STOP_FAILED', messageOf(error, '停止实例失败。'))
      }
    },
  )

  const removeInstanceTool = tool(
    'remove_instance',
    '注销指定需求的实例登记（要求实例已停止且端口释放）。需经人工审批后执行。',
    {
      storyId: storyIdSchema.describe('需求 storyId'),
    },
    async (args) => {
      try {
        const removed = await deps.storyServiceSupervisor.remove(args.storyId)
        const mappings = (await deps.cronMappings.list()).filter(
          (mapping) => mapping.storyId === args.storyId,
        )
        return mcpOk({
          storyId: removed.storyId,
          removed: true,
          boundTasks: mappings.map((mapping) => mapping.taskId),
        })
      } catch (error) {
        return mcpError('STORY_SERVICE_REMOVE_FAILED', messageOf(error, '注销实例失败。'))
      }
    },
  )

  // === 2. 定时巡检查询与管理/派发 ===

  const listCronsTool = tool(
    'list_crons',
    '查询定时巡检列表（指定 storyId 且实例运行中时自动合并实时运行态）。',
    {
      storyId: z.string().trim().min(1).max(200).optional().describe('按需求 storyId 过滤'),
    },
    async (args) => {
      try {
        const facts = await deps.cronFactsProvider()
        const localCrons = args.storyId
          ? facts.crons.filter((cron) => cron.storyId === args.storyId)
          : facts.crons
        if (!args.storyId) {
          return mcpOk({ source: 'file', tasks: localCrons, total: localCrons.length })
        }
        const service = await deps.storyServiceSupervisor.inspect(args.storyId)
        if (!service || service.status !== 'running') {
          return mcpOk({
            source: 'file',
            tasks: localCrons,
            total: localCrons.length,
            warning: '该需求的实例未运行，展示的是本地定时巡检文件中的数据。',
          })
        }
        try {
          const bound = localCrons.find((cron) => cron.ownerSessionId || cron.sessionId)
          const sessionId = await deps.scheduledTasks.resolveSessionId(
            service.port,
            service.cwd,
            bound?.ownerSessionId ?? bound?.sessionId,
          )
          const tasks = await deps.scheduledTasks.list(service.port, { sessionId })
          const workspacePath = facts.requirements.find(
            (item) => item.storyId === args.storyId,
          )?.workspacePath
          const merged = mergeCronFacts(
            localCrons,
            [
              {
                storyId: args.storyId,
                ...(workspacePath ? { workspacePath } : {}),
                tasks,
              },
            ],
            await deps.cronMappings.list(),
          )
          return mcpOk({ source: 'api', tasks: merged, total: merged.length })
        } catch (error) {
          return mcpOk({
            source: 'file',
            tasks: localCrons,
            total: localCrons.length,
            warning: `定时巡检实时接口不可用，已回退本地文件：${messageOf(error)}`,
          })
        }
      } catch (error) {
        return handleToolError(error, 'CRON_LIST_FAILED', '查询定时巡检列表失败。')
      }
    },
  )

  const listCronExecutionsTool = tool(
    'list_cron_executions',
    '查询指定定时巡检任务的执行记录（API 优先、本地文件兜底）。',
    {
      taskId: z.string().trim().min(1).max(200).describe('定时巡检任务 ID'),
      limit: z.number().int().min(1).max(100).optional().describe('返回条数上限'),
      status: cronExecutionStatusSchema.optional().describe('按执行状态过滤'),
      from: z.number().int().nonnegative().optional().describe('起始时间戳'),
      to: z.number().int().nonnegative().optional().describe('结束时间戳'),
      query: z.string().max(200).optional().describe('关键词过滤'),
      cursor: z.string().max(500).optional().describe('分页游标'),
      sessionId: z.string().max(200).optional().describe('可选 sessionId'),
    },
    async (args) => {
      try {
        const located = await locateCronTask(deps, args.taskId)
        const service = located.storyId
          ? await deps.storyServiceSupervisor.inspect(located.storyId)
          : undefined
        const port = service?.status === 'running' ? service.port : undefined
        const sessionId =
          service?.status === 'running'
            ? await deps.scheduledTasks.resolveSessionId(
                service.port,
                service.cwd,
                args.sessionId ?? located.cron.ownerSessionId ?? located.cron.sessionId,
              )
            : undefined
        const { taskId, ...restQuery } = args
        const page = await deps.cronExecutions.read({
          taskId,
          ...(port !== undefined ? { port } : {}),
          ...(located.directory ? { taskDirectory: located.directory } : {}),
          query: { ...restQuery, ...(sessionId ? { sessionId } : {}) },
        })
        return mcpOk(page)
      } catch (error) {
        return handleToolError(error, 'CRON_EXECUTIONS_FAILED', '查询定时巡检执行记录失败。')
      }
    },
  )

  const createCronTool = tool(
    'create_cron',
    '为指定需求的运行中实例创建定时巡检任务（自动校验 cron 表达式并禁止 0 分与 30 分）。需经人工审批后执行。',
    cronCreateRequestSchema.shape,
    async (args) => {
      const validation = validateCronExpression(args.cron)
      if (!validation.ok) {
        return mcpError('CRON_EXPRESSION_INVALID', validation.message)
      }
      try {
        const service = await requireRunningService(deps.storyServiceSupervisor, args.storyId)
        const ownerSessionId = await deps.scheduledTasks.resolveSessionId(
          service.port,
          service.cwd,
          args.ownerSessionId,
        )
        const result = await deps.scheduledTasks.create(service.port, { ...args, ownerSessionId })
        const taskId = extractTaskId(result)
        const warnings: string[] = []
        if (!taskId) {
          warnings.push('上游未返回任务 ID，无法登记 owner 映射。')
        } else if (args.mode) {
          await deps.cronMappings.save({
            taskId,
            storyId: args.storyId,
            ownerSessionId,
            mode: args.mode,
          })
        } else {
          warnings.push('任务已绑定需求实例；巡检模式尚未设置，不影响启用与调度编辑。')
        }
        return mcpOk({ taskId: taskId ?? null, ownerSessionId, result, warnings })
      } catch (error) {
        return handleToolError(error, 'CRON_CREATE_FAILED', '创建定时巡检失败。')
      }
    },
  )

  const updateCronTool = tool(
    'update_cron',
    '修改指定定时巡检的调度表达式、提示词、启停状态或巡检模式。需经人工审批后执行。',
    {
      taskId: z.string().trim().min(1).max(200).describe('定时巡检任务 ID'),
      cron: z.string().trim().min(1).max(200).optional().describe('新的 5 段 cron 表达式'),
      prompt: z.string().trim().min(1).max(40_000).optional().describe('新的提示词'),
      recurring: z.boolean().optional().describe('是否循环执行'),
      durable: z.boolean().optional().describe('是否跨 session 持久化'),
      enabled: z.boolean().optional().describe('是否启用'),
      expiryDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .nullable()
        .optional()
        .describe('有效期天数，null 表示永不过期'),
      mode: cronModeSchema.optional().describe('巡检模式：query_only / query_fix'),
      ownerSessionId: z.string().trim().min(1).max(200).optional().describe('归属 sessionId'),
    },
    async (args) => {
      const { taskId, ...patch } = args
      const hasUpdateField = Object.values(patch).some((value) => value !== undefined)
      if (!hasUpdateField) {
        return mcpError('INVALID_PARAMETERS', '至少需要提供一个待更新字段。')
      }
      if (patch.cron !== undefined) {
        const validation = validateCronExpression(patch.cron)
        if (!validation.ok) {
          return mcpError('CRON_EXPRESSION_INVALID', validation.message)
        }
      }
      try {
        const located = await locateCronTask(deps, taskId)
        const storyId = requireCronStory(located)
        const service = await requireRunningService(deps.storyServiceSupervisor, storyId)
        const ownerSessionId = await deps.scheduledTasks.resolveSessionId(
          service.port,
          service.cwd,
          patch.ownerSessionId ?? located.cron.ownerSessionId ?? located.cron.sessionId,
        )
        await deps.scheduledTasks.update(service.port, taskId, { ...patch, ownerSessionId })
        if (patch.ownerSessionId || patch.mode) {
          const current = await deps.cronMappings.find(taskId)
          const nextOwnerSessionId = patch.ownerSessionId ?? current?.ownerSessionId
          const nextMode = patch.mode ?? current?.mode
          if (!nextOwnerSessionId || !nextMode) {
            throw new McpToolDomainError(
              'CRON_MAPPING_INCOMPLETE',
              '该任务还没有完整的 ownerSessionId 与 mode，请一次性提供后保存。',
            )
          }
          await deps.cronMappings.save({
            taskId,
            storyId,
            ownerSessionId: nextOwnerSessionId,
            mode: nextMode,
            pausedByServiceStop: current?.pausedByServiceStop ?? false,
          })
        }
        return mcpOk({ taskId, updated: true })
      } catch (error) {
        return handleToolError(error, 'CRON_UPDATE_FAILED', '修改定时巡检失败。')
      }
    },
  )

  const deleteCronTool = tool(
    'delete_cron',
    '删除指定定时巡检任务及其本地归属映射。需经人工审批后执行。',
    {
      taskId: z.string().trim().min(1).max(200).describe('定时巡检任务 ID'),
    },
    async (args) => {
      try {
        const located = await locateCronTask(deps, args.taskId)
        const storyId = requireCronStory(located)
        const service = await requireRunningService(deps.storyServiceSupervisor, storyId)
        const sessionId = await deps.scheduledTasks.resolveSessionId(
          service.port,
          service.cwd,
          located.cron.ownerSessionId ?? located.cron.sessionId,
        )
        await deps.scheduledTasks.remove(service.port, args.taskId, sessionId)
        await deps.cronMappings.remove(args.taskId)
        return mcpOk({ taskId: args.taskId, deleted: true })
      } catch (error) {
        return handleToolError(error, 'CRON_DELETE_FAILED', '删除定时巡检失败。')
      }
    },
  )

  const renewCronTool = tool(
    'renew_cron',
    '为即将过期的定时巡检任务续期。需经人工审批后执行。',
    {
      taskId: z.string().trim().min(1).max(200).describe('定时巡检任务 ID'),
    },
    async (args) => {
      try {
        const located = await locateCronTask(deps, args.taskId)
        const storyId = requireCronStory(located)
        const service = await requireRunningService(deps.storyServiceSupervisor, storyId)
        const sessionId = await deps.scheduledTasks.resolveSessionId(
          service.port,
          service.cwd,
          located.cron.ownerSessionId ?? located.cron.sessionId,
        )
        const result = await deps.scheduledTasks.renew(service.port, args.taskId, sessionId)
        return mcpOk(result ?? { taskId: args.taskId, renewed: true })
      } catch (error) {
        return handleToolError(error, 'CRON_RENEW_FAILED', '续期定时巡检失败。')
      }
    },
  )

  const dispatchCronTool = tool(
    'dispatch_cron',
    '立即单次派发指定定时巡检任务执行（缺省提示词为 `/start fixbugs <storyId>`）。需经人工审批后执行。',
    {
      taskId: z.string().trim().min(1).max(200).describe('定时巡检任务 ID'),
      prompt: z.string().trim().min(1).max(40_000).optional().describe('可选派发提示词'),
    },
    async (args) => {
      try {
        const located = await locateCronTask(deps, args.taskId)
        const storyId = requireCronStory(located)
        const service = await requireRunningService(deps.storyServiceSupervisor, storyId)
        const prompt = args.prompt ?? `/start fixbugs ${storyId}`
        const result = await deps.codeBuddyApi.request(service.port, '/api/v1/jobs', 'POST', {
          prompt,
          name: `定时巡检派发 · ${located.cron.storyTitle ?? storyId}`,
          cwd: service.cwd,
        })
        const record = extractJob(result)
        const jobId = record && typeof record.id === 'string' ? record.id : undefined
        const sessionId =
          record && typeof record.sessionId === 'string' ? record.sessionId : undefined
        return mcpOk({
          taskId: args.taskId,
          storyId,
          ...(jobId ? { jobId } : {}),
          ...(sessionId ? { sessionId } : {}),
        })
      } catch (error) {
        return handleToolError(error, 'CRON_DISPATCH_FAILED', '派发定时巡检失败。')
      }
    },
  )

  // === 3. GitLab 现有查询与按工作区批量建 MR ===

  const findGitlabProjectsTool = tool(
    'find_gitlab_projects',
    '按关键词搜索 GitLab 项目（只读）。',
    {
      search: z.string().trim().min(1).max(200).describe('项目名搜索关键词'),
    },
    async (args) => {
      try {
        const projects = await deps.gitLab.findProjects(args.search)
        return mcpOk({ projects, total: projects.length })
      } catch (error) {
        return mcpError('GITLAB_PROJECTS_FAILED', messageOf(error, '搜索 GitLab 项目失败。'))
      }
    },
  )

  const listGitlabMergeRequestsTool = tool(
    'list_gitlab_merge_requests',
    '按 GitLab 项目 ID 与源分支查询合并请求列表（只读）。',
    {
      projectId: z.number().int().positive().describe('GitLab 项目 ID'),
      sourceBranch: z.string().trim().min(1).max(250).describe('源分支名'),
    },
    async (args) => {
      try {
        const mergeRequests = await deps.gitLab.listMergeRequests(args.projectId, args.sourceBranch)
        return mcpOk({ mergeRequests, total: mergeRequests.length })
      } catch (error) {
        return mcpError('GITLAB_MR_LIST_FAILED', messageOf(error, '查询 GitLab MR 列表失败。'))
      }
    },
  )

  const getGitlabMergeRequestTool = tool(
    'get_gitlab_merge_request',
    '查询单条 GitLab 合并请求的详情（只读）。',
    {
      projectId: z.number().int().positive().describe('GitLab 项目 ID'),
      iid: z.string().trim().min(1).max(100).describe('合并请求 IID'),
    },
    async (args) => {
      try {
        const mergeRequest = await deps.gitLab.getMergeRequestDetails(args.projectId, args.iid)
        return mcpOk(mergeRequest)
      } catch (error) {
        return mcpError('GITLAB_MR_DETAIL_FAILED', messageOf(error, '查询 GitLab MR 详情失败。'))
      }
    },
  )

  const getGitlabMergeRequestDiffTool = tool(
    'get_gitlab_merge_request_diff',
    '查询单条 GitLab 合并请求的变更文件数、增删行与热点文件摘要（只读）。',
    {
      projectId: z.number().int().positive().describe('GitLab 项目 ID'),
      iid: z.string().trim().min(1).max(100).describe('合并请求 IID'),
    },
    async (args) => {
      try {
        const diffSummary = await deps.gitLab.getMergeRequestDiffSummary(args.projectId, args.iid)
        return mcpOk(diffSummary)
      } catch (error) {
        return mcpError('GITLAB_MR_DIFF_FAILED', messageOf(error, '查询 GitLab MR diff 摘要失败。'))
      }
    },
  )

  const createWorkspaceMergeRequestsTool = tool(
    'create_workspace_merge_requests',
    '按工作区各项目当前检出分支向目标基线分支批量创建 GitLab 合并请求（已存在则跳过不重复创建）。需经人工审批后执行。',
    {
      workspaceName: z.string().trim().min(1).max(200).describe('工作区名'),
      targetBranch: mergeRequestTargetBranchSchema.describe(
        '目标基线分支：dev / test / pre / pre-txnj / master / prod-txnj',
      ),
      projects: z
        .array(z.string().trim().min(1).max(200))
        .min(1)
        .max(200)
        .optional()
        .describe('可选，仅对指定项目创建；缺省处理工作区全部项目'),
    },
    async (args) => {
      try {
        const result = await createWorkspaceMergeRequests(
          deps.workspacesRoot,
          args.workspaceName,
          {
            targetBranch: args.targetBranch,
            ...(args.projects ? { projects: args.projects } : {}),
          },
          {
            gitlab: deps.gitLab,
            mappings: deps.applicationMappings,
            workspaces: () => deps.workspaceBindings.listWorkspaceSummaries(),
          },
        )
        return mcpOk(result)
      } catch (error) {
        if (error instanceof WorkspaceNotFoundError) {
          return mcpError('WORKSPACE_NOT_FOUND', error.message)
        }
        return mcpError(
          'WORKSPACE_MERGE_REQUEST_UNAVAILABLE',
          messageOf(error, '创建工作区合并请求失败。'),
        )
      }
    },
  )

  // === 4. DevOps 现有查询与受控构建/白名单批量部署 ===

  const listDevopsGroupsTool = tool(
    'list_devops_groups',
    '查询 DevOps 分组列表（只读）。',
    {},
    async () => {
      try {
        const groups = await deps.devOps.getGroups()
        return mcpOk({
          groups,
          ...(Array.isArray(groups) ? { total: groups.length } : {}),
        })
      } catch (error) {
        return mcpError('DEVOPS_GROUPS_FAILED', messageOf(error, '查询 DevOps 分组失败。'))
      }
    },
  )

  const listDevopsApplicationsTool = tool(
    'list_devops_applications',
    '查询指定 DevOps 分组下的应用列表（只读）。',
    {
      group: z.string().trim().min(1).max(200).describe('DevOps 分组名'),
    },
    async (args) => {
      try {
        const applications = await deps.devOps.getApplications(args.group)
        return mcpOk({
          group: args.group,
          applications,
          ...(Array.isArray(applications) ? { total: applications.length } : {}),
        })
      } catch (error) {
        return mcpError('DEVOPS_APPLICATIONS_FAILED', messageOf(error, '查询 DevOps 应用失败。'))
      }
    },
  )

  const listDevopsBranchesTool = tool(
    'list_devops_branches',
    '查询指定 DevOps 应用的可用分支列表（只读）。',
    {
      app: z.string().trim().min(1).max(200).describe('DevOps 应用名'),
      group: z.string().trim().min(1).max(200).optional().describe('可选 DevOps 分组名'),
    },
    async (args) => {
      try {
        const branches = await deps.devOps.getBranches(args.app, args.group)
        return mcpOk({ app: args.app, branches, total: branches.length })
      } catch (error) {
        return mcpError('DEVOPS_BRANCHES_FAILED', messageOf(error, '查询 DevOps 分支失败。'))
      }
    },
  )

  const listDevopsBuildsTool = tool(
    'list_devops_builds',
    '分页查询指定 DevOps 应用的历史构建记录（只读）。',
    {
      app: z.string().trim().min(1).max(200).describe('DevOps 应用名'),
      pageNo: z.number().int().min(1).optional().describe('页码，默认 1'),
      pageSize: z.number().int().min(1).max(100).optional().describe('每页条数，默认 20'),
    },
    async (args) => {
      try {
        const pageNo = args.pageNo ?? 1
        const pageSize = args.pageSize ?? 20
        const builds = await deps.devOps.getBuildRecords(args.app, pageNo, pageSize)
        return mcpOk({ app: args.app, pageNo, pageSize, builds, total: builds.length })
      } catch (error) {
        return mcpError('DEVOPS_BUILDS_FAILED', messageOf(error, '查询 DevOps 构建记录失败。'))
      }
    },
  )

  const triggerDevopsBuildTool = tool(
    'trigger_devops_build',
    '触发 DevOps 应用构建（分支与 buildOther 由后端按环境映射强制决定；活跃 Harness Phase 4-6 期间将被 HARNESS_PHASE_GATE 拒绝）。需经人工审批后执行。',
    {
      group: z.string().trim().min(1).max(200).describe('DevOps 分组名'),
      app: z.string().trim().min(1).max(200).describe('DevOps 应用名'),
      env: buildEnvironmentSchema.describe(
        '目标构建环境：dev / test / pre / pre-txnj / prod-txnj / prod',
      ),
    },
    async (args) => {
      const gate = await checkHarnessGate(() => deps.snapshotProvider(false), '触发构建')
      if (!gate.ok) {
        const gateError = gate.body.error as Record<string, unknown> | undefined
        return mcpError(
          typeof gateError?.code === 'string' ? gateError.code : 'HARNESS_PHASE_GATE',
          typeof gateError?.message === 'string'
            ? gateError.message
            : 'Harness 门控已拒绝触发构建。',
          typeof gateError?.phase === 'number' ? { phase: gateError.phase } : undefined,
        )
      }

      const spec = buildEnvironmentSpecs[args.env]
      try {
        const raw = await deps.devOps.triggerBuild({
          group: args.group,
          app: args.app,
          branch: spec.branch,
          buildOther: spec.buildOther,
          ...(spec.sendEnv ? { env: args.env } : {}),
        })
        const number = extractBuildNumber(raw)
        return mcpOk(
          buildTriggerResultSchema.parse({
            group: args.group,
            app: args.app,
            env: args.env,
            branch: spec.branch,
            buildOther: spec.buildOther,
            ...(number ? { number } : {}),
            ...(raw !== undefined ? { raw } : {}),
            triggeredAt: new Date().toISOString(),
          }),
        )
      } catch (error) {
        const expiredSession = isDevOpsSessionExpired(error)
        return mcpError(
          expiredSession ? 'DEVOPS_SESSION_EXPIRED' : 'BUILD_TRIGGER_FAILED',
          messageOf(error, '触发构建失败。'),
        )
      }
    },
  )

  const deployDevopsMultipleTool = tool(
    'deploy_devops_multiple',
    '批量部署 DevOps 制品到白名单环境（严格仅允许 dev / pre / pre-txnj；活跃 Harness Phase 4-6 期间将被 HARNESS_PHASE_GATE 拒绝）。需经人工审批后执行。',
    {
      urls: z.array(z.string().url()).min(1).describe('待部署的制品 http(s) URL 列表'),
      env: z
        .enum(deployEnvironments)
        .describe('目标部署环境（严格白名单：仅允许 dev / pre / pre-txnj）'),
      force: z
        .string()
        .regex(/^[01]$/)
        .optional()
        .describe('是否强制覆盖发布，"0" 不强制（默认），"1" 跳过冲突检查'),
      timeout: z.number().int().positive().max(3600).optional().describe('发布超时秒数，默认 300'),
    },
    async (args) => {
      const parsed = deployMultipleRequestSchema.safeParse(args)
      if (!parsed.success) {
        return mcpError(
          'DEPLOY_ENVIRONMENT_NOT_ALLOWED',
          `批量部署参数校验失败（仅允许部署到 ${deployEnvironments.join(' / ')} 环境）。`,
        )
      }
      const input = parsed.data

      const gate = await checkHarnessGate(() => deps.snapshotProvider(false), '批量发布')
      if (!gate.ok) {
        const gateError = gate.body.error as Record<string, unknown> | undefined
        return mcpError(
          typeof gateError?.code === 'string' ? gateError.code : 'HARNESS_PHASE_GATE',
          typeof gateError?.message === 'string'
            ? gateError.message
            : 'Harness 门控已拒绝批量发布。',
          typeof gateError?.phase === 'number' ? { phase: gateError.phase } : undefined,
        )
      }

      try {
        const raw = await deps.devOps.deployMultiple({
          urls: input.urls,
          env: input.env,
          force: input.force,
          timeout: input.timeout,
        })
        return mcpOk(
          deployMultipleResultSchema.parse({
            env: input.env,
            urls: input.urls,
            force: input.force,
            timeout: input.timeout,
            ...(raw !== undefined ? { raw } : {}),
            deployedAt: new Date().toISOString(),
          }),
        )
      } catch (error) {
        const expiredSession = isDevOpsSessionExpired(error)
        return mcpError(
          expiredSession ? 'DEVOPS_SESSION_EXPIRED' : 'DEPLOY_MULTIPLE_FAILED',
          messageOf(error, '批量发布失败。'),
        )
      }
    },
  )

  return [
    listInstancesTool,
    getInstanceStatusTool,
    listServiceEventsTool,
    startInstanceTool,
    stopInstanceTool,
    removeInstanceTool,
    listCronsTool,
    listCronExecutionsTool,
    createCronTool,
    updateCronTool,
    deleteCronTool,
    renewCronTool,
    dispatchCronTool,
    findGitlabProjectsTool,
    listGitlabMergeRequestsTool,
    getGitlabMergeRequestTool,
    getGitlabMergeRequestDiffTool,
    createWorkspaceMergeRequestsTool,
    listDevopsGroupsTool,
    listDevopsApplicationsTool,
    listDevopsBranchesTool,
    listDevopsBuildsTool,
    triggerDevopsBuildTool,
    deployDevopsMultipleTool,
  ]
}
