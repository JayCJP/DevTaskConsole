import type {
  AgentCatalogResponse,
  AgentPromptTemplate,
  AgentToolCatalogItem,
  AgentToolCategory,
} from '@devtask/shared'
import { DEVTASK_MCP_PREFIX, DEVTASK_MCP_TOOL_RISKS } from './tool-policy.js'

/** 领域分组中文名称 */
const CATEGORY_LABELS: Record<AgentToolCategory, string> = {
  context: '上下文与刷新',
  tapd: 'TAPD 需求',
  workspace: '工作区与绑定',
  instance: '实例监控',
  cron: '定时巡检',
  gitlab: 'GitLab',
  devops: 'DevOps',
}

interface RawToolMeta {
  name: string
  labelZh: string
  description: string
  category: AgentToolCategory
  paramHint?: string
}

const RAW_DEVTASK_TOOLS: readonly RawToolMeta[] = [
  // 1. 上下文与刷新（4）
  {
    name: 'list_story_context_cards',
    labelZh: '查询全部需求上下文卡',
    description: '实时聚合所有卡片的 5 维快照，支持按 ID、绑定形态或关键词过滤。',
    category: 'context',
    paramHint: '可选：cardIds、kind、keyword',
  },
  {
    name: 'get_story_context_card',
    labelZh: '获取单张需求上下文卡',
    description: '按 cardId、TAPD ID、storyId 或工作区名获取单张 5 维实时快照。',
    category: 'context',
    paramHint: '必填：cardId（或 TAPD ID / storyId / 工作区名）',
  },
  {
    name: 'refresh_workspaces',
    labelZh: '刷新本地工作区扫描',
    description: '重新扫描工作区根目录的 *.code-workspace 与 git 分支并同步到 SQLite。',
    category: 'context',
  },
  {
    name: 'refresh_channels',
    labelZh: '刷新外部通道状态',
    description:
      '重新检测 TAPD、GitLab、DevOps、CodeBuddy、定时巡检、本地 Harness 与小熊 Agent 连通性。',
    category: 'context',
    paramHint: '可选：force（是否强制重探）',
  },

  // 2. TAPD 需求与缺陷（5）
  {
    name: 'get_tapd_board',
    labelZh: '查询 TAPD 需求看板',
    description: '获取看板视图（父子需求归并、缺陷计数与已绑定工作区信息）。',
    category: 'tapd',
    paramHint: '可选：owner、includeReleased',
  },
  {
    name: 'list_tapd_stories',
    labelZh: '查询 TAPD 需求列表',
    description: '按处理人查询 TAPD 需求列表（含父子归并与缺陷计数），支持关键词过滤标题或 ID。',
    category: 'tapd',
    paramHint: '可选：owner、query、refresh',
  },
  {
    name: 'get_tapd_story',
    labelZh: '查询单条 TAPD 详情',
    description:
      '按 TAPD 需求 ID、链接、卡片 ID 或工作区名实时查询需求正文描述、状态、子需求列表与工作区绑定关系。',
    category: 'tapd',
    paramHint: '必填：tapdStoryId（ID/链接/卡片ID/工作区名），可选：refresh',
  },
  {
    name: 'list_tapd_story_bugs',
    labelZh: '查询 TAPD 需求关联缺陷',
    description:
      '针对指定 TAPD 需求实时查询关联缺陷明细、状态分布与未关闭数量，支持包含子需求并按状态、处理人与关键词过滤。',
    category: 'tapd',
    paramHint: '必填：tapdStoryId（ID/链接/卡片ID/工作区名），可选：status、owner、includeChildren',
  },
  {
    name: 'get_tapd_bug',
    labelZh: '查询单条 TAPD 缺陷详情',
    description:
      '按 TAPD 缺陷 ID 或缺陷详情链接实时查询完整复现步骤、严重程度、状态、处理人与修复版本。',
    category: 'tapd',
    paramHint: '必填：bugId（支持直接传 TAPD 缺陷链接）',
  },

  // 3. 工作区与绑定（9）
  {
    name: 'list_workspaces',
    labelZh: '列出已登记工作区',
    description: '查看控制台已登记的所有本地工作区路径、项目分支、缺失项目及 TAPD 绑定关系。',
    category: 'workspace',
  },
  {
    name: 'list_workspace_candidates',
    labelZh: '扫描候选源码仓库',
    description: '实时扫描源码根目录下可用于初始化工作区的候选 git 仓库列表。',
    category: 'workspace',
  },
  {
    name: 'get_workspace_init_job',
    labelZh: '查询工作区初始化进度',
    description: '查询异步工作区初始化或移除任务的当前阶段、状态与执行日志。',
    category: 'workspace',
    paramHint: '必填：jobId',
  },
  {
    name: 'preview_workspace_init',
    labelZh: '预演工作区初始化',
    description: 'Dry-run 预演建工作区、追加或移除项目脚本，不修改磁盘文件。',
    category: 'workspace',
    paramHint: '必填：workspaceName、repos、branch 等',
  },
  {
    name: 'init_workspace',
    labelZh: '初始化/增删工作区项目',
    description: '启动工作区初始化任务（支持新建 Create、追加 Add 或移除 Remove）。',
    category: 'workspace',
    paramHint: '必填：workspaceName、repos、branch 等（需审批）',
  },
  {
    name: 'remove_workspace_project',
    labelZh: '从工作区移除项目',
    description: '从指定工作区移除一个或多个项目 worktree 并更新 *.code-workspace。',
    category: 'workspace',
    paramHint: '必填：workspaceName、repos（需审批）',
  },
  {
    name: 'delete_workspace',
    labelZh: '永久删除工作区',
    description: '永久删除本地工作区目录及 git worktree，并联动清理其绑定需求的实例注册。',
    category: 'workspace',
    paramHint: '必填：workspaceName（需审批）',
  },
  {
    name: 'bind_workspace',
    labelZh: '绑定需求与工作区',
    description: '将一条 TAPD 需求与已登记的本地工作区建立一对一绑定关系。',
    category: 'workspace',
    paramHint: '必填：tapdStoryId、workspaceName（需审批）',
  },
  {
    name: 'unbind_workspace',
    labelZh: '解除需求与工作区绑定',
    description: '解除 TAPD 需求与本地工作区的绑定关系，并联动停止清理关联实例注册。',
    category: 'workspace',
    paramHint: '必填：tapdStoryId（需审批）',
  },

  // 4. 实例监控（6）
  {
    name: 'list_instances',
    labelZh: '列出所有实例状态',
    description: '查询全部已登记需求实例的当前运行状态、端口与工作区路径（不含实例内部 Job）。',
    category: 'instance',
  },
  {
    name: 'get_instance_status',
    labelZh: '查询单个实例状态',
    description: '查询指定需求的本地 CodeBuddy 实例实时运行状态与端口。',
    category: 'instance',
    paramHint: '必填：storyId',
  },
  {
    name: 'list_service_events',
    labelZh: '查询实例健康事件',
    description: '查询实例监督器的自动重启、故障告警与恢复事件记录。',
    category: 'instance',
    paramHint: '可选：storyId',
  },
  {
    name: 'start_instance',
    labelZh: '启动需求实例',
    description: '启动指定需求的本地 CodeBuddy 实例（低风险自动放行，要求已关联工作区）。',
    category: 'instance',
    paramHint: '必填：storyId',
  },
  {
    name: 'stop_instance',
    labelZh: '停止需求实例',
    description:
      '停止指定需求的本地 CodeBuddy 实例（停服前自动暂停归属定时巡检，失败自动补偿恢复）。',
    category: 'instance',
    paramHint: '必填：storyId（需审批）',
  },
  {
    name: 'remove_instance',
    labelZh: '注销实例登记',
    description: '注销已停止且端口已释放的需求实例登记记录。',
    category: 'instance',
    paramHint: '必填：storyId（需审批）',
  },

  // 5. 定时巡检（7）
  {
    name: 'list_crons',
    labelZh: '查询定时巡检列表',
    description: '查询定时巡检列表（指定 storyId 且实例运行中时自动合并实时运行态）。',
    category: 'cron',
    paramHint: '可选：storyId',
  },
  {
    name: 'list_cron_executions',
    labelZh: '查询巡检执行记录',
    description: '查询指定定时巡检的历史轮次执行记录（API 优先、本地文件兜底）。',
    category: 'cron',
    paramHint: '必填：taskId',
  },
  {
    name: 'create_cron',
    labelZh: '创建定时巡检',
    description: '为运行中实例创建定时巡检（自动校验 cron 表达式并禁止 0 分与 30 分）。',
    category: 'cron',
    paramHint: '必填：storyId、cron、prompt、mode 等（需审批）',
  },
  {
    name: 'update_cron',
    labelZh: '修改定时巡检',
    description: '修改指定定时巡检的调度表达式、提示词、启停状态或巡检模式。',
    category: 'cron',
    paramHint: '必填：taskId 及待更新字段（需审批）',
  },
  {
    name: 'delete_cron',
    labelZh: '删除定时巡检',
    description: '删除指定定时巡检及其本地归属映射。',
    category: 'cron',
    paramHint: '必填：taskId（需审批）',
  },
  {
    name: 'renew_cron',
    labelZh: '续期定时巡检',
    description: '为即将过期的定时巡检续期。',
    category: 'cron',
    paramHint: '必填：taskId（需审批）',
  },
  {
    name: 'dispatch_cron',
    labelZh: '立即派发单次巡检',
    description: '立即单次派发指定定时巡检执行（默认提示词为 /start fixbugs <storyId>）。',
    category: 'cron',
    paramHint: '必填：taskId，可选：prompt（需审批）',
  },

  // 6. GitLab（5）
  {
    name: 'find_gitlab_projects',
    labelZh: '搜索 GitLab 项目',
    description: '按关键词搜索 GitLab 项目列表（只读）。',
    category: 'gitlab',
    paramHint: '必填：search',
  },
  {
    name: 'list_gitlab_merge_requests',
    labelZh: '查询 MR 列表',
    description: '按 GitLab 项目 ID 与源分支查询合并请求列表（只读）。',
    category: 'gitlab',
    paramHint: '必填：projectId，可选：sourceBranch',
  },
  {
    name: 'get_gitlab_merge_request',
    labelZh: '查询单条 MR 详情',
    description: '查询单条 GitLab 合并请求的详情与审批状态（只读）。',
    category: 'gitlab',
    paramHint: '必填：projectId、iid',
  },
  {
    name: 'get_gitlab_merge_request_diff',
    labelZh: '查看 MR 变更摘要',
    description: '查询单条 GitLab 合并请求的变更文件数、增删行与热点文件摘要（只读）。',
    category: 'gitlab',
    paramHint: '必填：projectId、iid',
  },
  {
    name: 'create_workspace_merge_requests',
    labelZh: '按工作区批量建 MR',
    description: '按工作区各项目当前分支向目标基线分支批量创建 GitLab MR（已存在则自动跳过）。',
    category: 'gitlab',
    paramHint: '必填：workspaceName、targetBranch（需审批）',
  },

  // 7. DevOps（6）
  {
    name: 'list_devops_groups',
    labelZh: '查询 DevOps 分组',
    description: '查询可用的 DevOps 应用分组列表（只读）。',
    category: 'devops',
  },
  {
    name: 'list_devops_applications',
    labelZh: '查询分组下应用',
    description: '查询指定 DevOps 分组下的应用列表（只读）。',
    category: 'devops',
    paramHint: '必填：group',
  },
  {
    name: 'list_devops_branches',
    labelZh: '查询应用可用分支',
    description: '查询指定 DevOps 应用的可构建分支列表（只读）。',
    category: 'devops',
    paramHint: '必填：app',
  },
  {
    name: 'list_devops_builds',
    labelZh: '查询历史构建记录',
    description: '分页查询指定 DevOps 应用的历史构建状态与制品记录（只读）。',
    category: 'devops',
    paramHint: '必填：app，可选：page、pageSize',
  },
  {
    name: 'trigger_devops_build',
    labelZh: '触发 DevOps 构建',
    description:
      '按环境触发 DevOps 应用构建（活跃 Harness Phase 4-6 期间将被 HARNESS_PHASE_GATE 拦截）。',
    category: 'devops',
    paramHint: '必填：app、environment（需审批）',
  },
  {
    name: 'deploy_devops_multiple',
    labelZh: '批量部署 DevOps 制品',
    description:
      '批量部署制品到白名单环境（严格仅允许 dev / pre / pre-txnj，受 Harness 门控保护）。',
    category: 'devops',
    paramHint: '必填：environment、urls（需审批）',
  },
]

/** 全部 42 个 `devtask` MCP 工具的单一真源目录（风险与审批标记自动取自 `DEVTASK_MCP_TOOL_RISKS`） */
export const DEVTASK_TOOL_CATALOG: readonly AgentToolCatalogItem[] = Object.freeze(
  RAW_DEVTASK_TOOLS.map((item) => {
    const risk = DEVTASK_MCP_TOOL_RISKS[item.name] ?? 'confirm_required'
    return Object.freeze({
      name: item.name,
      fullName: `${DEVTASK_MCP_PREFIX}${item.name}`,
      labelZh: item.labelZh,
      description: item.description,
      category: item.category,
      categoryLabel: CATEGORY_LABELS[item.category],
      risk,
      requiresApproval: risk === 'confirm_required' || risk === 'native_confirm',
      ...(item.paramHint ? { paramHint: item.paramHint } : {}),
    })
  }),
)

/** 内置高频研发/运维提示词模板 */
export const AGENT_PROMPT_TEMPLATES: readonly AgentPromptTemplate[] = Object.freeze([
  {
    id: 'story-health-check',
    title: '需求全景体检',
    summary: '核对 TAPD 缺陷、工作区分支、MR 状态与定时巡检并汇总阻塞项',
    category: '排查诊断',
    recommendedWhen: 'always',
    toolNames: [
      'get_story_context_card',
      'list_tapd_story_bugs',
      'list_gitlab_merge_requests',
      'list_crons',
    ],
    requiresApproval: false,
    prompt:
      '请结合我引用的需求上下文卡，依次核对 TAPD 关联缺陷、工作区分支、关联 GitLab MR 与定时巡检状态，简洁汇总当前阻塞项和下一步建议。',
  },
  {
    id: 'tapd-story-bugs-triage',
    title: '排查需求 TAPD 缺陷',
    summary: '实时拉取该需求的未关闭与重开缺陷明细，必要时下钻单条缺陷复现步骤并给出定位建议',
    category: '排查诊断',
    recommendedWhen: 'always',
    toolNames: ['list_tapd_story_bugs', 'get_tapd_bug', 'get_story_context_card'],
    requiresApproval: false,
    prompt:
      '请调用「查询 TAPD 需求关联缺陷 (list_tapd_story_bugs)」实时查询所引用需求（如有子需求可一并纳入）下的关联缺陷，必要时用「查询单条 TAPD 缺陷详情 (get_tapd_bug)」下钻复现步骤，重点梳理重开（reopened）与新增（new）缺陷的标题、处理人、模块及定位建议。',
  },
  {
    id: 'init-and-bind-workspace',
    title: '初始化工作区并绑定 TAPD',
    summary: '先扫描候选仓库并预演脚本，无误后初始化工作区并写入绑定关系',
    category: '工作区管理',
    recommendedWhen: 'tapd_unbound',
    toolNames: [
      'list_workspace_candidates',
      'preview_workspace_init',
      'init_workspace',
      'get_workspace_init_job',
      'refresh_workspaces',
      'bind_workspace',
    ],
    requiresApproval: true,
    prompt:
      '请先调用「扫描候选源码仓库 (list_workspace_candidates)」并「预演工作区初始化 (preview_workspace_init)」，为所引用的 TAPD 需求规划本地工作区（仓库：[填写仓库名]，基线分支：[master]）；预演通过后执行「初始化/增删工作区项目 (init_workspace)」，随后必须用「查询工作区初始化任务 (get_workspace_init_job)」轮询到 succeeded（这是工作区真正落盘的时刻），如派生表未同步可再调用「刷新工作区 (refresh_workspaces)」兜底，最后才执行「绑定需求与工作区 (bind_workspace)」。不要跳过轮询直接 bind。',
  },
  {
    id: 'check-dirty-and-create-mr',
    title: '提测前查改动并批量建 MR',
    summary: '先核对工作区未提交改动，再向目标基线分支批量创建 GitLab MR',
    category: 'GitLab 提测',
    recommendedWhen: 'has_workspace',
    toolNames: ['Bash', 'create_workspace_merge_requests'],
    requiresApproval: true,
    prompt:
      '请先检查所引用需求工作区各仓库是否存在未提交改动；确认分支干净后，调用「按工作区批量建 MR (create_workspace_merge_requests)」向目标分支 [pre] 批量创建 GitLab 合并请求。',
  },
  {
    id: 'mr-diff-review',
    title: 'MR 变更摘要与风险评审',
    summary: '查询当前分支 MR 的变更规模、热点文件并提示回归风险',
    category: 'GitLab 提测',
    recommendedWhen: 'has_workspace',
    toolNames: ['list_gitlab_merge_requests', 'get_gitlab_merge_request_diff'],
    requiresApproval: false,
    prompt:
      '请调用「查询 MR 列表 (list_gitlab_merge_requests)」定位所引用需求关联仓库当前分支的 MR，并用「查看 MR 变更摘要 (get_gitlab_merge_request_diff)」汇总变更规模、热点文件及潜在回归风险。',
  },
  {
    id: 'trigger-devops-build',
    title: '触发 DevOps 环境构建',
    summary: '查看最近构建记录并触发指定环境构建（遵循 Harness 门控）',
    category: 'DevOps 发布',
    recommendedWhen: 'has_workspace',
    toolNames: ['list_devops_builds', 'trigger_devops_build'],
    requiresApproval: true,
    prompt:
      '请先调用「查询历史构建记录 (list_devops_builds)」查看所引用需求对应应用在 [pre] 环境的最近构建状态，然后调用「触发 DevOps 构建 (trigger_devops_build)」触发一次 [pre] 环境构建（如命中 Harness 门控请如实回报）。',
  },
  {
    id: 'deploy-devops-whitelist',
    title: '白名单环境批量部署',
    summary: '拉取最新成功制品并批量部署到 dev / pre / pre-txnj',
    category: 'DevOps 发布',
    recommendedWhen: 'has_workspace',
    toolNames: ['list_devops_builds', 'deploy_devops_multiple'],
    requiresApproval: true,
    prompt:
      '请先调用「查询历史构建记录 (list_devops_builds)」获取所引用需求对应应用最新成功的构建制品，并调用「批量部署 DevOps 制品 (deploy_devops_multiple)」部署到 [pre] 环境（仅限 dev / pre / pre-txnj）。',
  },
  {
    id: 'start-instance-and-events',
    title: '启动实例并排查健康事件',
    summary: '检查实例状态与监督器重启事件，未运行时自动启动实例',
    category: '实例监控',
    recommendedWhen: 'instance_stopped',
    toolNames: ['get_instance_status', 'list_service_events', 'start_instance'],
    requiresApproval: false,
    prompt:
      '请调用「查询单个实例状态 (get_instance_status)」与「查询实例健康事件 (list_service_events)」排查所引用需求的实例状态；如实例未运行请调用「启动需求实例 (start_instance)」启动并确认端口就绪。',
  },
  {
    id: 'cron-inspect-and-dispatch',
    title: '定时巡检排查与单次派发',
    summary: '查看定时巡检配置与历史执行轮次，必要时立即派发修复',
    category: '定时巡检',
    recommendedWhen: 'full_story',
    toolNames: ['list_crons', 'list_cron_executions', 'dispatch_cron'],
    requiresApproval: true,
    prompt:
      '请调用「查询定时巡检列表 (list_crons)」与「查询巡检执行记录 (list_cron_executions)」核对所引用需求的巡检运行情况；如有未闭环缺陷，准备调用「立即派发单次巡检 (dispatch_cron)」发起一次巡检修复。',
  },
])

/**
 * 获取小熊 Agent 的 MCP 工具目录与内置提示词模板列表。
 * @returns 目录响应体
 */
export function getAgentCatalog(): AgentCatalogResponse {
  return {
    tools: [...DEVTASK_TOOL_CATALOG],
    templates: [...AGENT_PROMPT_TEMPLATES],
  }
}
