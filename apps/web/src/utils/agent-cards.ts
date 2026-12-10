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

/** 小熊 Agent 顶栏模型下拉选项 */
export interface AgentModelOption {
  id: string
  label: string
  badge?: string
}

/** 内置常用模型选项；若当前会话配置了自定义模型则自动并入列表 */
export const AGENT_MODEL_OPTIONS: readonly AgentModelOption[] = [
  { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', badge: '默认' },
  { id: 'claude-opus-4', label: 'Claude Opus 4', badge: '深度' },
  { id: 'deepseek-v3', label: 'DeepSeek V3', badge: '快速' },
]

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
 * 从 Requirement 构造跳转 `/agent` 的预填查询参数。
 * 优先按 `tapd:<tapdStoryId>` 定位（与后端 `buildStoryContextCards` 主键一致），同时保留 `storyId` 兜底。
 * @param requirement 需求详情抽屉当前需求
 * @returns 路由 query 对象
 */
export function requirementToAgentRouteQuery(requirement: Requirement): {
  cardId: string
  storyId: string
} {
  const tapdId = requirement.tapdStoryId?.trim()
  const cardId = tapdId ? `tapd:${tapdId}` : `story:${requirement.storyId}`
  return {
    cardId,
    storyId: requirement.storyId,
  }
}

/**
 * 根据路由查询参数在实时卡片列表中定位待预附着的 `cardId`。
 * 支持精确 `cardId`、`tapdStoryId`、`storyId`（含已绑定到 `tapd:*` 的本地 Story）与 `workspaceName`。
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
