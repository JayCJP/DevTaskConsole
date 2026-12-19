import {
  collectMessageText,
  type AgentMessage,
  type AgentToolCall,
  type AgentToolCatalogItem,
  type StoryContextCard,
} from '@devtask/shared'
import { cardKindLabel, cardShortId, cardTitle } from './agent-cards'
import {
  formatToolParamsDisplay,
  formatToolResultDisplay,
  isEmptyToolParams,
  resolveToolDisplayName,
} from './agent-catalog'
import { resolveAgentToolIconKey, type AgentToolIconKey } from './agent-tool-icon'
import { partitionToolCalls, toolCallsOf } from './agent-parts'
import { formatDuration } from './format-time'

/**
 * 自有气泡列表 `ChatBubbleList` 的渲染项结构（保留原始 `AgentMessage` 供插槽渲染）。
 * 由 `mapMessagesToBubbleItems` 从会话消息归一化而来，placement/variant/shape 控制气泡外观。
 */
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

/** 通用思考链 `ThoughtChain` 的时间线节点结构（由工具调用归一化而来） */
export interface AgentThoughtChainItem {
  id: string
  title: string
  thinkTitle: string
  thinkContent: string
  status: 'loading' | 'success' | 'error'
  isCanExpand: boolean
  isDefaultExpand: boolean
  toolCall: AgentToolCall
  /** 工具语义图标键（由工具名推导，渲染侧未知键兜底 Wrench） */
  icon?: AgentToolIconKey
  /** 动作摘要（标题后的次级 mono 文本） */
  action?: string
  /** 耗时（毫秒；运行中不传） */
  durationMs?: number
  /** 风险提示标签（需用户确认的工具） */
  riskTag?: string
}

/** 工具调用分区结果：常规折叠时间线 vs 需要表单/审批面板的交互卡片 */
export interface PartitionedToolCalls {
  timelineTools: AgentToolCall[]
  interactiveTools: AgentToolCall[]
}

/** 传给通用 `ThoughtChain` 的工具执行过程总览配置 */
export interface AgentThinkingSummary {
  status: 'thinking' | 'end' | 'error' | 'cancel'
  label: string
  content: string
  defaultExpanded: boolean
  autoCollapse: boolean
}

/** 传给 `Attachments` / `FilesCard` 的暂存需求卡项 */
export interface AgentStagedAttachmentItem {
  uid: string
  name: string
  fileType: 'link'
  description: string
  showDelIcon: boolean
  maxWidth: string
  card: StoryContextCard
}

/**
 * 将会话消息列表映射为 `BubbleList` 所需条目。
 * - 用户消息靠右（`end`、`filled`），助手消息靠左（`start`、`borderless`）。
 * - 正文统一由 `collectMessageText` 从 `parts` 提取。
 * - 仅当助手处于 `streaming` 且 `parts` 为空（或正文与工具链都为空）时开启 `loading` 占位。
 */
export function mapMessagesToBubbleItems(messages: readonly AgentMessage[]): AgentBubbleItem[] {
  return messages.map((msg) => {
    const isUser = msg.role === 'user'
    const content = collectMessageText(msg)
    const isThinkingOnly =
      !isUser && msg.status === 'streaming' && msg.parts.length === 0 && !content
    return {
      id: msg.id,
      key: msg.id,
      placement: isUser ? 'end' : 'start',
      shape: 'corner',
      variant: isUser ? 'filled' : 'borderless',
      content,
      loading: isThinkingOnly,
      noStyle: false,
      message: msg,
    }
  })
}

/**
 * 将单条消息下的工具调用按“是否包含交互式确认/问答界面”分区（委托 `agent-parts` 统一口径）：
 * - `interactiveTools`: `awaiting_approval`（含倒计时与批准/拒绝控件）、`AskUserQuestion` 与超时审批
 * - `timelineTools`: 其余常规只读、执行中或已完结的工具调用，交由 `ThoughtChain` 渲染
 */
export function partitionMessageToolCalls(
  toolCalls: readonly AgentToolCall[],
): PartitionedToolCalls {
  return partitionToolCalls(toolCalls)
}

/**
 * 将单条消息的工具调用按交互语义分区（从 `parts` 读取 `tool` 片段）。
 * @param message 小熊 Agent 消息
 * @returns 时间线工具与交互工具两类
 */
export function partitionMessageParts(message: AgentMessage): PartitionedToolCalls {
  return partitionToolCalls(toolCallsOf(message.parts))
}

/** 将工具调用状态映射为思考链节点状态 */
function mapToolStatusToThoughtStatus(tc: AgentToolCall): 'loading' | 'success' | 'error' {
  if (tc.status === 'running') return 'loading'
  if (tc.status === 'rejected' || tc.status === 'aborted' || Boolean(tc.error)) return 'error'
  return 'success'
}

/**
 * 判断工具调用是否为「失败 / 拒绝 / 中断」态：此类工具的结果文本（如拒绝理由、错误原文）不得用作节点主标题。
 * @param tc 工具调用
 * @returns 失败态返回 true
 */
export function isFailedToolCall(tc: AgentToolCall): boolean {
  return tc.status === 'rejected' || tc.status === 'aborted' || Boolean(tc.error)
}

/**
 * 解析工具节点主标题（`thinkTitle`）：
 * - 优先级：`tc.summary` → `tc.targetLabel` → 动作摘要（`action`）→ 工具中文展示名；
 * - 失败态（rejected / aborted / 有 error）禁止使用 `resultPreview` 的摘要（拒绝理由 / 错误原文只留在展开详情）；
 * - 正常工具可保留 `resultPreview` 摘要兜底。
 *
 * @param tc 工具调用
 * @param display 工具展示名（labelZh / shortName）
 * @param action 已解析的动作摘要
 * @returns 节点主标题文案（永远非空）
 */
export function resolveToolThinkTitle(
  tc: AgentToolCall,
  display: { labelZh: string; shortName: string },
  action: string,
): string {
  const explicit = tc.summary?.trim() || tc.targetLabel?.trim() || action.trim()
  if (explicit) return explicit
  if (!isFailedToolCall(tc) && tc.resultPreview) {
    const resultView = formatToolResultDisplay(tc.resultPreview)
    if (resultView.summary) return resultView.summary
  }
  return display.labelZh || display.shortName || '工具调用'
}

/**
 * 计算工具耗时（毫秒）：优先取服务端 `elapsedSeconds`，否则由 `startedAt`/`finishedAt` 推导；
 * 运行中（running / awaiting_approval）不展示耗时，返回 undefined。
 * @param tc 工具调用
 * @returns 耗时毫秒；无法计算或运行中返回 undefined
 */
export function resolveToolDurationMs(
  tc: Pick<AgentToolCall, 'status' | 'elapsedSeconds' | 'startedAt' | 'finishedAt'>,
): number | undefined {
  if (tc.status === 'running' || tc.status === 'awaiting_approval') return undefined
  if (typeof tc.elapsedSeconds === 'number' && Number.isFinite(tc.elapsedSeconds)) {
    return Math.max(0, Math.round(tc.elapsedSeconds * 1000))
  }
  if (tc.startedAt && tc.finishedAt) {
    const start = Date.parse(tc.startedAt)
    const end = Date.parse(tc.finishedAt)
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start
  }
  return undefined
}

/**
 * 风险标签：需要用户确认的工具在节点右侧展示轻量「需确认」。
 * @param tc 工具调用
 * @returns 风险标签；无需确认返回 undefined
 */
function resolveToolRiskTag(tc: AgentToolCall): string | undefined {
  if (tc.risk === 'confirm_required' || tc.risk === 'native_confirm') return '需确认'
  return undefined
}

/**
 * 从工具入参预览中提取动作摘要（Read/Edit 取文件名、Grep/Glob 取 pattern、Bash 取 description 或命令首行、
 * Skill 取 skill 名、其余取首个字符串参数）。
 * @param tc 工具调用
 * @returns 动作摘要；无法提取时返回空串
 */
export function resolveToolActionSummary(tc: AgentToolCall): string {
  const raw = tc.paramsPreview
  if (!raw || raw.trim() === '' || raw.trim() === '{}') return ''
  let input: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    input = parsed as Record<string, unknown>
  } catch {
    return ''
  }
  const readStr = (key: string): string => {
    const value = input[key]
    return typeof value === 'string' && value.trim() ? value.trim() : ''
  }
  const firstLine = (text: string): string => {
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean)
    return line ?? ''
  }
  const fileNameOf = (filePath: string): string => {
    const segments = filePath.split(/[\\/]+/).filter(Boolean)
    return segments[segments.length - 1] ?? filePath
  }
  const name = tc.toolName
  if (name === 'Grep' || name === 'Glob') {
    return readStr('pattern') || readStr('glob') || readStr('path')
  }
  if (name === 'Bash' || name === 'PowerShell' || name === 'Execute') {
    return readStr('description') || firstLine(readStr('command'))
  }
  if (name === 'Skill') {
    return readStr('skill') || readStr('name')
  }
  if (name === 'Read' || name === 'Edit' || name === 'Write' || name === 'MultiEdit') {
    const filePath = readStr('file_path') || readStr('path')
    if (filePath) return fileNameOf(filePath)
  }
  // 通用兜底：首个非空字符串参数
  for (const value of Object.values(input)) {
    if (typeof value === 'string' && value.trim()) return firstLine(value)
  }
  return ''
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
    const action = resolveToolActionSummary(tc) || tc.targetLabel?.trim() || ''
    const thinkTitle = resolveToolThinkTitle(tc, display, action)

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
    const durationMs = resolveToolDurationMs(tc)
    const riskTag = resolveToolRiskTag(tc)
    return {
      id: tc.id,
      title: titleParts.join(' · '),
      thinkTitle,
      thinkContent,
      status: mapToolStatusToThoughtStatus(tc),
      isCanExpand: thinkContent.length > 0,
      isDefaultExpand: false,
      toolCall: tc,
      icon: resolveAgentToolIconKey(tc.toolName),
      action,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(riskTag ? { riskTag } : {}),
    }
  })
}

/**
 * 汇总一组工具调用的总耗时（毫秒）：优先按 `startedAt` 最小值 → `finishedAt` 最大值的时间跨度计算，
 * 无法得到时间跨度时退化为各工具 `durationMs` 之和；均取不到返回 undefined。
 * @param tools 时间线工具调用列表
 * @returns 总耗时毫秒；无法计算返回 undefined
 */
export function resolveToolsTotalDurationMs(tools: readonly AgentToolCall[]): number | undefined {
  let minStart = Number.POSITIVE_INFINITY
  let maxEnd = Number.NEGATIVE_INFINITY
  for (const tc of tools) {
    if (!tc.startedAt || !tc.finishedAt) continue
    const start = Date.parse(tc.startedAt)
    const end = Date.parse(tc.finishedAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue
    if (start < minStart) minStart = start
    if (end > maxEnd) maxEnd = end
  }
  if (Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd >= minStart) {
    return maxEnd - minStart
  }
  let sum = 0
  let hasAny = false
  for (const tc of tools) {
    const duration = resolveToolDurationMs(tc)
    if (duration !== undefined) {
      sum += duration
      hasAny = true
    }
  }
  return hasAny ? sum : undefined
}

/**
 * 为常规工具时间线构建 `Thinking` 过程总览摘要：
 * - 运行中保持展开（`status='thinking'`）实时展示进度，结束后自动收起（`autoCollapse=true`）减少对话流占位；
 * - 完成态标题 `已执行 N 项工具 · <总耗时>`（取不到耗时则省略耗时段，不出现 NaN / 0 毫秒）；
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

  const totalDurationMs = resolveToolsTotalDurationMs(timelineTools)
  const baseLabel = `已执行 ${timelineTools.length} 项工具`
  const doneLabel =
    totalDurationMs !== undefined ? `${baseLabel} · ${formatDuration(totalDurationMs)}` : baseLabel
  return {
    status: 'end',
    label: doneLabel,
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
