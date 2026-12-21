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
  WorkspaceNotFoundError,
  WorkspaceRegistryInputError,
} from '../workspaces/registry.js'
import { resolveSourceRoot } from '../workspaces/repository-candidates.js'
import { syncWorkspaceRegistry } from '../workspaces/scan-sync.js'
import {
  captureWorkspaceCleanup,
  cleanupCapturedWorkspaceService,
  type WorkspaceCleanupDeps,
} from '../workspaces/ownership-cleanup.js'
import { mcpError, mcpOk, messageOf, type DevtaskMcpDeps } from './devtask-mcp-helpers.js'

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

/** 缺陷列表描述正文在 MCP 返回中的最大字符数，避免批量列表撑爆模型上下文 */
const MAX_BUG_DESCRIPTION_CHARS = 800
/** 单条需求/单条缺陷详情正文的最大字符数，保留完整验收标准与复现步骤 */
const MAX_DETAIL_DESCRIPTION_CHARS = 4_000

/**
 * 清洗并截断 TAPD 正文描述：剔除内嵌 base64 图片数据 URI，防止单条记录撑爆上下文窗口。
 * @param description 原始正文描述
 * @param maxLength 最大字符数上限
 * @returns 清洗后的描述；为空时返回 undefined
 */
function sanitizeTapdDescription(
  description: string | undefined,
  maxLength = MAX_BUG_DESCRIPTION_CHARS,
): string | undefined {
  if (!description) return undefined
  const stripped = description
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, '[内嵌图片已省略]')
    .trim()
  if (!stripped) return undefined
  if (stripped.length <= maxLength) return stripped
  return `${stripped.slice(0, maxLength)}…(已截断，共 ${stripped.length} 字符)`
}

/**
 * 把 TAPD 缺陷链接、纯数字 ID 或带 `#`/`bug:` 前缀的输入规范化为纯数字缺陷 ID。
 * @param rawInput 调用方传入的缺陷标识
 * @returns 纯数字缺陷 ID
 * @throws WorkspaceBindingInputError 无法识别缺陷 ID
 */
function normalizeTapdBugId(rawInput: string): string {
  const cleaned = rawInput
    .trim()
    .replace(/^(?:bug:|tapd-bug:|#)/i, '')
    .trim()
  if (!cleaned) throw new WorkspaceBindingInputError('TAPD 缺陷 ID 不能为空。')
  if (/^\d{1,32}$/.test(cleaned)) return cleaned
  const match = /(\d{6,32})\/?(?:[?#].*)?$/.exec(cleaned)
  if (match?.[1]) return match[1]
  throw new WorkspaceBindingInputError('无法从输入中识别 TAPD 缺陷 ID，请粘贴缺陷链接或纯数字 ID。')
}

/**
 * 将多种常见输入（纯数字 TAPD ID、TAPD 详情链接、`tapd:<id>`、`#<id>`、已绑定工作区名或本地 storyId）
 * 解析为规范的纯数字 TAPD 需求 ID。
 * @param rawInput 调用方传入的需求标识
 * @param deps 依赖的工作区绑定与卡片聚合能力
 * @returns 规范化的 TAPD 需求 ID
 */
async function resolveTapdStoryIdInput(
  rawInput: string,
  deps: Pick<DevtaskMcpDeps, 'workspaceBindings' | 'storyContextCardsProvider'>,
): Promise<string> {
  const trimmed = rawInput.trim()
  const cleaned = trimmed.replace(/^(?:tapd:|#)/i, '').trim()
  try {
    return normalizeTapdStoryId(cleaned)
  } catch (error) {
    if (!(error instanceof WorkspaceBindingInputError)) throw error
    const binding = await deps.workspaceBindings.findByWorkspace(trimmed)
    if (binding?.tapdStoryId) return binding.tapdStoryId
    try {
      const snapshot = await deps.storyContextCardsProvider()
      const matched = snapshot.cards.find(
        (card) =>
          card.cardId === trimmed ||
          card.story?.storyId === trimmed ||
          card.workspace?.name === trimmed,
      )
      if (matched?.tapd?.tapdStoryId) return matched.tapd.tapdStoryId
    } catch {
      // 卡片反查失败时保留原始格式校验错误
    }
    throw error
  }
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
        const summaries = await syncWorkspaceRegistry(
          deps.workspacesRoot,
          deps.workspaceBindings,
          deps.logWarn,
          {
            entry: 'MCP refresh_workspaces',
            ...(deps.onWorkspaceChanged ? { onChanged: deps.onWorkspaceChanged } : {}),
          },
        )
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
    '按处理人查询 TAPD 需求列表（含父子需求归并与缺陷计数），可选按关键词过滤需求标题或 ID；本地缓存为空且未显式关闭刷新时会自动实时拉取一次。',
    {
      owner: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('TAPD 处理人；缺省取系统默认处理人'),
      query: z.string().trim().max(200).optional().describe('按需求 ID 或标题关键词过滤'),
      refresh: z
        .boolean()
        .optional()
        .describe('是否强制实时拉取最新 TAPD 数据；缺省在缓存为空时自动穿透'),
    },
    async (args) => {
      try {
        const configuredOwner = (await deps.settings.get()).tapdOwner?.trim()
        const effectiveOwner = args.owner || configuredOwner || defaultTapdOwner
        let source: 'live' | 'cache' = args.refresh === true ? 'live' : 'cache'
        let result = await deps.tapd.listOwnedStories(effectiveOwner, {
          force: args.refresh ?? false,
        })
        let stories = result.parentStories ?? result.stories
        // 未显式要求仅查缓存且本地缓存为空时，自动穿透实时拉取一次，避免冷库静默返回空列表
        if (args.refresh === undefined && stories.length === 0) {
          try {
            result = await deps.tapd.listOwnedStories(effectiveOwner, { force: true })
            stories = result.parentStories ?? result.stories
            source = 'live'
          } catch {
            // 实时穿透失败时保持空缓存结果，避免无外部 TAPD 配置环境报错
          }
        }
        if (args.query) {
          const needle = args.query.toLowerCase()
          stories = stories.filter(
            (story) =>
              story.storyId.toLowerCase().includes(needle) ||
              story.title.toLowerCase().includes(needle) ||
              ('children' in story && Array.isArray(story.children)
                ? story.children.some(
                    (child) =>
                      child.storyId.toLowerCase().includes(needle) ||
                      child.title.toLowerCase().includes(needle),
                  )
                : false),
          )
        }
        return mcpOk({
          owner: effectiveOwner,
          source,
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
    '按 TAPD 需求 ID、详情链接、需求上下文卡 cardId、已绑定工作区名或本地 storyId 查询需求完整详情（含正文描述、状态、处理人、迭代、子需求列表与工作区绑定关系）；默认实时拉取最新 TAPD 数据并支持本地缓存降级。',
    {
      tapdStoryId: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe('TAPD 需求 ID、详情链接、cardId、已绑定工作区名或本地 storyId'),
      refresh: z
        .boolean()
        .optional()
        .describe(
          '是否实时调用 TAPD MCP 获取最新详情与正文描述（默认 true）；传 false 仅读本地缓存',
        ),
      includeDescription: z
        .boolean()
        .optional()
        .describe('是否返回需求正文描述（已剔除内嵌 base64 图片并截断），默认 true'),
    },
    async (args) => {
      try {
        const tapdStoryId = await resolveTapdStoryIdInput(args.tapdStoryId, deps)
        const [localStory, localChildren, binding] = await Promise.all([
          deps.tapdSourceStore.find(tapdStoryId),
          deps.tapdSourceStore.findByParent(tapdStoryId),
          deps.workspaceBindings.findByTapdStory(tapdStoryId),
        ])

        const wantLive = args.refresh !== false && typeof deps.tapd.getStoryDetail === 'function'
        if (wantLive && deps.tapd.getStoryDetail) {
          try {
            const liveDetail = await deps.tapd.getStoryDetail(tapdStoryId, { refresh: true })
            if (liveDetail.story || binding) {
              const liveStory = liveDetail.story
                ? (() => {
                    const { description, ...rest } = liveDetail.story
                    if (args.includeDescription === false) return rest
                    const cleaned = sanitizeTapdDescription(
                      description,
                      MAX_DETAIL_DESCRIPTION_CHARS,
                    )
                    return cleaned ? { ...rest, description: cleaned } : rest
                  })()
                : null
              return mcpOk({
                tapdStoryId: liveDetail.tapdStoryId,
                source: liveDetail.source,
                story: liveStory
                  ? {
                      ...liveStory,
                      ...(localStory
                        ? { bugNew: localStory.bugNew, bugReopened: localStory.bugReopened }
                        : {}),
                    }
                  : null,
                children: liveDetail.children.length > 0 ? liveDetail.children : localChildren,
                binding: binding ?? null,
                urlTemplate: liveDetail.urlTemplate,
              })
            }
            return mcpError('TAPD_STORY_NOT_FOUND', `未找到 TAPD 需求：${tapdStoryId}`)
          } catch (liveError) {
            // 实时拉取失败时若本地源数据或工作区绑定存在，则优雅降级返回本地缓存并附带告警
            if (localStory || binding) {
              return mcpOk({
                tapdStoryId,
                source: 'cache',
                story: localStory ?? null,
                children: localChildren,
                binding: binding ?? null,
                warning: `实时拉取 TAPD 需求详情失败，已降级返回本地缓存：${messageOf(liveError)}`,
              })
            }
            return mcpError(
              'TAPD_STORY_READ_FAILED',
              messageOf(liveError, '实时查询 TAPD 需求详情失败。'),
            )
          }
        }

        if (!localStory && !binding) {
          return mcpError('TAPD_STORY_NOT_FOUND', `未找到 TAPD 需求：${tapdStoryId}`)
        }
        return mcpOk({
          tapdStoryId,
          source: 'cache',
          story: localStory ?? null,
          children: localChildren,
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

  const listTapdStoryBugsTool = tool(
    'list_tapd_story_bugs',
    '针对指定 TAPD 需求（支持传 TAPD ID、详情链接、需求上下文卡 cardId、已绑定工作区名或本地 storyId）查询关联缺陷明细、状态分布与未关闭数量；默认实时调用 TAPD MCP，可选包含直接子需求并按状态、处理人或关键词过滤。',
    {
      tapdStoryId: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe('TAPD 需求 ID、详情链接、cardId、已绑定工作区名或本地 storyId'),
      status: z
        .string()
        .trim()
        .max(120)
        .optional()
        .describe(
          '按缺陷状态过滤，支持竖线多选（如 new|reopened、new、in_progress、resolved、closed）；传 all 或省略返回全部状态',
        ),
      owner: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('按缺陷当前处理人精确过滤（支持 TAPD 分号多人字段）；缺省不过滤'),
      query: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe('按缺陷 ID、标题、模块、处理人或描述关键词过滤'),
      includeChildren: z
        .boolean()
        .optional()
        .describe('是否同时查询直接子需求关联的缺陷，默认 false'),
      refresh: z
        .boolean()
        .optional()
        .describe('是否实时调用 TAPD MCP 查询最新缺陷（默认 true）；传 false 仅读本地缓存'),
      includeDescription: z
        .boolean()
        .optional()
        .describe('是否返回缺陷描述正文（已过滤内嵌 base64 图片并截断），默认 true'),
    },
    async (args) => {
      try {
        if (!deps.tapd.listStoryBugs) {
          return mcpError('TAPD_BUGS_UNAVAILABLE', '当前 TAPD 适配器不支持按需求查询缺陷。')
        }
        const tapdStoryId = await resolveTapdStoryIdInput(args.tapdStoryId, deps)
        const result = await deps.tapd.listStoryBugs(tapdStoryId, {
          ...(args.status ? { status: args.status } : {}),
          ...(args.owner ? { owner: args.owner } : {}),
          ...(args.query ? { query: args.query } : {}),
          ...(args.includeChildren !== undefined ? { includeChildren: args.includeChildren } : {}),
          ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
        })
        const bugs = result.bugs.map((bug) => {
          if (args.includeDescription === false) {
            const { description: _description, ...rest } = bug
            return rest
          }
          const cleaned = sanitizeTapdDescription(bug.description, MAX_BUG_DESCRIPTION_CHARS)
          const { description: _description, ...rest } = bug
          return cleaned ? { ...rest, description: cleaned } : rest
        })
        const hint =
          !args.includeChildren && result.total === 0 && result.childStoryIds.length > 0
            ? `该父需求下直接关联缺陷为 0，但检测到 ${result.childStoryIds.length} 个子需求，可传 includeChildren=true 一并排查子需求缺陷。`
            : undefined
        return mcpOk({
          ...result,
          bugs,
          ...(hint ? { hint } : {}),
        })
      } catch (error) {
        if (error instanceof WorkspaceBindingInputError) {
          return mcpError('INVALID_TAPD_STORY_ID', error.message)
        }
        return mcpError('TAPD_STORY_BUGS_FAILED', messageOf(error, '查询 TAPD 需求关联缺陷失败。'))
      }
    },
  )

  const getTapdBugTool = tool(
    'get_tapd_bug',
    '按 TAPD 缺陷 ID（或缺陷详情链接）实时查询单条缺陷的完整详情（含完整复现描述、严重程度、优先级、状态、当前处理人、创建人、模块与修复版本）。',
    {
      bugId: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe('TAPD 缺陷 ID（如 #1138...）或缺陷详情链接'),
      includeDescription: z
        .boolean()
        .optional()
        .describe('是否返回完整缺陷描述正文（已剔除内嵌 base64 图片并截断），默认 true'),
    },
    async (args) => {
      try {
        if (!deps.tapd.getBugDetail) {
          return mcpError(
            'TAPD_BUG_DETAIL_UNAVAILABLE',
            '当前 TAPD 适配器不支持按缺陷 ID 查询详情。',
          )
        }
        const bugId = normalizeTapdBugId(args.bugId)
        const bug = await deps.tapd.getBugDetail(bugId)
        if (!bug) {
          return mcpError('TAPD_BUG_NOT_FOUND', `未找到 TAPD 缺陷：${bugId}`)
        }
        const { description, ...rest } = bug
        const cleaned =
          args.includeDescription === false
            ? undefined
            : sanitizeTapdDescription(description, MAX_DETAIL_DESCRIPTION_CHARS)
        return mcpOk({
          bugId,
          bug: cleaned ? { ...rest, description: cleaned } : rest,
        })
      } catch (error) {
        if (error instanceof WorkspaceBindingInputError) {
          return mcpError('INVALID_TAPD_BUG_ID', error.message)
        }
        return mcpError('TAPD_BUG_READ_FAILED', messageOf(error, '查询 TAPD 缺陷详情失败。'))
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
        // 主操作前捕获绑定、工作区路径/项目、本地需求身份与实例登记；
        // 预取失败不阻断删除，归属不明时保留注册并告警。
        const cleanupDeps: WorkspaceCleanupDeps = {
          workspacesRoot: deps.workspacesRoot,
          bindings: deps.workspaceBindings,
          supervisor: deps.storyServiceSupervisor,
        }
        const captureWarnings: string[] = []
        const captureLogs: string[] = []
        const captured = await captureWorkspaceCleanup(
          cleanupDeps,
          { workspaceName: args.workspaceName },
          captureWarnings,
          captureLogs,
        )
        const result = await deleteWorkspace(deps.workspacesRoot, args.workspaceName)
        result.warnings.push(...captureWarnings)
        result.logs.push(...captureLogs)
        await deps.workspaceBindings.deleteWorkspaceByName(args.workspaceName)
        // 主操作完成后按捕获目标清理实例；失败只告警，不回滚已删的工作区
        await cleanupCapturedWorkspaceService(cleanupDeps, captured, result.warnings, result.logs)
        deps.onWorkspaceChanged?.()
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
        let workspaces = await deps.workspaceBindings.listWorkspaceSummaries()
        let target = workspaces.find((workspace) => workspace.name === args.workspaceName)
        if (!target) {
          // DB 未命中时兜底扫盘再查：工作区刚创建、派生表尚未同步时仍可绑定；
          // 扫盘异常吞掉并保持原有 WORKSPACE_NOT_FOUND 错误契约。
          try {
            await syncWorkspaceRegistry(deps.workspacesRoot, deps.workspaceBindings, deps.logWarn, {
              entry: 'MCP 绑定补扫',
              ...(deps.onWorkspaceChanged ? { onChanged: deps.onWorkspaceChanged } : {}),
            })
            workspaces = await deps.workspaceBindings.listWorkspaceSummaries()
            target = workspaces.find((workspace) => workspace.name === args.workspaceName)
          } catch {
            // 保持原错误返回
          }
        }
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
        deps.onWorkspaceChanged?.()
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
        const cleanupDeps: WorkspaceCleanupDeps = {
          workspacesRoot: deps.workspacesRoot,
          bindings: deps.workspaceBindings,
          supervisor: deps.storyServiceSupervisor,
        }
        let hadBinding = true
        try {
          hadBinding = (await deps.workspaceBindings.list()).some(
            (item) => item.tapdStoryId === tapdStoryId,
          )
        } catch {
          // 读取失败时保持保守：主操作若成功仍失效
        }
        const warnings: string[] = []
        const logs: string[] = []
        const captured = await captureWorkspaceCleanup(cleanupDeps, { tapdStoryId }, warnings, logs)
        const bindings = await deps.workspaceBindings.remove(tapdStoryId)
        await cleanupCapturedWorkspaceService(cleanupDeps, captured, warnings, logs)
        if (hadBinding) deps.onWorkspaceChanged?.()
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
    listTapdStoryBugsTool,
    getTapdBugTool,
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
