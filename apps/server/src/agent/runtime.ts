import type { AgentModelCapability } from '@devtask/shared'
import {
  query,
  unstable_v2_createSession,
  type CanUseTool,
  type McpServerConfig,
  type Message,
  type Options,
  type RawLanguageModel,
  type Session,
  type SessionOptions,
  type ThinkingConfig,
} from '@tencent-ai/agent-sdk'

/** 活跃 SDK 查询句柄（对 `@tencent-ai/agent-sdk` `Query` 的最小抽象，便于测试注入替身） */
export interface AgentSdkQueryHandle extends AsyncIterable<Message> {
  /** 主动中断当前执行中的模型推理或工具调用 */
  interrupt(): Promise<void>
  /** 会话运行中热切换模型 */
  setModel(model?: string): Promise<void>
}

/** 启动一次小熊 Agent SDK 查询的统一入参 */
export interface AgentSdkQueryRequest {
  /** 发给模型的完整提示词（已含实时需求上下文卡或降级摘要） */
  prompt: string
  /** 工作目录，固定为 `app_settings.workspacesRoot` */
  cwd: string
  /** 生效的 `CODEBUDDY_API_KEY` */
  apiKey: string
  /** 生效的 `CODEBUDDY_INTERNET_ENVIRONMENT`（默认 `'internal'`，空串代表海外版） */
  internetEnv: string
  /** 当前会话模型 */
  model?: string
  /** 单轮最大交互轮数 */
  maxTurns: number
  /** 续聊使用的历史 SDK 会话 ID */
  resumeSessionId?: string
  /** 附加系统提示词 */
  systemPrompt?: string | { append: string }
  /** 挂载到本次查询的 MCP 服务器（供 Ticket 05 注入进程内 `devtask` MCP Server） */
  mcpServers?: Record<string, McpServerConfig>
  /** 统一工具权限判定与人工审批桥 */
  canUseTool: CanUseTool
  /** 深度思考配置（透传到 SDK `Options.thinking`；缺省时不显式传，沿用 SDK 行为） */
  thinking?: ThinkingConfig
  /** 用于取消/清理本次查询的 AbortController */
  abortController: AbortController
}

/** 查询可用模型容量列表的统一入参 */
export interface AgentSdkListModelsRequest {
  cwd: string
  apiKey: string
  internetEnv: string
}

/**
 * 小熊 Agent 唯一的外部运行时边界接缝（遵循 ADR-0009）。
 *
 * 生产实现封装 `@tencent-ai/agent-sdk` 的 `query()`；
 * 测试通过 `buildServer({ agentRuntime })` 注入内存替身，确定性驱动 SSE、审批、中断与降级。
 */
export interface AgentSdkRuntime {
  startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle
  /** 可选：读取底层 CLI 支持的模型完整能力列表（含 maxInputTokens 与 credits） */
  listAvailableModels?(request: AgentSdkListModelsRequest): Promise<AgentModelCapability[]>
}

/** `@tencent-ai/agent-sdk` `query` 函数签名（供单测验证 Options 组装而不拉起真实子进程） */
export type AgentSdkQueryFn = (params: {
  prompt?: string
  options?: Options
}) => AgentSdkQueryHandle

/** `@tencent-ai/agent-sdk` `unstable_v2_createSession` 函数签名（供单测注入） */
export type AgentSdkCreateSessionFn = (
  options: SessionOptions,
) => Pick<Session, 'getAvailableModelsRaw' | 'close'>

function mapRawLanguageModel(raw: RawLanguageModel): AgentModelCapability | undefined {
  const id = raw.id?.trim()
  if (!id) return undefined
  const maxInputTokens =
    typeof raw.maxInputTokens === 'number' &&
    Number.isFinite(raw.maxInputTokens) &&
    raw.maxInputTokens > 0
      ? Math.trunc(raw.maxInputTokens)
      : typeof raw.contextWindow?.defaultLength === 'number' &&
          Number.isFinite(raw.contextWindow.defaultLength) &&
          raw.contextWindow.defaultLength > 0
        ? Math.trunc(raw.contextWindow.defaultLength)
        : undefined
  const maxOutputTokens =
    typeof raw.maxOutputTokens === 'number' &&
    Number.isFinite(raw.maxOutputTokens) &&
    raw.maxOutputTokens > 0
      ? Math.trunc(raw.maxOutputTokens)
      : undefined
  return {
    id,
    ...(raw.name?.trim() ? { name: raw.name.trim() } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(raw.credits?.trim() ? { credits: raw.credits.trim() } : {}),
  }
}

/**
 * 构造默认的 `@tencent-ai/agent-sdk` 运行时适配器。
 *
 * 关键不变量（ADR-0009）：
 * - 固定传入 `settingSources: []`，隔离本机用户配置与外部 MCP；
 * - 固定传入 `cwd = workspacesRoot`；
 * - 显式通过 `env` 注入 `CODEBUDDY_API_KEY` 与 `CODEBUDDY_INTERNET_ENVIRONMENT`；
 * - 不限制 `tools`，保留原生文件与 Shell 工具，并由 `canUseTool` 统一门控。
 *
 * @param queryFn 底层 SDK `query` 函数，默认 `@tencent-ai/agent-sdk` 的 `query`
 * @param createSessionFn 底层 SDK `unstable_v2_createSession` 函数，默认 `@tencent-ai/agent-sdk`
 * @returns `AgentSdkRuntime` 实例
 */
export function createDefaultAgentSdkRuntime(
  queryFn: AgentSdkQueryFn = query,
  createSessionFn: AgentSdkCreateSessionFn = unstable_v2_createSession,
): AgentSdkRuntime {
  return {
    startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
      const env: Record<string, string | undefined> = {
        CODEBUDDY_API_KEY: request.apiKey,
        CODEBUDDY_INTERNET_ENVIRONMENT: request.internetEnv,
      }
      const options: Options = {
        cwd: request.cwd,
        env,
        settingSources: [],
        maxTurns: request.maxTurns,
        ...(request.model ? { model: request.model } : {}),
        ...(request.resumeSessionId ? { resume: request.resumeSessionId } : {}),
        ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
        ...(request.mcpServers && Object.keys(request.mcpServers).length > 0
          ? { mcpServers: request.mcpServers }
          : {}),
        canUseTool: request.canUseTool,
        ...(request.thinking ? { thinking: request.thinking } : {}),
        abortController: request.abortController,
        includePartialMessages: true,
        permissionMode: 'default',
      }
      return queryFn({ prompt: request.prompt, options })
    },
    async listAvailableModels(request: AgentSdkListModelsRequest): Promise<AgentModelCapability[]> {
      const session = createSessionFn({
        cwd: request.cwd,
        env: {
          CODEBUDDY_API_KEY: request.apiKey,
          CODEBUDDY_INTERNET_ENVIRONMENT: request.internetEnv,
        },
        settingSources: [],
        persistSession: false,
        requestTimeoutMs: 8_000,
      })
      try {
        const rawModels = await session.getAvailableModelsRaw()
        return rawModels
          .map(mapRawLanguageModel)
          .filter((item): item is AgentModelCapability => Boolean(item))
      } finally {
        session.close()
      }
    },
  }
}
