import { randomUUID } from 'node:crypto'
import type {
  CanUseTool,
  CanUseToolOptions,
  McpServerConfig,
  Message,
  PermissionResult,
  ToolResultContentBlock,
  ToolUseContentBlock,
} from '@tencent-ai/agent-sdk'
import type {
  AgentApprovalDecision,
  AgentApprovalDecisionResponse,
  AgentApprovalRecord,
  AgentAskAnswers,
  AgentCitedCard,
  AgentMessage,
  AgentSession,
  AgentSessionAbortResponse,
  AgentSessionUsage,
  AgentSseEvent,
  AgentToolCall,
  AgentToolRiskLevel,
  StoryContextCard,
} from '@devtask/shared'
import type { AppSettingsStore } from '../settings/app-settings-store.js'
import { resolveAgentConfig } from '../settings/agent-config.js'
import {
  AgentSessionNotFoundError,
  type AgentSessionStore,
} from '../storage/agent-sessions-store.js'
import { buildOpenUiSystemPrompt } from './openui-spec.js'
import type { AgentSdkQueryHandle, AgentSdkRuntime } from './runtime.js'
import {
  classifyAgentTool,
  deriveTargetLabel,
  buildOpenUiLangForToolResult,
  extractAskQuestions,
  formatParamsPreview,
  formatToolResultPreview,
  isDisplayTool,
  normalizeAskAnswers,
  truncatePreview,
} from './tool-policy.js'
import { TurnUsageTracker } from './usage-tracker.js'

/** 默认人工审批超时时间：5 分钟（超时自动拒绝） */
export const DEFAULT_AGENT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

/** 当上下文占用达到或超过窗口上限的 60% 时自动触发上下文压缩 */
export const AUTO_COMPACT_CONTEXT_RATIO = 0.6

/** 判断当前用量快照是否达到 60% 自动压缩阈值 */
function shouldAutoCompactContext(
  usage: AgentSessionUsage | undefined,
  modelId: string | undefined,
  lookupContextWindow?: (modelId?: string) => number | undefined,
): boolean {
  if (!usage || usage.contextUsed <= 0 || usage.compactedPending) return false
  const effectiveWindow = usage.contextWindow ?? lookupContextWindow?.(usage.lastModelId ?? modelId)
  if (!effectiveWindow || effectiveWindow <= 0) return false
  return usage.contextUsed / effectiveWindow >= AUTO_COMPACT_CONTEXT_RATIO
}

/** 构造压缩完成提示文案 */
function formatCompactSummaryText(
  prefix: string,
  preTokens: number | undefined,
  usage: AgentSessionUsage | undefined,
): string {
  const afterTokens = usage?.contextUsed
  const pendingRefresh = Boolean(usage?.compactedPending)
  if (
    !pendingRefresh &&
    typeof preTokens === 'number' &&
    preTokens > 0 &&
    typeof afterTokens === 'number' &&
    afterTokens > 0
  ) {
    return `${prefix}（${preTokens.toLocaleString()} → ${afterTokens.toLocaleString()} tokens）。`
  }
  if (typeof preTokens === 'number' && preTokens > 0 && pendingRefresh) {
    return `${prefix}（压缩前 ${preTokens.toLocaleString()} tokens，最新占用将在下一轮对话更新）。`
  }
  if (!pendingRefresh && typeof afterTokens === 'number' && afterTokens > 0) {
    return `${prefix}（当前上下文 ${afterTokens.toLocaleString()} tokens）。`
  }
  return `${prefix}。`
}

/** 清除用量快照中遗留的 `compacting` 标记 */
function clearCompactingFlag(usage: AgentSessionUsage | undefined): AgentSessionUsage | undefined {
  if (!usage || !usage.compacting) return usage
  const rest = { ...usage }
  delete rest.compacting
  return rest
}

/** `resume` 失效降级时最多注入 SQLite 中的最近消息条数 */
const RESUME_FALLBACK_MAX_MESSAGES = 10

/** 内存中保留已处理审批 ID 的上限，用于区分 409（已处理）与 404（不存在） */
const MAX_RESOLVED_APPROVAL_HISTORY = 2_000

/**
 * 小熊 Agent 内置系统提示词（通过 `systemPrompt.append` 注入）。
 * 明确告知模型已内置 `devtask` MCP 工具集（尤其是 TAPD 需求/缺陷直查能力），
 * 避免模型在隔离本机用户 MCP（`settingSources: []`）后误以为缺少 TAPD 工具。
 */
const BEAR_AGENT_SYSTEM_PROMPT = [
  '你是 DevTask Console 内置的「小熊 Agent」，负责围绕需求上下文卡协助研发管理 TAPD 需求/缺陷、本地工作区、实例、定时巡检、GitLab 与 DevOps。',
  '1. 内置 TAPD 与平台能力：你已挂载进程内 `devtask` MCP（`mcp__devtask__*`），所有 TAPD 查询请直接调用内置工具，切勿声称未配置 TAPD MCP 或自行拼接 curl：',
  '   - 看板与列表：`get_tapd_board`、`list_tapd_stories`；',
  '   - 单条需求完整详情与正文描述：`get_tapd_story`（支持直接传 TAPD ID、详情链接、卡片 cardId、工作区名或本地 storyId，默认实时拉取）；',
  '   - 针对某个需求查关联缺陷：`list_tapd_story_bugs`（默认实时查询全部状态并汇总 statusCounts/openCount；若父需求直接缺陷为 0 且存在子需求，可传 `includeChildren: true` 一并排查）；',
  '   - 单条缺陷完整详情与复现步骤：`get_tapd_bug`（支持传缺陷 ID 或缺陷链接）。',
  '2. 上下文事实优先：当消息附带 `<story_context_cards>` 时，优先使用卡片中的 `tapdStoryId`、工作区绝对路径、分支与实例状态，避免重复询问用户。',
  '3. 术语与安全：统一使用「需求上下文卡」「工作区」「实例」「定时巡检」「快照」等术语；发起需人工审批的写操作或 Shell 命令前，简明说明目标与影响范围。',
  '4. 结构化输出：展示 / 交互类结果用 OpenUI Lang 输出（受下方组件白名单约束），纯叙述性说明保留普通文本。',
].join('\n')

/**
 * 注入 SDK 的完整 system prompt：内置人格说明 + OpenUI 白名单组件说明。
 *
 * OpenUI 片段由构建期生成的 spec.json 经 lang-core 生成，确保模型只能输出白名单组件。
 * 在模块加载时计算一次，避免每轮对话重复读盘。
 */
const BEAR_AGENT_SYSTEM_PROMPT_WITH_OPENUI = [
  BEAR_AGENT_SYSTEM_PROMPT,
  buildOpenUiSystemPrompt(),
].join('\n\n')

/** 未配置 API Key 时抛出的领域错误 */
export class AgentApiKeyMissingError extends Error {
  constructor() {
    super('尚未配置小熊 Agent API Key，请前往「连接与配置」页面配置 CODEBUDDY_API_KEY。')
    this.name = 'AgentApiKeyMissingError'
  }
}

/** 同一会话已有运行中或待审批轮次时抛出的并发冲突错误 */
export class AgentSessionBusyError extends Error {
  constructor(sessionId: string) {
    super(`会话 ${sessionId} 正在生成或等待审批，请等待完成或先停止生成。`)
    this.name = 'AgentSessionBusyError'
  }
}

/** 审批 ID 不存在时抛出的领域错误 */
export class AgentApprovalNotFoundError extends Error {
  constructor(approvalId: string) {
    super(`审批请求不存在：${approvalId}`)
    this.name = 'AgentApprovalNotFoundError'
  }
}

/** 审批已处理、已超时或已取消时抛出的冲突错误 */
export class AgentApprovalConflictError extends Error {
  constructor(approvalId: string) {
    super(`审批请求已处理或已失效：${approvalId}`)
    this.name = 'AgentApprovalConflictError'
  }
}

/** AskUserQuestion 审批放行缺少有效答复时抛出的参数校验错误 */
export class AgentApprovalInvalidAnswersError extends Error {
  constructor(approvalId: string) {
    super(`请先填写或选择至少一项答复再提交（审批 ID：${approvalId}）。`)
    this.name = 'AgentApprovalInvalidAnswersError'
  }
}

/** 会话尚无底层上下文时执行 `/compact` 抛出的业务校验错误 */
export class AgentCompactEmptyError extends Error {
  constructor() {
    super('当前会话尚无已建立的对话上下文，无需压缩。')
    this.name = 'AgentCompactEmptyError'
  }
}

/** SSE 推送回调 */
export type AgentSseEmitter = (event: AgentSseEvent) => void

/** 编排器构造依赖 */
export interface AgentOrchestratorDeps {
  /** 会话与消息 SQLite 存储 */
  sessions: AgentSessionStore
  /** 全局配置表存储 */
  appSettings: AppSettingsStore
  /** 工作区根目录（作为 SDK `cwd`） */
  workspacesRoot: string
  /** 按 cardIds 实时拉取去重后的最新需求上下文卡快照（每次发消息按需实时组装） */
  loadStoryContextCardsByIds: (cardIds: readonly string[]) => Promise<StoryContextCard[]>
  /** 外部 SDK 运行时接缝 */
  runtime: AgentSdkRuntime
  /** 注入给 SDK 的 MCP 服务器集合，或按轮次创建新实例的工厂（避免并发会话共用同一 McpServer 连接冲突） */
  mcpServers?: Record<string, McpServerConfig> | (() => Record<string, McpServerConfig>)
  /** 可选工具风险覆盖表（供 Ticket 05 声明自定义 MCP 工具的风险等级） */
  toolRisks?: Readonly<Record<string, AgentToolRiskLevel>>
  /** 可选：按模型 ID 同步查询上下文窗口上限（用于首轮前与未携带分母时的兜底） */
  lookupContextWindow?: (modelId?: string) => number | undefined
  /** 人工审批超时时间（毫秒），默认 5 分钟；测试可注入更短值 */
  approvalTimeoutMs?: number
  /** 环境变量源，默认 `process.env` */
  env?: NodeJS.ProcessEnv
}

/** 发送消息的已校验输入 */
export interface SendAgentMessageInput {
  content: string
  cardIds: string[]
}

/** 已通过前置校验并持有会话串行锁的待执行轮次 */
export interface PreparedAgentTurn {
  readonly sessionId: string
  readonly mode: 'chat' | 'compact'
  readonly compactInstructions?: string
  readonly userMessage: AgentMessage
  readonly assistantMessage: AgentMessage
  readonly citedCards: StoryContextCard[]
  readonly model: string
  readonly apiKey: string
  readonly internetEnv: string
  readonly maxTurns: number
  readonly resumeSessionId?: string
  readonly priorUsage?: AgentSessionUsage
  readonly priorMessages: AgentMessage[]
  readonly activeTurn: ActiveTurnState
}

/** 单会话运行期内存状态 */
interface ActiveTurnState {
  sessionId: string
  assistantMessageId: string
  abortController: AbortController
  handle?: AgentSdkQueryHandle
  aborted: boolean
  abortReason?: string
  toolCalls: Map<string, AgentToolCall>
  toolStartEmitted: Set<string>
  latestUsage?: AgentSessionUsage
  emit?: AgentSseEmitter
  donePromise: Promise<void>
  resolveDone: () => void
}

/** 挂起中的人工审批条目 */
interface PendingApprovalEntry {
  approvalId: string
  sessionId: string
  messageId: string
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
  toolUseID: string
  record: AgentApprovalRecord
  timer: ReturnType<typeof setTimeout>
  resolvePermission: (result: PermissionResult) => void
  cleanupSignalListener?: () => void
  settled: boolean
}

/** `executeQueryAttempt` 返回的结果摘要 */
interface QueryAttemptOutcome {
  sdkSessionId?: string
  usage?: AgentSessionUsage
  compactPreTokens?: number
  errorCode?: string
  errorMessage?: string
  hasProducedOutput: boolean
  assistantText: string
}

/**
 * 把单张需求上下文卡格式化为供模型直接阅读的 5 维事实文本块（显式包含工作区绝对路径）。
 * @param card 需求上下文卡实时快照
 * @returns 结构化上下文文本
 */
function formatContextCardBlock(card: StoryContextCard): string {
  const lines: string[] = [
    `### 需求上下文卡 [${card.cardId}] (kind=${card.kind}, snapshotAt=${card.snapshotAt})`,
  ]
  if (card.tapd) {
    const t = card.tapd
    lines.push(
      `- TAPD: #${t.tapdStoryId} ${t.title} | 状态=${t.status || '未知'} | 迭代=${t.iterationName || '无'} | 处理人=${t.owner || '无'} | 优先级=${t.priority || '无'} | 缺陷(新增=${t.bugNew}, 重开=${t.bugReopened}) | 层级=${t.hierarchy}${t.parentTapdStoryId ? ` (父需求=${t.parentTapdStoryId})` : ''}`,
    )
    if (t.childrenSummary && t.childrenSummary.length > 0) {
      const childrenText = t.childrenSummary
        .map((child) => `${child.tapdStoryId}:${child.title}(${child.status || '未知'})`)
        .join('; ')
      lines.push(`  - 子需求摘要: ${childrenText}`)
    }
  }
  if (card.workspace) {
    const ws = card.workspace
    const reposText =
      ws.repos.length > 0
        ? ws.repos
            .map((repo) => `${repo.name}@${repo.branch || 'HEAD'}${repo.dirty ? '(dirty)' : ''}`)
            .join(', ')
        : '无仓库'
    lines.push(`- 工作区: ${ws.name} | 绝对路径=${ws.localPath} | 仓库=[${reposText}]`)
    if (ws.missingProjects.length > 0) {
      lines.push(`  - 缺失项目: ${ws.missingProjects.join(', ')}`)
    }
  }
  if (card.story) {
    const s = card.story
    lines.push(
      `- 本地需求: storyId=${s.storyId} | mode=${s.mode} | phase=${s.phase} | harnessActive=${s.harnessActive}`,
    )
  }
  if (card.instance) {
    const inst = card.instance
    lines.push(`- 实例: status=${inst.status}${inst.port ? ` | port=${inst.port}` : ''}`)
  }
  if (card.crons.length > 0) {
    const cronText = card.crons
      .map(
        (cron) =>
          `${cron.taskId}:${cron.name}(${cron.schedule}, enabled=${cron.enabled}, mode=${cron.mode})`,
      )
      .join('; ')
    lines.push(`- 定时巡检(${card.crons.length}): ${cronText}`)
  } else {
    lines.push('- 定时巡检: 无')
  }
  return lines.join('\n')
}

/**
 * 组装发送给 SDK 的完整提示词：可选历史摘要（仅 `resume` 失效降级时注入）+ 实时需求上下文卡 + 用户消息。
 * @param userContent 用户原始消息
 * @param citedCards 实时拉取的需求上下文卡
 * @param fallbackHistoryMessages `resume` 失效降级时从 SQLite 读取的近期历史消息
 * @returns 完整提示词
 */
function buildAgentPrompt(
  userContent: string,
  citedCards: readonly StoryContextCard[],
  fallbackHistoryMessages?: readonly AgentMessage[],
): string {
  const sections: string[] = []

  if (fallbackHistoryMessages && fallbackHistoryMessages.length > 0) {
    const recent = fallbackHistoryMessages.slice(-RESUME_FALLBACK_MAX_MESSAGES)
    const historyLines = recent.map((msg) => {
      const roleLabel = msg.role === 'user' ? '用户' : '小熊 Agent'
      const cardNote =
        msg.citedCards.length > 0
          ? ` [引用卡片: ${msg.citedCards.map((item) => item.cardId).join(', ')}]`
          : ''
      const toolNote =
        msg.toolCalls.length > 0
          ? ` [工具: ${msg.toolCalls.map((tc) => `${tc.toolName}:${tc.status}`).join(', ')}]`
          : ''
      return `- ${roleLabel}${cardNote}${toolNote}: ${truncatePreview(msg.content || '(空)', 300)}`
    })
    sections.push(
      `<recovered_conversation_summary>\n以下是该会话在数据库中的近期对话摘要（因底层 SDK 会话无法 resume，已自动开启新会话续接上下文）：\n${historyLines.join('\n')}\n</recovered_conversation_summary>`,
    )
  }

  if (citedCards.length > 0) {
    const cardBlocks = citedCards.map(formatContextCardBlock).join('\n\n')
    sections.push(
      `<story_context_cards>\n以下是本次消息附着的实时需求上下文卡 5 维快照（包含工作区绝对路径，请优先以本快照事实为准）：\n${cardBlocks}\n</story_context_cards>`,
    )
  }

  sections.push(userContent)
  return sections.join('\n\n')
}

/**
 * 判断异常是否表示主动中断。
 * @param error 捕获的异常
 * @returns 若为中断异常返回 true
 */
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  return name === 'AbortError'
}

/**
 * 小熊 Agent 会话执行编排器。
 *
 * 职责：
 * - 单会话串行防重入（跨会话互不阻塞）；
 * - 实时拉取引用卡片快照并落盘用户/助手消息；
 * - 桥接 SDK 消息流与 HTTP SSE 事件；
 * - 统一 `canUseTool` 分级权限与异步人工审批（含超时自动拒绝与中断取消）；
 * - 支持主动中断、删除运行中会话先中断再删除、热切换模型与 `resume` 失效自动降级。
 */
export class AgentOrchestrator {
  private readonly deps: AgentOrchestratorDeps
  private readonly approvalTimeoutMs: number
  private readonly activeTurns = new Map<string, ActiveTurnState>()
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private readonly resolvedApprovals = new Set<string>()

  constructor(deps: AgentOrchestratorDeps) {
    this.deps = deps
    this.approvalTimeoutMs = deps.approvalTimeoutMs ?? DEFAULT_AGENT_APPROVAL_TIMEOUT_MS
  }

  /**
   * 校验配置、获取单会话串行锁、实时拉取卡片快照并落盘本轮用户消息与占位助手消息。
   * 必须在 `reply.hijack()` 之前调用，以便校验失败直接返回标准 JSON HTTP 状态码。
   *
   * @param sessionId 目标会话 ID
   * @param input 消息正文与引用卡片 ID 列表
   * @returns 待流式执行的轮次上下文
   */
  async prepareTurn(sessionId: string, input: SendAgentMessageInput): Promise<PreparedAgentTurn> {
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }

    const detail = await this.deps.sessions.getSessionDetail(sessionId)
    if (!detail) {
      throw new AgentSessionNotFoundError(sessionId)
    }

    const config = await resolveAgentConfig(this.deps.appSettings, this.deps.env)
    if (!config.hasApiKey || !config.apiKey) {
      throw new AgentApiKeyMissingError()
    }

    // 同步抢占单会话串行锁，防止并发请求在异步拉取卡片期间穿透
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }

    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const activeTurn: ActiveTurnState = {
      sessionId,
      assistantMessageId: '',
      abortController: new AbortController(),
      aborted: false,
      toolCalls: new Map(),
      toolStartEmitted: new Set(),
      donePromise,
      resolveDone,
    }
    this.activeTurns.set(sessionId, activeTurn)

    try {
      const citedCards =
        input.cardIds.length > 0 ? await this.deps.loadStoryContextCardsByIds(input.cardIds) : []

      const userMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'user',
        content: input.content,
        citedCards: citedCards as AgentCitedCard[],
        status: 'done',
      })

      const mergedPinnedCardIds = [
        ...new Set([...detail.pinnedCardIds, ...citedCards.map((card) => card.cardId)]),
      ]
      await this.deps.sessions.updateSession(sessionId, {
        status: 'streaming',
        ...(mergedPinnedCardIds.length !== detail.pinnedCardIds.length
          ? { pinnedCardIds: mergedPinnedCardIds }
          : {}),
      })

      const assistantMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'assistant',
        content: '',
        status: 'streaming',
      })
      activeTurn.assistantMessageId = assistantMessage.id

      return {
        sessionId,
        mode: 'chat',
        userMessage,
        assistantMessage,
        citedCards,
        model: detail.model || config.model || '',
        apiKey: config.apiKey,
        internetEnv: config.internetEnv,
        maxTurns: config.maxTurns,
        ...(detail.sdkSessionId ? { resumeSessionId: detail.sdkSessionId } : {}),
        ...(detail.usage ? { priorUsage: detail.usage } : {}),
        priorMessages: detail.messages,
        activeTurn,
      }
    } catch (error) {
      this.activeTurns.delete(sessionId)
      activeTurn.resolveDone()
      throw error
    }
  }

  /**
   * 校验配置与上下文状态、获取单会话串行锁，并准备手动 `/compact` 压缩轮次。
   * 必须在 `reply.hijack()` 之前调用，以便校验失败直接返回标准 JSON HTTP 状态码。
   *
   * @param sessionId 目标会话 ID
   * @param instructions 可选的压缩聚焦要求
   * @returns 待流式执行的压缩轮次上下文
   */
  async prepareCompactTurn(sessionId: string, instructions?: string): Promise<PreparedAgentTurn> {
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }

    const detail = await this.deps.sessions.getSessionDetail(sessionId)
    if (!detail) {
      throw new AgentSessionNotFoundError(sessionId)
    }
    if (detail.status === 'streaming' || detail.status === 'awaiting_approval') {
      throw new AgentSessionBusyError(sessionId)
    }

    const config = await resolveAgentConfig(this.deps.appSettings, this.deps.env)
    if (!config.hasApiKey || !config.apiKey) {
      throw new AgentApiKeyMissingError()
    }
    if (!detail.sdkSessionId) {
      throw new AgentCompactEmptyError()
    }
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }

    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const activeTurn: ActiveTurnState = {
      sessionId,
      assistantMessageId: '',
      abortController: new AbortController(),
      aborted: false,
      toolCalls: new Map(),
      toolStartEmitted: new Set(),
      donePromise,
      resolveDone,
    }
    this.activeTurns.set(sessionId, activeTurn)

    const trimmedInstructions = instructions?.trim()
    const commandText = trimmedInstructions ? `/compact ${trimmedInstructions}` : '/compact'

    try {
      const userMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'user',
        content: commandText,
        citedCards: [],
        status: 'done',
      })
      await this.deps.sessions.updateSession(sessionId, { status: 'streaming' })
      const assistantMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'assistant',
        content: '',
        status: 'streaming',
      })
      activeTurn.assistantMessageId = assistantMessage.id

      return {
        sessionId,
        mode: 'compact',
        ...(trimmedInstructions ? { compactInstructions: trimmedInstructions } : {}),
        userMessage,
        assistantMessage,
        citedCards: [],
        model: detail.model || config.model || '',
        apiKey: config.apiKey,
        internetEnv: config.internetEnv,
        maxTurns: config.maxTurns,
        resumeSessionId: detail.sdkSessionId,
        ...(detail.usage ? { priorUsage: detail.usage } : {}),
        priorMessages: detail.messages,
        activeTurn,
      }
    } catch (error) {
      this.activeTurns.delete(sessionId)
      activeTurn.resolveDone()
      throw error
    }
  }

  /**
   * 清空指定会话的历史消息并重置底层 SDK 上下文绑定（`/clear`）。
   * 若会话正在执行或等待审批，抛出 `AgentSessionBusyError`。
   *
   * @param sessionId 目标会话 ID
   * @returns 重置后的会话摘要
   */
  async clearSession(sessionId: string): Promise<AgentSession> {
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }
    const existing = await this.deps.sessions.getSession(sessionId)
    if (!existing) {
      throw new AgentSessionNotFoundError(sessionId)
    }
    if (existing.status === 'streaming' || existing.status === 'awaiting_approval') {
      throw new AgentSessionBusyError(sessionId)
    }
    const cleared = await this.deps.sessions.clearSessionContext(sessionId)
    if (!cleared) {
      throw new AgentSessionNotFoundError(sessionId)
    }
    return cleared
  }

  /**
   * 运行已准备好的小熊 Agent 对话轮次，持续推送 SSE 事件并同步持久化 SQLite 状态。
   * 仅应在 `reply.hijack()` 并写出 SSE 响应头后调用。
   *
   * @param prepared `prepareTurn` 返回的轮次上下文
   * @param emit SSE 事件推送函数
   */
  async runTurn(prepared: PreparedAgentTurn, emit: AgentSseEmitter): Promise<void> {
    const { activeTurn, sessionId, assistantMessage } = prepared
    activeTurn.emit = emit
    // 所有推送统一经由 activeTurn.emit 转发，客户端 SSE 断开调用 detachStream 后即可无副作用静默丢弃
    const safeEmit: AgentSseEmitter = (event) => {
      activeTurn.emit?.(event)
    }

    let assistantText = ''
    let finalSession: AgentSession | undefined
    let finalAssistantMessage: AgentMessage | undefined

    try {
      const isCompact = prepared.mode === 'compact'
      let effectivePrepared = prepared
      let effectiveResumeSessionId = prepared.resumeSessionId
      let preCompactRan = false

      // 发送前阈值检测：若历史上下文已达 >= 60% 且非手动 /compact 轮次，先自动压缩再发送用户消息
      if (
        !isCompact &&
        effectiveResumeSessionId &&
        shouldAutoCompactContext(prepared.priorUsage, prepared.model, this.deps.lookupContextWindow)
      ) {
        const preCompactOutcome = await this.executeQueryAttempt({
          prepared: effectivePrepared,
          prompt: '/compact',
          resumeSessionId: effectiveResumeSessionId,
          sdkSessionReset: false,
          initialCompacting: true,
          emit: safeEmit,
        })
        if (activeTurn.aborted) {
          await this.finalizeAbortedTurn(activeTurn, assistantText, safeEmit)
          return
        }
        if (!preCompactOutcome.errorMessage) {
          preCompactRan = true
          const compactedUsage = clearCompactingFlag(preCompactOutcome.usage)
          if (compactedUsage) {
            effectivePrepared = { ...effectivePrepared, priorUsage: compactedUsage }
            activeTurn.latestUsage = compactedUsage
            await this.deps.sessions.updateSession(sessionId, { usage: compactedUsage })
            safeEmit({
              type: 'usage_update',
              sessionId,
              messageId: assistantMessage.id,
              usage: compactedUsage,
            })
          }
          if (preCompactOutcome.sdkSessionId) {
            effectiveResumeSessionId = preCompactOutcome.sdkSessionId
          }
        } else if (!preCompactOutcome.hasProducedOutput) {
          // 旧 SDK 会话不可用时直接降级，交由下方主消息 resume 降级路径处理
          await this.deps.sessions.updateSession(sessionId, { sdkSessionId: null })
          effectiveResumeSessionId = undefined
        }
      }

      const primaryPrompt = isCompact
        ? prepared.compactInstructions
          ? `/compact ${prepared.compactInstructions}`
          : '/compact'
        : buildAgentPrompt(prepared.userMessage.content, prepared.citedCards)

      let outcome = await this.executeQueryAttempt({
        prepared: effectivePrepared,
        prompt: primaryPrompt,
        resumeSessionId: effectiveResumeSessionId,
        sdkSessionReset: false,
        initialCompacting: isCompact,
        emit: safeEmit,
      })
      assistantText = outcome.assistantText

      // SDK resume 失效降级：携带旧 sdk_session_id 尚未产出任何内容即失败且非用户中断 → 清空旧 ID 并注入近期 SQLite 摘要重启
      if (
        !isCompact &&
        effectiveResumeSessionId &&
        !activeTurn.aborted &&
        !outcome.hasProducedOutput &&
        outcome.errorMessage
      ) {
        await this.deps.sessions.updateSession(sessionId, { sdkSessionId: null })
        const fallbackPrompt = buildAgentPrompt(
          prepared.userMessage.content,
          prepared.citedCards,
          prepared.priorMessages,
        )
        outcome = await this.executeQueryAttempt({
          prepared: effectivePrepared,
          prompt: fallbackPrompt,
          resumeSessionId: undefined,
          sdkSessionReset: true,
          emit: safeEmit,
        })
        assistantText = outcome.assistantText
      }

      if (activeTurn.aborted) {
        await this.finalizeAbortedTurn(activeTurn, assistantText, safeEmit)
        return
      }

      let persistedUsage = clearCompactingFlag(outcome.usage ?? activeTurn.latestUsage)

      if (outcome.errorMessage) {
        const persistedToolCalls = [...activeTurn.toolCalls.values()]
        finalAssistantMessage = await this.deps.sessions.updateMessage(assistantMessage.id, {
          content: assistantText,
          toolCalls: persistedToolCalls,
          status: 'aborted',
        })
        finalSession = await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(outcome.sdkSessionId ? { sdkSessionId: outcome.sdkSessionId } : {}),
          ...(persistedUsage ? { usage: persistedUsage } : {}),
        })
        safeEmit({
          type: 'turn_error',
          sessionId,
          messageId: assistantMessage.id,
          code: outcome.errorCode ?? 'AGENT_EXECUTION_ERROR',
          message: outcome.errorMessage,
          ...(finalAssistantMessage ? { assistantMessage: finalAssistantMessage } : {}),
          ...(finalSession ? { session: finalSession } : {}),
        })
        return
      }

      if (isCompact && !assistantText.trim()) {
        const preTokens = outcome.compactPreTokens ?? prepared.priorUsage?.contextUsed
        assistantText = formatCompactSummaryText('已完成上下文压缩', preTokens, persistedUsage)
        safeEmit({
          type: 'text_delta',
          sessionId,
          messageId: assistantMessage.id,
          delta: assistantText,
        })
      }

      // 轮次结束后阈值检测：若本轮对话后上下文占用达到 >= 60%，立即自动压缩，避免下一轮再超限
      const postCompactSdkSessionId = outcome.sdkSessionId ?? effectiveResumeSessionId
      const postGrowthBlockedByFloor =
        preCompactRan &&
        persistedUsage &&
        effectivePrepared.priorUsage &&
        persistedUsage.contextUsed <= effectivePrepared.priorUsage.contextUsed
      if (
        !isCompact &&
        !postGrowthBlockedByFloor &&
        postCompactSdkSessionId &&
        shouldAutoCompactContext(persistedUsage, prepared.model, this.deps.lookupContextWindow)
      ) {
        const preTokens = persistedUsage?.contextUsed
        const postCompactOutcome = await this.executeQueryAttempt({
          prepared: {
            ...effectivePrepared,
            ...(persistedUsage ? { priorUsage: persistedUsage } : {}),
          },
          prompt: '/compact',
          resumeSessionId: postCompactSdkSessionId,
          sdkSessionReset: false,
          initialCompacting: true,
          emit: safeEmit,
        })
        if (activeTurn.aborted) {
          await this.finalizeAbortedTurn(activeTurn, assistantText, safeEmit)
          return
        }
        if (!postCompactOutcome.errorMessage) {
          const compactedUsage = clearCompactingFlag(
            postCompactOutcome.usage ?? activeTurn.latestUsage,
          )
          if (compactedUsage) {
            persistedUsage = compactedUsage
            activeTurn.latestUsage = compactedUsage
            safeEmit({
              type: 'usage_update',
              sessionId,
              messageId: assistantMessage.id,
              usage: compactedUsage,
            })
          }
          const resolvedPre = postCompactOutcome.compactPreTokens ?? preTokens
          const autoNotice = formatCompactSummaryText(
            '上下文已达 60%，已自动压缩',
            resolvedPre,
            compactedUsage,
          )
          const appended = assistantText.trim() ? `\n\n---\n_${autoNotice}_` : autoNotice
          assistantText += appended
          safeEmit({
            type: 'text_delta',
            sessionId,
            messageId: assistantMessage.id,
            delta: appended,
          })
        } else if (persistedUsage) {
          persistedUsage = clearCompactingFlag(persistedUsage)
          if (persistedUsage) {
            activeTurn.latestUsage = persistedUsage
            safeEmit({
              type: 'usage_update',
              sessionId,
              messageId: assistantMessage.id,
              usage: persistedUsage,
            })
          }
        }
      }

      const persistedToolCalls = [...activeTurn.toolCalls.values()]
      finalAssistantMessage = (await this.deps.sessions.updateMessage(assistantMessage.id, {
        content: assistantText,
        toolCalls: persistedToolCalls,
        status: 'done',
      })) ?? {
        ...assistantMessage,
        content: assistantText,
        toolCalls: persistedToolCalls,
        status: 'done',
      }
      finalSession =
        (await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(outcome.sdkSessionId ? { sdkSessionId: outcome.sdkSessionId } : {}),
          ...(persistedUsage ? { usage: persistedUsage } : {}),
        })) ?? (await this.deps.sessions.getSession(sessionId))

      if (finalSession) {
        safeEmit({
          type: 'turn_done',
          sessionId,
          userMessage: prepared.userMessage,
          assistantMessage: finalAssistantMessage,
          session: finalSession,
        })
      }
    } catch (error) {
      if (activeTurn.aborted) {
        await this.finalizeAbortedTurn(activeTurn, assistantText, safeEmit)
      } else {
        const message = error instanceof Error ? error.message : String(error)
        const persistedToolCalls = [...activeTurn.toolCalls.values()]
        const updatedMsg = await this.deps.sessions.updateMessage(assistantMessage.id, {
          content: assistantText,
          toolCalls: persistedToolCalls,
          status: 'aborted',
        })
        const updatedSession = await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(activeTurn.latestUsage ? { usage: activeTurn.latestUsage } : {}),
        })
        safeEmit({
          type: 'turn_error',
          sessionId,
          messageId: assistantMessage.id,
          code: 'AGENT_RUNTIME_ERROR',
          message,
          ...(updatedMsg ? { assistantMessage: updatedMsg } : {}),
          ...(updatedSession ? { session: updatedSession } : {}),
        })
      }
    } finally {
      activeTurn.emit = undefined
      this.cancelSessionPendingApprovals(sessionId, '本轮对话已结束')
      this.activeTurns.delete(sessionId)
      activeTurn.resolveDone()
    }
  }

  /**
   * 仅解绑已断开的客户端 SSE 输出流，不中断活跃轮次与待审批 `canUseTool` 挂起态。
   * 用于页面切走或浏览器刷新导致 HTTP 连接断开时，保留后台轮次与审批可继续完成。
   *
   * @param sessionId 目标会话 ID
   */
  detachStream(sessionId: string): void {
    const activeTurn = this.activeTurns.get(sessionId)
    if (activeTurn) {
      activeTurn.emit = undefined
    }
  }

  /**
   * 提交人工审批决策（批准或拒绝），唤醒挂起中的 `canUseTool` Promise。
   *
   * @param approvalId 审批 ID
   * @param decision `'approve'` 或 `'reject'`
   * @param reason 可选说明
   * @param answers `AskUserQuestion` 提交的用户答复映射
   * @returns 审批结算结果
   */
  async submitApproval(
    approvalId: string,
    decision: AgentApprovalDecision,
    reason?: string,
    answers?: AgentAskAnswers,
  ): Promise<AgentApprovalDecisionResponse> {
    if (this.resolvedApprovals.has(approvalId)) {
      throw new AgentApprovalConflictError(approvalId)
    }

    const entry = this.pendingApprovals.get(approvalId)
    if (!entry || entry.settled) {
      throw new AgentApprovalNotFoundError(approvalId)
    }

    const isAskQuestion = entry.toolName === 'AskUserQuestion'
    const normalizedAnswers = isAskQuestion ? normalizeAskAnswers(answers) : undefined
    if (isAskQuestion && decision === 'approve' && !normalizedAnswers) {
      throw new AgentApprovalInvalidAnswersError(approvalId)
    }

    const decidedAt = new Date().toISOString()
    const status = decision === 'approve' ? 'approved' : 'rejected'
    const resolvedRecord: AgentApprovalRecord = {
      ...entry.record,
      status,
      decision,
      decidedAt,
      ...(reason ? { reason } : {}),
      ...(normalizedAnswers ? { answers: normalizedAnswers } : {}),
    }

    const denyMessage = isAskQuestion
      ? reason
        ? `用户拒绝回答问题：${reason}`
        : '用户跳过或拒绝回答该问题，请基于已知信息继续或直接向用户说明。'
      : reason
        ? `用户拒绝执行该操作：${reason}`
        : '用户拒绝执行该操作。'

    this.settleApprovalEntry(entry, resolvedRecord, {
      toolCallStatus: decision === 'approve' ? 'approved' : 'rejected',
      finishedAt: decision === 'reject' ? decidedAt : undefined,
      permissionResult:
        decision === 'approve'
          ? {
              behavior: 'allow',
              updatedInput:
                isAskQuestion && normalizedAnswers
                  ? { ...entry.input, answers: normalizedAnswers }
                  : entry.input,
              toolUseID: entry.toolUseID,
            }
          : {
              behavior: 'deny',
              message: denyMessage,
              toolUseID: entry.toolUseID,
            },
    })

    await this.syncSessionStatusAfterApproval(entry.sessionId, entry.messageId)

    return {
      approvalId: entry.approvalId,
      sessionId: entry.sessionId,
      toolCallId: entry.toolCallId,
      decision,
      status,
      decidedAt,
      ...(reason ? { reason } : {}),
      ...(normalizedAnswers ? { answers: normalizedAnswers } : {}),
    }
  }

  /**
   * 主动中断指定会话的活跃推理轮次：调用 `Query.interrupt()`、取消挂起审批并落盘 `aborted`。
   *
   * @param sessionId 会话 ID
   * @param reason 可选中断原因
   * @returns 中断操作回执
   */
  async abortSession(
    sessionId: string,
    reason = '用户已停止生成',
  ): Promise<AgentSessionAbortResponse> {
    const session = await this.deps.sessions.getSession(sessionId)
    if (!session) {
      throw new AgentSessionNotFoundError(sessionId)
    }

    const activeTurn = this.activeTurns.get(sessionId)
    if (!activeTurn) {
      return { sessionId, aborted: false, status: session.status }
    }

    activeTurn.aborted = true
    activeTurn.abortReason = reason
    this.cancelSessionPendingApprovals(sessionId, reason)
    activeTurn.abortController.abort(new Error(reason))

    if (activeTurn.handle) {
      try {
        await activeTurn.handle.interrupt()
      } catch {
        // 底层句柄可能已退出，忽略二次中断异常
      }
    }

    // 等待流式循环完成收尾落盘（设安全上限避免异常假实现永久挂死）
    await Promise.race([
      activeTurn.donePromise,
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ])

    const latest = await this.deps.sessions.getSession(sessionId)
    if (latest && (latest.status === 'streaming' || latest.status === 'awaiting_approval')) {
      await this.deps.sessions.updateSession(sessionId, { status: 'aborted' })
    }

    return { sessionId, aborted: true, status: 'aborted' }
  }

  /**
   * 若会话当前有活跃 SDK 句柄，同步调用 `Query.setModel()` 热切换模型。
   *
   * @param sessionId 会话 ID
   * @param model 新模型名称
   */
  async setActiveModel(sessionId: string, model: string): Promise<void> {
    const activeTurn = this.activeTurns.get(sessionId)
    if (!activeTurn?.handle) return
    await activeTurn.handle.setModel(model === 'auto' ? undefined : model)
  }

  /**
   * 服务端关闭时清理全部活跃会话与挂起审批定时器，防止测试或退出时残留未释放句柄。
   */
  async shutdown(): Promise<void> {
    const sessionIds = [...this.activeTurns.keys()]
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        try {
          await this.abortSession(sessionId, '服务关闭已中断')
        } catch {
          // 会话可能已被删除
        }
      }),
    )
    for (const entry of [...this.pendingApprovals.values()]) {
      clearTimeout(entry.timer)
      this.pendingApprovals.delete(entry.approvalId)
    }
  }

  /**
   * 执行单次 SDK `startQuery` 尝试并消费其异步消息流。
   */
  private async executeQueryAttempt(params: {
    prepared: PreparedAgentTurn
    prompt: string
    resumeSessionId?: string
    sdkSessionReset?: boolean
    initialCompacting?: boolean
    emit: AgentSseEmitter
  }): Promise<QueryAttemptOutcome> {
    const { prepared, prompt, resumeSessionId, sdkSessionReset, initialCompacting, emit } = params
    const { activeTurn, sessionId, assistantMessage } = prepared
    const usageTracker = new TurnUsageTracker(prepared.priorUsage, {
      defaultModelId: prepared.model,
      lookupContextWindow: this.deps.lookupContextWindow,
      sdkSessionReset,
      initialCompacting,
    })

    if (initialCompacting) {
      const initialSnapshot = usageTracker.buildSnapshot()
      activeTurn.latestUsage = initialSnapshot
      emit({
        type: 'usage_update',
        sessionId,
        messageId: assistantMessage.id,
        usage: initialSnapshot,
      })
    }

    let assistantText = ''
    let stepStreamedText = ''
    let currentStreamMessageId: string | undefined
    let lastAssistantStepText = ''
    const emittedTextByMessageId = new Map<string, string>()
    let hasProducedOutput = false
    let capturedSdkSessionId: string | undefined
    let compactPreTokens: number | undefined
    let errorCode: string | undefined
    let errorMessage: string | undefined

    const canUseTool: CanUseTool = async (
      toolName: string,
      input: Record<string, unknown>,
      options: CanUseToolOptions,
    ): Promise<PermissionResult> => {
      hasProducedOutput = true
      return this.handleCanUseTool(activeTurn, toolName, input, options)
    }

    const resolvedMcpServers =
      typeof this.deps.mcpServers === 'function' ? this.deps.mcpServers() : this.deps.mcpServers

    let handle: AgentSdkQueryHandle
    try {
      handle = this.deps.runtime.startQuery({
        prompt,
        cwd: this.deps.workspacesRoot,
        apiKey: prepared.apiKey,
        internetEnv: prepared.internetEnv,
        ...(prepared.model && prepared.model !== 'auto' ? { model: prepared.model } : {}),
        maxTurns: prepared.maxTurns,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        systemPrompt: { append: BEAR_AGENT_SYSTEM_PROMPT_WITH_OPENUI },
        ...(resolvedMcpServers && Object.keys(resolvedMcpServers).length > 0
          ? { mcpServers: resolvedMcpServers }
          : {}),
        canUseTool,
        abortController: activeTurn.abortController,
      })
      activeTurn.handle = handle
    } catch (error) {
      return {
        hasProducedOutput,
        assistantText,
        errorCode: 'AGENT_SDK_START_FAILED',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }

    try {
      for await (const msg of handle) {
        if (activeTurn.aborted) break

        const msgSessionId = this.extractSdkSessionId(msg)
        if (msgSessionId && msgSessionId !== capturedSdkSessionId) {
          capturedSdkSessionId = msgSessionId
          await this.deps.sessions.updateSession(sessionId, {
            sdkSessionId: capturedSdkSessionId,
          })
        }

        if (usageTracker.observe(msg)) {
          const snapshot = usageTracker.buildSnapshot()
          activeTurn.latestUsage = snapshot
          emit({
            type: 'usage_update',
            sessionId,
            messageId: assistantMessage.id,
            usage: snapshot,
          })
        }

        if (
          msg.type === 'system' &&
          'subtype' in msg &&
          msg.subtype === 'compact_boundary' &&
          'compact_metadata' in msg &&
          msg.compact_metadata &&
          typeof msg.compact_metadata === 'object'
        ) {
          hasProducedOutput = true
          const preTokens = (msg.compact_metadata as { pre_tokens?: unknown }).pre_tokens
          if (typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens >= 0) {
            compactPreTokens = Math.trunc(preTokens)
          }
          continue
        }

        if (msg.type === 'stream_event') {
          if (msg.event.type === 'message_start') {
            stepStreamedText = ''
            const startMsg = (msg.event as { message?: { id?: string } }).message
            currentStreamMessageId =
              typeof startMsg?.id === 'string' && startMsg.id ? startMsg.id : undefined
          } else if (
            msg.event.type === 'content_block_delta' &&
            msg.event.delta.type === 'text_delta'
          ) {
            const delta = msg.event.delta.text
            if (delta) {
              hasProducedOutput = true
              stepStreamedText += delta
              if (currentStreamMessageId) {
                emittedTextByMessageId.set(currentStreamMessageId, stepStreamedText)
              }
              assistantText += delta
              emit({
                type: 'text_delta',
                sessionId,
                messageId: assistantMessage.id,
                delta,
              })
            }
          } else if (
            msg.event.type === 'content_block_start' &&
            msg.event.content_block.type === 'tool_use'
          ) {
            hasProducedOutput = true
            await this.recordToolUseStart(activeTurn, msg.event.content_block)
          }
          continue
        }

        if (msg.type === 'assistant') {
          let fullBlockText = ''
          for (const block of msg.message.content) {
            if (block.type === 'text') {
              fullBlockText += block.text
            } else if (block.type === 'tool_use') {
              hasProducedOutput = true
              await this.recordToolUseStart(activeTurn, block)
            }
          }
          if (fullBlockText) {
            const msgId =
              typeof (msg.message as { id?: string }).id === 'string'
                ? (msg.message as { id?: string }).id
                : undefined
            const alreadyForMsg = msgId ? (emittedTextByMessageId.get(msgId) ?? '') : ''
            let deltaToEmit = ''

            if (alreadyForMsg) {
              if (fullBlockText.startsWith(alreadyForMsg)) {
                deltaToEmit = fullBlockText.slice(alreadyForMsg.length)
              }
            } else if (stepStreamedText.length > 0) {
              if (fullBlockText.startsWith(stepStreamedText)) {
                deltaToEmit = fullBlockText.slice(stepStreamedText.length)
              } else if (!stepStreamedText.includes(fullBlockText)) {
                deltaToEmit = fullBlockText
              }
            } else if (fullBlockText !== lastAssistantStepText) {
              deltaToEmit = fullBlockText
            }

            if (deltaToEmit) {
              hasProducedOutput = true
              assistantText += deltaToEmit
              emit({
                type: 'text_delta',
                sessionId,
                messageId: assistantMessage.id,
                delta: deltaToEmit,
              })
            }
            if (msgId) emittedTextByMessageId.set(msgId, fullBlockText)
            lastAssistantStepText = fullBlockText
          }
          stepStreamedText = ''
          currentStreamMessageId = undefined
          continue
        }

        if (msg.type === 'user' && Array.isArray(msg.message.content)) {
          lastAssistantStepText = ''
          stepStreamedText = ''
          currentStreamMessageId = undefined
          for (const block of msg.message.content) {
            if (block.type === 'tool_result') {
              hasProducedOutput = true
              await this.recordToolResult(activeTurn, block)
            }
          }
          continue
        }

        if (msg.type === 'error') {
          errorCode = 'AGENT_SDK_ERROR'
          errorMessage = msg.error
          continue
        }

        if (msg.type === 'result') {
          if (msg.subtype === 'success' && !msg.is_error) {
            if (!assistantText && msg.result) {
              hasProducedOutput = true
              assistantText = msg.result
              emit({
                type: 'text_delta',
                sessionId,
                messageId: assistantMessage.id,
                delta: msg.result,
              })
            }
          } else {
            errorCode = `AGENT_RESULT_${msg.subtype.toUpperCase()}`
            errorMessage =
              ('errors' in msg && msg.errors && msg.errors.length > 0
                ? msg.errors.join('; ')
                : undefined) ?? `模型执行异常（${msg.subtype}）`
          }
        }
      }
    } catch (error) {
      if (!activeTurn.aborted && !isAbortError(error)) {
        errorCode = 'AGENT_STREAM_ERROR'
        errorMessage = error instanceof Error ? error.message : String(error)
      }
    }

    const finalUsage = usageTracker.hasAnyObservation() ? usageTracker.buildSnapshot() : undefined
    if (finalUsage) {
      activeTurn.latestUsage = finalUsage
    }

    return {
      ...(capturedSdkSessionId ? { sdkSessionId: capturedSdkSessionId } : {}),
      ...(finalUsage ? { usage: finalUsage } : {}),
      ...(compactPreTokens !== undefined ? { compactPreTokens } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      hasProducedOutput,
      assistantText,
    }
  }

  /**
   * 统一 `canUseTool` 权限判定与人工审批挂起桥。
   */
  private async handleCanUseTool(
    activeTurn: ActiveTurnState,
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ): Promise<PermissionResult> {
    const classification = classifyAgentTool(toolName, this.deps.toolRisks)
    const paramsPreview = formatParamsPreview(input)
    const targetLabel = deriveTargetLabel(toolName, input)
    const now = new Date().toISOString()

    const existing = activeTurn.toolCalls.get(options.toolUseID)
    const toolCall: AgentToolCall = existing
      ? {
          ...existing,
          toolName,
          source: classification.source,
          risk: classification.risk,
          paramsPreview,
          ...(targetLabel ? { targetLabel } : {}),
        }
      : {
          id: options.toolUseID,
          toolName,
          source: classification.source,
          risk: classification.risk,
          status: classification.requiresApproval ? 'awaiting_approval' : 'running',
          ...(targetLabel ? { targetLabel } : {}),
          paramsPreview,
          startedAt: now,
        }
    activeTurn.toolCalls.set(options.toolUseID, toolCall)

    if (!classification.requiresApproval) {
      toolCall.status = 'running'
      this.emitToolStartOnce(activeTurn, toolCall)
      await this.persistToolCalls(activeTurn)
      return {
        behavior: 'allow',
        updatedInput: input,
        toolUseID: options.toolUseID,
      }
    }

    if (activeTurn.aborted || activeTurn.abortController.signal.aborted || options.signal.aborted) {
      toolCall.status = 'aborted'
      toolCall.finishedAt = now
      await this.persistToolCalls(activeTurn)
      return {
        behavior: 'deny',
        message: '用户已停止生成，操作已取消。',
        interrupt: true,
        toolUseID: options.toolUseID,
      }
    }

    const approvalId = randomUUID()
    const expiresAt = new Date(Date.now() + this.approvalTimeoutMs).toISOString()
    const askQuestions = toolName === 'AskUserQuestion' ? extractAskQuestions(input) : undefined
    const approvalRecord: AgentApprovalRecord = {
      approvalId,
      toolCallId: options.toolUseID,
      toolName,
      risk: classification.risk,
      status: 'pending',
      ...(targetLabel ? { targetLabel } : {}),
      paramsPreview,
      ...(askQuestions ? { questions: askQuestions } : {}),
      requestedAt: now,
      expiresAt,
    }

    toolCall.status = 'awaiting_approval'
    toolCall.approvalId = approvalId
    toolCall.approval = approvalRecord

    await this.deps.sessions.updateMessage(activeTurn.assistantMessageId, {
      toolCalls: [...activeTurn.toolCalls.values()],
      status: 'awaiting_approval',
    })
    await this.deps.sessions.updateSession(activeTurn.sessionId, {
      status: 'awaiting_approval',
    })

    this.emitToolStartOnce(activeTurn, toolCall)
    activeTurn.emit?.({
      type: 'approval_required',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      toolCall: { ...toolCall },
      approval: { ...approvalRecord },
    })

    return new Promise<PermissionResult>((resolvePermission) => {
      const entry: PendingApprovalEntry = {
        approvalId,
        sessionId: activeTurn.sessionId,
        messageId: activeTurn.assistantMessageId,
        toolCallId: options.toolUseID,
        toolName,
        input,
        toolUseID: options.toolUseID,
        record: approvalRecord,
        timer: setTimeout(() => {
          const timedOutAt = new Date().toISOString()
          const resolvedRecord: AgentApprovalRecord = {
            ...entry.record,
            status: 'timed_out',
            decidedAt: timedOutAt,
            reason: '审批超时自动拒绝',
          }
          this.settleApprovalEntry(entry, resolvedRecord, {
            toolCallStatus: 'rejected',
            finishedAt: timedOutAt,
            permissionResult: {
              behavior: 'deny',
              message: '审批超时（超过等待时限），操作已自动拒绝。',
              toolUseID: entry.toolUseID,
            },
          })
          void this.syncSessionStatusAfterApproval(entry.sessionId, entry.messageId)
        }, this.approvalTimeoutMs),
        resolvePermission,
        settled: false,
      }

      const onSignalAbort = (): void => {
        if (entry.settled) return
        const abortedAt = new Date().toISOString()
        const reason = activeTurn.abortReason ?? '用户已停止生成'
        const resolvedRecord: AgentApprovalRecord = {
          ...entry.record,
          status: 'aborted',
          decidedAt: abortedAt,
          reason,
        }
        this.settleApprovalEntry(entry, resolvedRecord, {
          toolCallStatus: 'aborted',
          finishedAt: abortedAt,
          permissionResult: {
            behavior: 'deny',
            message: `${reason}，审批已取消。`,
            interrupt: true,
            toolUseID: entry.toolUseID,
          },
        })
      }

      options.signal.addEventListener('abort', onSignalAbort, { once: true })
      entry.cleanupSignalListener = () => options.signal.removeEventListener('abort', onSignalAbort)
      this.pendingApprovals.set(approvalId, entry)
    })
  }

  /**
   * 结算一条挂起中的审批并推送 `approval_resolved` 事件，释放挂起的 `canUseTool` Promise。
   */
  private settleApprovalEntry(
    entry: PendingApprovalEntry,
    resolvedRecord: AgentApprovalRecord,
    outcome: {
      toolCallStatus: AgentToolCall['status']
      finishedAt?: string
      permissionResult: PermissionResult
    },
  ): void {
    if (entry.settled) return
    entry.settled = true
    clearTimeout(entry.timer)
    entry.cleanupSignalListener?.()
    this.pendingApprovals.delete(entry.approvalId)
    this.rememberResolvedApproval(entry.approvalId)

    const activeTurn = this.activeTurns.get(entry.sessionId)
    if (activeTurn) {
      const toolCall = activeTurn.toolCalls.get(entry.toolCallId)
      if (toolCall) {
        toolCall.status = outcome.toolCallStatus
        toolCall.approval = resolvedRecord
        if (outcome.finishedAt) toolCall.finishedAt = outcome.finishedAt
      }
      activeTurn.emit?.({
        type: 'approval_resolved',
        sessionId: entry.sessionId,
        messageId: entry.messageId,
        toolCallId: entry.toolCallId,
        approval: { ...resolvedRecord },
      })
    }

    entry.resolvePermission(outcome.permissionResult)
  }

  /**
   * 取消某会话下全部尚未结算的挂起审批。
   */
  private cancelSessionPendingApprovals(sessionId: string, reason: string): void {
    const abortedAt = new Date().toISOString()
    for (const entry of [...this.pendingApprovals.values()]) {
      if (entry.sessionId !== sessionId || entry.settled) continue
      const resolvedRecord: AgentApprovalRecord = {
        ...entry.record,
        status: 'aborted',
        decidedAt: abortedAt,
        reason,
      }
      this.settleApprovalEntry(entry, resolvedRecord, {
        toolCallStatus: 'aborted',
        finishedAt: abortedAt,
        permissionResult: {
          behavior: 'deny',
          message: `${reason}，审批已取消。`,
          interrupt: true,
          toolUseID: entry.toolUseID,
        },
      })
    }
  }

  /**
   * 审批结算后若当前会话不再有其他挂起审批，则把 SQLite 中会话与消息状态恢复为 `streaming`。
   */
  private async syncSessionStatusAfterApproval(
    sessionId: string,
    messageId: string,
  ): Promise<void> {
    const activeTurn = this.activeTurns.get(sessionId)
    if (!activeTurn || activeTurn.aborted) return

    const stillHasPending = [...this.pendingApprovals.values()].some(
      (item) => item.sessionId === sessionId && !item.settled,
    )
    const nextStatus = stillHasPending ? 'awaiting_approval' : 'streaming'
    await this.deps.sessions.updateMessage(messageId, {
      toolCalls: [...activeTurn.toolCalls.values()],
      status: nextStatus,
    })
    await this.deps.sessions.updateSession(sessionId, { status: nextStatus })
  }

  /**
   * 记录工具调用开始（由 `stream_event` 或 `AssistantMessage` 触发，与 `canUseTool` 去重合并）。
   */
  private async recordToolUseStart(
    activeTurn: ActiveTurnState,
    block: Pick<ToolUseContentBlock, 'id' | 'name' | 'input'>,
  ): Promise<void> {
    const classification = classifyAgentTool(block.name, this.deps.toolRisks)
    const paramsPreview = formatParamsPreview(block.input)
    const targetLabel = deriveTargetLabel(block.name, block.input)
    const existing = activeTurn.toolCalls.get(block.id)

    if (existing) {
      if (paramsPreview !== '{}' || existing.paramsPreview === '{}') {
        existing.paramsPreview = paramsPreview
      }
      if (targetLabel && !existing.targetLabel) existing.targetLabel = targetLabel
      this.emitToolStartOnce(activeTurn, existing)
      await this.persistToolCalls(activeTurn)
      return
    }

    const toolCall: AgentToolCall = {
      id: block.id,
      toolName: block.name,
      source: classification.source,
      risk: classification.risk,
      status: 'running',
      ...(targetLabel ? { targetLabel } : {}),
      paramsPreview,
      startedAt: new Date().toISOString(),
    }
    activeTurn.toolCalls.set(block.id, toolCall)
    this.emitToolStartOnce(activeTurn, toolCall)
    await this.persistToolCalls(activeTurn)
  }

  /**
   * 记录工具执行结果并推送 `tool_result` 事件。
   */
  private async recordToolResult(
    activeTurn: ActiveTurnState,
    block: ToolResultContentBlock,
  ): Promise<void> {
    const now = new Date().toISOString()
    const resultPreview = formatToolResultPreview(block.content)
    let toolCall = activeTurn.toolCalls.get(block.tool_use_id)
    if (!toolCall) {
      toolCall = {
        id: block.tool_use_id,
        toolName: 'unknown',
        source: 'native',
        risk: 'native_confirm',
        status: 'done',
        paramsPreview: '{}',
        startedAt: now,
      }
      activeTurn.toolCalls.set(block.tool_use_id, toolCall)
    }

    if (toolCall.status !== 'rejected' && toolCall.status !== 'aborted') {
      toolCall.status = 'done'
    }
    toolCall.resultPreview = resultPreview
    if (block.is_error && resultPreview) {
      toolCall.error = resultPreview
    }
    toolCall.finishedAt = now

    await this.persistToolCalls(activeTurn)
    activeTurn.emit?.({
      type: 'tool_result',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      toolCall: { ...toolCall },
    })

    // 展示 / 交互类工具的只读产出额外发射 openui-lang 内容块供前端结构化渲染；
    // 叙述段仍由 text_delta 承载 Markdown 正文，不在此重复发射。
    if (!block.is_error && isDisplayTool(toolCall.toolName)) {
      const openUiText = buildOpenUiLangForToolResult(toolCall.toolName, resultPreview)
      activeTurn.emit?.({
        type: 'content_block',
        sessionId: activeTurn.sessionId,
        messageId: activeTurn.assistantMessageId,
        blockId: `tool:${block.tool_use_id}`,
        kind: 'openui-lang',
        text: openUiText,
      })
    }
  }

  /** 确保同一 `toolCall.id` 仅推送一次 `tool_start` 事件 */
  private emitToolStartOnce(activeTurn: ActiveTurnState, toolCall: AgentToolCall): void {
    if (activeTurn.toolStartEmitted.has(toolCall.id)) return
    activeTurn.toolStartEmitted.add(toolCall.id)
    activeTurn.emit?.({
      type: 'tool_start',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      toolCall: { ...toolCall },
    })
  }

  /** 将当前工具调用集合同步落盘到 SQLite 助手消息 */
  private async persistToolCalls(activeTurn: ActiveTurnState): Promise<void> {
    await this.deps.sessions.updateMessage(activeTurn.assistantMessageId, {
      toolCalls: [...activeTurn.toolCalls.values()],
    })
  }

  /** 将被主动中断的轮次统一落盘为 `aborted` 并推送 `turn_aborted` 事件 */
  private async finalizeAbortedTurn(
    activeTurn: ActiveTurnState,
    assistantText: string,
    emit: AgentSseEmitter,
  ): Promise<void> {
    const now = new Date().toISOString()
    const reason = activeTurn.abortReason ?? '用户已停止生成'
    this.cancelSessionPendingApprovals(activeTurn.sessionId, reason)

    for (const toolCall of activeTurn.toolCalls.values()) {
      if (toolCall.status === 'running' || toolCall.status === 'awaiting_approval') {
        toolCall.status = 'aborted'
        toolCall.finishedAt = now
      }
    }

    const updatedMsg = await this.deps.sessions.updateMessage(activeTurn.assistantMessageId, {
      content: assistantText,
      toolCalls: [...activeTurn.toolCalls.values()],
      status: 'aborted',
    })
    const updatedSession = await this.deps.sessions.updateSession(activeTurn.sessionId, {
      status: 'aborted',
      ...(activeTurn.latestUsage ? { usage: activeTurn.latestUsage } : {}),
    })

    emit({
      type: 'turn_aborted',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      reason,
      ...(updatedMsg ? { assistantMessage: updatedMsg } : {}),
      ...(updatedSession ? { session: updatedSession } : {}),
    })
  }

  /** 从 SDK 消息提取 `session_id` */
  private extractSdkSessionId(msg: Message): string | undefined {
    if ('session_id' in msg && typeof msg.session_id === 'string' && msg.session_id.trim()) {
      return msg.session_id.trim()
    }
    return undefined
  }

  /** 记录已处理审批 ID（控制集合大小） */
  private rememberResolvedApproval(approvalId: string): void {
    this.resolvedApprovals.add(approvalId)
    if (this.resolvedApprovals.size > MAX_RESOLVED_APPROVAL_HISTORY) {
      const oldest = this.resolvedApprovals.values().next().value
      if (oldest) this.resolvedApprovals.delete(oldest)
    }
  }
}
