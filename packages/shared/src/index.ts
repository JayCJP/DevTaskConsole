import { z } from 'zod'

/** 小熊 Agent 默认网络环境标识（国内版）；清空后切换为海外版 */
export const defaultAgentInternetEnv = 'internal'

/** 小熊 Agent 单轮默认最大推理轮数 */
export const defaultAgentMaxTurns = 20

/** 小熊 Agent API Key 生效来源：配置表 / 服务端环境变量 / 未配置 */
export const agentApiKeySourceSchema = z.enum(['settings', 'env', 'none'])

/** 通道状态可选元数据（目前用于 agent 通道展示凭证来源、生效模型与网络环境） */
export const channelMetaSchema = z.object({
  configured: z.boolean().optional(),
  source: agentApiKeySourceSchema.optional(),
  model: z.string().optional(),
  internetEnv: z.string().optional(),
})

export const channelStateSchema = z.object({
  fetchedAt: z.string().datetime().nullable(),
  ok: z.boolean(),
  stale: z.boolean(),
  error: z.string().optional(),
  meta: channelMetaSchema.optional(),
})

export const repositoryCandidateSchema = z.object({
  name: z.string(),
  path: z.string(),
})

/**
 * DevOps 默认分组名。
 * 约定：git 仓库名与 DevOps 应用名一致，分组默认取该值；
 * 只有名称不一致的项目才需要人工保存差异映射。
 */
export const defaultDevOpsGroup = 'JenkinsFrontweb'

/**
 * 上游系统（GitLab / DevOps）返回的时间字段。
 * 允许带上时区偏移的 ISO 时间（如 `2026-11-11T12:16:22.144+08:00`），
 * 避免上游格式差异导致整个快照校验失败；控制台自身生成的时间仍使用严格 UTC。
 */
export const upstreamDateTimeSchema = z.string().datetime({ offset: true })

export const applicationMappingSchema = z
  .object({
    repoName: z.string().min(1).max(200),
    gitlabProjectId: z.number().int().positive().optional(),
    devopsApp: z.string().min(1).max(200).optional(),
    devopsGroup: z.string().min(1).max(200).optional(),
  })
  .refine(
    (mapping) => mapping.gitlabProjectId !== undefined || mapping.devopsApp !== undefined,
    'At least one integration mapping is required.',
  )
  .refine(
    (mapping) => (mapping.devopsApp === undefined) === (mapping.devopsGroup === undefined),
    'DevOps app and group must be configured together.',
  )

/** 是否含 ASCII 控制字符（用码点判断，避免在正则字面量里出现控制字符） */
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0
    return code < 0x20 || code === 0x7f
  })
}

/**
 * 工作区名校验：允许中文及其它 Unicode 字符，但排除 Windows 目录名非法字符、
 * 控制字符、相对路径段与首尾空格（工作区名同时是目录名与 .code-workspace 文件名）。
 */
export function isValidWorkspaceName(name: string): boolean {
  return (
    name !== '.' &&
    name !== '..' &&
    !name.endsWith('.') &&
    name === name.trim() &&
    !hasControlCharacter(name) &&
    !/[\\/:*?"<>|]/.test(name)
  )
}

/** git 分支名校验：允许中文及其它 Unicode 字符，但遵守 git check-ref-format 的禁用规则 */
function isValidBranchName(branch: string): boolean {
  return (
    !hasControlCharacter(branch) &&
    !/[\\ ~^:?*[\]]/.test(branch) &&
    !branch.includes('..') &&
    !branch.includes('@{') &&
    !branch.includes('//') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock')
  )
}

export const workspaceInitializationRequestSchema = z.object({
  workspaceName: z
    .string()
    .min(1)
    .max(80)
    .refine(isValidWorkspaceName, '工作区名含非法字符或为相对路径段。'),
  repositoryNames: z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^,\r\n]+$/),
    )
    .min(1)
    .max(100)
    .refine((names) => new Set(names).size === names.length, 'Repository names must be unique.'),
  branch: z
    .string()
    .min(1)
    .max(250)
    .refine(isValidBranchName, '分支名不符合 git 命名规则。')
    .optional(),
  baseBranch: z
    .string()
    .min(1)
    .max(250)
    .refine(isValidBranchName, '基线分支名不符合 git 命名规则。')
    .optional(),
  skipInstall: z.boolean().default(false),
  skipGraphify: z.boolean().default(false),
  /** 工作区操作模式：Create 新建/补齐、Add 向已有工作区新增项目、Remove 移除项目 */
  mode: z.enum(['Create', 'Add', 'Remove']).default('Create'),
})

export const workspaceInitializationJobSchema = z.object({
  id: z.string().uuid(),
  workspaceName: z.string(),
  /**
   * 任务状态。
   * `interrupted` 表示服务重启时确认子进程已不存在；`orphaned` 表示服务重启时
   * 子进程仍在运行但已被本服务脱离，控制台只能观察、不能接管其 stdio。
   */
  status: z.enum(['running', 'succeeded', 'failed', 'interrupted', 'orphaned']),
  stage: z.enum([
    'worktree',
    'workspace_file',
    'install',
    'graphify',
    'verify',
    'complete',
    'failed',
  ]),
  logs: z.array(z.string()),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  exitCode: z.number().int().nullable(),
  /** 启动的 PowerShell 子进程 PID；用于服务重启后判断进程是否仍存活 */
  pid: z.number().int().positive().optional(),
  /** 已重新执行的次数；用于界面区分首次执行与续跑 */
  resumeCount: z.number().int().nonnegative().optional(),
  /** 原始初始化参数；续跑时以同一参数重放幂等脚本 */
  request: workspaceInitializationRequestSchema.optional(),
})

/** 初始化任务续跑请求：必须显式确认，避免误触重复执行 */
export const workspaceInitializationResumeRequestSchema = z.object({
  /** 续跑会重复执行幂等脚本，需确认已知晓 */
  acknowledgeRerun: z.literal(true),
})

export const workspacePreviewSchema = z.object({
  logs: z.array(z.string()),
  exitCode: z.number().int(),
})

/** 工作区内的单个项目（git worktree 检出目录） */
export const workspaceProjectSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** 当前检出的分支名；读取失败时缺省 */
  branch: z.string().optional(),
  /** 当前 HEAD 提交号；读取失败时缺省 */
  commitId: z.string().optional(),
  /** 是否为 git worktree 检出（区别于独立克隆） */
  worktree: z.boolean(),
})

/** 工作区列表项：工作区目录 + .code-workspace 文件 + 项目集合 */
export const workspaceSummarySchema = z.object({
  name: z.string(),
  path: z.string(),
  /** <工作区名>.code-workspace 的绝对路径；不存在或缺省 */
  workspaceFile: z.string().optional(),
  /** 工作区目录最后修改时间（ISO 字符串） */
  updatedAt: z.string().optional(),
  /** .code-workspace 中声明但目录已缺失的项目数 */
  missingProjects: z.array(z.string()),
  projects: z.array(workspaceProjectSchema),
})

/** 删除工作区请求体：必须逐字输入确认文案 */
export const workspaceDeleteRequestSchema = z.object({
  confirmText: z.literal('确认删除'),
})

/** 从工作区移除项目请求体：必须逐字输入确认文案；工作区名从路由参数取 */
export const workspaceProjectRemoveRequestSchema = z.object({
  repositoryNames: z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^,\r\n]+$/),
    )
    .min(1)
    .max(100)
    .refine((names) => new Set(names).size === names.length, 'Repository names must be unique.'),
  confirmText: z.literal('确认移除'),
})

/** 删除工作区结果：逐项目记录 worktree 移除情况 */
export const workspaceDeleteResultSchema = z.object({
  name: z.string(),
  path: z.string(),
  removedWorktrees: z.array(z.string()),
  removedDirectories: z.array(z.string()),
  logs: z.array(z.string()),
  warnings: z.array(z.string()),
})

/**
 * 工作区创建合并请求时可选的基线目标分支。
 * 顺序即前端下拉的展示顺序，第一个 `test` 为默认值。
 */
export const mergeRequestTargetBranches = [
  'dev',
  'test',
  'pre',
  'pre-txnj',
  'master',
  'prod-txnj',
] as const

/** 目标分支的默认值（前端下拉默认选中） */
export const defaultMergeRequestTargetBranch = 'test'

/** 合并请求目标分支校验：只允许约定的基线分支，避免误合并到临时分支 */
export const mergeRequestTargetBranchSchema = z.enum(mergeRequestTargetBranches)

/**
 * 工作区批量创建合并请求的请求体。
 * 源分支固定取项目 worktree 当前检出的分支，不在这里传，避免与本地实际状态不一致。
 */
export const workspaceMergeRequestCreateRequestSchema = z.object({
  /** 合并目标分支 */
  targetBranch: mergeRequestTargetBranchSchema,
  /** 只对指定项目创建；缺省表示工作区内的全部项目 */
  projects: z.array(z.string().trim().min(1).max(200)).min(1).max(200).optional(),
})

/** 单个项目的合并请求创建结果 */
export const workspaceMergeRequestCreateItemSchema = z.object({
  /** 工作区内的项目名（仓库目录名） */
  project: z.string(),
  /** 源分支：项目 worktree 当前检出的分支 */
  sourceBranch: z.string().optional(),
  /** 目标分支 */
  targetBranch: z.string(),
  /** 处理结果：created 已创建 / exists 已存在未重复创建 / failed 失败 */
  status: z.enum(['created', 'exists', 'failed']),
  /** 匹配到的 GitLab 项目 ID */
  gitlabProjectId: z.number().int().positive().optional(),
  /** 合并请求 iid */
  mergeRequestIid: z.string().optional(),
  /** 合并请求页面链接 */
  webUrl: z.string().optional(),
  /** 失败或跳过原因 */
  message: z.string().optional(),
})

/** 工作区批量创建合并请求的结果：逐项目返回，单个失败不影响其它项目 */
export const workspaceMergeRequestCreateResultSchema = z.object({
  /** 工作区名 */
  workspace: z.string(),
  /** 本次使用的目标分支 */
  targetBranch: z.string(),
  /** 逐项目结果，顺序与请求中的项目顺序一致 */
  items: z.array(workspaceMergeRequestCreateItemSchema),
})

/** TAPD 需求公共字段（父行与折叠子行共用） */
const tapdStoryFields = {
  storyId: z.string(),
  title: z.string(),
  /** TAPD 原始状态码（如 status_9），不做本地猜测式翻译 */
  status: z.string().optional(),
  /** 状态中文名，来自 TAPD 工作流状态映射（如 status_9 → 已发布） */
  statusLabel: z.string().optional(),
  /** TAPD 处理人，可能是用分号分隔的多人 */
  owner: z.string().optional(),
  iterationName: z.string().optional(),
  priority: z.string().optional(),
  createdAt: z.string().optional(),
  tapdUrl: z.string().url(),
}

/**
 * TAPD 子需求（数据元）：按处理人从 TAPD 查询得到的只读快照。
 * storyId 为 TAPD 需求 ID，tapdUrl 为可直接打开的详情链接。
 */
export const tapdChildStorySchema = z.object(tapdStoryFields)

/**
 * TAPD 需求数据元：父需求一行 + 折叠的子需求。
 * 顶层为父需求行（tapdUrl 指向父），children 为子需求。
 */
export const tapdStorySchema = z.object({
  ...tapdStoryFields,
  /** TAPD 父需求 ID；"0" 或缺省表示自身即父需求 */
  parentStoryId: z.string().optional(),
  /** 折叠在其下的子需求 */
  children: z.array(tapdChildStorySchema).optional(),
  /** 看板行是否为父需求行（用于前端区分渲染父/子） */
  isParentRow: z.boolean().optional(),
  /** 该行展示用的父需求链接：子行指向其父，父行指向自身 */
  parentTapdUrl: z.string().url().optional(),
  /** 该需求（或其子需求集合）下关联到本人（看板 owner）的新增/重开缺陷数 */
  bugNew: z.number().int().nonnegative().optional(),
  bugReopened: z.number().int().nonnegative().optional(),
})

/**
 * 工作区与 TAPD 需求的绑定关系：一个工作区只绑定一个需求，一个需求只绑定一个工作区。
 * 绑定关系只存本地，不由仓库名或需求标题推断。
 */
export const workspaceBindingSchema = z.object({
  /** TAPD 需求 ID */
  tapdStoryId: z.string().min(1).max(200),
  /** 本地工作区名（取自 *.code-workspace 文件名） */
  workspaceName: z.string().min(1).max(200),
  /** 手动添加时缓存的 TAPD 需求标题 */
  storyTitle: z.string().min(1).max(500).optional(),
  /** 手动添加时缓存的 TAPD 需求链接 */
  tapdUrl: z.string().url().optional(),
  updatedAt: z.string().datetime(),
})

/** 保存绑定的请求体：tapdStoryId 允许直接粘贴 TAPD 链接，由服务端提取 ID */
export const workspaceBindingRequestSchema = z.object({
  tapdStoryId: z.string().trim().min(1).max(500),
  workspaceName: z.string().trim().min(1).max(200),
  storyTitle: z.string().trim().min(1).max(500).optional(),
  tapdUrl: z.string().trim().url().optional(),
})

/** 当前控制台使用的默认 TAPD 项目；与看板及 TAPD 聚合器保持一致 */
export const defaultTapdWorkspaceId = 38260062

/** 控制台默认 TAPD 处理人；未配置时的兜底值，与各端历史硬编码保持一致 */
export const defaultTapdOwner = '蔡杰鹏'

/**
 * 控制台可编辑配置的 zod schema。
 * 全部字段可选，空字符串表示“未设置”，服务端读取时按优先级回退。
 * - devtaskSourceRoot：工作区候选项目的扫描根目录
 * - tapdOwner：看板与缺陷巡检口径的默认 TAPD 处理人
 * - cacheDirectory：缓存文件（候选/看板/快照）的存放目录，为空时回退数据目录
 */
export const consoleSettingsSchema = z.object({
  devtaskSourceRoot: z.string().trim().max(1000).optional(),
  tapdOwner: z.string().trim().max(100).optional(),
  cacheDirectory: z.string().trim().max(1000).optional(),
})

/** PUT 配置请求体：与 consoleSettingsSchema 相同，允许前端只提交部分字段 */
export const consoleSettingsUpdateSchema = consoleSettingsSchema

/**
 * 配置文件读写专用 schema：在已知字段之外保留未知键。
 * 这样旧版本服务读写配置时不会抹掉新版本写入的字段，支持多版本共存滚动升级。
 */
export const consoleSettingsFileSchema = consoleSettingsSchema.passthrough()

/**
 * Story 进程托管方式枚举：app-hc（默认）/ herdr / spawn。
 * 启动期读取，改动后需重启服务生效。
 */
export const storyLauncherSchema = z.enum(['app-hc', 'herdr', 'spawn'])

/**
 * 初始化配置表单 schema：首次启动一次性填完并写入 app_settings 表。
 * - password：登录密码，非空（明文存储，由 Q13 明确选择）
 * - mcpConfigPath：mcp.json 路径，非空
 * - tapdWorkspaceId：TAPD 项目 id，正整数
 * - workspacesRoot / devtaskSourceRoot：工作区与候选项目扫描根目录，非空
 * - tapdOwner：TAPD 处理人，非空
 * - cacheDirectory：缓存目录，选填
 * - storyLauncher：进程托管方式，缺省 app-hc
 * - agentApiKey：CodeBuddykey（小熊 Agent API Key），选填
 */
export const setupConfigSchema = z.object({
  password: z.string().min(1).max(500),
  mcpConfigPath: z.string().trim().min(1).max(1000),
  tapdWorkspaceId: z.number().int().positive(),
  workspacesRoot: z.string().trim().min(1).max(1000),
  devtaskSourceRoot: z.string().trim().min(1).max(1000),
  tapdOwner: z.string().trim().min(1).max(100),
  cacheDirectory: z.string().trim().max(1000).optional(),
  storyLauncher: storyLauncherSchema.default('app-hc'),
  agentApiKey: z.string().trim().max(500).optional(),
})

/**
 * `/api/v1/setup-config` 对外读取响应的公共字段 schema。
 * 密码与小熊 Agent API Key 永不回传明文，仅暴露 hasAgentApiKey、脱敏摘要与来源标记。
 */
export const setupConfigPublicSchema = setupConfigSchema
  .omit({ password: true, agentApiKey: true })
  .partial()
  .extend({
    hasAgentApiKey: z.boolean().optional(),
    agentApiKeyMask: z.string().optional(),
    agentApiKeySource: agentApiKeySourceSchema.optional(),
    agentInternetEnv: z.string().trim().max(100).optional(),
    agentModel: z.string().trim().max(200).optional(),
    agentMaxTurns: z.number().int().min(1).max(200).optional(),
  })

/**
 * `PUT /api/v1/setup-config` 请求体 schema：支持增量合并更新。
 * - `agentApiKey`：仅非空字符串覆盖已存 Key，空串/缺省保持原值不变；
 * - `clearAgentApiKey: true`：显式清除配置表中已存的 Key（不回退环境变量）；
 * - `agentInternetEnv`：传空串 `''` 表示显式切换海外版；
 * - `agentMaxTurns`：传正整数覆盖，传 `null` 清除配置表值并回退默认。
 */
export const setupConfigUpdateSchema = z.object({
  mcpConfigPath: z.string().trim().min(1).max(1000).optional(),
  tapdWorkspaceId: z.number().int().positive().optional(),
  workspacesRoot: z.string().trim().min(1).max(1000).optional(),
  devtaskSourceRoot: z.string().trim().min(1).max(1000).optional(),
  tapdOwner: z.string().trim().min(1).max(100).optional(),
  cacheDirectory: z.string().trim().max(1000).optional(),
  storyLauncher: storyLauncherSchema.optional(),
  agentApiKey: z.string().trim().max(500).optional(),
  clearAgentApiKey: z.boolean().optional(),
  agentInternetEnv: z.string().trim().max(100).optional(),
  agentModel: z.string().trim().max(200).optional(),
  agentMaxTurns: z.number().int().min(1).max(200).nullable().optional(),
})

/** 初始化状态响应 schema：initialized 由配置表 initialized=1 判定。 */
export const setupStatusSchema = z.object({
  initialized: z.boolean(),
})

/** 重置密码结果 schema：reset 表示 password 与 initialized 是否已清除。 */
export const resetPasswordResultSchema = z.object({
  reset: z.boolean(),
})

/**
 * CodeBuddy 原生会话条目（对应 `GET /api/v1/sessions` 的 SessionList.sessions[]）。
 */
export const codeBuddySessionSchema = z.object({
  id: z.string().min(1),
  name: z.string().default('未命名会话'),
  createdAt: z.number(),
  updatedAt: z.number(),
  messageCount: z.number().int().nonnegative().default(0),
  isCurrent: z.boolean().default(false),
  projectId: z.string().optional(),
  cwd: z.string().optional(),
  status: z.string().optional(),
  isPlayground: z.boolean().optional(),
  isUserDefinedTitle: z.number().int().optional(),
  /** 由控制台聚合 `sessions/pins` 后补充 */
  pinned: z.boolean().optional(),
  /** 由控制台按 Story 服务补充所属 Story */
  storyId: z.string().optional(),
})

/** 会话列表响应（附带置顶 ID 集合） */
export const codeBuddySessionListResponseSchema = z.object({
  sessions: z.array(codeBuddySessionSchema),
  pinned: z.array(z.string()).default([]),
})

/** 重命名 CodeBuddy 会话请求体 */
export const codeBuddySessionRenameRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
})

/** 置顶/取消置顶 CodeBuddy 会话请求体 */
export const codeBuddySessionPinRequestSchema = z.object({
  sessionId: z.string().min(1).max(200),
  pinned: z.boolean(),
})

/** 向当前活会话投递轻量回复请求体 */
export const codeBuddySessionReplyRequestSchema = z.object({
  text: z.string().trim().min(1).max(40_000),
})

/** 写入占位会话的写入归属：控制台自身 / 外部客户端 / 定时巡检 / 无人占用 */
export const writerOwnerSchema = z.enum(['self', 'external', 'cron', 'none'])

/** 当前活会话与 ACP writer 占用状态（对应 `GET /api/v1/sessions/live`） */
export const codeBuddyLiveSessionSchema = z.object({
  sessionId: z.string().nullable(),
  writerOccupied: z.boolean(),
  writerOwner: writerOwnerSchema.optional(),
})

/** 会话回放顶层空闲快照（对应 `GET /api/v1/sessions/{id}/replay` 可选 `snapshot` 字段） */
export const codeBuddySessionReplaySnapshotSchema = z.object({
  busy: z.boolean().optional(),
  activeGoal: z.unknown().optional(),
})

/** 会话历史回放事件序列（对应 `GET /api/v1/sessions/{id}/replay`） */
export const codeBuddySessionReplaySchema = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().optional(),
  events: z.array(z.record(z.string(), z.unknown())),
  snapshot: codeBuddySessionReplaySnapshotSchema.optional(),
})

/** 会话 token 用量统计（对应 `SessionCostTokenUsage`） */
export const codeBuddySessionTokenUsageSchema = z
  .object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(),
    cacheCreationTokens: z.number().optional(),
    totalTokens: z.number().optional(),
    contextTokens: z.number().optional(),
  })
  .passthrough()

/** 会话成本账本（对应 `GET /api/v1/sessions/{id}/cost`） */
export const codeBuddySessionCostSchema = z
  .object({
    version: z.number().optional(),
    scope: z.string().optional(),
    sessionId: z.string(),
    source: z.enum(['live', 'persisted']).optional(),
    total: z
      .object({
        credits: z.number().default(0),
        hasCredits: z.boolean().default(false),
        usage: codeBuddySessionTokenUsageSchema.default({}),
        modelCalls: z.number().int().default(0),
      })
      .passthrough(),
    usageByModel: z.record(z.string(), codeBuddySessionTokenUsageSchema).default({}),
  })
  .passthrough()

/** ACP 连接凭证响应（对应 `POST /api/v1/acp/connect`） */
export const acpConnectResponseSchema = z.object({
  connectionId: z.string().min(1),
  sessionToken: z.string().optional(),
  /**
   * 连接是否由控制台 Node 服务托管并已完成 initialize（02 起为 true）。
   * 托管连接已由 Node 完成握手，调用方不得再对同一连接重复 initialize（真实实例会回 400 already initialized）。
   */
  managed: z.boolean().optional(),
})

/** ACP JSON-RPC 2.0 请求体（对应 `POST /api/v1/acp`） */
export const acpJsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string().min(1).max(120),
  params: z.record(z.string(), z.unknown()).optional(),
})

export type WriterOwner = z.infer<typeof writerOwnerSchema>
export type CodeBuddySession = z.infer<typeof codeBuddySessionSchema>
export type CodeBuddySessionListResponse = z.infer<typeof codeBuddySessionListResponseSchema>
export type CodeBuddyLiveSession = z.infer<typeof codeBuddyLiveSessionSchema>
export type CodeBuddySessionReplaySnapshot = z.infer<typeof codeBuddySessionReplaySnapshotSchema>
export type CodeBuddySessionReplay = z.infer<typeof codeBuddySessionReplaySchema>
export type CodeBuddySessionCost = z.infer<typeof codeBuddySessionCostSchema>
export type AcpConnectResponse = z.infer<typeof acpConnectResponseSchema>
export type AcpJsonRpcRequest = z.infer<typeof acpJsonRpcRequestSchema>

export const requirementSchema = z.object({
  storyId: z.string(),
  tapdStoryId: z.string().optional(),
  /** TAPD 项目 workspace_id，用于生成缺陷巡检任务模板 */
  tapdWorkspaceId: z.number().int().positive().optional(),
  title: z.string(),
  status: z.string().optional(),
  priority: z.string().optional(),
  owner: z.string().optional(),
  iterationName: z.string().optional(),
  phase: z.number().int().min(0).max(6).optional(),
  /** Harness 启动模式（run/fixbugs），由 story-info.json 声明 */
  mode: z.enum(['run', 'fixbugs']).optional(),
  bugNew: z.number().int().nonnegative().optional(),
  bugReopened: z.number().int().nonnegative().optional(),
  workspacePath: z.string().optional(),
  cronEnabled: z.boolean().optional(),
})

export const bugSchema = z.object({
  id: z.string(),
  storyId: z.string(),
  title: z.string().optional(),
  status: z.string(),
  currentOwner: z.string(),
  created: z.string().optional(),
  module: z.string().optional(),
  description: z.string().optional(),
})

export const harnessBugSchema = z.object({
  storyId: z.string(),
  bugId: z.string(),
  title: z.string(),
  status: z.string(),
  category: z.enum(['frontend', 'backend', 'collab']).optional(),
  commentCount: z.number().int().nonnegative().optional(),
  commentDigest: z.string().optional(),
  writeback: z
    .object({
      commentedAt: z.string(),
      statusChangedAt: z.string().optional(),
      commentKind: z.enum(['fixed', 'to_backend', 'to_collab', 'manual']),
    })
    .optional(),
})

export const openQuestionSchema = z.object({
  storyId: z.string(),
  id: z.string(),
  question: z.string(),
  resolution: z.string().optional(),
  state: z.enum(['pending_confirmation', 'no_proposal', 'confirmed', 'confirmed_informal']),
})

export const harnessActiveSchema = z.object({
  storyId: z.string(),
  title: z.string(),
  mode: z.enum(['run', 'fixbugs']).optional(),
  phase: z.number().int().min(0).max(6).optional(),
  status: z.string().optional(),
  workspacePath: z.string(),
  activatedAt: z.string().optional(),
})

export const inboxItemSchema = z.object({
  id: z.string(),
  kind: z.enum([
    'blocked_job',
    'open_question',
    'reopened_bug',
    'merge_request',
    'failed_build',
    'credential_warning',
  ]),
  title: z.string(),
  reason: z.string(),
  requirementId: z.string().optional(),
  /**
   * 事项所属工作区名（`*.code-workspace` 文件名）。
   * 只有被工作区流水线认领的 Story 才有值，口径与看板/流水线完全一致。
   */
  workspaceName: z.string().optional(),
  /** 事项所属 Story 所在项目目录（相对工作区根目录的路径），用于展示更具体的仓位置 */
  workspacePath: z.string().optional(),
  priority: z.enum(['high', 'normal']),
  updatedAt: z.string().datetime().optional(),
  target: z.string().optional(),
})

/** 定时任务单次执行的状态，取值与 CodeBuddy scheduled-tasks API 一致 */
export const cronExecutionStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed'])

/**
 * 定时任务执行记录（归一后）。
 * 数据可能来自 CodeBuddy API，也可能来自工作区内的 scheduled_task_executions.json，
 * 因此必须带上 source，前端据此区分实时数据与离线兜底数据。
 */
export const cronExecutionSchema = z.object({
  /** 执行记录 ID */
  id: z.string(),
  /** 所属定时任务 ID */
  taskId: z.string(),
  /** 执行状态 */
  status: cronExecutionStatusSchema,
  /** 开始时间（ISO UTC） */
  startedAt: z.string().datetime(),
  /** 结束时间（ISO UTC）；仍在排队或运行时缺省 */
  finishedAt: z.string().datetime().optional(),
  /** CodeBuddy 运行 ID，失败排查时用于定位会话 */
  runId: z.string().optional(),
  /** 失败原因摘要 */
  error: z.string().optional(),
  /** 数据来源：api 为实时查询，file 为本地文件兜底 */
  source: z.enum(['api', 'file']),
})

/** 执行记录分页响应 */
export const cronExecutionPageSchema = z.object({
  executions: z.array(cronExecutionSchema),
  /** 下一页游标；仅 API 来源可能返回 */
  nextCursor: z.string().optional(),
  hasMore: z.boolean(),
  /** 本次数据来源，与每条记录的 source 保持一致 */
  source: z.enum(['api', 'file']),
  /** 兜底原因说明，例如实例不可达；为 API 数据时缺省 */
  warning: z.string().optional(),
})

/** 定时任务的归属模式：只查询，或查询并修复 */
export const cronModeSchema = z.enum(['query_only', 'query_fix'])

/** 定时巡检专属会话状态：ok=归属会话存在；owner_missing=归属会话已丢失（读路径只标记不重建） */
export const cronOwnerStateSchema = z.enum(['ok', 'owner_missing'])

/** 定时巡检专属会话来源：console=控制台通过 ACP 创建/重建；legacy=存量映射 */
export const cronOwnerOriginSchema = z.enum(['console', 'legacy'])

export const cronSchema = z.object({
  id: z.string(),
  storyId: z.string().optional(),
  /** 任务所在目录相对工作区根目录的路径（`<工作区目录>/<项目名>`），用于按工作区归位 */
  workspacePath: z.string().optional(),
  storyTitle: z.string().optional(),
  mode: cronModeSchema.optional(),
  enabled: z.boolean().optional(),
  cron: z.string(),
  nextRun: z.string().datetime().optional(),
  /** 上次执行时间（ISO UTC）；上游缺省时前端可用它推算下次运行 */
  lastFiredAt: z.string().datetime().optional(),
  ownerSessionId: z.string().optional(),
  /** CodeBuddy 任务原生绑定的 session；与本地人工 owner 映射分开保存 */
  sessionId: z.string().optional(),
  promptFirstLine: z.string().optional(),
  expiresAt: z.string().datetime().optional(),
  /** 是否跨 session 持久化 */
  durable: z.boolean().optional(),
  /** 是否循环执行 */
  recurring: z.boolean().optional(),
  /** 有效期天数；null 表示明确永不过期 */
  expiryDays: z.number().int().nullable().optional(),
  /** 最近一次执行记录；仅在读取执行记录后填充 */
  lastExecution: cronExecutionSchema.optional(),
  /**
   * 专属会话状态：读路径发现归属会话已不在该 Story 的会话列表时为 owner_missing（只标缺失、不重建），
   * 正常绑定或缺省（存量/未探测）时为 ok/缺省。写路径发现缺失会自动重建并返回 rebuilt。
   */
  ownerState: cronOwnerStateSchema.optional(),
})

/**
 * 创建定时任务请求。
 * storyId 用于解析目标 CodeBuddy 实例端口（按 Story 服务注册表，不做全局回退）。
 */
export const cronCreateRequestSchema = z.object({
  storyId: z.string().min(1).max(200),
  cron: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(40_000),
  recurring: z.boolean().optional(),
  durable: z.boolean().optional(),
  /** 有效期天数；null 表示永不过期 */
  expiryDays: z.number().int().min(1).max(365).nullable().optional(),
  mode: cronModeSchema.optional(),
  ownerSessionId: z.string().trim().min(1).max(200).optional(),
})

/** 更新定时任务请求：所有字段可选，至少需要一项 */
export const cronUpdateRequestSchema = z
  .object({
    cron: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(40_000).optional(),
    recurring: z.boolean().optional(),
    durable: z.boolean().optional(),
    enabled: z.boolean().optional(),
    expiryDays: z.number().int().min(1).max(365).nullable().optional(),
    mode: cronModeSchema.optional(),
    ownerSessionId: z.string().trim().min(1).max(200).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, '至少需要提供一个待更新字段。')

/** 保存 owner 映射请求：verify 为 true 时先校验 session 归属再落库 */
export const cronOwnerRequestSchema = z.object({
  storyId: z.string().min(1).max(200),
  ownerSessionId: z.string().trim().min(1).max(200),
  mode: cronModeSchema,
  /** 是否强制校验 session 属于该 Story 工作区；默认 true */
  verify: z.boolean().optional(),
})

/**
 * 派发请求：把定时任务派发到专属会话立即执行（后台 ACP session/resume + session/prompt）。
 * 派发是实时动作，不创建 Job、不产生站点私有派发记录；HTTP 立即返回 202 + dispatchId。
 */
export const cronDispatchRequestSchema = z.object({
  /**
   * 派发使用的提示词。
   * 缺省使用 `/start fixbugs <storyId>`：这是站点能确认语义的最小指令；
   * 不把定时任务 prompt 的首行当作完整指令，避免拼出半截上下文。
   */
  prompt: z.string().trim().min(1).max(40_000).optional(),
})

/** Story 服务运行期监督事件 */
export const serviceEventSchema = z.object({
  id: z.string(),
  storyId: z.string(),
  /** 事件级别：info 正常重启提示，error 最终失败 */
  level: z.enum(['info', 'warning', 'error']),
  /** 事件类型：restart 表示自动重启，failed 表示重试耗尽，recovered 表示恢复健康 */
  kind: z.enum(['restart', 'failed', 'recovered']),
  message: z.string(),
  createdAt: z.string().datetime(),
})

/**
 * 部署事实口径。
 * `unknown` 表示控制台无法从 DevOps 现有字段确认线上部署版本，
 * 页面必须展示「无法确认」，不得由构建成功推断为已部署。
 */
export const deployFactSchema = z.object({
  /** 是否观察到部署事实 */
  fact: z.enum(['unknown', 'observed']),
  /** 可读结论，直接展示给用户 */
  statement: z.string(),
  /** 观察到的环境说明；fact 为 unknown 时缺省 */
  environment: z.string().optional(),
})

/** MR diff 摘要：变更文件数、增删行与热点文件 */
export const mergeRequestDiffSummarySchema = z.object({
  /** 变更文件总数 */
  filesChanged: z.number().int().nonnegative(),
  /** 新增行数；GitLab 未提供时缺省 */
  additions: z.number().int().nonnegative().optional(),
  /** 删除行数；GitLab 未提供时缺省 */
  deletions: z.number().int().nonnegative().optional(),
  /** 变更行数最多的文件名（按变更量降序，最多 5 个） */
  hotFiles: z.array(z.string()),
  /** 是否因为文件过多而截断统计 */
  truncated: z.boolean(),
})

export const buildSchema = z.object({
  id: z.string(),
  app: z.string(),
  group: z.string().optional(),
  number: z.string().optional(),
  branch: z.string().optional(),
  commitId: z.string().optional(),
  succeed: z.boolean().nullable(),
  buildDate: upstreamDateTimeSchema.optional(),
  durationTime: z.number().nonnegative().optional(),
  operator: z.string().optional(),
  fileUrl: z.string().url().optional(),
})

export const branchSchema = z.object({
  app: z.string(),
  group: z.string().optional(),
  name: z.string(),
  commitId: z.string().optional(),
  lastCommitTime: upstreamDateTimeSchema.optional(),
})

/**
 * 构建环境标识。前端分段器与后端共用同一口径。
 * 6 档环境各有固定的 build_other 与分支映射，见下方 buildEnvironmentSpecs。
 */
export const buildEnvironmentSchema = z.enum([
  'dev',
  'test',
  'pre',
  'pre-txnj',
  'prod-txnj',
  'prod',
])
export type BuildEnvironment = z.infer<typeof buildEnvironmentSchema>

/**
 * 单个构建环境的固定参数口径。
 * - buildOther：DevOps `build_other` 参数值；prod 特例为 `build`。
 * - branch：该环境统一使用的构建分支（origin/ 形式）；prod 特例为 `origin/master`。
 * - env：仅 dev 传 `env=dev`，其余环境在请求体中完全省略 env 字段。
 */
export interface BuildEnvironmentSpec {
  buildOther: string
  branch: string
  /** 是否向 DevOps 传 env 字段（仅 dev 为 true） */
  sendEnv: boolean
  /** 该环境创建 MR 时的目标分支 */
  mrTargetBranch: string
}

/**
 * 环境 → 构建/MR 固定参数映射（前后端唯一口径）。
 * 集中在这里避免前端分段器、后端触发构建、MR 目标分支各自硬编码产生漂移。
 */
export const buildEnvironmentSpecs: Record<BuildEnvironment, BuildEnvironmentSpec> = {
  dev: { buildOther: 'dev', branch: 'origin/dev', sendEnv: true, mrTargetBranch: 'dev' },
  test: { buildOther: 'test', branch: 'origin/test', sendEnv: false, mrTargetBranch: 'test' },
  pre: { buildOther: 'pre', branch: 'origin/pre', sendEnv: false, mrTargetBranch: 'pre' },
  'pre-txnj': {
    buildOther: 'pre-txnj',
    branch: 'origin/pre-txnj',
    sendEnv: false,
    mrTargetBranch: 'pre-txnj',
  },
  'prod-txnj': {
    buildOther: 'prod-txnj',
    branch: 'origin/prod-txnj',
    sendEnv: false,
    mrTargetBranch: 'prod-txnj',
  },
  prod: { buildOther: 'build', branch: 'origin/master', sendEnv: false, mrTargetBranch: 'master' },
}

/**
 * 触发构建请求体。
 * 分支与 build_other 由后端按 env 的固定映射决定，不信任前端传来的分支；
 * group/app 来自应用映射。
 */
export const buildTriggerRequestSchema = z.object({
  group: z.string().min(1).max(200),
  app: z.string().min(1).max(200),
  env: buildEnvironmentSchema,
})
export type BuildTriggerRequest = z.infer<typeof buildTriggerRequestSchema>

/** 触发构建的回执：向上游原样透传并补一份口径，不伪装成部署成功 */
export const buildTriggerResultSchema = z.object({
  group: z.string(),
  app: z.string(),
  env: buildEnvironmentSchema,
  branch: z.string(),
  buildOther: z.string(),
  /** DevOps 原始响应，便于追溯 */
  raw: z.unknown().optional(),
  /** 构建号（能从响应解析时） */
  number: z.string().optional(),
  triggeredAt: z.string(),
})
export type BuildTriggerResult = z.infer<typeof buildTriggerResultSchema>

/**
 * 批量发布允许的目标环境（前后端唯一口径）。
 * 仅 dev / pre / pre-txnj 开放，env 值原样传给 DevOps，不做映射。
 */
export const deployEnvironments = ['dev', 'pre', 'pre-txnj'] as const
export type DeployEnvironment = (typeof deployEnvironments)[number]

/**
 * 批量发布请求体：制品 URL 列表 + 目标环境 + 可选强制/超时参数。
 * urls 至少一项，且每项必须是合法 http(s) URL。
 */
export const deployMultipleRequestSchema = z.object({
  urls: z.array(z.string().url()).min(1),
  env: z.enum(deployEnvironments),
  /** 是否强制覆盖发布，"0" 不强制、"1" 跳过冲突检查 */
  force: z
    .string()
    .regex(/^[01]$/)
    .default('0'),
  /** 发布超时秒数 */
  timeout: z.number().int().positive().max(3600).default(300),
})
export type DeployMultipleRequest = z.infer<typeof deployMultipleRequestSchema>

/**
 * 批量发布回执：仅透传 DevOps 原始响应与本次参数，不宣称"已上线"。
 * 发布是异步写操作，成功仅代表请求已被 DevOps 接受。
 */
export const deployMultipleResultSchema = z.object({
  env: z.enum(deployEnvironments),
  urls: z.array(z.string()),
  force: z.string(),
  timeout: z.number(),
  /** DevOps 原始响应，便于追溯（空体时为 undefined） */
  raw: z.unknown().optional(),
  deployedAt: z.string(),
})
export type DeployMultipleResult = z.infer<typeof deployMultipleResultSchema>

export const mergeRequestSchema = z.object({
  projectId: z.number().int().positive(),
  id: z.string(),
  title: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  state: z.string(),
  mergeStatus: z.string().optional(),
  mergedAt: upstreamDateTimeSchema.optional(),
  approvals: z.object({ approved: z.boolean(), approvedBy: z.array(z.string()) }).optional(),
  changesCount: z.number().int().nonnegative().optional(),
  changedFiles: z.array(z.string()).optional(),
  webUrl: z.string().url().optional(),
  /** MR 作者的 GitLab 用户名；用于发布页只显示本人创建的 MR */
  authorUsername: z.string().optional(),
  storyId: z.string().optional(),
})

/**
 * 工作区项目下的 Story 流水线节点。
 * Story 是工作区的下游产物：先有工作区与项目，才会在这里出现流水线。
 */
export const workspacePipelineStorySchema = z.object({
  /** Story 对应的需求快照（工作区相对路径、阶段、状态都在其中） */
  requirement: requirementSchema,
  /** 是否存在 `.harness-active` 活跃流程标记 */
  harnessActive: z.boolean(),
  /** 归属该 Story 的定时任务 */
  crons: z.array(cronSchema),
})

/**
 * 工作区里的第一个项目（`folders[0]`）。
 * 它是该工作区流水线的唯一锚点：Story、合并请求、构建、定时都按它归属。
 */
export const workspacePipelineProjectSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** 当前检出的分支；读取失败时缺省 */
  branch: z.string().optional(),
  /** 当前 HEAD 提交号；读取失败时缺省 */
  commitId: z.string().optional(),
  /** 是否为 git worktree 检出 */
  worktree: z.boolean(),
})

/**
 * 工作区流水线视图：一个工作区对应一条流水线、最多一个 Story。
 * 识别规则只有一条：Story 只从第一个项目目录的 `.codebuddy/plans` 读取，
 * 一个工作区下即使存在多份 plans 也只展示一份。
 */
export const workspacePipelineSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** `<工作区名>.code-workspace` 的绝对路径；不存在或缺省 */
  workspaceFile: z.string().optional(),
  /** 工作区目录最后修改时间（ISO 字符串） */
  updatedAt: z.string().optional(),
  /** `.code-workspace` 中声明但目录已缺失的项目名 */
  missingProjects: z.array(z.string()),
  /** 第一个项目；`.code-workspace` 未声明任何项目时缺省 */
  primaryProject: workspacePipelineProjectSchema.optional(),
  /** 该工作区展示的唯一 Story；第一个项目没有 plans 时缺省 */
  story: workspacePipelineStorySchema.optional(),
  /** 第一个项目下检测到的 Story 份数，大于 1 表示有多余 plans，仅展示其中一份 */
  storyCandidates: z.number().int().nonnegative(),
  /** 定时任务：位于第一个项目目录下的全部任务 */
  crons: z.array(cronSchema),
})

/**
 * 当前查看者的外部系统身份。
 * 发布页据此只显示本人的记录；任一字段缺失表示无法识别，对应列表不做人员过滤。
 */
export const viewerIdentitySchema = z.object({
  /** GitLab 当前访问令牌对应的用户名（匹配 MR 作者） */
  gitlabUsername: z.string().optional(),
  /** DevOps 当前登录账号（匹配构建记录的操作人） */
  devopsOperator: z.string().optional(),
})

export const snapshotSchema = z.object({
  snapshotAt: z.string().datetime(),
  /** 当前查看者身份；识别失败时缺省 */
  viewer: viewerIdentitySchema.optional(),
  channels: z.record(z.string(), channelStateSchema),
  requirements: z.array(requirementSchema),
  bugs: z.array(bugSchema),
  harnessBugs: z.array(harnessBugSchema),
  openQuestions: z.array(openQuestionSchema),
  harnessActive: z.array(harnessActiveSchema),
  inbox: z.array(inboxItemSchema),
  crons: z.array(cronSchema),
  /** 以工作区为根组织的流水线视图；工作区扫描失败时缺省 */
  workspacePipelines: z.array(workspacePipelineSchema).optional(),
})

/** 看板行公共字段：TAPD 需求 + 其绑定的本地工作区（父行与折叠子行共用） */
const boardStoryFields = {
  storyId: z.string(),
  title: z.string(),
  status: z.string().optional(),
  /** 状态中文名，直接来自 TAPD 工作流状态映射 */
  statusLabel: z.string().optional(),
  owner: z.string().optional(),
  iterationName: z.string().optional(),
  tapdUrl: z.string(),
  /** 该行是否出现在当前处理人的 TAPD 查询结果中；false 表示来自本地手动绑定 */
  inTapdList: z.boolean(),
  /** 绑定记录中的工作区名（工作区目录可能已被删除） */
  workspaceName: z.string().optional(),
  /** 解析成功的工作区目录绝对路径 */
  workspacePath: z.string().optional(),
  /** 解析成功的工作区配置文件绝对路径 */
  workspaceFile: z.string().optional(),
  boundAt: z.string().datetime().optional(),
}

/** 看板折叠区的子需求行：不绑定工作区；parentTapdUrl 指向所属父需求 */
export const boardChildStorySchema = z.object({
  ...boardStoryFields,
  parentTapdUrl: z.string().optional(),
})

/** 看板行：父需求一行 + 折叠的子需求；工作区绑定挂在父需求 storyId 上 */
export const boardStorySchema = z.object({
  ...boardStoryFields,
  /** 折叠在父需求下的子需求（看板按「父一行、子折叠」展示） */
  children: z.array(boardChildStorySchema).optional(),
  /** 是否为父需求行 */
  isParentRow: z.boolean().optional(),
  /** 父需求详情链接（父行指向自身，子行指向父） */
  parentTapdUrl: z.string().optional(),
  /** 该父需求下关联到看板 owner 本人的新增/重开缺陷数（子需求汇总去重） */
  bugNew: z.number().int().nonnegative().optional(),
  bugReopened: z.number().int().nonnegative().optional(),
})

/** 看板接口响应：TAPD 需求列表 + 可绑定的工作区清单 */
export const boardResponseSchema = z.object({
  /** 当前查询的 TAPD 处理人 */
  owner: z.string(),
  fetchedAt: z.string().datetime().nullable(),
  ok: z.boolean(),
  error: z.string().optional(),
  /** 本次是否包含“已发布”需求（默认排除） */
  includeReleased: z.boolean(),
  /** 被默认筛选隐藏的已发布需求数量 */
  hiddenReleased: z.number().int().nonnegative(),
  stories: z.array(boardStorySchema),
  workspaces: z.array(workspaceSummarySchema),
})

/**
 * 视为“已发布”的 TAPD 状态中文名，默认在看板中排除。
 * 状态码与中文名的对应关系以 TAPD 工作流状态映射为准，不做本地猜测。
 */
export const releasedStoryStatusLabels = ['已发布']

/** 看板文件缓存格式版本；结构变更时递增，读取时版本不匹配即丢弃重建 */
export const BOARD_CACHE_VERSION = 2

/**
 * 看板文件缓存的 zod schema。
 * 独立校验缓存文件（外层是 version + generation + entries），内部 response 复用 boardResponseSchema，
 * 避免重列字段导致与接口响应结构漂移。
 *
 * generation 是绑定等写操作递增的代数：文件级 generation 表示当前数据代数，
 * 每个 entry 记录自己写入时的代数；read 只接受代数匹配的 entry，
 * write 也只接受代数未变的写入——两者共同阻止失效前后的旧数据被命中或重新固化。
 */
export const boardCacheSchema = z.object({
  version: z.literal(BOARD_CACHE_VERSION),
  /** 当前数据代数；绑定写入后递增，使所有旧 entry 自动过期 */
  generation: z.number().int().nonnegative(),
  entries: z.record(
    z.string(),
    z.object({
      /** 数据抓取时间（ISO），用于 TTL 判定与陈旧提示 */
      fetchedAt: z.string().datetime(),
      /** 写入该 entry 时的数据代数；与文件 generation 不一致即视为过期 */
      generation: z.number().int().nonnegative().default(0),
      response: boardResponseSchema,
    }),
  ),
})

/** 看板文件缓存完整结构 */
export type BoardCacheFile = z.infer<typeof boardCacheSchema>

/** 工作区候选项目缓存格式版本；结构变更时递增，读取时版本不匹配即丢弃重建 */
export const REPOSITORY_CANDIDATES_CACHE_VERSION = 1

/**
 * 工作区候选项目缓存的 zod schema。
 * 与看板缓存同构：外层 version + entries（key 为归一化后的源根目录），
 * 内部 candidates 复用 repositoryCandidateSchema，避免字段与接口响应漂移。
 */
export const repositoryCandidatesCacheSchema = z.object({
  version: z.literal(REPOSITORY_CANDIDATES_CACHE_VERSION),
  entries: z.record(
    z.string(),
    z.object({
      /** 数据抓取时间（ISO），便于排障 */
      fetchedAt: z.string().datetime(),
      candidates: z.array(repositoryCandidateSchema),
    }),
  ),
})

/** 工作区候选项目缓存完整结构 */
export type RepositoryCandidatesCacheFile = z.infer<typeof repositoryCandidatesCacheSchema>

export const loginRequestSchema = z.object({
  token: z.string().min(1),
})

/**
 * 需求上下文卡的 4 种绑定形态。
 * - full_story：完整需求（TAPD + 工作区/本地 Story）
 * - tapd_unbound：尚未创建工作区的 TAPD 需求源数据
 * - bound_no_story：已绑定 TAPD 但尚未创建 story-info.json 的工作区
 * - workspace_only：未绑定 TAPD 的纯本地工作区（或纯本地 Story）
 */
export const cardBindingKindSchema = z.enum([
  'full_story',
  'tapd_unbound',
  'workspace_only',
  'bound_no_story',
])

/** 需求上下文卡中的 TAPD 父子层级标识 */
export const storyContextCardTapdHierarchySchema = z.enum(['parent', 'child', 'standalone'])

/** 父需求上下文卡附带的子需求摘要 */
export const storyContextCardTapdChildSummarySchema = z.object({
  tapdStoryId: z.string(),
  title: z.string(),
  status: z.string(),
})

/** 需求上下文卡维度 1：TAPD 需求源数据 */
export const storyContextCardTapdSchema = z.object({
  tapdStoryId: z.string(),
  title: z.string(),
  status: z.string(),
  iterationName: z.string(),
  owner: z.string(),
  priority: z.string(),
  bugNew: z.number().int().nonnegative(),
  bugReopened: z.number().int().nonnegative(),
  hierarchy: storyContextCardTapdHierarchySchema,
  parentTapdStoryId: z.string().optional(),
  childrenSummary: z.array(storyContextCardTapdChildSummarySchema).optional(),
})

/** 需求上下文卡中的工作区项目与分支 */
export const storyContextCardRepoSchema = z.object({
  name: z.string(),
  branch: z.string(),
  dirty: z.boolean().optional(),
})

/** 需求上下文卡维度 2：工作区本地路径、项目分支与缺失项目 */
export const storyContextCardWorkspaceSchema = z.object({
  name: z.string(),
  localPath: z.string(),
  repos: z.array(storyContextCardRepoSchema),
  missingProjects: z.array(z.string()),
})

/** 需求上下文卡维度 3：本地需求（story-info.json）阶段与 Harness 活跃状态 */
export const storyContextCardStorySchema = z.object({
  storyId: z.string(),
  mode: z.enum(['run', 'fixbugs']),
  phase: z.number().int().min(0).max(6),
  harnessActive: z.boolean(),
})

/** 需求上下文卡维度 4：本地实例状态与端口 */
export const storyContextCardInstanceSchema = z.object({
  status: z.enum(['running', 'stopped', 'error']),
  port: z.number().int().positive().optional(),
})

/** 需求上下文卡维度 5：定时巡检摘要 */
export const storyContextCardCronSchema = z.object({
  taskId: z.string(),
  name: z.string(),
  schedule: z.string(),
  enabled: z.boolean(),
  mode: cronModeSchema,
  /** 专属会话状态；owner_missing 表示归属会话已丢失（读路径只标记不重建） */
  ownerState: cronOwnerStateSchema.optional(),
})

/**
 * 需求上下文卡（Story Context Card）：
 * 面向小熊 Agent 的 5 维实时快照结构，逻辑键采用
 * `tapd:<tapdStoryId>` / `story:<storyId>` / `ws:<workspaceName>`。
 */
export const storyContextCardSchema = z.object({
  cardId: z.string().min(1),
  kind: cardBindingKindSchema,
  tapd: storyContextCardTapdSchema.optional(),
  workspace: storyContextCardWorkspaceSchema.optional(),
  story: storyContextCardStorySchema.optional(),
  instance: storyContextCardInstanceSchema.optional(),
  crons: z.array(storyContextCardCronSchema),
  snapshotAt: z.string().datetime(),
})

/** 需求上下文卡实时列表响应 */
export const storyContextCardListResponseSchema = z.object({
  cards: z.array(storyContextCardSchema),
  snapshotAt: z.string().datetime(),
})

export type ChannelMeta = z.infer<typeof channelMetaSchema>
export type ChannelState = z.infer<typeof channelStateSchema>
export type AgentApiKeySource = z.infer<typeof agentApiKeySourceSchema>
export type RepositoryCandidate = z.infer<typeof repositoryCandidateSchema>
export type ConsoleSettings = z.infer<typeof consoleSettingsSchema>
export type ConsoleSettingsUpdate = z.infer<typeof consoleSettingsUpdateSchema>
export type ConsoleSettingsFile = z.infer<typeof consoleSettingsFileSchema>
/** 初始化配置（写入 app_settings 表前的表单形状） */
export type SetupConfig = z.infer<typeof setupConfigSchema>
/** 对外可见的配置读取结果（不含明文密码与明文 API Key） */
export type SetupConfigPublic = z.infer<typeof setupConfigPublicSchema>
/** 配置增量更新请求体 */
export type SetupConfigUpdate = z.infer<typeof setupConfigUpdateSchema>
/** 初始化状态响应 */
export type SetupStatus = z.infer<typeof setupStatusSchema>
/** 重置密码结果 */
export type ResetPasswordResult = z.infer<typeof resetPasswordResultSchema>
/** Story 进程托管方式 */
export type StoryLauncher = z.infer<typeof storyLauncherSchema>
export type ApplicationMapping = z.infer<typeof applicationMappingSchema>
export type WorkspaceInitializationRequest = z.infer<typeof workspaceInitializationRequestSchema>
export type WorkspaceInitializationJob = z.infer<typeof workspaceInitializationJobSchema>
export type WorkspaceInitializationResumeRequest = z.infer<
  typeof workspaceInitializationResumeRequestSchema
>
export type WorkspacePreview = z.infer<typeof workspacePreviewSchema>
export type WorkspaceProject = z.infer<typeof workspaceProjectSchema>
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>
export type WorkspaceDeleteResult = z.infer<typeof workspaceDeleteResultSchema>
export type WorkspaceProjectRemoveRequest = z.infer<typeof workspaceProjectRemoveRequestSchema>
export type MergeRequestTargetBranch = z.infer<typeof mergeRequestTargetBranchSchema>
export type WorkspaceMergeRequestCreateRequest = z.infer<
  typeof workspaceMergeRequestCreateRequestSchema
>
export type WorkspaceMergeRequestCreateItem = z.infer<typeof workspaceMergeRequestCreateItemSchema>
export type WorkspaceMergeRequestCreateResult = z.infer<
  typeof workspaceMergeRequestCreateResultSchema
>
export type Requirement = z.infer<typeof requirementSchema>
export type Bug = z.infer<typeof bugSchema>
export type HarnessBug = z.infer<typeof harnessBugSchema>
export type OpenQuestion = z.infer<typeof openQuestionSchema>
export type HarnessActive = z.infer<typeof harnessActiveSchema>
export type InboxItem = z.infer<typeof inboxItemSchema>
export type Cron = z.infer<typeof cronSchema>
export type CronMode = z.infer<typeof cronModeSchema>
export type CronOwnerState = z.infer<typeof cronOwnerStateSchema>
export type CronOwnerOrigin = z.infer<typeof cronOwnerOriginSchema>
export type CronExecution = z.infer<typeof cronExecutionSchema>
export type CronExecutionStatus = z.infer<typeof cronExecutionStatusSchema>
export type CronExecutionPage = z.infer<typeof cronExecutionPageSchema>
export type CronCreateRequest = z.infer<typeof cronCreateRequestSchema>
export type CronUpdateRequest = z.infer<typeof cronUpdateRequestSchema>
export type CronOwnerRequest = z.infer<typeof cronOwnerRequestSchema>
export type CronDispatchRequest = z.infer<typeof cronDispatchRequestSchema>
export type ServiceEvent = z.infer<typeof serviceEventSchema>
export type DeployFact = z.infer<typeof deployFactSchema>
export type MergeRequestDiffSummary = z.infer<typeof mergeRequestDiffSummarySchema>

/* ============================================================================
 * cron 规则纯函数
 * 服务端（创建/更新前置校验）与前端（编辑弹层实时校验与预览）共用同一套实现。
 * 这些函数刻意内联在本文件，不拆成独立模块：CodeBuddy 实例以 Node 的原生类型
 * 剥离直接加载本包源码，相对路径再指向 `.js` 会在运行期解析失败。
 * ========================================================================== */

/** 单个 cron 字段的取值上下界 */
interface CronFieldRange {
  /** 字段中文名，用于错误文案 */
  label: string
  /** 最小值（含） */
  min: number
  /** 最大值（含） */
  max: number
}

/** 5 个字段的取值范围，顺序与表达式字段顺序一致 */
const cronFieldRanges: CronFieldRange[] = [
  { label: '分钟', min: 0, max: 59 },
  { label: '小时', min: 0, max: 23 },
  { label: '日', min: 1, max: 31 },
  { label: '月', min: 1, max: 12 },
  { label: '星期', min: 0, max: 7 },
]

/** 控制台要求避开的分钟值：整点与半点 */
export const forbiddenCronMinutes = [0, 30] as const

/** 预设间隔（分钟）与对应表达式，均按「避开 0/30 分」设计 */
export interface CronPreset {
  /** 预设标识，用作列表 key */
  id: string
  /** 中文按钮文案 */
  label: string
  /** 间隔分钟数；60 表示每小时一次 */
  minutes: number
  /** 对应 cron 表达式（5 字段） */
  expression: string
}

/**
 * 控制台提供的 cron 预设。
 * 分钟位刻意选在 5/7/15/25/45，既不落在 0 分与 30 分，也保持相对整齐的间隔。
 */
export const cronPresets: CronPreset[] = [
  { id: 'every-20m', label: '每 20 分钟', minutes: 20, expression: '5,25,45 * * * *' },
  { id: 'every-30m', label: '每 30 分钟', minutes: 30, expression: '15,45 * * * *' },
  { id: 'every-60m', label: '每 60 分钟', minutes: 60, expression: '15 * * * *' },
  { id: 'every-4h', label: '每 4 小时', minutes: 240, expression: '7 */4 * * *' },
  { id: 'every-6h', label: '每 6 小时', minutes: 360, expression: '7 */6 * * *' },
  { id: 'every-8h', label: '每 8 小时', minutes: 480, expression: '7 */8 * * *' },
]

/** cron 校验结果 */
export type CronValidation = { ok: true } | { ok: false; message: string }

/** 解析后的 cron 字段集合 */
export interface ParsedCron {
  /** 分钟位全部取值 */
  minutes: number[]
  /** 小时位全部取值 */
  hours: number[]
  /** 日位全部取值 */
  daysOfMonth: number[]
  /** 月位全部取值 */
  months: number[]
  /** 星期位全部取值（0 与 7 均表示周日） */
  daysOfWeek: number[]
  /** 日位是否为通配（用于标准 cron 的「日/周取或」语义） */
  dayOfMonthWildcard: boolean
  /** 星期位是否为通配 */
  dayOfWeekWildcard: boolean
}

/**
 * 解析单个 cron 字段为取值数组。
 * 支持 `*`、单值、区间 `a-b`、步长 `* /n` 与 `a-b/n`、逗号列表的组合。
 * @param field 字段原文
 * @param range 字段取值上下界与中文名
 * @returns 升序去重后的取值数组；格式非法时返回 undefined
 */
function expandCronField(field: string, range: CronFieldRange): number[] | undefined {
  const text = field.trim()
  if (!text) return undefined
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const segment = part.trim()
    if (!segment) return undefined
    const [base, stepText, ...rest] = segment.split('/')
    if (rest.length > 0 || base === undefined) return undefined
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return undefined
      step = Number(stepText)
      if (step < 1) return undefined
    }
    let start: number
    let end: number
    if (base === '*') {
      start = range.min
      end = range.max
    } else if (/^\d+$/.test(base)) {
      start = Number(base)
      end = start
    } else {
      const match = /^(\d+)-(\d+)$/.exec(base)
      if (!match) return undefined
      start = Number(match[1])
      end = Number(match[2])
    }
    if (start < range.min || end > range.max || start > end) return undefined
    for (let value = start; value <= end; value += step) values.add(value)
  }
  if (values.size === 0) return undefined
  return [...values].sort((left, right) => left - right)
}

/**
 * 解析 5 字段 cron 表达式。
 * @param expression cron 表达式原文
 * @returns 解析结果；字段数量或取值非法时返回 undefined
 */
export function parseCron(expression: string): ParsedCron | undefined {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return undefined
  const expanded = fields.map((field, index) =>
    expandCronField(field, cronFieldRanges[index] as CronFieldRange),
  )
  if (expanded.some((value) => value === undefined)) return undefined
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = expanded as number[][]
  return {
    minutes: minutes as number[],
    hours: hours as number[],
    daysOfMonth: daysOfMonth as number[],
    months: months as number[],
    daysOfWeek: daysOfWeek as number[],
    dayOfMonthWildcard: fields[2]?.trim() === '*',
    dayOfWeekWildcard: fields[4]?.trim() === '*',
  }
}

/**
 * 找出表达式中落在 0 分或 30 分的分钟值。
 * @param expression cron 表达式
 * @returns 违反约定的分钟值数组；表达式非法时返回空数组
 */
export function forbiddenMinutesOf(expression: string): number[] {
  const parsed = parseCron(expression)
  if (!parsed) return []
  return parsed.minutes.filter((minute) =>
    (forbiddenCronMinutes as readonly number[]).includes(minute),
  )
}

/**
 * 校验 cron 表达式是否可用于控制台写操作。
 * 规则：必须是合法 5 字段表达式；分钟位不得包含 0 或 30，避免与整点/半点的其他调度撞车。
 * @param expression 待校验表达式
 * @returns 校验结果；失败时给出可直接展示的中文原因
 */
export function validateCronExpression(expression: string): CronValidation {
  const text = expression.trim()
  if (!text) return { ok: false, message: 'cron 表达式不能为空。' }
  const parsed = parseCron(text)
  if (!parsed) return { ok: false, message: 'cron 表达式必须包含 5 个合法字段：分 时 日 月 周。' }
  const offending = forbiddenMinutesOf(text)
  if (offending.length > 0) {
    return { ok: false, message: `分钟位不能为 0 或 30（当前包含 ${offending.join('、')} 分）。` }
  }
  return { ok: true }
}

/**
 * 判断某个预设是否与给定表达式一致。
 * @param expression 当前表达式
 * @param preset 预设项
 * @returns 完全一致时返回 true
 */
export function matchesPreset(expression: string, preset: CronPreset): boolean {
  return expression.trim().replace(/\s+/g, ' ') === preset.expression
}

/**
 * 判断日期是否命中 cron。
 * @param parsed 已解析的 cron
 * @param date 待判断时间（使用其本地字段）
 * @returns 命中返回 true
 */
function cronMatches(parsed: ParsedCron, date: Date): boolean {
  if (!parsed.minutes.includes(date.getMinutes())) return false
  if (!parsed.hours.includes(date.getHours())) return false
  if (!parsed.months.includes(date.getMonth() + 1)) return false
  const dayOfMonthHit = parsed.daysOfMonth.includes(date.getDate())
  const rawDayOfWeek = date.getDay()
  const dayOfWeekHit =
    parsed.daysOfWeek.includes(rawDayOfWeek) ||
    (rawDayOfWeek === 0 && parsed.daysOfWeek.includes(7))
  // 标准 cron 语义：日与周都被限定时取「或」，其中一个为 * 时取「与」
  if (parsed.dayOfMonthWildcard && parsed.dayOfWeekWildcard) return true
  if (parsed.dayOfMonthWildcard) return dayOfWeekHit
  if (parsed.dayOfWeekWildcard) return dayOfMonthHit
  return dayOfMonthHit || dayOfWeekHit
}

/** 计算下次运行时间时最多向后扫描的天数，防止不可能命中的表达式死循环 */
const maximumCronScanDays = 366

/**
 * 计算表达式的后续运行时间。
 * @param expression cron 表达式
 * @param from 起点时间，不包含该分钟本身
 * @param count 期望返回的数量
 * @returns 依次递增的时间数组；表达式非法或一年内命中不足时返回能算出的部分
 */
export function nextCronRuns(expression: string, from: Date, count: number): Date[] {
  const parsed = parseCron(expression)
  if (!parsed || count <= 0) return []
  const runs: Date[] = []
  const cursor = new Date(from.getTime())
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  const limit = from.getTime() + maximumCronScanDays * 24 * 60 * 60 * 1000
  while (runs.length < count && cursor.getTime() <= limit) {
    if (cronMatches(parsed, cursor)) runs.push(new Date(cursor.getTime()))
    cursor.setMinutes(cursor.getMinutes() + 1)
  }
  return runs
}

/**
 * 结合上次执行时间推算下一次运行时间。
 *
 * 优先以 lastFiredAt 为起点求其后第一次命中；若该命中已早于/等于 now
 * （任务长期未执行或上游时间滞后），则改以 now 为起点求最近的未来命中。
 * 上游未提供 nextRun 时，前端据此补齐「下次运行」的展示。
 *
 * @param expression 5 字段 cron 表达式
 * @param now 当前时间
 * @param lastFiredAt 上次执行时间（ISO 字符串、Date 或毫秒/秒时间戳），可选
 * @returns 严格晚于 now 的下一次运行时间；表达式非法或一年内无命中时返回 undefined
 */
export function nextCronRunAfterLast(
  expression: string,
  now: Date,
  lastFiredAt?: string | Date | number,
): Date | undefined {
  const nowMs = now.getTime()
  let from = now
  if (lastFiredAt !== undefined && lastFiredAt !== '') {
    const fired =
      lastFiredAt instanceof Date
        ? lastFiredAt
        : typeof lastFiredAt === 'number'
          ? new Date(lastFiredAt < 1e12 ? lastFiredAt * 1000 : lastFiredAt)
          : new Date(lastFiredAt)
    if (!Number.isNaN(fired.getTime()) && fired.getTime() <= nowMs) from = fired
  }
  const [candidate] = nextCronRuns(expression, from, 1)
  if (!candidate) return undefined
  if (candidate.getTime() > nowMs) return candidate
  // 起点早于 now 时算出的命中可能已经过去，改从 now 取最近的未来命中
  const [future] = nextCronRuns(expression, now, 1)
  return future && future.getTime() > nowMs ? future : undefined
}

/**
 * 生成表达式的中文描述，用于任务行与校验区的补充说明。
 * @param expression cron 表达式
 * @returns 中文描述；非法表达式返回「表达式无效」
 */
export function describeCron(expression: string): string {
  const parsed = parseCron(expression)
  if (!parsed) return '表达式无效'
  const [preset] = cronPresets.filter((item) => matchesPreset(expression, item))
  if (preset) return preset.label
  const minutes = parsed.minutes.join('、')
  if (parsed.hours.length === 24) return `每小时 ${minutes} 分`
  return `每天 ${parsed.hours.join('、')} 时 ${minutes} 分`
}
export type Build = z.infer<typeof buildSchema>
export type Branch = z.infer<typeof branchSchema>
export type MergeRequest = z.infer<typeof mergeRequestSchema>
export type ViewerIdentity = z.infer<typeof viewerIdentitySchema>
export type Snapshot = z.infer<typeof snapshotSchema>
export type WorkspacePipelineStory = z.infer<typeof workspacePipelineStorySchema>
export type WorkspacePipelineProject = z.infer<typeof workspacePipelineProjectSchema>
export type WorkspacePipeline = z.infer<typeof workspacePipelineSchema>
export type TapdStory = z.infer<typeof tapdStorySchema>
export type TapdChildStory = z.infer<typeof tapdChildStorySchema>
export type WorkspaceBinding = z.infer<typeof workspaceBindingSchema>
export type WorkspaceBindingRequest = z.infer<typeof workspaceBindingRequestSchema>
export type BoardStory = z.infer<typeof boardStorySchema>
export type BoardChildStory = z.infer<typeof boardChildStorySchema>
export type BoardResponse = z.infer<typeof boardResponseSchema>
export type LoginRequest = z.infer<typeof loginRequestSchema>
export type CardBindingKind = z.infer<typeof cardBindingKindSchema>
export type StoryContextCardTapdHierarchy = z.infer<typeof storyContextCardTapdHierarchySchema>
export type StoryContextCardTapdChildSummary = z.infer<
  typeof storyContextCardTapdChildSummarySchema
>
export type StoryContextCardTapd = z.infer<typeof storyContextCardTapdSchema>
export type StoryContextCardRepo = z.infer<typeof storyContextCardRepoSchema>
export type StoryContextCardWorkspace = z.infer<typeof storyContextCardWorkspaceSchema>
export type StoryContextCardStory = z.infer<typeof storyContextCardStorySchema>
export type StoryContextCardInstance = z.infer<typeof storyContextCardInstanceSchema>
export type StoryContextCardCron = z.infer<typeof storyContextCardCronSchema>
export type StoryContextCard = z.infer<typeof storyContextCardSchema>
export type StoryContextCardListResponse = z.infer<typeof storyContextCardListResponseSchema>

/** 小熊 Agent 未显式配置模型时的默认模型标识（国内通道已实测可用，`'auto'` 仍可用于回退账号通道默认） */
export const defaultAgentModel = 'hy4flash-free'

/** 小熊 Agent 新建会话默认标题（首条消息触发的 AI 生成标题到达前展示） */
export const defaultAgentSessionTitle = '新会话'

/** 小熊 Agent 会话运行状态 */
export const agentSessionStatusSchema = z.enum([
  'idle',
  'streaming',
  'awaiting_approval',
  'aborted',
])

/** 小熊 Agent 消息发送角色 */
export const agentMessageRoleSchema = z.enum(['user', 'assistant'])

/** 小熊 Agent 消息状态 */
export const agentMessageStatusSchema = z.enum([
  'done',
  'streaming',
  'awaiting_approval',
  'aborted',
])

/** 小熊 Agent 工具调用状态（遵循 spec 状态机定稿） */
export const toolCallStatusSchema = z.enum([
  'running',
  'done',
  'awaiting_approval',
  'approved',
  'rejected',
  'aborted',
])

/** 小熊 Agent 工具风险分级 */
export const agentToolRiskLevelSchema = z.enum([
  'read_auto',
  'local_low',
  'confirm_required',
  'native_confirm',
])

/** 小熊 Agent 工具来源 */
export const agentToolSourceSchema = z.enum(['devtask_mcp', 'native'])

/** 人工审批决策动作 */
export const agentApprovalDecisionSchema = z.enum(['approve', 'reject'])

/** 审批记录状态 */
export const agentApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'timed_out',
  'aborted',
])

/** AskUserQuestion 工具的单个备选项 */
export const agentAskQuestionOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional().default(''),
})

/** AskUserQuestion 工具的单条提问 */
export const agentAskQuestionSchema = z.object({
  question: z.string(),
  header: z.string().optional().default(''),
  options: z.array(agentAskQuestionOptionSchema).default([]),
  multiSelect: z.boolean().optional().default(false),
})

/** AskUserQuestion 用户答复映射（key 为问题文本，value 为答案文本） */
export const agentAskAnswersSchema = z.record(z.string(), z.string())

/** 工具调用关联的审批记录（落盘于消息 tool_calls_json 中供审计与回溯） */
export const agentApprovalRecordSchema = z.object({
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  risk: agentToolRiskLevelSchema,
  status: agentApprovalStatusSchema,
  targetLabel: z.string().optional(),
  paramsPreview: z.string(),
  questions: z.array(agentAskQuestionSchema).optional(),
  answers: agentAskAnswersSchema.optional(),
  requestedAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
  decidedAt: z.string().datetime().optional(),
  decision: agentApprovalDecisionSchema.optional(),
  reason: z.string().optional(),
})

/** 小熊 Agent 消息中的单条工具调用记录 */
export const agentToolCallSchema = z.object({
  id: z.string().min(1),
  toolName: z.string().min(1),
  source: agentToolSourceSchema,
  risk: agentToolRiskLevelSchema,
  status: toolCallStatusSchema,
  summary: z.string().optional(),
  targetLabel: z.string().optional(),
  paramsPreview: z.string(),
  resultPreview: z.string().optional(),
  error: z.string().optional(),
  approvalId: z.string().min(1).optional(),
  approval: agentApprovalRecordSchema.optional(),
  startedAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
  /** 运行耗时（来自 SDK tool_progress 上报，单位秒；运行中可由 startedAt 本地兜底） */
  elapsedSeconds: z.number().nonnegative().optional(),
})

/**
 * 消息发送时固化的需求上下文卡摘要（落盘于 agent_messages.cited_cards_json）。
 * 卡片中的 tapdStoryId / storyId / workspaceName 仅以 JSON 逻辑关联，不建跨表物理外键（ADR-0004）。
 */
export const agentCitedCardSchema = z
  .object({
    cardId: z.string().min(1),
    kind: z.enum(['full_story', 'tapd_unbound', 'workspace_only', 'bound_no_story']),
    tapd: z
      .object({
        tapdStoryId: z.string(),
        title: z.string(),
        status: z.string(),
        iterationName: z.string(),
        owner: z.string(),
        priority: z.string(),
        bugNew: z.number().int().nonnegative(),
        bugReopened: z.number().int().nonnegative(),
        hierarchy: z.enum(['parent', 'child', 'standalone']),
        parentTapdStoryId: z.string().optional(),
        childrenSummary: z
          .array(
            z.object({
              tapdStoryId: z.string(),
              title: z.string(),
              status: z.string(),
            }),
          )
          .optional(),
      })
      .optional(),
    workspace: z
      .object({
        name: z.string(),
        localPath: z.string(),
        repos: z.array(
          z.object({
            name: z.string(),
            branch: z.string(),
            dirty: z.boolean().optional(),
          }),
        ),
        missingProjects: z.array(z.string()),
      })
      .optional(),
    story: z
      .object({
        storyId: z.string(),
        mode: z.enum(['run', 'fixbugs']),
        phase: z.number().int(),
        harnessActive: z.boolean(),
      })
      .passthrough()
      .optional(),
    instance: z
      .object({
        status: z.enum(['running', 'stopped', 'error']),
        port: z.number().int().positive().optional(),
      })
      .optional(),
    crons: z
      .array(
        z.object({
          taskId: z.string(),
          name: z.string(),
          schedule: z.string(),
          enabled: z.boolean(),
          mode: z.enum(['query_only', 'query_fix']),
        }),
      )
      .default([]),
    snapshotAt: z.string().datetime(),
  })
  .passthrough()

/** 片段在流式 / 终态下的通用状态 */
export const agentPartStatusSchema = z.enum(['streaming', 'done', 'error', 'aborted'])

/** 深度思考片段（来自 SDK thinking / redacted_thinking 块） */
export const agentReasoningPartSchema = z.object({
  type: z.literal('reasoning'),
  /** 片段稳定标识 */
  id: z.string().min(1),
  /** 思考正文（redacted 时恒为空串） */
  text: z.string(),
  status: agentPartStatusSchema,
  /** redacted_thinking：加密思考，UI 仅提示不可展示 */
  redacted: z.boolean().optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  durationMs: z.number().int().nonnegative().optional(),
})

/** Markdown 文本片段 */
export const agentTextPartSchema = z.object({
  type: z.literal('text'),
  id: z.string().min(1),
  text: z.string(),
})

/** 工具调用片段：完整 toolCall 内嵌，审批 / 审计 / 恢复同一数据源 */
export const agentToolPartSchema = z.object({
  type: z.literal('tool'),
  /** 片段 id，固定等于 toolCall.id（SDK tool_use.id） */
  id: z.string().min(1),
  toolCall: agentToolCallSchema,
})

/** OpenUI Lang 结构化片段 */
export const agentOpenUiPartSchema = z.object({
  type: z.literal('openui'),
  id: z.string().min(1),
  text: z.string(),
  status: agentPartStatusSchema,
})

/** 图片片段 */
export const agentImagePartSchema = z.object({
  type: z.literal('image'),
  id: z.string().min(1),
  mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
  source: z.discriminatedUnion('type', [
    z.object({ type: z.literal('url'), url: z.string().min(1) }),
    z.object({ type: z.literal('base64'), data: z.string() }),
  ]),
})

/** 后台 / 子代理任务片段状态 */
export const agentTaskPartStatusSchema = z.enum([
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'stopped',
  'killed',
])

/** 后台 / 子代理任务片段（SDK system/task_*） */
export const agentTaskPartSchema = z.object({
  type: z.literal('task'),
  id: z.string().min(1),
  taskId: z.string().min(1),
  title: z.string(),
  status: agentTaskPartStatusSchema,
  detail: z.string().optional(),
})

/** 提示片段（上下文压缩、状态等非工具类系统提示） */
export const agentNoticePartSchema = z.object({
  type: z.literal('notice'),
  id: z.string().min(1),
  kind: z.enum(['compacting', 'status', 'info']),
  text: z.string(),
  status: z.enum(['pending', 'running', 'done', 'error']).optional(),
})

/** 小熊 Agent 消息的有序片段联合 */
export const agentMessagePartSchema = z.discriminatedUnion('type', [
  agentReasoningPartSchema,
  agentTextPartSchema,
  agentToolPartSchema,
  agentOpenUiPartSchema,
  agentImagePartSchema,
  agentTaskPartSchema,
  agentNoticePartSchema,
])

/** 小熊 Agent 单条持久化消息 */
export const agentMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  role: agentMessageRoleSchema,
  /** 消息内容的唯一有序载体 */
  parts: z.array(agentMessagePartSchema),
  citedCards: z.array(agentCitedCardSchema),
  status: agentMessageStatusSchema,
  createdAt: z.string().datetime(),
})

/** 小熊 Agent 上下文 5 类目细拆（守恒：五项之和等于 contextUsed） */
export const agentUsageByCategorySchema = z.object({
  systemPrompt: z.number().int().nonnegative(),
  conversation: z.number().int().nonnegative(),
  tools: z.number().int().nonnegative(),
  mcp: z.number().int().nonnegative(),
  skills: z.number().int().nonnegative(),
})

/** 小熊 Agent 会话累计计费 Token 明细 */
export const agentBilledTokensSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative(),
})

/** 积分上报完整度 */
export const agentCreditStatusSchema = z.enum(['known', 'partial', 'unknown'])

/** 小熊 Agent 会话级上下文容量与积分消耗摘要 */
export const agentSessionUsageSchema = z.object({
  /** 当前上下文已占用 token（主会话最新一步请求输入占用，压缩后会回落） */
  contextUsed: z.number().int().nonnegative(),
  /** 当前模型生效上下文窗口上限（分母，未知时省略） */
  contextWindow: z.number().int().positive().optional(),
  /** 上下文 5 类目构成细拆 */
  usageByCategory: agentUsageByCategorySchema.optional(),
  /** 会话累计消耗积分（creditStatus === 'unknown' 时省略） */
  credits: z.number().nonnegative().optional(),
  /** 积分上报完整度 */
  creditStatus: agentCreditStatusSchema,
  /** 最近一轮（当前轮）积分消耗 */
  lastTurnCredits: z.number().nonnegative().optional(),
  /** 会话累计计费 token */
  billedTokens: agentBilledTokensSchema,
  /** 已结算模型调用次数 */
  modelCalls: z.number().int().nonnegative(),
  /** 是否正在执行上下文压缩 */
  compacting: z.boolean().optional(),
  /** 刚完成压缩且底层未回报新占用值，待下一轮模型调用刷新 `contextUsed` */
  compactedPending: z.boolean().optional(),
  /** 实际生效模型 ID */
  lastModelId: z.string().min(1).optional(),
  /** 最近更新时间戳 */
  updatedAt: z.string().datetime(),
})

/** 小熊 Agent 会话摘要 */
export const agentSessionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  model: z.string().min(1),
  sdkSessionId: z.string().min(1).optional(),
  pinnedCardIds: z.array(z.string().min(1)),
  status: agentSessionStatusSchema,
  usage: agentSessionUsageSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

/** 小熊 Agent 会话详情（含按时间升序排列的完整消息历史） */
export const agentSessionDetailSchema = agentSessionSchema.extend({
  messages: z.array(agentMessageSchema),
})

/** 小熊 Agent 会话列表响应 */
export const agentSessionListResponseSchema = z.object({
  sessions: z.array(agentSessionSchema),
})

/** 新建小熊 Agent 会话请求体 */
export const agentSessionCreateRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  pinnedCardIds: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
})

/** 更新小熊 Agent 会话请求体（至少提供一个可更新字段） */
export const agentSessionUpdateRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    model: z.string().trim().min(1).max(120).optional(),
    pinnedCardIds: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined || value.model !== undefined || value.pinnedCardIds !== undefined,
    'At least one field must be provided.',
  )

/** 删除小熊 Agent 会话响应 */
export const agentSessionDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  sessionId: z.string().min(1),
})

/** 发送小熊 Agent 消息请求体 */
export const agentMessageSendRequestSchema = z.object({
  content: z.string().trim().min(1).max(40_000),
  cardIds: z.array(z.string().trim().min(1).max(200)).max(50).optional().default([]),
})

/** 提交小熊 Agent 审批决策请求体 */
export const agentApprovalDecisionRequestSchema = z.object({
  decision: agentApprovalDecisionSchema,
  reason: z.string().trim().max(1_000).optional(),
  answers: agentAskAnswersSchema.optional(),
})

/** 提交小熊 Agent 审批决策响应 */
export const agentApprovalDecisionResponseSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  toolCallId: z.string().min(1),
  decision: agentApprovalDecisionSchema,
  status: agentApprovalStatusSchema,
  decidedAt: z.string().datetime(),
  reason: z.string().optional(),
  answers: agentAskAnswersSchema.optional(),
})

/** 中断小熊 Agent 会话响应 */
export const agentSessionAbortResponseSchema = z.object({
  sessionId: z.string().min(1),
  aborted: z.boolean(),
  status: agentSessionStatusSchema,
})

/** 清空小熊 Agent 会话上下文响应 */
export const agentSessionClearResponseSchema = z.object({
  cleared: z.literal(true),
  session: agentSessionSchema,
})

/** 手动压缩小熊 Agent 会话上下文请求体 */
export const agentSessionCompactRequestSchema = z.object({
  instructions: z.string().trim().max(2_000).optional(),
})

/** 小熊 Agent SSE 事件名枚举 */
export const agentSseEventTypeSchema = z.enum([
  'part',
  'part_delta',
  'usage_update',
  'session_title',
  'turn_done',
  'turn_error',
  'turn_aborted',
])

/** SSE 事件：片段全量 upsert（新增或状态变更；按 part.id 幂等覆盖，index 首次创建后不变） */
export const agentSsePartEventSchema = z.object({
  type: z.literal('part'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  /** 片段在消息内的顺序下标（服务端从 0 递增生成） */
  index: z.number().int().nonnegative(),
  part: agentMessagePartSchema,
})

/** SSE 事件：片段文本增量（仅 text / reasoning / openui 使用，按 partId 追加到 text） */
export const agentSsePartDeltaEventSchema = z.object({
  type: z.literal('part_delta'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  partId: z.string().min(1),
  delta: z.string(),
})

/** SSE 事件：会话上下文占用或积分消耗实时更新 */
export const agentSseUsageUpdateEventSchema = z.object({
  type: z.literal('usage_update'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  usage: agentSessionUsageSchema,
})

/** SSE 事件：SDK 自动生成会话标题（仅在会话仍使用默认标题时下发，供前端即时刷新） */
export const agentSseSessionTitleEventSchema = z.object({
  type: z.literal('session_title'),
  sessionId: z.string().min(1),
  title: z.string().trim().min(1).max(200),
})

/** SSE 事件：本轮对话正常结束并完成落盘（assistantMessage.parts 为权威终态） */
export const agentSseTurnDoneEventSchema = z.object({
  type: z.literal('turn_done'),
  sessionId: z.string().min(1),
  userMessage: agentMessageSchema,
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema,
})

/** SSE 事件：本轮对话发生未恢复错误（assistantMessage 必填：已闭合未完成片段并落盘） */
export const agentSseTurnErrorEventSchema = z.object({
  type: z.literal('turn_error'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  code: z.string().min(1),
  message: z.string(),
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema.optional(),
})

/** SSE 事件：本轮对话已被主动中断（assistantMessage 必填：已闭合未完成片段并落盘） */
export const agentSseTurnAbortedEventSchema = z.object({
  type: z.literal('turn_aborted'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  reason: z.string().optional(),
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema.optional(),
})

/** 小熊 Agent SSE 事件联合契约 */
export const agentSseEventSchema = z.discriminatedUnion('type', [
  agentSsePartEventSchema,
  agentSsePartDeltaEventSchema,
  agentSseUsageUpdateEventSchema,
  agentSseSessionTitleEventSchema,
  agentSseTurnDoneEventSchema,
  agentSseTurnErrorEventSchema,
  agentSseTurnAbortedEventSchema,
])

export type AgentSessionStatus = z.infer<typeof agentSessionStatusSchema>
export type AgentMessageRole = z.infer<typeof agentMessageRoleSchema>
export type AgentMessageStatus = z.infer<typeof agentMessageStatusSchema>
export type ToolCallStatus = z.infer<typeof toolCallStatusSchema>
export type AgentToolRiskLevel = z.infer<typeof agentToolRiskLevelSchema>
export type AgentToolSource = z.infer<typeof agentToolSourceSchema>
export type AgentApprovalDecision = z.infer<typeof agentApprovalDecisionSchema>
export type AgentApprovalStatus = z.infer<typeof agentApprovalStatusSchema>
export type AgentAskQuestionOption = z.infer<typeof agentAskQuestionOptionSchema>
export type AgentAskQuestion = z.infer<typeof agentAskQuestionSchema>
export type AgentAskAnswers = z.infer<typeof agentAskAnswersSchema>
export type AgentApprovalRecord = z.infer<typeof agentApprovalRecordSchema>
export type AgentToolCall = z.infer<typeof agentToolCallSchema>
export type AgentCitedCard = z.infer<typeof agentCitedCardSchema>
export type AgentUsageByCategory = z.infer<typeof agentUsageByCategorySchema>
export type AgentBilledTokens = z.infer<typeof agentBilledTokensSchema>
export type AgentCreditStatus = z.infer<typeof agentCreditStatusSchema>
export type AgentSessionUsage = z.infer<typeof agentSessionUsageSchema>
export type AgentMessage = z.infer<typeof agentMessageSchema>
export type AgentSession = z.infer<typeof agentSessionSchema>
export type AgentSessionDetail = z.infer<typeof agentSessionDetailSchema>
export type AgentSessionListResponse = z.infer<typeof agentSessionListResponseSchema>
export type AgentSessionCreateRequest = z.infer<typeof agentSessionCreateRequestSchema>
export type AgentSessionUpdateRequest = z.infer<typeof agentSessionUpdateRequestSchema>
export type AgentSessionDeleteResponse = z.infer<typeof agentSessionDeleteResponseSchema>
export type AgentMessageSendRequest = z.infer<typeof agentMessageSendRequestSchema>
export type AgentApprovalDecisionRequest = z.infer<typeof agentApprovalDecisionRequestSchema>
export type AgentApprovalDecisionResponse = z.infer<typeof agentApprovalDecisionResponseSchema>
export type AgentSessionAbortResponse = z.infer<typeof agentSessionAbortResponseSchema>
export type AgentSessionClearResponse = z.infer<typeof agentSessionClearResponseSchema>
export type AgentSessionCompactRequest = z.infer<typeof agentSessionCompactRequestSchema>
export type AgentSseEventType = z.infer<typeof agentSseEventTypeSchema>
export type AgentPartStatus = z.infer<typeof agentPartStatusSchema>
export type AgentReasoningPart = z.infer<typeof agentReasoningPartSchema>
export type AgentTextPart = z.infer<typeof agentTextPartSchema>
export type AgentToolPart = z.infer<typeof agentToolPartSchema>
export type AgentOpenUiPart = z.infer<typeof agentOpenUiPartSchema>
export type AgentImagePart = z.infer<typeof agentImagePartSchema>
export type AgentTaskPartStatus = z.infer<typeof agentTaskPartStatusSchema>
export type AgentTaskPart = z.infer<typeof agentTaskPartSchema>
export type AgentNoticePart = z.infer<typeof agentNoticePartSchema>
export type AgentMessagePart = z.infer<typeof agentMessagePartSchema>
export type AgentSsePartEvent = z.infer<typeof agentSsePartEventSchema>
export type AgentSsePartDeltaEvent = z.infer<typeof agentSsePartDeltaEventSchema>
export type AgentSseUsageUpdateEvent = z.infer<typeof agentSseUsageUpdateEventSchema>
export type AgentSseSessionTitleEvent = z.infer<typeof agentSseSessionTitleEventSchema>
export type AgentSseTurnDoneEvent = z.infer<typeof agentSseTurnDoneEventSchema>
export type AgentSseTurnErrorEvent = z.infer<typeof agentSseTurnErrorEventSchema>
export type AgentSseTurnAbortedEvent = z.infer<typeof agentSseTurnAbortedEventSchema>
export type AgentSseEvent = z.infer<typeof agentSseEventSchema>

/**
 * 提取消息中全部工具调用（按 parts 出现顺序）。
 * 工具数据唯一来源是 `tool` 片段，供审批、审计与页面渲染统一读取。
 * @param message 小熊 Agent 消息
 * @returns 工具调用数组（顺序与消息片段一致）
 */
export function collectMessageToolCalls(message: AgentMessage): AgentToolCall[] {
  return message.parts.flatMap((part) => (part.type === 'tool' ? [part.toolCall] : []))
}

/**
 * 提取消息中的纯文本内容（所有 `text` 片段按顺序拼接）。
 * 用于复制、预览、日志与标题等不再持久化冗余 `content` 字段的场景。
 * @param message 小熊 Agent 消息
 * @returns 文本片段拼接结果（无文本片段时返回空串）
 */
export function collectMessageText(message: AgentMessage): string {
  return message.parts
    .filter((part): part is AgentTextPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n\n')
}

/** 小熊 Agent 进程内 MCP 工具所属领域分组 */
export const agentToolCategorySchema = z.enum([
  'context',
  'tapd',
  'workspace',
  'instance',
  'cron',
  'gitlab',
  'devops',
])

/** 单个 MCP 工具目录条目（供前端快捷引用浮层展示与插入） */
export const agentToolCatalogItemSchema = z.object({
  name: z.string().min(1),
  fullName: z.string().min(1),
  labelZh: z.string().min(1),
  description: z.string().min(1),
  category: agentToolCategorySchema,
  categoryLabel: z.string().min(1),
  risk: agentToolRiskLevelSchema,
  requiresApproval: z.boolean(),
  paramHint: z.string().optional(),
})

/** 预设提示词模板的动态推荐条件 */
export const agentPromptTemplateRecommendSchema = z.enum([
  'always',
  'tapd_unbound',
  'has_workspace',
  'instance_stopped',
  'full_story',
])

/** 小熊 Agent 预设提示词模板条目 */
export const agentPromptTemplateSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  category: z.string().min(1),
  recommendedWhen: agentPromptTemplateRecommendSchema,
  toolNames: z.array(z.string().min(1)),
  requiresApproval: z.boolean(),
  prompt: z.string().min(1),
})

/** 小熊 Agent 模型窗口与计费倍率元信息（来自 SDK getAvailableModelsRaw） */
export const agentModelCapabilitySchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  maxInputTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  credits: z.string().optional(),
})

/** `GET /api/v1/agent/catalog` 响应体 */
export const agentCatalogResponseSchema = z.object({
  tools: z.array(agentToolCatalogItemSchema),
  templates: z.array(agentPromptTemplateSchema),
  models: z.array(agentModelCapabilitySchema).optional(),
})

export type AgentToolCategory = z.infer<typeof agentToolCategorySchema>
export type AgentToolCatalogItem = z.infer<typeof agentToolCatalogItemSchema>
export type AgentPromptTemplateRecommend = z.infer<typeof agentPromptTemplateRecommendSchema>
export type AgentPromptTemplate = z.infer<typeof agentPromptTemplateSchema>
export type AgentModelCapability = z.infer<typeof agentModelCapabilitySchema>
export type AgentCatalogResponse = z.infer<typeof agentCatalogResponseSchema>

// ---------------------------------------------------------------------------
// 控制台会话复合键：需求 + 会话（+ 可选子标识），服务端与前端共用同一分隔口径
// ---------------------------------------------------------------------------

/** 复合键分隔符（NUL，不会出现在需求 / 会话 / 轮次等标识中） */
const CONSOLE_KEY_SEPARATOR = '\u0000'

/**
 * 生成控制台会话复合键：`storyId \0 sessionId`（与后端归属键、前端会话桶键同口径）。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @returns 复合键
 */
export function consoleSessionKey(storyId: string, sessionId: string): string {
  return `${storyId}${CONSOLE_KEY_SEPARATOR}${sessionId}`
}

/**
 * 生成带附加标识的会话复合键：`storyId \0 sessionId \0 extra`（如发送标识、交互 ID）。
 * @param storyId 需求（Story）ID
 * @param sessionId 会话 ID
 * @param extra 附加标识
 * @returns 复合键
 */
export function consoleScopedKey(storyId: string, sessionId: string, extra: string): string {
  return `${consoleSessionKey(storyId, sessionId)}${CONSOLE_KEY_SEPARATOR}${extra}`
}

/**
 * 某需求下全部会话键的公共前缀：`storyId \0`（用于按需求清理会话归属）。
 * @param storyId 需求（Story）ID
 * @returns 前缀
 */
export function consoleStoryKeyPrefix(storyId: string): string {
  return `${storyId}${CONSOLE_KEY_SEPARATOR}`
}

/**
 * 拆分 `consoleSessionKey` 生成的复合键。
 * @param key 复合键
 * @returns 需求与会话 ID；非本模块生成的键返回 undefined
 */
export function parseConsoleSessionKey(
  key: string,
): { storyId: string; sessionId: string } | undefined {
  const index = key.indexOf(CONSOLE_KEY_SEPARATOR)
  if (index < 0) return undefined
  return { storyId: key.slice(0, index), sessionId: key.slice(index + 1) }
}

export * from './tapd-status.js'
export * from './acp-config-options.js'
