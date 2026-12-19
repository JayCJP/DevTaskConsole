import type { ContentBlock } from '@tencent-ai/agent-sdk'
import type {
  AgentAskAnswers,
  AgentAskQuestion,
  AgentToolRiskLevel,
  AgentToolSource,
} from '@devtask/shared'

/** 进程内 `devtask` MCP 服务器在 SDK 工具名中的标准前缀 */
export const DEVTASK_MCP_PREFIX = 'mcp__devtask__'

/** 自动放行的原生只读工具白名单（含网络只读 WebFetch） */
const NATIVE_READ_AUTO_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch'])

/**
 * 自动放行的原生本地写/执行工具白名单。
 * 这些工具在本地工作目录内运行，按配置无需人工确认即放行（风险标记为 local_low）。
 * 其余未列举的原生工具继续走 fail-closed，落到 native_confirm 挂起审批。
 */
const NATIVE_LOCAL_AUTO_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * 进程内 `devtask` MCP 工具的权威风险分级映射（短名 → 风险等级）。
 *
 * 与 `classifyAgentTool` 协作：
 * - `read_auto` / `local_low` 自动放行（原生只读 Read/Glob/Grep/LS/WebFetch 按 `read_auto`，Bash/Write/Edit/MultiEdit/NotebookEdit 按 `local_low`，见下方白名单）；
 * - `confirm_required` 经 `canUseTool` 挂起人工确认卡片后方可执行。
 *
 * 注意：此表只覆盖 `devtask` MCP 前缀的业务工具；原生工具的放行由
 * `NATIVE_READ_AUTO_TOOLS` 与 `NATIVE_LOCAL_AUTO_TOOLS` 决定。
 */
export const DEVTASK_MCP_TOOL_RISKS: Readonly<Record<string, AgentToolRiskLevel>> = Object.freeze({
  // 需求上下文卡 & 数据刷新
  list_story_context_cards: 'read_auto',
  get_story_context_card: 'read_auto',
  refresh_workspaces: 'local_low',
  refresh_channels: 'local_low',

  // TAPD 需求与缺陷查询
  get_tapd_board: 'read_auto',
  list_tapd_stories: 'read_auto',
  get_tapd_story: 'read_auto',
  list_tapd_story_bugs: 'read_auto',
  get_tapd_bug: 'read_auto',

  // 工作区管理与绑定
  list_workspaces: 'read_auto',
  list_workspace_candidates: 'read_auto',
  get_workspace_init_job: 'read_auto',
  preview_workspace_init: 'local_low',
  init_workspace: 'confirm_required',
  remove_workspace_project: 'confirm_required',
  delete_workspace: 'confirm_required',
  bind_workspace: 'confirm_required',
  unbind_workspace: 'confirm_required',

  // 实例生命周期与健康事件（严禁暴露实例内部 Job 工具）
  list_instances: 'read_auto',
  get_instance_status: 'read_auto',
  list_service_events: 'read_auto',
  start_instance: 'local_low',
  stop_instance: 'confirm_required',
  remove_instance: 'confirm_required',

  // 定时巡检查询与管理派发
  list_crons: 'read_auto',
  list_cron_executions: 'read_auto',
  create_cron: 'confirm_required',
  update_cron: 'confirm_required',
  delete_cron: 'confirm_required',
  renew_cron: 'confirm_required',
  dispatch_cron: 'confirm_required',

  // GitLab 现有查询与按工作区批量建 MR（严禁扩展 merge/approve/comment/pipeline/branch）
  find_gitlab_projects: 'read_auto',
  list_gitlab_merge_requests: 'read_auto',
  get_gitlab_merge_request: 'read_auto',
  get_gitlab_merge_request_diff: 'read_auto',
  create_workspace_merge_requests: 'confirm_required',

  // DevOps 现有查询与受控构建/白名单批量部署
  list_devops_groups: 'read_auto',
  list_devops_applications: 'read_auto',
  list_devops_branches: 'read_auto',
  list_devops_builds: 'read_auto',
  trigger_devops_build: 'confirm_required',
  deploy_devops_multiple: 'confirm_required',
})

/** 已注册的全部 `devtask` MCP 工具短名只读列表 */
export const DEVTASK_MCP_TOOL_NAMES: readonly string[] = Object.freeze(
  Object.keys(DEVTASK_MCP_TOOL_RISKS),
)

/**
 * 判定工具产出是否属于「展示 / 交互类」，可供 OpenUI Lang 结构化渲染。
 *
 * 口径：仅 `devtask` MCP 中 `read_auto`（只读查询）类工具视作展示类产出；
 * 原生工具与其它风险级别工具仍走普通文本，避免把副作用结果结构化。
 *
 * @param toolName SDK 传入的工具名（原生名或 `mcp__devtask__<name>`）
 * @returns 是否为展示 / 交互类工具
 */
export function isDisplayTool(toolName: string): boolean {
  const { shortName, hasDevtaskPrefix } = stripDevtaskMcpPrefix(toolName)
  if (!hasDevtaskPrefix) return false
  return DEVTASK_MCP_TOOL_RISKS[shortName] === 'read_auto'
}

/**
 * 把展示类工具的返回结果包装为最小 OpenUI Lang 片段。
 *
 * 使用白名单中的 `Text` 组件承载工具摘要，保证输出能被 Renderer 流式解析；
 * 不引入 Thesys / 外部 API Key。
 *
 * @param toolName 展示类工具名（用于文案）
 * @param resultPreview 工具结果预览文本
 * @returns 一段合法的 OpenUI Lang 程序文本
 */
export function buildOpenUiLangForToolResult(toolName: string, resultPreview: string): string {
  const { shortName } = stripDevtaskMcpPrefix(toolName)
  const summary = `${shortName}：${resultPreview || '无返回内容'}`
  const escaped = summary.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', ' ')
  return `root = Text("${escaped}")`
}

/** 工具风险分类结果 */
export interface AgentToolClassification {
  source: AgentToolSource
  risk: AgentToolRiskLevel
  requiresApproval: boolean
}

/**
 * 去除 `mcp__devtask__` 前缀以便查表匹配。
 * @param toolName SDK 报告的工具名
 * @returns 规范化后的短名与是否携带 `devtask` MCP 前缀
 */
export function stripDevtaskMcpPrefix(toolName: string): {
  shortName: string
  hasDevtaskPrefix: boolean
} {
  if (toolName.startsWith(DEVTASK_MCP_PREFIX)) {
    return {
      shortName: toolName.slice(DEVTASK_MCP_PREFIX.length),
      hasDevtaskPrefix: true,
    }
  }
  return { shortName: toolName, hasDevtaskPrefix: false }
}

/**
 * 统一判定小熊 Agent 工具的来源、风险分级与是否需要人工审批。
 *
 * 默认采取 fail-closed 策略：任何未命中原生只读白名单或 `DEVTASK_MCP_TOOL_RISKS` 低风险项的工具均要求人工确认。
 * 可通过 `customRisks` 传入精确的工具风险映射覆盖或扩展默认清单。
 *
 * @param toolName SDK 传入的工具名（原生名或 `mcp__devtask__<name>`）
 * @param customRisks 可选的自定义工具风险映射（同时匹配原名与去前缀短名）
 * @returns 来源、风险分级及是否需审批
 */
export function classifyAgentTool(
  toolName: string,
  customRisks?: Readonly<Record<string, AgentToolRiskLevel>>,
): AgentToolClassification {
  const { shortName, hasDevtaskPrefix } = stripDevtaskMcpPrefix(toolName)

  const customRisk =
    customRisks && Object.hasOwn(customRisks, toolName)
      ? customRisks[toolName]
      : customRisks && Object.hasOwn(customRisks, shortName)
        ? customRisks[shortName]
        : undefined
  const isNativeAutoTool =
    NATIVE_READ_AUTO_TOOLS.has(toolName) || NATIVE_LOCAL_AUTO_TOOLS.has(toolName)
  if (customRisk) {
    const source: AgentToolSource =
      hasDevtaskPrefix || (customRisk !== 'native_confirm' && !isNativeAutoTool)
        ? 'devtask_mcp'
        : 'native'
    return {
      source,
      risk: customRisk,
      requiresApproval: customRisk === 'confirm_required' || customRisk === 'native_confirm',
    }
  }

  if (NATIVE_READ_AUTO_TOOLS.has(toolName)) {
    return { source: 'native', risk: 'read_auto', requiresApproval: false }
  }

  if (NATIVE_LOCAL_AUTO_TOOLS.has(toolName)) {
    return { source: 'native', risk: 'local_low', requiresApproval: false }
  }

  const devtaskRisk = Object.hasOwn(DEVTASK_MCP_TOOL_RISKS, shortName)
    ? DEVTASK_MCP_TOOL_RISKS[shortName]
    : undefined
  if (devtaskRisk) {
    return {
      source: 'devtask_mcp',
      risk: devtaskRisk,
      requiresApproval: devtaskRisk === 'confirm_required' || devtaskRisk === 'native_confirm',
    }
  }

  if (hasDevtaskPrefix) {
    return { source: 'devtask_mcp', risk: 'confirm_required', requiresApproval: true }
  }

  return { source: 'native', risk: 'native_confirm', requiresApproval: true }
}

/** 预览文本最大字符数，避免超大参数或工具输出撑爆 SSE 帧与 SQLite */
const MAX_PREVIEW_CHARS = 1_200

/**
 * 截断过长文本并保留截断标记。
 * @param value 原始文本
 * @param maxLength 最大字符数
 * @returns 截断后的文本
 */
export function truncatePreview(value: string, maxLength = MAX_PREVIEW_CHARS): string {
  if (value.length <= maxLength) return value
  return `${value.slice(0, maxLength)}…(已截断，共 ${value.length} 字符)`
}

/**
 * 安全序列化工具入参为可读预览字符串。
 * @param input 工具入参对象
 * @returns 预览字符串
 */
export function formatParamsPreview(input: Record<string, unknown> | undefined): string {
  if (!input) return '{}'
  try {
    return truncatePreview(JSON.stringify(input))
  } catch {
    return '{}'
  }
}

/**
 * 从工具入参中提取简明的目标资源标签，用于审批卡片与工具进度条展示。
 * @param toolName 工具名
 * @param input 工具入参
 * @returns 目标资源标签；无法推断时返回 undefined
 */
export function deriveTargetLabel(
  toolName: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (!input) return undefined
  if (toolName === 'AskUserQuestion') {
    const questions = extractAskQuestions(input)
    if (questions && questions.length > 0) {
      const first = questions[0]!
      const label = first.header ? `${first.header}：${first.question}` : first.question
      return truncatePreview(label, 120)
    }
  }
  const stringField = (keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  }

  const command = stringField(['command', 'cmd'])
  if (command) return truncatePreview(command, 120)

  const filePath = stringField(['file_path', 'filePath', 'path', 'notebook_path'])
  if (filePath) return truncatePreview(filePath, 160)

  const app = stringField([
    'app',
    'workspaceName',
    'workspace',
    'storyId',
    'tapdStoryId',
    'bugId',
    'taskId',
  ])
  const env = stringField(['env', 'targetBranch'])
  if (app && env) return `${app} → ${env}`
  if (app) return app
  if (env) return `${stripDevtaskMcpPrefix(toolName).shortName} → ${env}`

  const urls = input.urls
  if (Array.isArray(urls) && urls.length > 0) {
    return `${urls.length} 个部署制品`
  }

  return undefined
}

/**
 * 将 SDK `tool_result` 的 `content` 提取为可读预览文本。
 * @param content 字符串或 ContentBlock 数组
 * @returns 预览文本
 */
export function formatToolResultPreview(content: string | ContentBlock[] | undefined): string {
  if (typeof content === 'string') return truncatePreview(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
    else parts.push(`[${block.type}]`)
  }
  return truncatePreview(parts.join('\n'))
}

/**
 * 从 `AskUserQuestion` 工具入参中提取结构化问题列表（避免长问题被 `paramsPreview` 截断）。
 * @param input 工具入参对象
 * @returns 归一化后的问题数组；无有效问题时返回 undefined
 */
export function extractAskQuestions(
  input: Record<string, unknown> | undefined,
): AgentAskQuestion[] | undefined {
  if (!input || !Array.isArray(input.questions)) return undefined
  const parsed: AgentAskQuestion[] = []
  for (let idx = 0; idx < input.questions.length; idx += 1) {
    const item = input.questions[idx]
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const header = typeof record.header === 'string' ? record.header.trim() : ''
    const rawQuestion = typeof record.question === 'string' ? record.question.trim() : ''
    const question = rawQuestion || header || `Q${idx + 1}`
    const rawOptions = Array.isArray(record.options)
      ? record.options
      : Array.isArray(record.answers)
        ? record.answers
        : []
    const options: AgentAskQuestion['options'] = []
    for (const opt of rawOptions) {
      if (typeof opt === 'string') {
        const label = opt.trim()
        if (label) options.push({ label, description: '' })
      } else if (opt && typeof opt === 'object') {
        const optRecord = opt as Record<string, unknown>
        const label = typeof optRecord.label === 'string' ? optRecord.label.trim() : ''
        const description =
          typeof optRecord.description === 'string' ? optRecord.description.trim() : ''
        if (label) options.push({ label, description })
      }
    }
    parsed.push({
      question,
      header,
      options,
      multiSelect: Boolean(record.multiSelect),
    })
  }
  return parsed.length > 0 ? parsed : undefined
}

/**
 * 清洗用户提交的 `AskUserQuestion` 答复映射，剔除空白答案与内部保留键。
 * @param answers 原始答复映射
 * @returns 有效答复映射；无有效答案时返回 undefined
 */
export function normalizeAskAnswers(
  answers: Record<string, string> | undefined,
): AgentAskAnswers | undefined {
  if (!answers) return undefined
  const normalized: AgentAskAnswers = {}
  for (const [rawKey, rawValue] of Object.entries(answers)) {
    const key = rawKey.trim()
    const value = typeof rawValue === 'string' ? rawValue.trim() : ''
    if (!key || key.startsWith('_') || !value) continue
    normalized[key] = value
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}
