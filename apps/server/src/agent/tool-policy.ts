import type { ContentBlock } from '@tencent-ai/agent-sdk'
import type { AgentToolRiskLevel, AgentToolSource } from '@devtask/shared'

/** 进程内 `devtask` MCP 服务器在 SDK 工具名中的标准前缀 */
export const DEVTASK_MCP_PREFIX = 'mcp__devtask__'

/** 自动放行的原生只读工具白名单 */
const NATIVE_READ_AUTO_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS'])

/** 自动放行的 `devtask` 业务只读工具名集合（不含 `mcp__devtask__` 前缀） */
const DEVTASK_READ_AUTO_TOOLS = new Set([
  'list_story_context_cards',
  'get_story_context_cards',
  'get_story_context_card',
  'list_tapd_stories',
  'get_tapd_board',
  'get_tapd_story',
  'tapd_list_stories',
  'tapd_get_board',
  'list_workspaces',
  'get_workspace',
  'list_workspace_candidates',
  'list_repository_candidates',
  'get_workspace_init_job',
  'workspace_list',
  'workspace_list_candidates',
  'list_instances',
  'list_story_services',
  'get_instance_status',
  'get_story_service',
  'list_service_events',
  'instance_list',
  'instance_events',
  'list_crons',
  'list_cron_executions',
  'get_cron_executions',
  'cron_list',
  'cron_executions',
  'list_gitlab_projects',
  'find_gitlab_projects',
  'list_gitlab_merge_requests',
  'get_gitlab_merge_request',
  'get_gitlab_merge_request_diff',
  'gitlab_find_projects',
  'gitlab_list_mrs',
  'gitlab_get_mr',
  'gitlab_get_mr_diff',
  'list_devops_groups',
  'get_devops_groups',
  'list_devops_applications',
  'get_devops_applications',
  'list_devops_branches',
  'get_devops_branches',
  'list_devops_builds',
  'get_devops_builds',
  'devops_list_groups',
  'devops_list_apps',
  'devops_list_branches',
  'devops_list_builds',
])

/** 自动放行的 `devtask` 低风险本地工具名集合（不含 `mcp__devtask__` 前缀） */
const DEVTASK_LOCAL_LOW_TOOLS = new Set([
  'start_instance',
  'start_story_service',
  'instance_start',
  'preview_workspace_init',
  'preview_workspace_initialization',
  'workspace_preview_init',
  'refresh_workspaces',
  'refresh_channels',
  'refresh_data',
  'workspace_refresh',
  'channels_refresh',
])

/** 已知需确认的 `devtask` 写/外部副作用工具名集合（便于识别未带前缀的调用来源） */
const DEVTASK_CONFIRM_TOOLS = new Set([
  'init_workspace',
  'initialize_workspace',
  'remove_workspace_project',
  'delete_workspace',
  'bind_workspace',
  'unbind_workspace',
  'create_story',
  'stop_instance',
  'stop_story_service',
  'remove_instance',
  'remove_story_service',
  'create_cron',
  'update_cron',
  'delete_cron',
  'renew_cron',
  'dispatch_cron',
  'create_workspace_merge_requests',
  'gitlab_create_workspace_mrs',
  'trigger_devops_build',
  'devops_trigger_build',
  'deploy_devops_multiple',
  'devops_deploy_multiple',
])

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
 * 默认采取 fail-closed 策略：任何未命中只读/低风险白名单的工具均要求人工确认。
 * Ticket 05 可通过 `customRisks` 传入精确的工具风险映射覆盖或扩展默认清单。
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

  const customRisk = customRisks?.[toolName] ?? customRisks?.[shortName]
  if (customRisk) {
    const source: AgentToolSource =
      hasDevtaskPrefix || (customRisk !== 'native_confirm' && !NATIVE_READ_AUTO_TOOLS.has(toolName))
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

  if (DEVTASK_READ_AUTO_TOOLS.has(shortName)) {
    return { source: 'devtask_mcp', risk: 'read_auto', requiresApproval: false }
  }

  if (DEVTASK_LOCAL_LOW_TOOLS.has(shortName)) {
    return { source: 'devtask_mcp', risk: 'local_low', requiresApproval: false }
  }

  if (hasDevtaskPrefix || DEVTASK_CONFIRM_TOOLS.has(shortName)) {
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

  const app = stringField(['app', 'workspaceName', 'workspace', 'storyId', 'tapdStoryId', 'taskId'])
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
