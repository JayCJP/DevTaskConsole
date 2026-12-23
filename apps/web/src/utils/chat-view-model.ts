/**
 * 对话流通用视图模型：把业务消息归一化为「通用思考链」与「自有气泡列表」所需的纯数据结构。
 *
 * 本模块不依赖 vue-element-plus-x，也不依赖某一页面的业务类型（AgentMessage / AcpChatMessage），
 * 只接收结构化字段，供小熊 Agent 与单需求实例页共用，避免两处各自维护一套映射逻辑。
 */

/** 通用圆点颜色键：时间线节点的加载/成功/失败三态 */
export type ThoughtDotStatus = 'loading' | 'success' | 'error'

/** 通用思考过程状态：覆盖两页面出现的全部状态，start 用于首帧占位 */
export type ThoughtSummaryStatus = 'thinking' | 'end' | 'error' | 'cancel' | 'start'

/** 通用思考链触发器视觉描述：图标标识、是否旋转、缺省标签 */
export interface ThinkingStatusVisual {
  icon: 'loading' | 'success' | 'error' | 'start'
  spinning: boolean
  defaultLabel: string
}

/**
 * 将通用思考过程状态映射为触发器图标与文案。
 * @param status 思考过程状态（含 start 占位）
 * @returns 图标标识、是否旋转、缺省标签
 */
export function resolveThinkingStatusVisual(status: ThoughtSummaryStatus): ThinkingStatusVisual {
  switch (status) {
    case 'thinking':
      return { icon: 'loading', spinning: true, defaultLabel: '思考中...' }
    case 'end':
      return { icon: 'success', spinning: false, defaultLabel: '思考完成' }
    case 'error':
      return { icon: 'error', spinning: false, defaultLabel: '思考遇到问题' }
    case 'cancel':
      return { icon: 'error', spinning: false, defaultLabel: '中断思考' }
    default:
      return { icon: 'start', spinning: false, defaultLabel: '开始思考' }
  }
}

/** 通用思考链过程总览（与业务消息类型解耦） */
export interface ThoughtSummary {
  status: ThoughtSummaryStatus
  label: string
  content: string
  defaultExpanded: boolean
  autoCollapse: boolean
}

/** 通用思考链时间线节点（与业务工具调用类型解耦） */
export interface ThoughtItem {
  id: string
  title: string
  thinkTitle: string
  thinkContent: string
  status: string
  isCanExpand: boolean
  isDefaultExpand: boolean
  /** 可选的语义图标键（由 resolveToolIconComponent 解析，未知键兜底 Wrench） */
  icon?: string
  /** 可选的动作摘要（标题后的次级 mono 文本，单行省略） */
  action?: string
  /** 可选的耗时（毫秒，运行中不传） */
  durationMs?: number
  /** 可选的风险提示标签（如「需确认」） */
  riskTag?: string
}

/** 通用气泡来源消息：仅保留呈现层所需字段，与具体业务消息类型解耦 */
export interface ChatBubbleSource {
  id: string
  role: 'user' | 'assistant'
  /** 消息样式类型：'compact' 表示上下文压缩提示，'teammate' 表示 Team 成员消息 */
  kind?: string
  content: string
  status: string
  hasThought: boolean
  toolCallCount: number
  /** 可选：消息片段总数；为 0 且 streaming 时由宿主决定是否显示 loading 占位 */
  partCount?: number
}

/** 通用气泡项：placement 决定左右、variant 决定填充样式、loading 决定是否显示占位 */
export interface ChatBubbleItem {
  id: string
  key: string
  placement: 'start' | 'end'
  shape: 'corner'
  variant: 'filled' | 'borderless'
  content: string
  loading: boolean
  maxWidth: string
}

/**
 * 将任意思考链节点状态归一化为圆点颜色键。
 * 仅 loading/error 保留，其余（success 及任意未知状态、缺省）统一按 success 处理。
 * @param status 节点状态（任意来源的状态字符串）
 * @returns 圆点颜色键
 */
export function resolveThoughtStatusVisual(status: string | undefined): ThoughtDotStatus {
  if (status === 'loading' || status === 'error') return status
  return 'success'
}

/**
 * 把业务消息映射为自有气泡列表条目。
 * - 用户消息靠右（end）+ 填充（filled），助手靠左（start）+ 无边框（borderless）。
 * - 仅当助手处于 streaming 且没有任何片段（或正文/思考/工具链全为空）时开启 loading 占位。
 * @param messages 结构化消息列表
 * @returns 气泡项列表
 */
export function buildChatBubbleItems(messages: readonly ChatBubbleSource[]): ChatBubbleItem[] {
  return messages.map((msg) => {
    const isUser = msg.role === 'user' && msg.kind !== 'teammate'
    const hasParts = msg.partCount === undefined ? true : msg.partCount > 0
    const loading =
      !isUser &&
      msg.status === 'streaming' &&
      hasParts &&
      !msg.content &&
      !msg.hasThought &&
      msg.toolCallCount === 0
    return {
      id: msg.id,
      key: msg.id,
      placement: isUser ? 'end' : 'start',
      shape: 'corner' as const,
      variant: isUser ? ('filled' as const) : ('borderless' as const),
      content: msg.content,
      loading,
      maxWidth: isUser ? '82%' : '96%',
    }
  })
}
