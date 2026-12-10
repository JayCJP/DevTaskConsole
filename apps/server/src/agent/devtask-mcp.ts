import { createSdkMcpServer, type SdkMcpServerResult } from '@tencent-ai/agent-sdk'
import type { AgentToolRiskLevel } from '@devtask/shared'
import type { DevtaskMcpDeps } from './devtask-mcp-helpers.js'
import { buildCoreDevtaskTools } from './devtask-mcp-tools-core.js'
import { buildOpsDevtaskTools } from './devtask-mcp-tools-ops.js'

export type { DevtaskMcpDeps } from './devtask-mcp-helpers.js'

/** 进程内 `devtask` MCP 服务器的标准挂载名 */
export const DEVTASK_MCP_SERVER_NAME = 'devtask'

/** 进程内 `devtask` MCP 服务器版本号 */
export const DEVTASK_MCP_SERVER_VERSION = '1.0.0'

/**
 * 进程内 `devtask` MCP 工具的权威风险分级映射（短名 → 风险等级）。
 *
 * 与 `classifyAgentTool` 协作：
 * - `read_auto` / `local_low` 自动放行；
 * - `confirm_required` 经 `canUseTool` 挂起人工确认卡片后方可执行。
 */
export const DEVTASK_MCP_TOOL_RISKS: Readonly<Record<string, AgentToolRiskLevel>> = Object.freeze({
  // 需求上下文卡 & 数据刷新
  list_story_context_cards: 'read_auto',
  get_story_context_card: 'read_auto',
  refresh_workspaces: 'local_low',
  refresh_channels: 'local_low',

  // TAPD 需求查询
  get_tapd_board: 'read_auto',
  list_tapd_stories: 'read_auto',
  get_tapd_story: 'read_auto',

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
 * 在服务端进程内构造 `devtask` SDK MCP 服务器实例。
 *
 * 每次查询调用可独立创建轻量实例，避免并发会话共用同一个 `McpServer` 发生 transport 绑定冲突；
 * 全部工具直接复用现有后端服务、存储与安全闸门，不拉起外部子进程。
 *
 * @param deps 控制台现有后端服务与适配器依赖
 * @returns 可直接传入 `@tencent-ai/agent-sdk` `mcpServers.devtask` 的 `SdkMcpServerResult`
 */
export function createDevtaskMcpServer(deps: DevtaskMcpDeps): SdkMcpServerResult {
  const tools = [...buildCoreDevtaskTools(deps), ...buildOpsDevtaskTools(deps)]
  return createSdkMcpServer({
    name: DEVTASK_MCP_SERVER_NAME,
    version: DEVTASK_MCP_SERVER_VERSION,
    tools,
  })
}
