import { createSdkMcpServer, type SdkMcpServerResult } from '@tencent-ai/agent-sdk'
import type { DevtaskMcpDeps } from './devtask-mcp-helpers.js'
import { buildCoreDevtaskTools } from './devtask-mcp-tools-core.js'
import { buildOpsDevtaskTools } from './devtask-mcp-tools-ops.js'
export { DEVTASK_MCP_TOOL_NAMES, DEVTASK_MCP_TOOL_RISKS } from './tool-policy.js'

export type { DevtaskMcpDeps } from './devtask-mcp-helpers.js'

/** 进程内 `devtask` MCP 服务器的标准挂载名 */
export const DEVTASK_MCP_SERVER_NAME = 'devtask'

/** 进程内 `devtask` MCP 服务器版本号 */
export const DEVTASK_MCP_SERVER_VERSION = '1.0.0'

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
