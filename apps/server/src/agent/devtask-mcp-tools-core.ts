import { tool, type SdkMcpServerOptions } from '@tencent-ai/agent-sdk'
import { z } from 'zod'
import {
  cardBindingKindSchema,
  defaultTapdOwner,
  workspaceInitializationRequestSchema,
  workspaceProjectRemoveRequestSchema,
  type StoryContextCard,
} from '@devtask/shared'
import {
  normalizeTapdStoryId,
  WorkspaceBindingConflictError,
  WorkspaceBindingInputError,
} from '../workspaces/bindings.js'
import {
  WorkspaceConflictError,
  WorkspaceDependencyError,
  WorkspaceInputError,
} from '../workspaces/initializer.js'
import {
  deleteWorkspace,
  listWorkspaces,
  WorkspaceNotFoundError,
  WorkspaceRegistryInputError,
} from '../workspaces/registry.js'
import { resolveSourceRoot } from '../workspaces/repository-candidates.js'
import {
  cleanupBoundService,
  mcpError,
  mcpOk,
  messageOf,
  type DevtaskMcpDeps,
} from './devtask-mcp-helpers.js'

/** MCP 工具列表类型（直接复用 SDK 选项类型，避免显式 any） */
export type DevtaskToolList = NonNullable<SdkMcpServerOptions['tools']>

/**
 * 判断需求上下文卡是否匹配关键词过滤。
 * @param card 需求上下文卡
 * @param needle 已转小写的关键词
 * @returns 命中返回 true
 */
function matchesCardQuery(card: StoryContextCard, needle: string): boolean {
  const candidates = [
    card.cardId,
    card.tapd?.tapdStoryId,
    card.tapd?.title,
    card.tapd?.owner,
    card.tapd?.iterationName,
    card.workspace?.name,
    card.story?.storyId,
  ]
  return candidates.some(
    (field) => typeof field === 'string' && field.toLowerCase().includes(needle),
  )
}

/**
 * 映射工作区初始化/移除领域的错误为结构化 MCP 错误。
 * @param error 原始异常
 * @returns MCP 错误结果
 */
function formatWorkspaceInitError(error: unknown) {
  if (error instanceof WorkspaceInputError) {
    return mcpError('INVALID_WORKSPACE_REQUEST', error.message)
  }
  if (error instanceof WorkspaceConflictError) {
    return mcpError('WORKSPACE_JOB_CONFLICT', error.message)
  }
  if (error instanceof WorkspaceDependencyError) {
    return mcpError('WORKSPACE_DEPENDENCY_UNAVAILABLE', error.message)
  }
  return mcpError('WORKSPACE_INITIALIZATION_UNAVAILABLE', messageOf(error, '工作区初始化失败。'))
}

/**
 * 构造需求上下文卡、刷新、TAPD 与工作区管理相关的 `devtask` MCP 工具集。
 * @param deps 进程内业务依赖
 * @returns 工具定义数组
 */
export function buildCoreDevtaskTools(deps: DevtaskMcpDeps): DevtaskToolList {
  const listStoryContextCardsTool = tool(
    'list_story_context_cards',
    '查询实时聚合的需求上下文卡快照列表（覆盖 TAPD 需求源数据、工作区、本地需求、实例与定时巡检 5 维状态），支持按 cardIds、绑定形态 kind 或关键词过滤。',
    {
      cardIds: z.array(z.string().min(1)).max(100).optional().describe('按指定 cardId 列表过滤'),
      kind: cardBindingKindSchema.optional().describe('按绑定形态过滤'),
      query: z.string().trim().max(200).optional().describe('按 TAPD ID、标题或工作区名模糊过滤'),
    },
    async (args) => {
      try {
        const snapshot = await deps.storyContextCardsProvider()
        let cards = snapshot.cards
        if (args.cardIds && args.cardIds.length > 0) {
          const byId = new Map(cards.map((card) => [card.cardId, card]))
          cards = args.cardIds
            .map((id) => byId.get(id))
            .filter((card): card is StoryContextCard => card !== undefined)
        }
        if (args.kind) {
          cards = cards.filter((card) => card.kind === args.kind)
        }
        if (args.query) {
          const needle = args.query.toLowerCase()
          cards = cards.filter((card) => matchesCardQuery(card, needle))
        }
        return mcpOk({
          cards,
          total: cards.length,
          snapshotAt: snapshot.snapshotAt,
        })
      } catch (error) {
        return mcpError('STORY_CONTEXT_CARDS_FAILED', messageOf(error, '读取需求上下文卡失败。'))
      }
    },
  )

  const getStoryContextCardTool = tool(
    'get_story_context_card',
    '获取单张需求上下文卡的 5 维实时快照（支持传入 cardId，或直接传入 TAPD 需求 ID、本地 storyId 或工作区名）。',
    {
      cardId: z.string().trim().min(1).max(300).describe('卡片 ID 或 TAPD ID / storyId / 工作区名'),
    },
    async (args) => {
      try {
        const snapshot = await deps.storyContextCardsProvider()
        const target = args.cardId
        const card = snapshot.cards.find(
          (item) =>
            item.cardId === target ||
            item.tapd?.tapdStoryId === target ||
            item.story?.storyId === target ||
            item.workspace?.name === target,
        )
        if (!card) {
          return mcpError('STORY_CONTEXT_CARD_NOT_FOUND', `未找到需求上下文卡：${target}`)
        }
        return mcpOk({ card, snapshotAt: snapshot.snapshotAt })
      } catch (error) {
        return mcpError('STORY_CONTEXT_CARDS_FAILED', messageOf(error, '读取需求上下文卡失败。'))
      }
    },
  )

  const refreshWorkspacesTool = tool(
    'refresh_workspaces',
    '重新扫描工作区根目录下的 *.code-workspace 与 git 分支，并同步写入本地工作区派生数据表。',
    {},
    async () => {
      try {
        const summaries = await listWorkspaces(deps.workspacesRoot)
        try {
          await deps.workspaceBindings.syncScanRows(
            summaries.map((summary) => ({
              name: summary.name,
              path: summary.path,
              ...(summary.workspaceFile ? { workspaceFile: summary.workspaceFile } : {}),
              projectsJson: JSON.stringify(summary.projects),
              missingProjectsJson: JSON.stringify(summary.missingProjects),
              ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
            })),
          )
        } catch (persistError) {
          deps.logWarn?.(`写入工作区扫描派生数据失败：${messageOf(persistError)}`)
        }
        return mcpOk({
          workspaces: summaries,
          count: summaries.length,
          refreshedAt: new Date().toISOString(),
        })
      } catch (error) {
        return mcpError('WORKSPACE_REFRESH_FAILED', messageOf(error, '刷新工作区列表失败。'))
      }
    },
  )

  const refreshChannelsTool = tool(
    'refresh_channels',
    '刷新控制台各外部通道（TAPD、GitLab、DevOps、CodeBuddy、定时巡检、本地 Harness、小熊 Agent）的连通性状态。',
    {
      force: z.boolean().optional().describe('是否强制穿透缓存重测，默认 true'),
    },
    async (args) => {
      try {
        const result = await deps.channelStatusProvider(args.force ?? true)
        return mcpOk(result)
      } catch (error) {
        return mcpError('CHANNEL_REFRESH_FAILED', messageOf(error, '刷新通道状态失败。'))
      }
    },
  )

  const getTapdBoardTool = tool(
    'get_tapd_board',
    '查询 TAPD 需求看板（含父子需求归并、缺陷计数与已绑定工作区信息）。',
    {
      owner: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('TAPD 处理人；缺省取系统默认处理人'),
      includeReleased: z.boolean().optional().describe('是否包含已发布需求，默认 false'),
      refresh: z.boolean().optional().describe('是否强制刷新 TAPD 源数据，默认 false'),
    },
    async (args) => {
      try {
        const configuredOwner = (await deps.settings.get()).tapdOwner?.trim()
        const effectiveOwner = args.owner || configuredOwner || defaultTapdOwner
        const board = await deps.boardProvider(
          effectiveOwner,
          args.includeReleased ?? false,
          args.refresh ?? false,
        )
        return mcpOk(board)
      } catch (error) {
        return mcpError('TAPD_BOARD_FAILED', messageOf(error, '读取 TAPD 看板失败。'))
      }
    },
  )

  const listTapdStoriesTool = tool(
    'list_tapd_stories',
    '按处理人查询 TAPD 需求列表，可选按关键词过滤需求标题或 ID。',
    {
      owner: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('TAPD 处理人；缺省取系统默认处理人'),
      query: z.string().trim().max(200).optional().describe('按需求 ID 或标题关键词过滤'),
      refresh: z.boolean().optional().describe('是否强制拉取最新 TAPD 数据，默认 false'),
    },
    async (args) => {
      try {
        const configuredOwner = (await deps.settings.get()).tapdOwner?.trim()
        const effectiveOwner = args.owner || configuredOwner || defaultTapdOwner
        const result = await deps.tapd.listOwnedStories(effectiveOwner, {
          force: args.refresh ?? false,
        })
        let stories = result.stories
        if (args.query) {
          const needle = args.query.toLowerCase()
          stories = stories.filter(
            (story) =>
              story.storyId.toLowerCase().includes(needle) ||
              story.title.toLowerCase().includes(needle) ||
              (story.children ?? []).some(
                (child) =>
                  child.storyId.toLowerCase().includes(needle) ||
                  child.title.toLowerCase().includes(needle),
              ),
          )
        }
        return mcpOk({
          owner: effectiveOwner,
          stories,
          total: stories.length,
          urlTemplate: result.urlTemplate,
        })
      } catch (error) {
        return mcpError('TAPD_LIST_FAILED', messageOf(error, '查询 TAPD 需求列表失败。'))
      }
    },
  )

  const getTapdStoryTool = tool(
    'get_tapd_story',
    '按 TAPD 需求 ID（或详情链接）查询本地 TAPD 需求源数据、子需求列表与工作区绑定关系。',
    {
      tapdStoryId: z.string().trim().min(1).max(500).describe('TAPD 需求 ID 或详情链接'),
    },
    async (args) => {
      try {
        const tapdStoryId = normalizeTapdStoryId(args.tapdStoryId)
        const [story, children, binding] = await Promise.all([
          deps.tapdSourceStore.find(tapdStoryId),
          deps.tapdSourceStore.findByParent(tapdStoryId),
          deps.workspaceBindings.findByTapdStory(tapdStoryId),
        ])
        if (!story && !binding) {
          return mcpError('TAPD_STORY_NOT_FOUND', `未找到 TAPD 需求：${tapdStoryId}`)
        }
        return mcpOk({
          tapdStoryId,
          story: story ?? null,
          children,
          binding: binding ?? null,
        })
      } catch (error) {
        if (error instanceof WorkspaceBindingInputError) {
          return mcpError('INVALID_TAPD_STORY_ID', error.message)
        }
        return mcpError('TAPD_STORY_READ_FAILED', messageOf(error, '查询 TAPD 需求详情失败。'))
      }
    },
  )

  const listWorkspacesTool = tool(
    'list_workspaces',
    '列出当前控制台已登记的本地工作区及其项目分支、缺失项目和 TAPD 绑定关系。',
    {},
    async () => {
      try {
        const [workspaces, bindings] = await Promise.all([
          deps.workspaceBindings.listWorkspaceSummaries(),
          deps.workspaceBindings.list(),
        ])
        const bindingByWorkspace = new Map(bindings.map((item) => [item.workspaceName, item]))
        return mcpOk({
          workspaces: workspaces.map((workspace) => ({
            ...workspace,
            tapdStoryId: bindingByWorkspace.get(workspace.name)?.tapdStoryId ?? null,
          })),
          total: workspaces.length,
        })
      } catch (error) {
        return mcpError('WORKSPACE_LIST_UNAVAILABLE', messageOf(error, '读取工作区列表失败。'))
      }
    },
  )

  const listWorkspaceCandidatesTool = tool(
    'list_workspace_candidates',
    '实时扫描源码根目录下可用于初始化工作区的候选 git 仓库列表。',
    {},
    async () => {
      try {
        const sourceRoot = await resolveSourceRoot(await deps.settings.get())
        const candidates = await deps.candidateProvider(sourceRoot)
        return mcpOk({ sourceRoot, candidates, total: candidates.length })
      } catch (error) {
        return mcpError('SOURCE_ROOT_UNAVAILABLE', messageOf(error, '候选仓库源码根目录不可用。'))
      }
    },
  )

  const getWorkspaceInitJobTool = tool(
    'get_workspace_init_job',
    '查询工作区初始化/移除任务的执行状态、阶段与日志。',
    {
      jobId: z.string().uuid().describe('初始化任务 UUID'),
    },
    async (args) => {
      const job = await deps.workspaceInitializer.getJob(args.jobId)
      if (!job) {
        return mcpError('WORKSPACE_JOB_NOT_FOUND', `未找到工作区初始化任务：${args.jobId}`)
      }
      return mcpOk(job)
    },
  )

  const previewWorkspaceInitTool = tool(
    'preview_workspace_init',
    '预演工作区初始化/添加/移除项目脚本（dry-run，不修改磁盘文件）。',
    workspaceInitializationRequestSchema.shape,
    async (args) => {
      try {
        const preview = await deps.workspaceInitializer.preview(args)
        return mcpOk(preview)
      } catch (error) {
        return formatWorkspaceInitError(error)
      }
    },
  )

  const initWorkspaceTool = tool(
    'init_workspace',
    '启动工作区初始化任务（支持 Create 新建/补齐、Add 向已有工作区添加项目、Remove 移除项目）。需经人工审批后执行。',
    workspaceInitializationRequestSchema.shape,
    async (args) => {
      try {
        const job = await deps.workspaceInitializer.start(args)
        return mcpOk(job)
      } catch (error) {
        return formatWorkspaceInitError(error)
      }
    },
  )

  const removeWorkspaceProjectTool = tool(
    'remove_workspace_project',
    '从指定工作区移除一个或多个项目 worktree 并更新 *.code-workspace 文件。需经人工审批后执行。',
    {
      workspaceName: z.string().trim().min(1).max(200).describe('目标工作区名'),
      repositoryNames:
        workspaceProjectRemoveRequestSchema.shape.repositoryNames.describe(
          '要移除的项目仓库名列表',
        ),
    },
    async (args) => {
      try {
        const job = await deps.workspaceInitializer.startRemoval({
          workspaceName: args.workspaceName,
          repositoryNames: args.repositoryNames,
          confirmText: '确认移除',
        })
        return mcpOk(job)
      } catch (error) {
        return formatWorkspaceInitError(error)
      }
    },
  )

  const deleteWorkspaceTool = tool(
    'delete_workspace',
    '永久删除本地工作区目录及 git worktree，并联动停止/清理其绑定需求的实例注册与数据库记录。需经人工审批后执行。',
    {
      workspaceName: z.string().trim().min(1).max(200).describe('要删除的工作区名'),
    },
    async (args) => {
      try {
        const lookupWarnings: string[] = []
        let boundStoryId: string | undefined
        try {
          boundStoryId = (await deps.workspaceBindings.findByWorkspace(args.workspaceName))
            ?.tapdStoryId
        } catch (error) {
          lookupWarnings.push(`查询工作区绑定失败，关联服务注册可能残留：${messageOf(error)}`)
        }
        const result = await deleteWorkspace(deps.workspacesRoot, args.workspaceName)
        result.warnings.push(...lookupWarnings)
        if (boundStoryId) {
          await cleanupBoundService(
            deps.storyServiceSupervisor,
            boundStoryId,
            result.warnings,
            result.logs,
          )
        }
        await deps.workspaceBindings.deleteWorkspaceByName(args.workspaceName)
        return mcpOk(result)
      } catch (error) {
        if (error instanceof WorkspaceNotFoundError) {
          return mcpError('WORKSPACE_NOT_FOUND', error.message)
        }
        if (error instanceof WorkspaceRegistryInputError) {
          return mcpError('INVALID_WORKSPACE_REQUEST', error.message)
        }
        return mcpError('WORKSPACE_DELETE_FAILED', messageOf(error, '删除工作区失败。'))
      }
    },
  )

  const bindWorkspaceTool = tool(
    'bind_workspace',
    '将一条 TAPD 需求与一个已登记的本地工作区建立一对一绑定关系。需经人工审批后执行。',
    {
      tapdStoryId: z.string().trim().min(1).max(500).describe('TAPD 需求 ID 或详情链接'),
      workspaceName: z.string().trim().min(1).max(200).describe('已登记的工作区名'),
      storyTitle: z.string().trim().min(1).max(500).optional().describe('可选需求标题'),
      tapdUrl: z.string().trim().url().optional().describe('可选 TAPD 详情链接'),
    },
    async (args) => {
      try {
        const tapdStoryId = normalizeTapdStoryId(args.tapdStoryId)
        const workspaces = await deps.workspaceBindings.listWorkspaceSummaries()
        const target = workspaces.find((workspace) => workspace.name === args.workspaceName)
        if (!target) {
          return mcpError(
            'WORKSPACE_NOT_FOUND',
            `工作区不存在或未被 *.code-workspace 声明：${args.workspaceName}`,
          )
        }
        const bindings = await deps.workspaceBindings.upsert({
          tapdStoryId,
          workspaceName: target.name,
          ...(args.storyTitle ? { storyTitle: args.storyTitle } : {}),
          ...(args.tapdUrl ? { tapdUrl: args.tapdUrl } : {}),
        })
        return mcpOk({ tapdStoryId, workspaceName: target.name, bindings })
      } catch (error) {
        if (error instanceof WorkspaceBindingConflictError) {
          return mcpError('WORKSPACE_BINDING_CONFLICT', error.message)
        }
        if (error instanceof WorkspaceBindingInputError) {
          return mcpError('INVALID_WORKSPACE_BINDING', error.message)
        }
        return mcpError('WORKSPACE_BINDING_SAVE_FAILED', messageOf(error, '保存工作区绑定失败。'))
      }
    },
  )

  const unbindWorkspaceTool = tool(
    'unbind_workspace',
    '解除 TAPD 需求与本地工作区的绑定关系，并联动停止/清理该需求关联的实例注册。需经人工审批后执行。',
    {
      tapdStoryId: z.string().trim().min(1).max(500).describe('TAPD 需求 ID 或详情链接'),
    },
    async (args) => {
      try {
        const tapdStoryId = normalizeTapdStoryId(args.tapdStoryId)
        const bindings = await deps.workspaceBindings.remove(tapdStoryId)
        const warnings: string[] = []
        const logs: string[] = []
        await cleanupBoundService(deps.storyServiceSupervisor, tapdStoryId, warnings, logs)
        return mcpOk({ tapdStoryId, bindings, warnings, logs })
      } catch (error) {
        if (error instanceof WorkspaceBindingInputError) {
          return mcpError('INVALID_WORKSPACE_BINDING', error.message)
        }
        return mcpError('WORKSPACE_BINDING_DELETE_FAILED', messageOf(error, '解除工作区绑定失败。'))
      }
    },
  )

  return [
    listStoryContextCardsTool,
    getStoryContextCardTool,
    refreshWorkspacesTool,
    refreshChannelsTool,
    getTapdBoardTool,
    listTapdStoriesTool,
    getTapdStoryTool,
    listWorkspacesTool,
    listWorkspaceCandidatesTool,
    getWorkspaceInitJobTool,
    previewWorkspaceInitTool,
    initWorkspaceTool,
    removeWorkspaceProjectTool,
    deleteWorkspaceTool,
    bindWorkspaceTool,
    unbindWorkspaceTool,
  ]
}
