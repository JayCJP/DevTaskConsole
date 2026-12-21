import { randomUUID } from 'node:crypto'
import type {
  CanUseTool,
  CanUseToolOptions,
  ContentBlock,
  McpServerConfig,
  Message,
  PermissionResult,
  TextContentBlock,
  ThinkingConfig,
  ToolResultContentBlock,
  ToolUseContentBlock,
} from '@tencent-ai/agent-sdk'
import type {
  AgentApprovalDecision,
  AgentApprovalDecisionResponse,
  AgentApprovalRecord,
  AgentAskAnswers,
  AgentCitedCard,
  AgentImagePart,
  AgentMessage,
  AgentMessagePart,
  AgentNoticePart,
  AgentOpenUiPart,
  AgentReasoningPart,
  AgentSession,
  AgentSessionAbortResponse,
  AgentSessionUsage,
  AgentSseEvent,
  AgentTaskPart,
  AgentTaskPartStatus,
  AgentTextPart,
  AgentToolCall,
  AgentToolPart,
  AgentToolRiskLevel,
  StoryContextCard,
} from '@devtask/shared'
import {
  collectMessageToolCalls,
  collectMessageText,
  defaultAgentSessionTitle,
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
  isDisplayTool,
  normalizeAskAnswers,
  truncatePreview,
} from './tool-policy.js'
import { TurnUsageTracker } from './usage-tracker.js'

/** 默认人工审批超时时间：5 分钟（超时自动拒绝） */
export const DEFAULT_AGENT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

/** 当上下文占用达到或超过窗口上限的 60% 时自动触发上下文压缩 */
export const AUTO_COMPACT_CONTEXT_RATIO = 0.6

/** 后台任务片段合法状态集合（用于纠偏 SDK 上报的非法状态） */
const TASK_PART_STATUSES: ReadonlySet<string> = new Set<AgentTaskPartStatus>([
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'stopped',
  'killed',
])

/** 后台任务片段终态集合 */
const TASK_PART_TERMINAL_STATUSES: ReadonlySet<AgentTaskPartStatus> = new Set<AgentTaskPartStatus>([
  'completed',
  'failed',
  'stopped',
  'killed',
])

/** 上下文压缩提示片段的固定 id（同 id 复用，避免重复插入） */
const COMPACTING_NOTICE_ID = 'notice:compacting'

/** 上下文压缩提示文案：进行中 */
const COMPACTING_TEXT_RUNNING = '正在压缩上下文…'

/** 上下文压缩提示文案：完成 */
const COMPACTING_TEXT_DONE = '已完成上下文压缩'

/** 尚未命名的会话标题：当前默认值与旧版默认值都视为「首次生成标题」前的占位 */
const DEFAULT_SESSION_TITLES: ReadonlySet<string> = new Set([defaultAgentSessionTitle, '新对话'])

/**
 * 规范化 SDK 自动生成的会话标题：剔除控制字符、去首尾空白并限制长度，避免写入越界协议字段。
 * @param raw SDK 上报的标题原文
 * @returns 合法标题；空字符串或非字符串返回 undefined
 */
function normalizeGeneratedTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.includes('\uFFFD')) return undefined
  const title = Array.from(raw)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
    .trim()
    .slice(0, 200)
  return title || undefined
}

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

/**
 * 把后台任务状态归一化为合法枚举。
 * SDK 偶尔上报非预期值（如 `patch.status` 非法），必须兜底避免整帧 SSE 校验失败。
 * @param raw 原始状态值
 * @param fallback 非法时的兜底状态
 * @returns 合法的任务状态
 */
function normalizeTaskStatus(
  raw: unknown,
  fallback: AgentTaskPartStatus = 'failed',
): AgentTaskPartStatus {
  return typeof raw === 'string' && TASK_PART_STATUSES.has(raw)
    ? (raw as AgentTaskPartStatus)
    : fallback
}

/**
 * 取单条 SDK 消息对应的 step message id；缺失时用后端自增 `step-${n}`。
 * @param raw 原始候选 id
 * @param nextSeq 自增序号生成函数
 * @returns 稳定可用的 step 标识
 */
function resolveStepMessageId(raw: unknown, nextSeq: () => number): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : `step-${nextSeq()}`
}

/**
 * 从 SDK `image` 内容块提取可展示的图片来源（base64 或 url）。
 * @param block 图片块（结构来自 SDK，字段宽松）
 * @returns `{ mediaType, source }`；不支持的来源返回 undefined
 */
function extractImageSource(
  block: unknown,
): Pick<AgentImagePart, 'mediaType' | 'source'> | undefined {
  if (!block || typeof block !== 'object') return undefined
  const source = (block as { source?: unknown }).source
  if (!source || typeof source !== 'object') return undefined
  const src = source as { type?: unknown; data?: unknown; url?: unknown; media_type?: unknown }
  const mediaType = src.media_type
  const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
  if (typeof mediaType !== 'string' || !(allowed as readonly string[]).includes(mediaType)) {
    return undefined
  }
  if (src.type === 'base64' && typeof src.data === 'string') {
    return {
      mediaType: mediaType as AgentImagePart['mediaType'],
      source: { type: 'base64', data: src.data },
    }
  }
  if (src.type === 'url' && typeof src.url === 'string' && src.url) {
    return {
      mediaType: mediaType as AgentImagePart['mediaType'],
      source: { type: 'url', url: src.url },
    }
  }
  return undefined
}

/** 把 `tool_result.content` 解析为「文本预览 + 内嵌图片」两部分 */
function extractToolResultContent(content: ToolResultContentBlock['content']): {
  preview: string
  text: string
  images: AgentImagePart['source'][]
  imagesWithType: Array<Pick<AgentImagePart, 'mediaType' | 'source'>>
} {
  if (typeof content === 'string' || !Array.isArray(content)) {
    const rawText = typeof content === 'string' ? content : ''
    return {
      preview: truncatePreview(rawText),
      text: rawText,
      images: [],
      imagesWithType: [],
    }
  }
  const textParts: string[] = []
  const imagesWithType: Array<Pick<AgentImagePart, 'mediaType' | 'source'>> = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof (block as TextContentBlock).text === 'string') {
      textParts.push((block as TextContentBlock).text)
    } else if (block.type === 'image') {
      const extracted = extractImageSource(block)
      if (extracted) imagesWithType.push(extracted)
      else textParts.push('[image]')
    } else {
      textParts.push(`[${String(block.type ?? 'unknown')}]`)
    }
  }
  const joined = textParts.join('\n')
  return {
    preview: truncatePreview(joined),
    text: joined,
    images: imagesWithType.map((item) => item.source),
    imagesWithType,
  }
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

/** 编辑重发时目标消息不存在（或不属于该会话）抛出的业务错误 */
export class AgentMessageNotFoundError extends Error {
  constructor(messageId: string) {
    super(`消息不存在：${messageId}`)
    this.name = 'AgentMessageNotFoundError'
  }
}

/** 编辑重发时目标消息不是用户消息抛出的业务错误 */
export class AgentMessageNotEditableError extends Error {
  constructor(messageId: string) {
    super(`仅支持编辑用户消息：${messageId}`)
    this.name = 'AgentMessageNotEditableError'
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
  /** 深度思考配置（由 `agentThinkingMode` 推导），透传给 SDK */
  readonly thinking?: ThinkingConfig
  readonly resumeSessionId?: string
  readonly priorUsage?: AgentSessionUsage
  readonly priorMessages: AgentMessage[]
  /** 是否在首轮提示词中注入 SQLite 历史摘要（编辑重发重置 SDK 上下文时置 true） */
  readonly includePriorHistory?: boolean
  readonly activeTurn: ActiveTurnState
}

/** 单会话运行期内存状态 */
export interface ActiveTurnState {
  sessionId: string
  assistantMessageId: string
  abortController: AbortController
  handle?: AgentSdkQueryHandle
  aborted: boolean
  abortReason?: string
  /** 已进入的轮次终态类型；一旦置位，本轮不再发送任何 `part` / `part_delta` 事件 */
  terminalEvent?: 'turn_done' | 'turn_error' | 'turn_aborted'
  /** 全量工具调用索引（运行期内存 Map，便于审批/恢复扫描） */
  toolCalls: Map<string, AgentToolCall>
  /** 有序消息片段（权威顺序；与落盘 `assistantMessage.parts` 一致） */
  parts: AgentMessagePart[]
  /** part id → 数组下标，用于 upsert 定位 */
  partIndexById: Map<string, number>
  /** 下一个可分配的顺序下标 */
  nextPartIndex: number
  /** 当前正在流式接收的 content block 缓冲（按 SDK index） */
  blockBuffers: Map<
    number,
    {
      kind: 'thinking' | 'text' | 'tool'
      partId: string
      raw: string
      startedAt: number
      /** 文本 part 是否已经发出 `part`（用于避免空片段） */
      created: boolean
      /** 工具输入 JSON 增量（仅 kind='tool'） */
      partialJson: string
      /** 对应的 toolUseId（仅 kind='tool'） */
      toolUseId?: string
    }
  >
  /** 已开启但未闭合的 reasoning（关闭时写 durationMs） */
  openReasonings: Map<string, { startedAt: number }>
  /** 当前 `stream_event` step 对应的 SDK message id（`message_start` 时写入，用于推导 part id） */
  streamStepMessageId?: string
  /**
   * 最近一个经 `stream_event` 产出 reasoning 的 step 的流式标记（用于 assistant 回放去重，BUG-02）。
   * `content_block_stop` / `message_stop` 后仍保留，直到被对应的 `assistant` 完整消息消费，
   * 从而不依赖 `message_start` / `msg.message.id` 一定存在。
   */
  lastStreamedReasoningStep?: {
    /** 该 step 各流式 thinking 片段 partId（thinking_delta 累积到 parts 的 text） */
    thinkingPartIds: string[]
    /** 该 step 是否流式产出了 redacted_thinking */
    hasRedacted: boolean
  }
  /** 全局图像序号（超大 base64 替换为 notice 时使用） */
  nextImageOmittedSeq: number
  /** 本次轮次内的读取/写入延迟队列，便于终态统一落盘 */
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
      const toolCalls = collectMessageToolCalls(msg)
      const toolNote =
        toolCalls.length > 0
          ? ` [工具: ${toolCalls.map((tc) => `${tc.toolName}:${tc.status}`).join(', ')}]`
          : ''
      const text = collectMessageText(msg)
      return `- ${roleLabel}${cardNote}${toolNote}: ${truncatePreview(text || '(空)', 300)}`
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
 * 把深度思考模式映射为 SDK `ThinkingConfig`。
 * @param mode 配置的思考模式
 * @returns SDK 可直接消费的 `ThinkingConfig`
 */
function toThinkingConfig(mode: 'adaptive' | 'disabled'): ThinkingConfig {
  return mode === 'disabled' ? { type: 'disabled' } : { type: 'adaptive' }
}

/**
 * 小熊 Agent 会话执行编排器。
 *
 * 职责：
 * - 单会话串行防重入（跨会话互不阻塞）；
 * - 实时拉取引用卡片快照并落盘用户/助手消息；
 * - 桥接 SDK 消息流（16 种 Message / 6 种 ContentBlock / 6 种 stream_event）与 HTTP SSE 事件（6 类 part 协议）；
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

    const activeTurn = this.createActiveTurnState(sessionId)
    this.activeTurns.set(sessionId, activeTurn)

    try {
      const citedCards =
        input.cardIds.length > 0 ? await this.deps.loadStoryContextCardsByIds(input.cardIds) : []

      const userMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'user',
        parts: buildUserMessageParts(input.content, sessionId),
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
        parts: [],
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
        thinking: toThinkingConfig(config.thinkingMode),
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
   * 编辑指定用户消息并准备重新发送的轮次：截断该消息及其之后的全部历史、重置底层 SDK 上下文，
   * 再以编辑后的内容追加新的用户消息与流式助手占位消息。
   * 必须在 `reply.hijack()` 之前调用，以便校验失败直接返回标准 JSON HTTP 状态码。
   *
   * @param sessionId 目标会话 ID
   * @param messageId 要编辑的用户消息 ID
   * @param input 编辑后的消息正文与引用卡片 ID 列表
   * @returns 待流式执行的轮次上下文
   * @throws AgentSessionBusyError 会话正在生成或等待审批
   * @throws AgentSessionNotFoundError 会话不存在
   * @throws AgentMessageNotFoundError 目标消息不存在
   * @throws AgentMessageNotEditableError 目标消息不是用户消息
   * @throws AgentApiKeyMissingError 未配置 API Key
   */
  async prepareEditedTurn(
    sessionId: string,
    messageId: string,
    input: SendAgentMessageInput,
  ): Promise<PreparedAgentTurn> {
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

    const targetIndex = detail.messages.findIndex((item) => item.id === messageId)
    const targetMessage = targetIndex >= 0 ? detail.messages[targetIndex] : undefined
    if (!targetMessage) {
      throw new AgentMessageNotFoundError(messageId)
    }
    if (targetMessage.role !== 'user') {
      throw new AgentMessageNotEditableError(messageId)
    }

    const config = await resolveAgentConfig(this.deps.appSettings, this.deps.env)
    if (!config.hasApiKey || !config.apiKey) {
      throw new AgentApiKeyMissingError()
    }

    // 同步抢占单会话串行锁，防止并发请求在异步拉取卡片期间穿透
    if (this.activeTurns.has(sessionId)) {
      throw new AgentSessionBusyError(sessionId)
    }

    const activeTurn = this.createActiveTurnState(sessionId)
    this.activeTurns.set(sessionId, activeTurn)

    try {
      const citedCards =
        input.cardIds.length > 0 ? await this.deps.loadStoryContextCardsByIds(input.cardIds) : []
      // 截断目标消息及其之后的历史，并重置 sdkSessionId/usage（底层 SDK 上下文无法回退）。
      const truncated = await this.deps.sessions.truncateMessagesFrom(sessionId, messageId)
      if (!truncated) {
        throw new AgentMessageNotFoundError(messageId)
      }
      const priorMessages = detail.messages.slice(0, targetIndex)

      const userMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'user',
        parts: buildUserMessageParts(input.content, sessionId),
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
        parts: [],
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
        thinking: toThinkingConfig(config.thinkingMode),
        priorMessages,
        includePriorHistory: true,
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

    const activeTurn = this.createActiveTurnState(sessionId)
    this.activeTurns.set(sessionId, activeTurn)

    const trimmedInstructions = instructions?.trim()
    const commandText = trimmedInstructions ? `/compact ${trimmedInstructions}` : '/compact'

    try {
      const userMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'user',
        parts: buildUserMessageParts(commandText, sessionId),
        citedCards: [],
        status: 'done',
      })
      await this.deps.sessions.updateSession(sessionId, { status: 'streaming' })
      const assistantMessage = await this.deps.sessions.appendMessage(sessionId, {
        role: 'assistant',
        parts: [],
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
        thinking: toThinkingConfig(config.thinkingMode),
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
          await this.finalizeAbortedTurn(activeTurn, safeEmit)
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
        : buildAgentPrompt(
            collectMessageText(prepared.userMessage),
            prepared.citedCards,
            prepared.includePriorHistory ? prepared.priorMessages : undefined,
          )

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
          collectMessageText(prepared.userMessage),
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
        await this.finalizeAbortedTurn(activeTurn, safeEmit)
        return
      }

      let persistedUsage = clearCompactingFlag(outcome.usage ?? activeTurn.latestUsage)

      if (outcome.errorMessage) {
        this.finalizeTurnPartsError(activeTurn)
        finalAssistantMessage = await this.deps.sessions.updateMessage(assistantMessage.id, {
          parts: activeTurn.parts,
          status: 'aborted',
        })
        finalSession = await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(outcome.sdkSessionId ? { sdkSessionId: outcome.sdkSessionId } : {}),
          ...(persistedUsage ? { usage: persistedUsage } : {}),
        })
        this.markTerminal(activeTurn, 'turn_error')
        const finalizedAssistant =
          finalAssistantMessage ??
          (await this.buildAssistantSnapshot(activeTurn, assistantMessage, 'aborted'))
        safeEmit({
          type: 'turn_error',
          sessionId,
          messageId: assistantMessage.id,
          code: outcome.errorCode ?? 'AGENT_EXECUTION_ERROR',
          message: outcome.errorMessage,
          assistantMessage: finalizedAssistant,
          ...(finalSession ? { session: finalSession } : {}),
        })
        return
      }

      if (isCompact && !assistantText.trim()) {
        const preTokens = outcome.compactPreTokens ?? prepared.priorUsage?.contextUsed
        const summary = formatCompactSummaryText('已完成上下文压缩', preTokens, persistedUsage)
        assistantText = summary
        this.emitTextPartAppend(activeTurn, summary, safeEmit)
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
          await this.finalizeAbortedTurn(activeTurn, safeEmit)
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
          this.emitTextPartAppend(activeTurn, appended, safeEmit)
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

      // 终态闭合：所有未完成片段先收敛为 done/终态，再落盘，最后才发 turn_done
      finalAssistantMessage = await this.finalizeTurnDone(activeTurn, assistantMessage, safeEmit)
      finalSession =
        (await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(outcome.sdkSessionId ? { sdkSessionId: outcome.sdkSessionId } : {}),
          ...(persistedUsage ? { usage: persistedUsage } : {}),
        })) ?? (await this.deps.sessions.getSession(sessionId))

      if (finalSession) {
        this.markTerminal(activeTurn, 'turn_done')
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
        await this.finalizeAbortedTurn(activeTurn, safeEmit)
      } else {
        const message = error instanceof Error ? error.message : String(error)
        this.finalizeTurnPartsError(activeTurn)
        const updatedMsg =
          (await this.deps.sessions.updateMessage(assistantMessage.id, {
            parts: activeTurn.parts,
            status: 'aborted',
          })) ?? (await this.buildAssistantSnapshot(activeTurn, assistantMessage, 'aborted'))
        const updatedSession = await this.deps.sessions.updateSession(sessionId, {
          status: 'idle',
          ...(activeTurn.latestUsage ? { usage: activeTurn.latestUsage } : {}),
        })
        this.markTerminal(activeTurn, 'turn_error')
        safeEmit({
          type: 'turn_error',
          sessionId,
          messageId: assistantMessage.id,
          code: 'AGENT_RUNTIME_ERROR',
          message,
          assistantMessage: updatedMsg,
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

  /** 创建单会话运行期状态（初始化 parts / 缓冲等新协议字段） */
  private createActiveTurnState(sessionId: string): ActiveTurnState {
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    return {
      sessionId,
      assistantMessageId: '',
      abortController: new AbortController(),
      aborted: false,
      toolCalls: new Map(),
      parts: [],
      partIndexById: new Map(),
      nextPartIndex: 0,
      blockBuffers: new Map(),
      openReasonings: new Map(),
      nextImageOmittedSeq: 0,
      donePromise,
      resolveDone,
    }
  }

  /** 将轮次标记为已进入终态：此后禁止再发送任何 `part` / `part_delta` 事件 */
  private markTerminal(activeTurn: ActiveTurnState, kind: ActiveTurnState['terminalEvent']): void {
    if (!activeTurn.terminalEvent) {
      activeTurn.terminalEvent = kind
    }
  }

  /**
   * 消费 SDK 自动生成的会话标题：仅在会话仍使用默认标题时落库并广播 SSE。
   * 用户已手动重命名的会话不会被覆盖；标题写入失败不阻断对话主流程。
   *
   * @param sessionId 目标会话 ID
   * @param rawTitle SDK 上报的标题原文
   * @param emit SSE 推送回调
   * @returns 成功应用新标题返回 true，否则返回 false
   */
  private async applyGeneratedTitle(
    sessionId: string,
    rawTitle: unknown,
    emit: AgentSseEmitter,
  ): Promise<boolean> {
    const title = normalizeGeneratedTitle(rawTitle)
    if (!title) return false
    try {
      const session = await this.deps.sessions.getSession(sessionId)
      if (!session) return false
      const currentTitle = session.title.trim()
      if (!DEFAULT_SESSION_TITLES.has(currentTitle) || currentTitle === title) return false
      const updated = await this.deps.sessions.updateSession(sessionId, { title })
      if (!updated) return false
      emit({ type: 'session_title', sessionId, title: updated.title })
      return true
    } catch {
      // 标题生成属于增强能力，存储异常时静默跳过，交由轮次终态事件回写会话
      return false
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
      // 上下文压缩开始：插入/更新 compacting notice 片段
      this.setCompactingNotice(activeTurn, true, emit)
    }

    let assistantText = ''
    let stepStreamedText = ''
    let currentStreamMessageId: string | undefined
    let lastAssistantStepText = ''
    let stepSeq = 0
    const emittedTextByMessageId = new Map<string, string>()
    let hasProducedOutput = false
    let capturedSdkSessionId: string | undefined
    let compactPreTokens: number | undefined
    let errorCode: string | undefined
    let errorMessage: string | undefined

    const nextStepSeq = (): number => {
      stepSeq += 1
      return stepSeq
    }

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
        ...(prepared.thinking ? { thinking: prepared.thinking } : {}),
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

        // SDK 自动生成标题（ai-title / topic）：仅首次落库并即时推送给前端
        if (msg.type === 'ai-title' || msg.type === 'topic') {
          await this.applyGeneratedTitle(
            sessionId,
            msg.type === 'ai-title' ? msg.aiTitle : msg.topic,
            emit,
          )
          continue
        }

        if (msg.type === 'stream_event') {
          const textDelta = this.handleStreamEvent(activeTurn, msg.event, {
            nextStepSeq,
            emit,
            onStepStart: (stepMsgId) => {
              currentStreamMessageId = stepMsgId
              stepStreamedText = ''
            },
          })
          if (textDelta) {
            hasProducedOutput = true
            stepStreamedText += textDelta
            assistantText += textDelta
            if (currentStreamMessageId) {
              emittedTextByMessageId.set(currentStreamMessageId, stepStreamedText)
            }
          }
          continue
        }

        if (msg.type === 'system') {
          if (msg.subtype === 'compact_boundary') {
            hasProducedOutput = true
            const preTokens = (msg as { compact_metadata?: { pre_tokens?: unknown } })
              .compact_metadata?.pre_tokens
            if (typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens >= 0) {
              compactPreTokens = Math.trunc(preTokens)
            }
            // 压缩边界到达：收起 compacting 提示
            this.setCompactingNotice(activeTurn, false, emit, COMPACTING_TEXT_DONE)
            continue
          }
          if (msg.subtype === 'status') {
            const status = (msg as { status?: unknown }).status
            if (status === 'compacting') {
              hasProducedOutput = true
              this.setCompactingNotice(activeTurn, true, emit)
            } else if (status === null || status === undefined) {
              this.setCompactingNotice(activeTurn, false, emit, COMPACTING_TEXT_DONE)
            }
            continue
          }
          if (msg.subtype === 'task_started') {
            hasProducedOutput = true
            this.handleTaskStarted(activeTurn, msg as unknown as SystemTaskMessage, emit)
            continue
          }
          if (msg.subtype === 'task_progress') {
            hasProducedOutput = true
            this.handleTaskProgress(activeTurn, msg as unknown as SystemTaskMessage, emit)
            continue
          }
          if (msg.subtype === 'task_updated') {
            hasProducedOutput = true
            this.handleTaskUpdated(activeTurn, msg as unknown as SystemTaskMessage, emit)
            continue
          }
          if (msg.subtype === 'task_notification') {
            hasProducedOutput = true
            this.handleTaskNotification(activeTurn, msg as unknown as SystemTaskMessage, emit)
            continue
          }
          // init / 未知 subtype：忽略（不产生 UI）
          continue
        }

        if (msg.type === 'assistant') {
          const processed = await this.handleAssistantMessage(activeTurn, msg, {
            lastAssistantStepText,
            emittedTextByMessageId,
            stepStreamedText,
            emit,
          })
          assistantText += processed.deltaText
          if (processed.fullBlockText) {
            lastAssistantStepText = processed.fullBlockText
          }
          if (processed.deltaText) hasProducedOutput = true
          stepStreamedText = ''
          currentStreamMessageId = undefined
          continue
        }

        if (msg.type === 'user') {
          lastAssistantStepText = ''
          stepStreamedText = ''
          currentStreamMessageId = undefined
          if (Array.isArray(msg.message.content)) {
            for (const block of msg.message.content) {
              if (block.type === 'tool_result') {
                hasProducedOutput = true
                await this.recordToolResult(activeTurn, block, emit)
              } else if (block.type === 'image') {
                const extracted = extractImageSource(block)
                if (extracted) {
                  hasProducedOutput = true
                  this.appendImagePart(
                    activeTurn,
                    `img:user:${activeTurn.nextPartIndex + 1}`,
                    extracted.mediaType,
                    extracted.source,
                    emit,
                  )
                }
              }
            }
          }
          continue
        }

        if (msg.type === 'tool_progress') {
          const progressMsg = msg as unknown as {
            tool_use_id?: unknown
            elapsed_time_seconds?: unknown
          }
          const toolUseId =
            typeof progressMsg.tool_use_id === 'string' ? progressMsg.tool_use_id : ''
          const elapsed = progressMsg.elapsed_time_seconds
          if (
            toolUseId &&
            typeof elapsed === 'number' &&
            Number.isFinite(elapsed) &&
            elapsed >= 0
          ) {
            const toolCall = activeTurn.toolCalls.get(toolUseId)
            if (toolCall) {
              toolCall.elapsedSeconds = elapsed
              this.upsertToolPart(activeTurn, toolCall, emit)
              await this.persistParts(activeTurn)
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
              this.emitTextPartAppend(activeTurn, msg.result, emit)
            }
            this.setCompactingNotice(activeTurn, false, emit, COMPACTING_TEXT_DONE)
          } else {
            this.setCompactingNotice(activeTurn, false, emit, '上下文压缩未完成')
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

  // ---------------------------------------------------------------------------
  // parts 组装：upsertPart / emitPartDelta / closeReasoning 及各类 SDK 消息处理
  // ---------------------------------------------------------------------------

  /**
   * 全量 upsert 片段：按 `part.id` 命中则原位替换（保持原 index，不重排）；否则追加并分配新 index。
   * `{ emit: true }` 时在当前轮次尚未进入终态时发出 `part` 事件。
   */
  private upsertPart(
    activeTurn: ActiveTurnState,
    part: AgentMessagePart,
    options: { emit?: AgentSseEmitter } = {},
  ): number {
    const existingIndex = activeTurn.partIndexById.get(part.id)
    let index: number
    if (existingIndex !== undefined) {
      activeTurn.parts[existingIndex] = part
      index = existingIndex
    } else {
      index = activeTurn.nextPartIndex
      activeTurn.nextPartIndex += 1
      activeTurn.partIndexById.set(part.id, index)
      activeTurn.parts.push(part)
    }
    if (options.emit && !activeTurn.terminalEvent) {
      options.emit({
        type: 'part',
        sessionId: activeTurn.sessionId,
        messageId: activeTurn.assistantMessageId,
        index,
        part,
      })
    }
    return index
  }

  /**
   * 发送 `part_delta` 事件并同步更新内存 `part.text`。
   * 服务端保证同一 `partId` 的 `part` 创建事件先于其 `part_delta` 发出（调用方先按需 upsert）。
   */
  private emitPartDelta(
    activeTurn: ActiveTurnState,
    partId: string,
    delta: string,
    options: { emit: AgentSseEmitter },
  ): void {
    if (!delta) return
    if (activeTurn.terminalEvent) return
    const index = activeTurn.partIndexById.get(partId)
    if (index !== undefined) {
      const part = activeTurn.parts[index]
      if (part && 'text' in part && typeof part.text === 'string') {
        activeTurn.parts[index] = { ...part, text: part.text + delta } as AgentMessagePart
      }
    }
    options.emit({
      type: 'part_delta',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      partId,
      delta,
    })
  }

  /**
   * 关闭一个 reasoning 片段：写 `status` / `finishedAt` / `durationMs` 并 upsert + emit。
   * @param status 终态：done / error / aborted
   */
  private closeReasoning(
    activeTurn: ActiveTurnState,
    partId: string,
    status: AgentReasoningPart['status'],
    emit: AgentSseEmitter,
  ): void {
    const index = activeTurn.partIndexById.get(partId)
    if (index === undefined) return
    const existing = activeTurn.parts[index]
    if (!existing || existing.type !== 'reasoning') return
    if (existing.status !== 'streaming') {
      activeTurn.openReasonings.delete(partId)
      return
    }
    const openInfo = activeTurn.openReasonings.get(partId)
    const now = Date.now()
    const startedAtMs = openInfo?.startedAt ?? Date.parse(existing.startedAt)
    const durationMs = Number.isFinite(startedAtMs) ? Math.max(0, now - startedAtMs) : undefined
    const finishedAt = new Date(now).toISOString()
    const closed: AgentReasoningPart = {
      ...existing,
      status,
      finishedAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
    activeTurn.openReasonings.delete(partId)
    this.upsertPart(activeTurn, closed, { emit })
  }

  /**
   * 处理 SDK `stream_event`（6 种事件 × 4 种 delta）。
   * @returns 是否产生了流式文本增量（用于调用方更新去重映射）
   */
  private handleStreamEvent(
    activeTurn: ActiveTurnState,
    event: unknown,
    ctx: {
      nextStepSeq: () => number
      emit: AgentSseEmitter
      onStepStart: (stepMsgId: string) => void
    },
  ): string | undefined {
    const { emit } = ctx
    const evt = (event ?? {}) as { type?: string; [key: string]: unknown }

    if (evt.type === 'message_start') {
      const startMessage = (evt as { message?: { id?: unknown } }).message
      const stepMsgId = resolveStepMessageId(startMessage?.id, ctx.nextStepSeq)
      activeTurn.blockBuffers.clear()
      activeTurn.openReasonings.clear()
      // 记录当前 step 的 SDK message id，供后续 content_block_* 推导 part id
      activeTurn.streamStepMessageId = stepMsgId
      // 进入新 step：重置该 step 的流式 reasoning 标记
      activeTurn.lastStreamedReasoningStep = undefined
      ctx.onStepStart(stepMsgId)
      return undefined
    }

    if (evt.type === 'content_block_start') {
      const index = typeof evt.index === 'number' ? evt.index : 0
      const block = (evt.content_block ?? {}) as { type?: string; [key: string]: unknown }
      const stepMsgId =
        activeTurn.streamStepMessageId ?? resolveStepMessageId(undefined, ctx.nextStepSeq)
      activeTurn.streamStepMessageId = stepMsgId
      const startedAt = Date.now()
      const startedAtIso = new Date(startedAt).toISOString()

      if (block.type === 'text') {
        const partId = `t:${stepMsgId}:${index}`
        activeTurn.blockBuffers.set(index, {
          kind: 'text',
          partId,
          raw: '',
          startedAt,
          created: false,
          partialJson: '',
        })
        // 暂不发事件，等首个 text_delta 时再创建（避免空片段）
        return undefined
      }

      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        const isRedacted = block.type === 'redacted_thinking'
        const partId = `r:${stepMsgId}:${index}`
        const reasoning: AgentReasoningPart = {
          type: 'reasoning',
          id: partId,
          text: '',
          status: 'streaming',
          ...(isRedacted ? { redacted: true } : {}),
          startedAt: startedAtIso,
        }
        this.upsertPart(activeTurn, reasoning, { emit })
        activeTurn.openReasonings.set(partId, { startedAt })
        // 记录本 step 已通过流式产出 reasoning，供后续 assistant 回放去重（BUG-02）
        if (!activeTurn.lastStreamedReasoningStep) {
          activeTurn.lastStreamedReasoningStep = { thinkingPartIds: [], hasRedacted: false }
        }
        if (isRedacted) {
          activeTurn.lastStreamedReasoningStep.hasRedacted = true
        } else {
          activeTurn.lastStreamedReasoningStep.thinkingPartIds.push(partId)
        }
        activeTurn.blockBuffers.set(index, {
          kind: 'thinking',
          partId,
          raw: '',
          startedAt,
          created: true,
          partialJson: '',
        })
        return undefined
      }

      if (block.type === 'tool_use') {
        // tool_use 的 content_block_stop 需要补全 paramsPreview，因此通过异步 tick 延后登记，
        // 与 recordToolUseStart 的异步去重合并语义保持一致（并行会话互不干扰）。
        const toolBlock = block as unknown as ToolUseContentBlock
        const toolUseId = String(toolBlock.id)
        activeTurn.blockBuffers.set(index, {
          kind: 'tool',
          partId: toolUseId,
          raw: '',
          startedAt,
          created: true,
          partialJson: '',
          toolUseId,
        })
        queueMicrotask(() => {
          void this.recordToolUseStart(activeTurn, {
            id: toolUseId,
            name: String(toolBlock.name),
            input: (toolBlock.input as Record<string, unknown>) ?? {},
          })
        })
        return undefined
      }

      return undefined
    }

    if (evt.type === 'content_block_delta') {
      const index = typeof evt.index === 'number' ? evt.index : 0
      const delta = (evt.delta ?? {}) as { type?: string; [key: string]: unknown }
      const buffer = activeTurn.blockBuffers.get(index)

      if (delta.type === 'text_delta') {
        const text = typeof delta.text === 'string' ? delta.text : ''
        if (!text) return undefined
        const stepMsgId = activeTurn.streamStepMessageId ?? 'step-0'
        const partId = buffer?.partId ?? `t:${stepMsgId}:${index}`
        if (!buffer) {
          activeTurn.blockBuffers.set(index, {
            kind: 'text',
            partId,
            raw: '',
            startedAt: Date.now(),
            created: false,
            partialJson: '',
          })
        }
        const activeBuffer = activeTurn.blockBuffers.get(index)
        if (!activeBuffer) return undefined
        if (!activeBuffer.created) {
          const part: AgentTextPart = { type: 'text', id: partId, text: '' }
          this.upsertPart(activeTurn, part, { emit })
          activeBuffer.created = true
        }
        this.emitPartDelta(activeTurn, partId, text, { emit })
        return text
      }

      if (delta.type === 'thinking_delta') {
        const thinking = typeof delta.thinking === 'string' ? delta.thinking : ''
        if (!thinking || !buffer) return undefined
        // emitPartDelta 已同步把 delta 累积到 reasoning part 的 text 上（去重时可与 assistant.thinking 比对）
        this.emitPartDelta(activeTurn, buffer.partId, thinking, { emit })
        return undefined
      }

      if (delta.type === 'signature_delta') {
        // 签名不展示、不落盘
        return undefined
      }

      if (delta.type === 'input_json_delta') {
        if (!buffer) return undefined
        const partial = typeof delta.partial_json === 'string' ? delta.partial_json : ''
        if (partial) buffer.partialJson += partial
        // 不逐片发事件，等待 content_block_stop 解析后补全 toolCall
        return undefined
      }

      return undefined
    }

    if (evt.type === 'content_block_stop') {
      const index = typeof evt.index === 'number' ? evt.index : 0
      const buffer = activeTurn.blockBuffers.get(index)
      if (!buffer) return undefined
      if (buffer.kind === 'thinking') {
        this.closeReasoning(activeTurn, buffer.partId, 'done', emit)
      } else if (buffer.kind === 'tool') {
        const toolUseId = buffer.toolUseId ?? buffer.partId
        if (buffer.partialJson.trim()) {
          const parsed = this.tryParseToolInput(buffer.partialJson)
          if (parsed) {
            const toolCall = activeTurn.toolCalls.get(toolUseId)
            if (toolCall) {
              const paramsPreview = formatParamsPreview(parsed)
              if (paramsPreview !== '{}' || toolCall.paramsPreview === '{}') {
                toolCall.paramsPreview = paramsPreview
              }
              this.upsertToolPart(activeTurn, toolCall, emit)
            }
          }
        }
      }
      activeTurn.blockBuffers.delete(index)
      return undefined
    }

    if (evt.type === 'message_stop') {
      // 结束当前 step：未闭合的 reasoning 按 done 关闭
      for (const partId of [...activeTurn.openReasonings.keys()]) {
        this.closeReasoning(activeTurn, partId, 'done', emit)
      }
      activeTurn.blockBuffers.clear()
      activeTurn.streamStepMessageId = undefined
      return undefined
    }

    // message_delta 等其他事件不产生 UI
    return undefined
  }

  /**
   * 尝试解析累积的 `input_json_delta` 文本为工具入参对象。
   * 空串返回 undefined；半成品/非法 JSON 返回 undefined，不阻断流程。
   */
  private tryParseToolInput(partialJson: string): Record<string, unknown> | undefined {
    const trimmed = partialJson.trim()
    if (!trimmed) return undefined
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * 完整处理 SDK `assistant` 消息的全部内容块（text 去重、tool_use 补建、thinking/redacted_thinking/image）。
   */
  private async handleAssistantMessage(
    activeTurn: ActiveTurnState,
    msg: Extract<Message, { type: 'assistant' }>,
    ctx: {
      lastAssistantStepText: string
      emittedTextByMessageId: Map<string, string>
      stepStreamedText: string
      emit: AgentSseEmitter
    },
  ): Promise<{ deltaText: string; fullBlockText: string }> {
    const { emit } = ctx
    const contentId =
      typeof (msg.message as { id?: unknown }).id === 'string'
        ? (msg.message as { id?: string }).id
        : undefined
    const stepMsgId = contentId ?? 'assistant'
    let fullBlockText = ''
    let deltaText = ''

    const blocks = Array.isArray(msg.message.content) ? msg.message.content : []
    let imageSeq = 0
    // BUG-02 去重：同一 step 已通过 stream_event 产出 reasoning 时，assistant 回放不得再补发副本。
    // 以「当前最近一次流式 step 的标记」为准（不依赖 message_start/msg.message.id 是否存在），
    // 且每个块只消费一次匹配，支持同一步多个 thinking / redacted 片段。
    const streamedStep = activeTurn.lastStreamedReasoningStep
    const consumedThinkingIds = new Set<string>()
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') {
        fullBlockText += (block as TextContentBlock).text
      } else if (block.type === 'tool_use') {
        await this.recordToolUseStart(activeTurn, block as ToolUseContentBlock)
      } else if (block.type === 'thinking') {
        const thinking = (block as { thinking?: string }).thinking ?? ''
        if (this.consumeStreamedThinking(activeTurn, streamedStep, thinking, consumedThinkingIds)) {
          // 命中的流式 reasoning 片段已由 stream_event 产出：跳过非流式补发
          continue
        }
        this.emitNonStreamingReasoning(activeTurn, thinking, false, emit)
      } else if (block.type === 'redacted_thinking') {
        if (this.consumeStreamedRedacted(activeTurn, streamedStep)) {
          continue
        }
        this.emitNonStreamingReasoning(activeTurn, '', true, emit)
      } else if (block.type === 'image') {
        const extracted = extractImageSource(block)
        if (extracted) {
          // 同一 assistant 消息内可能有多张图片：使用独立递增序号，保证 part id 唯一
          this.appendImagePart(
            activeTurn,
            `img:${stepMsgId}:${imageSeq}`,
            extracted.mediaType,
            extracted.source,
            emit,
          )
          imageSeq += 1
        }
      }
    }

    if (fullBlockText) {
      const alreadyForMsg = contentId ? (ctx.emittedTextByMessageId.get(contentId) ?? '') : ''
      let deltaToEmit = ''
      if (alreadyForMsg) {
        if (fullBlockText.startsWith(alreadyForMsg)) {
          deltaToEmit = fullBlockText.slice(alreadyForMsg.length)
        }
      } else if (ctx.stepStreamedText.length > 0) {
        if (fullBlockText.startsWith(ctx.stepStreamedText)) {
          deltaToEmit = fullBlockText.slice(ctx.stepStreamedText.length)
        } else if (!ctx.stepStreamedText.includes(fullBlockText)) {
          deltaToEmit = fullBlockText
        }
      } else if (fullBlockText !== ctx.lastAssistantStepText) {
        deltaToEmit = fullBlockText
      }

      if (deltaToEmit) {
        deltaText += deltaToEmit
        this.emitTextPartAppend(activeTurn, deltaToEmit, emit)
      }
      if (contentId) ctx.emittedTextByMessageId.set(contentId, fullBlockText)
    }

    // 本 step 的流式 reasoning 标记已被本次 assistant 回放消费，清除以免影响后续 step
    if (streamedStep) {
      activeTurn.lastStreamedReasoningStep = undefined
    }

    return { deltaText, fullBlockText }
  }

  /**
   * BUG-02 去重：判断 assistant 回放的 `thinking` 块是否已由流式阶段产出对应 reasoning 片段。
   * 先按文本精确匹配（已经 emitPartDelta 累积到 reasoning.text）；文本无法比对时（例如只收到
   * content_block_start 无 delta）按顺序消费流式 thinking 片段。匹配成功则记录该流式片段已被消费。
   * @param activeTurn 当前轮次状态
   * @param streamedStep 最近一次流式 step 的 reasoning 标记（可能为 undefined）
   * @param thinking assistant 回放块里的思考文本
   * @param consumed 本次 assistant 回放已消费的流式片段 id 集合
   * @returns 流式阶段已产出对应 reasoning 则返回 true（跳过补发）
   */
  private consumeStreamedThinking(
    activeTurn: ActiveTurnState,
    streamedStep: ActiveTurnState['lastStreamedReasoningStep'],
    thinking: string,
    consumed: Set<string>,
  ): boolean {
    if (!streamedStep || streamedStep.thinkingPartIds.length === 0) return false
    const candidates = streamedStep.thinkingPartIds.filter((id) => !consumed.has(id))
    if (candidates.length === 0) return false

    const textOf = (partId: string): string | undefined => {
      const index = activeTurn.partIndexById.get(partId)
      const part = index === undefined ? undefined : activeTurn.parts[index]
      return part && part.type === 'reasoning' ? part.text : undefined
    }

    // 1) 文本精确匹配（同一思考文本可能重复内容，按顺序取首个未消费匹配）
    const trimmedThinking = thinking.trim()
    if (trimmedThinking) {
      const exact = candidates.find((id) => {
        const text = textOf(id)
        return text !== undefined && text === thinking
      })
      if (exact) {
        consumed.add(exact)
        return true
      }
      const trimmedMatch = candidates.find((id) => {
        const text = textOf(id)
        return text !== undefined && text.trim() === trimmedThinking
      })
      if (trimmedMatch) {
        consumed.add(trimmedMatch)
        return true
      }
    }

    // 2) 流式片段尚未收到任何 delta（text 为空）：按顺序消费占位
    const empty = candidates.find((id) => {
      const text = textOf(id)
      return text === undefined || text === ''
    })
    if (empty) {
      consumed.add(empty)
      return true
    }
    return false
  }

  /**
   * BUG-02 去重：判断 assistant 回放的 `redacted_thinking` 块是否已由流式阶段产出。
   * @param activeTurn 当前轮次状态
   * @param streamedStep 最近一次流式 step 的 reasoning 标记
   * @returns 流式阶段已产出 redacted reasoning 则返回 true（跳过补发）
   */
  private consumeStreamedRedacted(
    activeTurn: ActiveTurnState,
    streamedStep: ActiveTurnState['lastStreamedReasoningStep'],
  ): boolean {
    if (!streamedStep?.hasRedacted) return false
    streamedStep.hasRedacted = false
    return true
  }

  /**
   * 非流式 `assistant.thinking` / `redacted_thinking` 块：一步到位生成并关闭 thinking 片段。
   */
  private emitNonStreamingReasoning(
    activeTurn: ActiveTurnState,
    thinkingText: string,
    redacted: boolean,
    emit: AgentSseEmitter,
  ): void {
    const stepSeq = activeTurn.nextPartIndex
    const partId = `r:assistant:${stepSeq}:${randomUUID().slice(0, 8)}`
    const startedAt = Date.now()
    const startedAtIso = new Date(startedAt).toISOString()
    const reasoning: AgentReasoningPart = {
      type: 'reasoning',
      id: partId,
      text: '',
      status: 'streaming',
      ...(redacted ? { redacted: true } : {}),
      startedAt: startedAtIso,
    }
    this.upsertPart(activeTurn, reasoning, { emit })
    if (!redacted && thinkingText) {
      this.emitPartDelta(activeTurn, partId, thinkingText, { emit })
    }
    activeTurn.openReasonings.set(partId, { startedAt })
    this.closeReasoning(activeTurn, partId, 'done', emit)
  }

  /**
   * 追加文本到当前“主文本片段”（用于 compact 摘要、result 文本兜底等无 partId 场景）。
   * 复用消息内最后一个 text 片段；不存在时新建 `t:aux:<n>` 片段并创建后发 delta。
   */
  private emitTextPartAppend(
    activeTurn: ActiveTurnState,
    text: string,
    emit: AgentSseEmitter,
  ): void {
    if (!text) return
    // 找到最后一个 text 片段
    let targetId: string | undefined
    for (let idx = activeTurn.parts.length - 1; idx >= 0; idx -= 1) {
      const part = activeTurn.parts[idx]
      if (part && part.type === 'text') {
        targetId = part.id
        break
      }
    }
    if (!targetId) {
      const seq = auxTextSeq.next()
      targetId = `t:aux:${seq}`
      this.upsertPart(activeTurn, { type: 'text', id: targetId, text: '' }, { emit })
    }
    this.emitPartDelta(activeTurn, targetId, text, { emit })
  }

  /**
   * 设置/更新上下文压缩提示片段 `notice:compacting`。
   */
  private setCompactingNotice(
    activeTurn: ActiveTurnState,
    running: boolean,
    emit: AgentSseEmitter,
    text?: string,
  ): void {
    const existingIndex = activeTurn.partIndexById.get(COMPACTING_NOTICE_ID)
    if (!running && existingIndex === undefined) return
    const notice: AgentNoticePart = {
      type: 'notice',
      id: COMPACTING_NOTICE_ID,
      kind: 'compacting',
      text: running ? COMPACTING_TEXT_RUNNING : (text ?? COMPACTING_TEXT_DONE),
      status: running ? 'running' : 'done',
    }
    this.upsertPart(activeTurn, notice, { emit })
  }

  /**
   * 处理 `system/task_started`：创建 running 的 task 片段。
   */
  private handleTaskStarted(
    activeTurn: ActiveTurnState,
    msg: SystemTaskMessage,
    emit: AgentSseEmitter,
  ): void {
    const taskId =
      typeof msg.task_id === 'string' && msg.task_id
        ? msg.task_id
        : `task-${activeTurn.nextPartIndex + 1}`
    const part: AgentTaskPart = {
      type: 'task',
      id: `task:${taskId}`,
      taskId,
      title: typeof msg.description === 'string' && msg.description ? msg.description : taskId,
      status: 'running',
    }
    this.upsertPart(activeTurn, part, { emit })
  }

  /**
   * 处理 `system/task_progress`：更新 task 片段的运行详情，保持 running。
   */
  private handleTaskProgress(
    activeTurn: ActiveTurnState,
    msg: SystemTaskMessage,
    emit: AgentSseEmitter,
  ): void {
    const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
    if (!taskId) return
    const existing = this.findTaskPart(activeTurn, taskId)
    const detailParts: string[] = []
    const lastTool = typeof msg.last_tool_name === 'string' ? msg.last_tool_name : undefined
    if (lastTool) detailParts.push(`最近工具：${lastTool}`)
    const usage = msg.usage as { tool_uses?: number; total_tokens?: number } | undefined
    if (usage && typeof usage.tool_uses === 'number')
      detailParts.push(`工具调用 ${usage.tool_uses} 次`)
    if (usage && typeof usage.total_tokens === 'number')
      detailParts.push(`已用 ${usage.total_tokens} tokens`)
    const workflowProgress = msg.workflow_progress
    if (Array.isArray(workflowProgress) && workflowProgress.length > 0) {
      detailParts.push(`工作流阶段 ${workflowProgress.length} 项`)
    }
    const detail = detailParts.join(' | ')
    if (existing) {
      if (existing.status !== 'running' && TASK_PART_TERMINAL_STATUSES.has(existing.status)) {
        // 已终态不再回退
        return
      }
      const updated: AgentTaskPart = {
        ...existing,
        status: 'running',
        ...(detail ? { detail } : {}),
      }
      this.upsertPart(activeTurn, updated, { emit })
    } else {
      const title =
        typeof msg.description === 'string' && msg.description ? msg.description : taskId
      this.upsertPart(
        activeTurn,
        {
          type: 'task',
          id: `task:${taskId}`,
          taskId,
          title,
          status: 'running',
          ...(detail ? { detail } : {}),
        },
        { emit },
      )
    }
  }

  /**
   * 处理 `system/task_updated`：更新 task 状态（非法 `patch.status` 兜底 failed）。
   */
  private handleTaskUpdated(
    activeTurn: ActiveTurnState,
    msg: SystemTaskMessage,
    emit: AgentSseEmitter,
  ): void {
    const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
    if (!taskId) return
    const patch = (msg.patch ?? {}) as { status?: unknown }
    const rawStatus = msg.status ?? patch.status
    const status = normalizeTaskStatus(rawStatus, 'failed')
    const existing = this.findTaskPart(activeTurn, taskId)
    const detail = this.extractTaskDetailFromPatch(patch)
    const updated: AgentTaskPart = existing
      ? { ...existing, status, ...(detail ? { detail } : {}) }
      : {
          type: 'task',
          id: `task:${taskId}`,
          taskId,
          title: taskId,
          status,
          ...(detail ? { detail } : {}),
        }
    this.upsertPart(activeTurn, updated, { emit })
  }

  /**
   * 处理 `system/task_notification`：更新 task 终态并记录 summary。
   */
  private handleTaskNotification(
    activeTurn: ActiveTurnState,
    msg: SystemTaskMessage,
    emit: AgentSseEmitter,
  ): void {
    const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : ''
    if (!taskId) return
    const status = normalizeTaskStatus(msg.status, 'completed')
    const summary = typeof msg.summary === 'string' ? msg.summary : undefined
    const existing = this.findTaskPart(activeTurn, taskId)
    const updated: AgentTaskPart = existing
      ? { ...existing, status, ...(summary ? { detail: summary } : {}) }
      : {
          type: 'task',
          id: `task:${taskId}`,
          taskId,
          title: taskId,
          status,
          ...(summary ? { detail: summary } : {}),
        }
    this.upsertPart(activeTurn, updated, { emit })
  }

  /** 在 parts 中查找指定 taskId 的 task 片段 */
  private findTaskPart(activeTurn: ActiveTurnState, taskId: string): AgentTaskPart | undefined {
    const index = activeTurn.partIndexById.get(`task:${taskId}`)
    if (index === undefined) return undefined
    const part = activeTurn.parts[index]
    return part && part.type === 'task' ? part : undefined
  }

  /** 从 task_updated 的 patch 中提取可展示的 detail 文本 */
  private extractTaskDetailFromPatch(patch: { status?: unknown }): string | undefined {
    const detailParts: string[] = []
    const status = (patch as { status?: unknown }).status
    if (typeof status === 'string' && status) detailParts.push(`状态：${status}`)
    const error = (patch as { error?: unknown }).error
    if (typeof error === 'string' && error) detailParts.push(`错误：${error}`)
    return detailParts.length > 0 ? detailParts.join(' | ') : undefined
  }

  /** 追加图片片段（base64 / url）并 emit `part` */
  private appendImagePart(
    activeTurn: ActiveTurnState,
    partId: string,
    mediaType: AgentImagePart['mediaType'],
    source: AgentImagePart['source'],
    emit: AgentSseEmitter,
  ): void {
    const imagePart: AgentImagePart = { type: 'image', id: partId, mediaType, source }
    this.upsertPart(activeTurn, imagePart, { emit })
  }

  /** 新增或原位更新 tool 片段（id = toolCall.id）并 emit `part` */
  private upsertToolPart(
    activeTurn: ActiveTurnState,
    toolCall: AgentToolCall,
    emit: AgentSseEmitter,
  ): void {
    const part: AgentToolPart = {
      type: 'tool',
      id: toolCall.id,
      toolCall: { ...toolCall },
    }
    this.upsertPart(activeTurn, part, { emit })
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
      this.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))
      await this.persistParts(activeTurn)
      return {
        behavior: 'allow',
        updatedInput: input,
        toolUseID: options.toolUseID,
      }
    }

    if (activeTurn.aborted || activeTurn.abortController.signal.aborted || options.signal.aborted) {
      toolCall.status = 'aborted'
      toolCall.finishedAt = now
      this.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))
      await this.persistParts(activeTurn)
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
      parts: activeTurn.parts,
      status: 'awaiting_approval',
    })
    await this.deps.sessions.updateSession(activeTurn.sessionId, {
      status: 'awaiting_approval',
    })

    // 审批挂起通过更新 tool part 表达，不再发独立 approval_required 事件
    this.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))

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
   * 结算一条挂起中的审批并通过 `part` 快照更新 tool 片段，释放挂起的 `canUseTool` Promise。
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
        // 审批结果通过 tool part 快照表达，不再单独发 approval_resolved 事件
        this.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))
      }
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
    if (activeTurn.terminalEvent) return

    const stillHasPending = [...this.pendingApprovals.values()].some(
      (item) => item.sessionId === sessionId && !item.settled,
    )
    const nextStatus = stillHasPending ? 'awaiting_approval' : 'streaming'
    await this.deps.sessions.updateMessage(messageId, {
      parts: activeTurn.parts,
      status: nextStatus,
    })
    await this.deps.sessions.updateSession(sessionId, { status: nextStatus })
  }

  /**
   * 记录工具调用开始（由 `stream_event`、`assistant` 或 `canUseTool` 触发，与 `canUseTool` 去重合并）。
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
      this.upsertToolPart(activeTurn, existing, (event) => activeTurn.emit?.(event))
      await this.persistParts(activeTurn)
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
    this.upsertToolPart(activeTurn, toolCall, (event) => activeTurn.emit?.(event))
    await this.persistParts(activeTurn)
  }

  /**
   * 记录工具执行结果并更新 tool 片段；展示类工具额外追加 openui 片段。
   */
  private async recordToolResult(
    activeTurn: ActiveTurnState,
    block: ToolResultContentBlock,
    emit: AgentSseEmitter,
  ): Promise<void> {
    const now = new Date().toISOString()
    const extracted = extractToolResultContent(block.content)
    const resultPreview = extracted.preview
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

    // BUG-04 判定须在改写 status 之前采样：工具是否处于「等待人工审批」挂起态
    const wasAwaitingApproval = toolCall.status === 'awaiting_approval'
    if (toolCall.status !== 'rejected' && toolCall.status !== 'aborted') {
      toolCall.status = block.is_error ? 'rejected' : 'done'
    }
    // BUG-04：审批被用户拒绝（或审批超时/取消）的工具，其 is_error 回执文案
    // （如「用户拒绝执行该操作：<reason>」）只写入 `error` 供展开详情展示，不写入 `resultPreview`，
    // 避免前端节点标题以拒绝文案代替动作摘要。
    // 判定依据（两类路径都覆盖）：
    //  a) 审批结算时已把 toolCall.status 由 awaiting_approval 置为 rejected（settleApprovalEntry）；
    //  b) 审批挂起态下直接收到 is_error 回执。
    // 同时排除「审批已通过但工具本身执行报错」（approval.status === 'approved'）。
    const isApprovalRejectedOutcome =
      block.is_error === true &&
      toolCall.status === 'rejected' &&
      (wasAwaitingApproval ||
        toolCall.approval?.status === 'rejected' ||
        toolCall.approval?.status === 'timed_out' ||
        toolCall.approval?.status === 'aborted') &&
      toolCall.approval?.status !== 'approved'
    if (isApprovalRejectedOutcome) {
      // 拒绝回执不作为结果预览；清空可能残留的旧 resultPreview
      delete toolCall.resultPreview
      if (resultPreview) {
        toolCall.error = resultPreview
      }
    } else {
      toolCall.resultPreview = resultPreview
      if (block.is_error && resultPreview) {
        toolCall.error = resultPreview
      }
    }
    toolCall.finishedAt = now

    this.upsertToolPart(activeTurn, toolCall, emit)

    // tool_result 内联图片：追加 image 片段
    extracted.imagesWithType.forEach((image, idx) => {
      this.appendImagePart(
        activeTurn,
        `img:${block.tool_use_id}:${idx}`,
        image.mediaType,
        image.source,
        emit,
      )
    })

    await this.persistParts(activeTurn)

    // 展示类工具只读产出追加 openui 片段，替代旧的 content_block 事件。
    // 使用未截断的 `extracted.text` 生成结构化 OpenUI（StoryCard / Table / Markdown Text），
    // `resultPreview` 仍保留截断预览供工具详情展示。
    if (!block.is_error && isDisplayTool(toolCall.toolName)) {
      const openUiText = buildOpenUiLangForToolResult(toolCall.toolName, extracted.text)
      const openUiPart: AgentOpenUiPart = {
        type: 'openui',
        id: `tool:${block.tool_use_id}`,
        text: openUiText,
        status: 'done',
      }
      this.upsertPart(activeTurn, openUiPart, { emit })
      await this.persistParts(activeTurn)
    }
  }

  /** 将当前 parts 同步落盘到 SQLite 助手消息（不改变消息 status） */
  private async persistParts(activeTurn: ActiveTurnState): Promise<void> {
    await this.deps.sessions.updateMessage(activeTurn.assistantMessageId, {
      parts: activeTurn.parts,
    })
  }

  /**
   * 终态 done：收敛未完成片段（streaming→done、running→done、pending→completed 等），落盘后返回权威 assistantMessage。
   */
  private async finalizeTurnDone(
    activeTurn: ActiveTurnState,
    assistantMessage: AgentMessage,
    emit: AgentSseEmitter,
  ): Promise<AgentMessage> {
    const now = new Date().toISOString()
    this.closeAllOpenReasonings(activeTurn, 'done', emit)
    this.finalizeToolParts(activeTurn, 'done', now, emit)
    this.finalizeTaskParts(activeTurn, 'completed')
    this.finalizeOpenUiParts(activeTurn, 'done')

    // 未收到任何片段的极端情况：给一个空文本片段，保证 assistantMessage.parts 仍合法
    if (activeTurn.parts.length === 0) {
      const fallback: AgentTextPart = {
        type: 'text',
        id: `t:fallback:${auxTextSeq.next()}`,
        text: '',
      }
      this.upsertPart(activeTurn, fallback, { emit })
    }

    const persisted = await this.deps.sessions.updateMessage(assistantMessage.id, {
      parts: activeTurn.parts,
      status: 'done',
    })
    return persisted ?? (await this.buildAssistantSnapshot(activeTurn, assistantMessage, 'done'))
  }

  /** 轮次终态 error / aborted 前的片段闭合：未完成工具/任务/思考统一收敛 */
  private finalizeTurnPartsError(activeTurn: ActiveTurnState): void {
    const now = new Date().toISOString()
    this.closeAllOpenReasonings(activeTurn, 'error')
    this.finalizeToolParts(activeTurn, 'aborted', now)
    this.finalizeTaskParts(activeTurn, 'failed')
    this.finalizeOpenUiParts(activeTurn, 'error')
  }

  /** 闭合所有仍 streaming 的 reasoning 片段（不发事件，仅更新内存状态；就地替换以保持 partIndexById 同步） */
  private closeAllOpenReasonings(
    activeTurn: ActiveTurnState,
    status: AgentReasoningPart['status'],
    emit?: AgentSseEmitter,
  ): void {
    const now = new Date().toISOString()
    for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
      const part = activeTurn.parts[idx]
      if (!part || part.type !== 'reasoning' || part.status !== 'streaming') continue
      const openInfo = activeTurn.openReasonings.get(part.id)
      const startedAtMs = openInfo?.startedAt ?? Date.parse(part.startedAt)
      const durationMs = Number.isFinite(startedAtMs)
        ? Math.max(0, Date.now() - startedAtMs)
        : undefined
      const closed: AgentReasoningPart = {
        ...part,
        status,
        finishedAt: now,
        ...(durationMs !== undefined ? { durationMs } : {}),
      }
      activeTurn.parts[idx] = closed
      if (emit && !activeTurn.terminalEvent) {
        const index = activeTurn.partIndexById.get(part.id)
        if (index !== undefined) {
          emit({
            type: 'part',
            sessionId: activeTurn.sessionId,
            messageId: activeTurn.assistantMessageId,
            index,
            part: closed,
          })
        }
      }
    }
    activeTurn.openReasonings.clear()
  }

  /** 闭合运行中/待审批工具调用：done 维持 running→done；error/aborted 将 running/awaiting_approval 置 aborted */
  private finalizeToolParts(
    activeTurn: ActiveTurnState,
    targetStatus: 'done' | 'aborted',
    now: string,
    emit?: AgentSseEmitter,
  ): void {
    for (const toolCall of activeTurn.toolCalls.values()) {
      if (toolCall.status === 'running' || toolCall.status === 'awaiting_approval') {
        toolCall.status = targetStatus
        if (!toolCall.finishedAt) toolCall.finishedAt = now
      }
      if (toolCall.approval && toolCall.approval.status === 'pending') {
        toolCall.approval = {
          ...toolCall.approval,
          status: targetStatus === 'done' ? 'approved' : 'aborted',
          decidedAt: toolCall.approval.decidedAt ?? now,
        }
      }
      const index = activeTurn.partIndexById.get(toolCall.id)
      if (index !== undefined) {
        const existing = activeTurn.parts[index]
        if (existing && existing.type === 'tool') {
          const updated: AgentToolPart = { ...existing, toolCall: { ...toolCall } }
          activeTurn.parts[index] = updated
          if (emit && !activeTurn.terminalEvent) {
            emit({
              type: 'part',
              sessionId: activeTurn.sessionId,
              messageId: activeTurn.assistantMessageId,
              index,
              part: updated,
            })
          }
        }
      }
    }
  }

  /**
   * BUG-03：把本轮 reasoning 片段统一收敛为 `aborted`。
   * 规则：`streaming` 与已提前闭合的 `done` 均改为 `aborted`（补 finishedAt，durationMs 由 startedAt 计算）；
   * 已为 `aborted` / `error` 的保持不变。就地替换以保持 partIndexById 同步。
   * @param activeTurn 当前轮次状态
   * @param now 中断时刻 ISO 时间
   */
  private abortTurnReasonings(activeTurn: ActiveTurnState, now: string): void {
    const nowMs = Date.parse(now)
    for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
      const part = activeTurn.parts[idx]
      if (!part || part.type !== 'reasoning') continue
      if (part.status !== 'streaming' && part.status !== 'done') continue
      const openInfo = activeTurn.openReasonings.get(part.id)
      const startedAtMs = openInfo?.startedAt ?? Date.parse(part.startedAt)
      const durationMs = Number.isFinite(startedAtMs)
        ? Math.max(0, (Number.isFinite(nowMs) ? nowMs : Date.now()) - startedAtMs)
        : undefined
      activeTurn.parts[idx] = {
        ...part,
        status: 'aborted',
        finishedAt: part.finishedAt ?? now,
        ...(durationMs !== undefined ? { durationMs } : {}),
      }
    }
    activeTurn.openReasonings.clear()
    activeTurn.lastStreamedReasoningStep = undefined
  }

  /** 闭合运行中/待定 task 片段：终态映射（就地替换以保持 partIndexById 同步） */
  private finalizeTaskParts(
    activeTurn: ActiveTurnState,
    status: Extract<AgentTaskPartStatus, 'completed' | 'failed' | 'stopped'>,
  ): void {
    for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
      const part = activeTurn.parts[idx]
      if (!part || part.type !== 'task') continue
      if (TASK_PART_TERMINAL_STATUSES.has(part.status)) continue
      activeTurn.parts[idx] = { ...part, status }
    }
  }

  /** 闭合 streaming 的 openui 片段（就地替换以保持 partIndexById 同步） */
  private finalizeOpenUiParts(
    activeTurn: ActiveTurnState,
    status: 'done' | 'error' | 'aborted',
  ): void {
    for (let idx = 0; idx < activeTurn.parts.length; idx += 1) {
      const part = activeTurn.parts[idx]
      if (!part || part.type !== 'openui' || part.status !== 'streaming') continue
      activeTurn.parts[idx] = { ...part, status }
    }
  }

  /** 组装权威 assistantMessage 快照（DB 更新失败或缺失时兜底，parts 使用内存中的最新闭合结果） */
  private async buildAssistantSnapshot(
    activeTurn: ActiveTurnState,
    assistantMessage: AgentMessage,
    status: AgentMessage['status'],
  ): Promise<AgentMessage> {
    return {
      ...assistantMessage,
      parts: [...activeTurn.parts],
      status,
    }
  }

  /** 将被主动中断的轮次统一落盘为 `aborted` 并推送 `turn_aborted` 事件 */
  private async finalizeAbortedTurn(
    activeTurn: ActiveTurnState,
    emit: AgentSseEmitter,
  ): Promise<void> {
    if (activeTurn.terminalEvent) return
    const now = new Date().toISOString()
    const reason = activeTurn.abortReason ?? '用户已停止生成'
    this.cancelSessionPendingApprovals(activeTurn.sessionId, reason)

    // BUG-03：中途停止的回合，本轮所有 reasoning 均视为「被中断」——包括已先于停止通过
    // `content_block_stop`/`message_stop` 闭合为 `done` 的片段（否则前端仍显示「已深度思考 N 秒」）。
    this.abortTurnReasonings(activeTurn, now)
    this.finalizeToolParts(activeTurn, 'aborted', now)
    this.finalizeTaskParts(activeTurn, 'stopped')
    this.finalizeOpenUiParts(activeTurn, 'aborted')

    const updatedMsg = await this.deps.sessions.updateMessage(activeTurn.assistantMessageId, {
      parts: activeTurn.parts,
      status: 'aborted',
    })
    const updatedSession = await this.deps.sessions.updateSession(activeTurn.sessionId, {
      status: 'aborted',
      ...(activeTurn.latestUsage ? { usage: activeTurn.latestUsage } : {}),
    })

    const fallbackMsg: AgentMessage = {
      id: activeTurn.assistantMessageId,
      sessionId: activeTurn.sessionId,
      role: 'assistant',
      parts: activeTurn.parts,
      citedCards: [],
      status: 'aborted',
      createdAt: now,
    }

    this.markTerminal(activeTurn, 'turn_aborted')
    emit({
      type: 'turn_aborted',
      sessionId: activeTurn.sessionId,
      messageId: activeTurn.assistantMessageId,
      reason,
      assistantMessage: updatedMsg ?? fallbackMsg,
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

/** 辅助文本片段的自增序号生成器 */
const auxTextSeq = (() => {
  let seq = 0
  return {
    next: (): number => {
      seq += 1
      return seq
    },
  }
})()

/** `system/task_*` 消息的宽松结构 */
interface SystemTaskMessage {
  task_id?: unknown
  description?: unknown
  status?: unknown
  summary?: unknown
  last_tool_name?: unknown
  usage?: { tool_uses?: number; total_tokens?: number }
  workflow_progress?: unknown[]
  patch?: { status?: unknown; error?: unknown; [key: string]: unknown }
}

/**
 * 构造用户消息的有序片段：单文本片段。
 * @param content 用户输入文本
 * @returns 单 text 片段数组
 */
function buildUserMessageParts(content: string, sessionId: string): AgentMessagePart[] {
  return [{ type: 'text', id: `u:${sessionId}:${randomUUID().slice(0, 8)}`, text: content }]
}

/** 类型检查占位：确保 ContentBlock 类型被引用（避免 noUnused 报错） */
export type { AgentTextPart, ContentBlock, AgentOpenUiPart }
