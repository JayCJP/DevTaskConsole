import type {
  AgentMessage,
  AgentToolCall,
  AgentToolCatalogItem,
  StoryContextCard,
} from '@devtask/shared'
import { cardKindLabel, cardShortId, cardTitle } from './agent-cards'
import {
  formatToolParamsDisplay,
  formatToolResultDisplay,
  isEmptyToolParams,
  resolveToolDisplayName,
} from './agent-catalog'

/** 传给 Element-Plus-X `BubbleList` 的消息项结构（保留原始 `AgentMessage` 供插槽渲染） */
export interface AgentBubbleItem {
  id: string
  key: string
  placement: 'start' | 'end'
  shape: 'corner'
  variant: 'filled' | 'borderless'
  content: string
  loading: boolean
  noStyle: boolean
  message: AgentMessage
}

/** 传给 Element-Plus-X `ThoughtChain` 的常规工具调用节点结构 */
export interface AgentThoughtChainItem {
  id: string
  title: string
  thinkTitle: string
  thinkContent: string
  status: 'loading' | 'success' | 'error'
  isCanExpand: boolean
  isDefaultExpand: boolean
  toolCall: AgentToolCall
}

/** 工具调用分区结果：常规折叠时间线 vs 需要表单/审批面板的交互卡片 */
export interface PartitionedToolCalls {
  timelineTools: AgentToolCall[]
  interactiveTools: AgentToolCall[]
}

/** 传给 Element-Plus-X `Thinking` 的工具执行过程总览配置 */
export interface AgentThinkingSummary {
  status: 'thinking' | 'end' | 'error' | 'cancel'
  label: string
  content: string
  defaultExpanded: boolean
  autoCollapse: boolean
}

/** 传给 Element-Plus-X `Attachments` / `FilesCard` 的暂存需求卡项 */
export interface AgentStagedAttachmentItem {
  uid: string
  name: string
  fileType: 'link'
  description: string
  showDelIcon: boolean
  maxWidth: string
  card: StoryContextCard
}

/** 思考链触发器状态对应的原生图标标识（复刻 Thinking 组件状态图标语义） */
export type ThinkingStatusIcon = 'loading' | 'success' | 'error' | 'start'

/** 思考链触发器状态的视觉描述：图标、是否旋转、缺省文案 */
export interface ThinkingStatusVisual {
  icon: ThinkingStatusIcon
  spinning: boolean
  defaultLabel: string
}

/**
 * 将思考过程状态映射为原生触发器所需的图标与文案。
 * @param status 思考过程状态（thinking/end/error/cancel/start）
 * @returns 图标标识、是否旋转动画、缺省标签文案
 */
export function resolveThinkingStatusVisual(
  status: AgentThinkingSummary['status'] | 'start',
): ThinkingStatusVisual {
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

/** 时间线节点状态对应的圆点颜色键（与 dotBackgroundColor 映射一一对应） */
export type ThoughtDotStatus = 'loading' | 'success' | 'error'

/**
 * 将思考链节点状态归一化为圆点颜色键；未知或缺失状态按 success 处理。
 * @param status 节点状态（loading/success/error 或缺失）
 * @returns 圆点颜色键
 */
export function resolveThoughtStatusVisual(
  status: AgentThoughtChainItem['status'] | undefined,
): ThoughtDotStatus {
  if (status === 'loading' || status === 'error' || status === 'success') return status
  return 'success'
}

/**
 * 将会话消息列表映射为 `BubbleList` 所需条目。
 * - 用户消息靠右（`end`、`filled`），助手消息靠左（`start`、`borderless`）。
 * - 仅当助手处于 `streaming` 且正文与工具链都为空时开启 `loading` 占位。
 */
export function mapMessagesToBubbleItems(messages: readonly AgentMessage[]): AgentBubbleItem[] {
  return messages.map((msg) => {
    const isUser = msg.role === 'user'
    const isThinkingOnly =
      !isUser && msg.status === 'streaming' && !msg.content && msg.toolCalls.length === 0
    return {
      id: msg.id,
      key: msg.id,
      placement: isUser ? 'end' : 'start',
      shape: 'corner',
      variant: isUser ? 'filled' : 'borderless',
      content: msg.content,
      loading: isThinkingOnly,
      noStyle: false,
      message: msg,
    }
  })
}

/**
 * 将单条消息下的工具调用按“是否包含交互式确认/问答界面”分区：
 * - `interactiveTools`: `awaiting_approval`（含倒计时与批准/拒绝控件）与 `AskUserQuestion`（单/多选答复面板）
 * - `timelineTools`: 其余常规只读、执行中或已完结的工具调用，交由 `ThoughtChain` 渲染
 */
export function partitionMessageToolCalls(
  toolCalls: readonly AgentToolCall[],
): PartitionedToolCalls {
  const timelineTools: AgentToolCall[] = []
  const interactiveTools: AgentToolCall[] = []
  for (const tc of toolCalls) {
    if (tc.status === 'awaiting_approval' || tc.toolName === 'AskUserQuestion') {
      interactiveTools.push(tc)
    } else {
      timelineTools.push(tc)
    }
  }
  return { timelineTools, interactiveTools }
}

function mapToolStatusToThoughtStatus(tc: AgentToolCall): 'loading' | 'success' | 'error' {
  if (tc.status === 'running') return 'loading'
  if (tc.status === 'rejected' || tc.status === 'aborted' || Boolean(tc.error)) return 'error'
  return 'success'
}

/**
 * 将常规工具调用映射为 `ThoughtChain` 节点，合并参数、返回结果、审批备注与错误信息为可折叠文本详情。
 */
export function mapToolCallsToThoughtItems(
  toolCalls: readonly AgentToolCall[],
  catalogTools: readonly AgentToolCatalogItem[],
  resolveStatusLabel: (tc: AgentToolCall) => string,
): AgentThoughtChainItem[] {
  return toolCalls.map((tc) => {
    const display = resolveToolDisplayName(tc.toolName, catalogTools)
    const sourceLabel = tc.source === 'native' ? '原生工具' : '控制台 MCP'
    const statusLabel = resolveStatusLabel(tc)
    const resultView = tc.resultPreview ? formatToolResultDisplay(tc.resultPreview) : null

    const titleParts = [`${display.labelZh} (${display.shortName})`, sourceLabel, statusLabel]
    const thinkTitle =
      resultView?.summary || tc.summary || tc.targetLabel || '展开查看调用参数与返回结果'

    const sections: string[] = []
    if (tc.summary && resultView?.summary) {
      sections.push(`摘要：${tc.summary}`)
    }
    if (!isEmptyToolParams(tc.paramsPreview)) {
      sections.push(`调用参数：\n${formatToolParamsDisplay(tc.paramsPreview)}`)
    }
    if (resultView) {
      sections.push(`返回结果 · ${resultView.summary}：\n${resultView.formatted}`)
    }
    if (tc.approval?.reason) {
      sections.push(`审批备注：${tc.approval.reason}`)
    }
    if (tc.error) {
      sections.push(`错误信息：${tc.error}`)
    }

    const thinkContent = sections.join('\n\n')
    return {
      id: tc.id,
      title: titleParts.join(' · '),
      thinkTitle,
      thinkContent,
      status: mapToolStatusToThoughtStatus(tc),
      isCanExpand: thinkContent.length > 0,
      isDefaultExpand: false,
      toolCall: tc,
    }
  })
}

/**
 * 为常规工具时间线构建 `Thinking` 过程总览摘要：
 * - 运行中保持展开（`status='thinking'`）实时展示进度，结束后自动收起（`autoCollapse=true`）减少对话流占位；
 * - 错误或中断态仍支持点击展开查看详细 `ThoughtChain` 步骤。
 */
export function buildThinkingSummary(
  timelineTools: readonly AgentToolCall[],
  messageStatus: AgentMessage['status'],
  catalogTools: readonly AgentToolCatalogItem[],
): AgentThinkingSummary | null {
  if (timelineTools.length === 0) return null

  const runningTools = timelineTools.filter((tc) => tc.status === 'running')
  const errorTools = timelineTools.filter(
    (tc) => tc.status === 'rejected' || tc.status === 'aborted' || Boolean(tc.error),
  )
  const firstLabel = resolveToolDisplayName(
    (runningTools[0] ?? timelineTools[0])!.toolName,
    catalogTools,
  ).labelZh
  const content = timelineTools
    .map((tc) => resolveToolDisplayName(tc.toolName, catalogTools).labelZh)
    .join(' · ')

  if (runningTools.length > 0) {
    return {
      status: 'thinking',
      label:
        runningTools.length === 1
          ? `正在执行：${firstLabel}`
          : `正在执行 ${runningTools.length} 项工具调用…`,
      content,
      defaultExpanded: true,
      autoCollapse: true,
    }
  }

  if (messageStatus === 'aborted') {
    return {
      status: 'cancel',
      label: `已中断执行（${timelineTools.length} 步工具调用）`,
      content,
      defaultExpanded: false,
      autoCollapse: true,
    }
  }

  if (errorTools.length > 0) {
    return {
      status: 'error',
      label: `执行过程（${timelineTools.length} 步 · 含 ${errorTools.length} 项异常）`,
      content,
      defaultExpanded: false,
      autoCollapse: true,
    }
  }

  return {
    status: 'end',
    label:
      timelineTools.length === 1
        ? `已完成：${firstLabel}`
        : `已完成 ${timelineTools.length} 步工具调用（${firstLabel} 等）`,
    content,
    defaultExpanded: false,
    autoCollapse: true,
  }
}

/**
 * 将输入台已暂存的需求上下文卡映射为 `Attachments` / `FilesCard` 条目。
 */
export function mapStagedCardsToAttachmentItems(
  cards: readonly StoryContextCard[],
): AgentStagedAttachmentItem[] {
  return cards.map((card) => {
    const subParts = [cardKindLabel(card.kind)]
    if (card.workspace?.name) subParts.push(card.workspace.name)
    if (card.story) subParts.push(`Phase ${card.story.phase}`)
    return {
      uid: card.cardId,
      name: `${cardShortId(card)} ${cardTitle(card)}`,
      fileType: 'link',
      description: subParts.join(' · '),
      showDelIcon: true,
      maxWidth: '280px',
      card,
    }
  })
}
