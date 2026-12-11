import {
  agentSseEventSchema,
  type AgentCitedCard,
  type AgentSseEvent,
  type CardBindingKind,
  type Requirement,
  type StoryContextCard,
} from '@devtask/shared'

/** 需求上下文卡的最小可读形状（兼容实时 StoryContextCard 与消息固化 AgentCitedCard） */
export type DisplayableContextCard = StoryContextCard | AgentCitedCard

/** 小熊 Agent 模型选项 */
export interface AgentModelOption {
  id: string
  label: string
  badge?: string
  description?: string
  group?: 'default' | 'preset' | 'custom'
}

/** 内置常用模型选项；`'auto'` 由账号默认通道配置决定，支持附加自定义模型 ID */
export const AGENT_MODEL_OPTIONS: readonly AgentModelOption[] = [
  {
    id: 'auto',
    label: '通道默认',
    badge: '自动',
    description: '遵循当前凭证与环境变量配置的账号默认模型路由',
    group: 'default',
  },
  {
    id: 'glm-5.3',
    label: 'GLM-5.3',
    badge: '综合推荐',
    description: '多步 MCP 工具编排、需求分析与发布核对表现均衡',
    group: 'preset',
  },
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    badge: '快速',
    description: '低延迟高响应，适合快速检索看板快照与日志摘要',
    group: 'preset',
  },
  {
    id: 'kimi-k3.1-pro-hi',
    label: 'Kimi K3.1 Pro',
    badge: '深度推理',
    description: '强逻辑推理与长上下文，适合复杂故障根因分析与方案评审',
    group: 'preset',
  },
  {
    id: 'hy4std',
    label: '混元 4 标准版',
    badge: '均衡',
    description: '中文需求理解自然，适合日常问答与状态汇总',
    group: 'preset',
  },
  {
    id: 'minimax-m4',
    label: 'MiniMax M4',
    badge: '均衡',
    description: '通用对话与代码改写稳定，适合长文本总结',
    group: 'preset',
  },
]

/** 将模型 ID 统一映射为全页一致的可读展示名称 */
export function formatModelDisplayName(
  modelId: string | undefined,
  options: readonly AgentModelOption[] = AGENT_MODEL_OPTIONS,
): string {
  const id = modelId?.trim() || 'auto'
  const matched = options.find((opt) => opt.id === id)
  return matched ? matched.label : id
}

/** 跨页跳转 `/agent` 预附着卡片的路由查询参数 */
export interface AgentPreattachQuery {
  cardId?: string
  storyId?: string
  tapdStoryId?: string
  workspaceName?: string
}

/**
 * 提取需求上下文卡的展示标题。
 * @param card 实时或固化需求上下文卡
 * @returns 可读标题
 */
export function cardTitle(card: DisplayableContextCard): string {
  return card.tapd?.title || card.workspace?.name || card.story?.storyId || card.cardId
}

/**
 * 提取需求上下文卡的紧凑短标识（TAPD ID 取后 7 位，兼容本地 Story 与纯本地工作区）。
 * @param card 实时或固化需求上下文卡
 * @returns 紧凑等宽标识
 */
export function cardShortId(card: DisplayableContextCard): string {
  if (card.tapd) return `#${card.tapd.tapdStoryId.slice(-7)}`
  if (card.story) return card.story.storyId
  return card.workspace?.name || card.cardId
}

/**
 * 将卡片绑定形态映射为中文状态标签。
 * @param kind 卡片绑定形态
 * @returns 中文标签
 */
export function cardKindLabel(kind: CardBindingKind): string {
  if (kind === 'full_story') return '完整需求'
  if (kind === 'tapd_unbound') return '未建工作区'
  if (kind === 'bound_no_story') return '已绑无 Story'
  return '仅本地工作区'
}

/**
 * 将需求上下文卡投影为详情抽屉所需的 Requirement 结构，点击打开实时详情抽屉时使用。
 * @param card 实时或固化需求上下文卡
 * @returns 供 openRequirement 使用的 Requirement 对象
 */
export function cardToRequirement(card: DisplayableContextCard): Requirement {
  return {
    storyId: card.story?.storyId ?? card.tapd?.tapdStoryId ?? card.workspace?.name ?? card.cardId,
    ...(card.tapd?.tapdStoryId ? { tapdStoryId: card.tapd.tapdStoryId } : {}),
    title: cardTitle(card),
    ...(card.tapd?.status ? { status: card.tapd.status } : {}),
    ...(card.tapd?.priority ? { priority: card.tapd.priority } : {}),
    ...(card.tapd?.owner ? { owner: card.tapd.owner } : {}),
    ...(card.tapd?.iterationName ? { iterationName: card.tapd.iterationName } : {}),
    ...(card.story?.phase !== undefined ? { phase: card.story.phase } : {}),
    ...(card.story?.mode ? { mode: card.story.mode } : {}),
    ...(card.tapd ? { bugNew: card.tapd.bugNew, bugReopened: card.tapd.bugReopened } : {}),
    ...(card.workspace?.name ? { workspacePath: card.workspace.name } : {}),
    ...(card.instance ? { activeJobs: card.instance.activeJobs } : {}),
    cronEnabled: card.crons.some((cron) => cron.enabled),
  }
}

/**
 * 从相对或绝对工作区路径中提取工作区目录名（供 `ws:<workspaceName>` 路由匹配使用）。
 * @param workspacePath 需求上的 workspacePath 字段
 * @returns 提取的工作区名称；无法提取时返回 undefined
 */
function extractWorkspaceName(workspacePath: string | undefined): string | undefined {
  const trimmed = workspacePath?.trim()
  if (!trimmed) return undefined
  const unified = trimmed.replaceAll('\\', '/')
  const segments = unified.split('/').filter(Boolean)
  if (segments.length === 0) return undefined
  const isAbsolutePath = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)
  return isAbsolutePath ? segments[segments.length - 1] : segments[0]
}

/**
 * 将历史消息中的固化需求上下文卡解析为最新实时卡片快照；若卡片已不存在则安全降级返回原快照。
 * 用于点击历史引用卡片打开「实时详情抽屉」时，确保抽屉头部的阶段、处理人、工作区与缺陷数反映实时状态。
 * @param card 历史固化或当前需求上下文卡
 * @param liveCards 当前实时拉取的全量需求上下文卡列表
 * @returns 命中的最新实时卡片，或未命中时回退原卡片
 */
export function resolveLiveContextCard(
  card: DisplayableContextCard,
  liveCards: readonly StoryContextCard[],
): DisplayableContextCard {
  const byCardId = liveCards.find((live) => live.cardId === card.cardId)
  if (byCardId) return byCardId

  const tapdStoryId = card.tapd?.tapdStoryId
  if (tapdStoryId) {
    const byTapd = liveCards.find((live) => live.tapd?.tapdStoryId === tapdStoryId)
    if (byTapd) return byTapd
  }

  const storyId = card.story?.storyId
  if (storyId) {
    const byStory = liveCards.find((live) => live.story?.storyId === storyId)
    if (byStory) return byStory
  }

  const workspaceName = card.workspace?.name
  if (workspaceName) {
    const byWorkspace = liveCards.find((live) => live.workspace?.name === workspaceName)
    if (byWorkspace) return byWorkspace
  }

  return card
}

/**
 * 从 Requirement 构造跳转 `/agent` 的预填查询参数。
 * 优先按 `tapd:<tapdStoryId>` 定位（与后端 `buildStoryContextCards` 主键一致），
 * 纯本地工作区无 TAPD 且 `storyId` 与工作区名一致时优先使用 `ws:<workspaceName>`，同时透传 `workspaceName` 兜底。
 * @param requirement 需求详情抽屉当前需求
 * @returns 路由 query 对象
 */
export function requirementToAgentRouteQuery(requirement: Requirement): {
  cardId: string
  storyId: string
  workspaceName?: string
} {
  const tapdId = requirement.tapdStoryId?.trim()
  const workspacePath = requirement.workspacePath?.trim()
  const workspaceName = extractWorkspaceName(workspacePath)
  const isWorkspaceOnly = Boolean(
    !tapdId &&
    workspaceName &&
    (requirement.storyId === workspacePath || requirement.storyId === workspaceName),
  )
  const cardId = tapdId
    ? `tapd:${tapdId}`
    : isWorkspaceOnly
      ? `ws:${workspaceName}`
      : `story:${requirement.storyId}`
  return {
    cardId,
    storyId: requirement.storyId,
    ...(workspaceName ? { workspaceName } : {}),
  }
}

/**
 * 根据路由查询参数在实时卡片列表中定位待预附着的 `cardId`。
 * 支持精确 `cardId`、`tapdStoryId`、`storyId`（含已绑定到 `tapd:*` 的本地 Story）与 `workspaceName`。
 * 当 `story:*` / `tapd:*` 均未命中时，也会回退按 `ws:<workspaceName>` / `ws:<storyId>` 匹配纯本地工作区卡片。
 * @param cards 实时需求上下文卡列表
 * @param query 路由预填参数
 * @returns 命中的 `cardId`，未命中返回 undefined
 */
export function resolvePreattachedCardId(
  cards: readonly StoryContextCard[],
  query: AgentPreattachQuery,
): string | undefined {
  const cardId = query.cardId?.trim()
  if (cardId) {
    const exact = cards.find((card) => card.cardId === cardId)
    if (exact) return exact.cardId
  }

  const tapdStoryId = query.tapdStoryId?.trim()
  if (tapdStoryId) {
    const byTapd = cards.find(
      (card) => card.tapd?.tapdStoryId === tapdStoryId || card.cardId === `tapd:${tapdStoryId}`,
    )
    if (byTapd) return byTapd.cardId
  }

  const storyId = query.storyId?.trim()
  if (storyId) {
    const byStory = cards.find(
      (card) =>
        card.story?.storyId === storyId ||
        card.tapd?.tapdStoryId === storyId ||
        card.cardId === `story:${storyId}`,
    )
    if (byStory) return byStory.cardId
  }

  const workspaceName = query.workspaceName?.trim()
  if (workspaceName) {
    const byWorkspace = cards.find(
      (card) => card.workspace?.name === workspaceName || card.cardId === `ws:${workspaceName}`,
    )
    if (byWorkspace) return byWorkspace.cardId
  }

  if (storyId) {
    const byWorkspaceFallback = cards.find(
      (card) => card.workspace?.name === storyId || card.cardId === `ws:${storyId}`,
    )
    if (byWorkspaceFallback) return byWorkspaceFallback.cardId
  }

  return undefined
}

/**
 * 从累计 SSE 文本缓冲中拆出已完整的事件帧，并用 `agentSseEventSchema` 校验。
 * 不完整尾部原样保留在 `rest` 中，供下一个流分片拼接解析。
 * @param buffer 累计未消费的文本缓冲
 * @returns 已解析的强类型事件数组与剩余未完整尾部
 */
export function extractAgentSseEvents(buffer: string): {
  events: AgentSseEvent[]
  rest: string
} {
  const normalized = buffer.replaceAll('\r\n', '\n')
  const frames = normalized.split('\n\n')
  const rest = frames.pop() ?? ''
  const events: AgentSseEvent[] = []

  for (const frame of frames) {
    if (!frame.trim()) continue
    const dataLines: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (dataLines.length === 0) continue
    try {
      const json: unknown = JSON.parse(dataLines.join('\n'))
      const parsed = agentSseEventSchema.safeParse(json)
      if (parsed.success) {
        events.push(parsed.data)
      }
    } catch {
      // 忽略无法解析的损坏帧，避免中断整条 SSE 消费
    }
  }

  return { events, rest }
}

/**
 * 计算审批超时倒计时剩余秒数。
 * @param expiresAt 审批过期 ISO 时间戳
 * @param nowMs 当前毫秒时间戳
 * @returns 剩余秒数（最小为 0）；无有效过期时间返回 undefined
 */
export function computeApprovalRemainingSec(
  expiresAt: string | undefined,
  nowMs: number,
): number | undefined {
  if (!expiresAt) return undefined
  const targetMs = Date.parse(expiresAt)
  if (Number.isNaN(targetMs)) return undefined
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1000))
}

/**
 * 将 ISO 时间戳格式化为简洁的本地时间文案。
 * @param iso ISO 时间字符串
 * @returns 适合消息/会话列表展示的时间文本
 */
export function formatAgentTimestamp(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  const date = new Date(ms)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour12: false })
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
