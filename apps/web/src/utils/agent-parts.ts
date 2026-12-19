import type {
  AgentImagePart,
  AgentMessagePart,
  AgentNoticePart,
  AgentOpenUiPart,
  AgentReasoningPart,
  AgentTaskPart,
  AgentTextPart,
  AgentToolCall,
} from '@devtask/shared'

/**
 * 组件层渲染项：`AgentMessageParts` 的 v-for 数据源。
 * 审批类工具不进入渲染项（由 `AgentView` 单独渲染审批卡），只作为分组分隔符。
 */
export type AgentRenderItem =
  | { kind: 'reasoning'; key: string; part: AgentReasoningPart }
  | { kind: 'text'; key: string; part: AgentTextPart; fallbackOpenUi: boolean }
  | { kind: 'openui'; key: string; part: AgentOpenUiPart }
  | { kind: 'image'; key: string; part: AgentImagePart }
  | { kind: 'task'; key: string; part: AgentTaskPart }
  | { kind: 'notice'; key: string; part: AgentNoticePart }
  | { kind: 'tools'; key: string; toolCalls: AgentToolCall[] }

/** 可流式片段：`part_delta` 只对带文本的可流式片段追加 */
type StreamingPart = AgentTextPart | AgentReasoningPart | AgentOpenUiPart

/**
 * 判断片段是否为可流式文本片段（`text` / `reasoning` / `openui`）。
 * @param part 消息片段
 * @returns 可流式片段返回 true
 */
function isStreamingPart(part: AgentMessagePart): part is StreamingPart {
  return part.type === 'text' || part.type === 'reasoning' || part.type === 'openui'
}

/** 单片段渲染项 key：`${part.type}:${part.id}`（与 `AgentMessageParts` 模板 key 一致） */
function partKey(part: AgentMessagePart): string {
  return `${part.type}:${part.id}`
}

/**
 * 计算插入位置：按 `index` 插入排序（同 index 冲突保持到达顺序，插在其后）。
 * 服务端产生的 `index` 从 0 连续递增，`parts[i]` 的隐含下标即该片段首次创建时的 index，
 * 因此首个 `i >= index` 的位置即插入点。
 * @param parts 现有片段列表（已按首次创建 index 排序）
 * @param index 服务端下发的顺序下标
 * @returns 插入位置（等于 parts.length 表示追加到末尾）
 */
function findInsertPosition(parts: readonly AgentMessagePart[], index: number): number {
  for (let i = 0; i < parts.length; i += 1) {
    if (i >= index) return i
  }
  return parts.length
}

/**
 * 全量 upsert：按 `part.id` 命中则原位替换（保留原 index，忽略传入 index），
 * 否则按 `index` 插入排序（乱序 index 也能落到正确位置）。
 * 可流式片段（text / reasoning / openui）命中时：若 incoming.text 比现有短（迟到快照），保留更长文本。
 *
 * @param parts 现有片段列表（不修改入参）
 * @param index 服务端下发的顺序下标
 * @param part 本次到达的完整片段快照
 * @returns 更新后的新片段列表
 */
export function upsertPart(
  parts: readonly AgentMessagePart[],
  index: number,
  part: AgentMessagePart,
): AgentMessagePart[] {
  const existingIndex = parts.findIndex((item) => item.id === part.id)
  if (existingIndex >= 0) {
    const existing = parts[existingIndex]!
    let next: AgentMessagePart = part
    if (
      isStreamingPart(existing) &&
      isStreamingPart(part) &&
      existing.type === part.type &&
      part.text.length < existing.text.length
    ) {
      // 迟到快照文本更短：保留已流式累积的更长正文，状态等其余字段以 incoming 为准
      next = { ...part, text: existing.text } as AgentMessagePart
    }
    const result = [...parts]
    result[existingIndex] = next
    return result
  }
  const insertAt = findInsertPosition(parts, Math.max(0, Math.floor(index)))
  return [...parts.slice(0, insertAt), part, ...parts.slice(insertAt)]
}

/**
 * 文本增量：向指定 part 的 text 追加 delta。
 * 找不到 part 时按 partId 前缀创建占位片段（兜底，服务端保证 part 先行）：
 * - `t:` → text；`r:` → reasoning（startedAt=nowIso, status='streaming'）；`tool:` → openui（status='streaming'）；
 * - 其它前缀忽略并原样返回（新数组引用，便于调用方统一赋值）。
 *
 * @param parts 现有片段列表（不修改入参）
 * @param partId 片段 id
 * @param delta 本次增量文本
 * @param nowIso 当前时间（ISO 字符串，用于占位片段 startedAt）
 * @returns 更新后的新片段列表
 */
export function appendPartDelta(
  parts: readonly AgentMessagePart[],
  partId: string,
  delta: string,
  nowIso: string,
): AgentMessagePart[] {
  if (!partId || !delta) return [...parts]
  const existingIndex = parts.findIndex((item) => item.id === partId)
  if (existingIndex >= 0) {
    const existing = parts[existingIndex]!
    if (!isStreamingPart(existing)) return [...parts]
    const result = [...parts]
    result[existingIndex] = { ...existing, text: existing.text + delta } as AgentMessagePart
    return result
  }
  // 兜底：part 尚未到达时按 id 前缀建占位片段并追加到末尾
  if (partId.startsWith('t:')) {
    return [...parts, { type: 'text', id: partId, text: delta }]
  }
  if (partId.startsWith('r:')) {
    const placeholder: AgentReasoningPart = {
      type: 'reasoning',
      id: partId,
      text: delta,
      status: 'streaming',
      startedAt: nowIso,
    }
    return [...parts, placeholder]
  }
  if (partId.startsWith('tool:')) {
    const placeholder: AgentOpenUiPart = {
      type: 'openui',
      id: partId,
      text: delta,
      status: 'streaming',
    }
    return [...parts, placeholder]
  }
  return [...parts]
}

/**
 * 提取片段中全部工具调用（按出现顺序），对应 shared 的 `collectMessageToolCalls`。
 * @param parts 消息片段列表
 * @returns 工具调用数组
 */
export function toolCallsOf(parts: readonly AgentMessagePart[]): AgentToolCall[] {
  return parts.flatMap((part) => (part.type === 'tool' ? [part.toolCall] : []))
}

/**
 * 交互式工具判定：需要审批面板或问答表单的工具调用（含超时审批）。
 * 这些工具不进入通用时间线，由 `AgentView` 以 `AgentApprovalCard` 渲染。
 * @param tc 工具调用
 * @returns 需要交互卡片渲染返回 true
 */
export function isInteractiveToolCall(tc: AgentToolCall): boolean {
  return (
    tc.status === 'awaiting_approval' ||
    tc.toolName === 'AskUserQuestion' ||
    tc.approval?.status === 'timed_out'
  )
}

/**
 * 工具调用分区：时间线工具（通用 `ThoughtChain`）vs 交互工具（`AgentApprovalCard`）。
 * @param toolCalls 工具调用列表
 * @returns 两类工具调用数组（保持原顺序）
 */
export function partitionToolCalls(toolCalls: readonly AgentToolCall[]): {
  timelineTools: AgentToolCall[]
  interactiveTools: AgentToolCall[]
} {
  const timelineTools: AgentToolCall[] = []
  const interactiveTools: AgentToolCall[] = []
  for (const tc of toolCalls) {
    if (isInteractiveToolCall(tc)) interactiveTools.push(tc)
    else timelineTools.push(tc)
  }
  return { timelineTools, interactiveTools }
}

/** 上次 buildRenderItems 结果记忆：parts 数组引用不变时直接复用，text 片段引用不变时不重复判定 OpenUI 兜底 */
interface BuildRenderItemsMemo {
  parts: readonly AgentMessagePart[]
  isOpenUiText: (part: AgentTextPart) => boolean
  items: AgentRenderItem[]
  textFlags: Array<{ part: AgentTextPart; flag: boolean }>
}

/** 最近一次归并结果（模块级单槽记忆，随最新一次 buildRenderItems 调用更新） */
let lastRenderItems: BuildRenderItemsMemo = {
  parts: [],
  isOpenUiText: () => false,
  items: [],
  textFlags: [],
}

/**
 * 在上次记忆中查找某 text 片段的兜底判定结果。
 * @param part 文本片段
 * @returns 命中记忆返回布尔值，否则 undefined
 */
function lookupTextFallback(part: AgentTextPart): boolean | undefined {
  return lastRenderItems.textFlags.find((entry) => entry.part === part)?.flag
}

/**
 * 将 parts 归并为渲染项：
 * - 相邻非交互工具片段合并为连续的 `tools` 组（key = `tools:${首个 tool.id}`）；
 * - 交互工具作为分组分隔符（不进入渲染项），不跨边界合并；
 * - 其它片段按 type 一对一映射，key = `${part.type}:${part.id}`；
 * - `text` 片段的 OpenUI 兜底判定由 `isOpenUiText` 注入（默认关闭，组件传入有界 memo 的判定函数）；
 *   片段引用未变（同一 text 片段未得到新快照）时直接复用上次判定结果，避免流式期间反复解析全文。
 *
 * @param parts 消息片段列表
 * @param isOpenUiText text 片段 OpenUI 兜底判定函数（可省略，默认 false）
 * @returns 渲染项列表（顺序与片段一致）
 */
export function buildRenderItems(
  parts: readonly AgentMessagePart[],
  isOpenUiText: (part: AgentTextPart) => boolean = () => false,
): AgentRenderItem[] {
  if (parts === lastRenderItems.parts && isOpenUiText === lastRenderItems.isOpenUiText) {
    return lastRenderItems.items
  }
  const nextMemo: BuildRenderItemsMemo = {
    parts,
    isOpenUiText,
    items: [],
    textFlags: [],
  }
  const items = nextMemo.items
  let pendingTools: AgentToolCall[] = []

  /** 收束当前累积的相邻时间线工具组 */
  const flushTools = (): void => {
    if (pendingTools.length === 0) return
    items.push({ kind: 'tools', key: `tools:${pendingTools[0]!.id}`, toolCalls: pendingTools })
    pendingTools = []
  }

  for (const part of parts) {
    if (part.type === 'tool') {
      if (isInteractiveToolCall(part.toolCall)) {
        // 交互工具作为分组分隔符：先收束前面的时间线组，自身不进入渲染项
        flushTools()
        continue
      }
      pendingTools.push(part.toolCall)
      continue
    }
    flushTools()
    switch (part.type) {
      case 'reasoning':
        items.push({ kind: 'reasoning', key: partKey(part), part })
        break
      case 'text': {
        const fallbackOpenUi =
          Boolean(part.text) && (lookupTextFallback(part) ?? isOpenUiText(part))
        nextMemo.textFlags.push({ part, flag: fallbackOpenUi })
        items.push({ kind: 'text', key: partKey(part), part, fallbackOpenUi })
        break
      }
      case 'openui':
        items.push({ kind: 'openui', key: partKey(part), part })
        break
      case 'image':
        items.push({ kind: 'image', key: partKey(part), part })
        break
      case 'task':
        items.push({ kind: 'task', key: partKey(part), part })
        break
      case 'notice':
        items.push({ kind: 'notice', key: partKey(part), part })
        break
      default:
        // 未知片段类型安全忽略（不阻断其余片段渲染）
        break
    }
  }
  flushTools()
  lastRenderItems = nextMemo
  return items
}

/**
 * 本地闭合（无终态事件时，如主动停止导致连接中断）：
 * - reasoning：`streaming` 与 `done` 均 → `aborted`（写 finishedAt；有 startedAt 时计算 durationMs；已 `aborted`/`error` 保持不变）
 * - tool：toolCall.status 为 `running`/`awaiting_approval` → `aborted`；`approval.status === 'pending'` → `aborted`
 * - task：`running`/`pending` → `stopped`
 * - openui：`streaming` → `aborted`
 * 其余片段与状态原样保留（不修改入参）。
 *
 * @param parts 当前消息片段列表
 * @param nowIso 闭合时间点（ISO 字符串）
 * @returns 闭合后的新片段列表
 */
export function finalizeLocallyAbortedTurn(
  parts: readonly AgentMessagePart[],
  nowIso: string,
): AgentMessagePart[] {
  const nowMs = Date.parse(nowIso)
  return parts.map((part): AgentMessagePart => {
    switch (part.type) {
      case 'reasoning': {
        // 与后端 finalizeAbortedTurn 语义对齐：整轮已 done 的 reasoning 也随本轮中断改为 aborted
        if (part.status !== 'streaming' && part.status !== 'done') return part
        const startedMs = Date.parse(part.startedAt)
        const durationMs =
          Number.isFinite(startedMs) && Number.isFinite(nowMs) && nowMs >= startedMs
            ? nowMs - startedMs
            : undefined
        return {
          ...part,
          status: 'aborted',
          finishedAt: nowIso,
          ...(durationMs !== undefined ? { durationMs } : {}),
        }
      }
      case 'tool': {
        const tc = part.toolCall
        const nextStatus =
          tc.status === 'running' || tc.status === 'awaiting_approval' ? 'aborted' : tc.status
        const nextApprovalStatus =
          tc.approval?.status === 'pending' ? 'aborted' : tc.approval?.status
        if (nextStatus === tc.status && nextApprovalStatus === tc.approval?.status) return part
        return {
          ...part,
          toolCall: {
            ...tc,
            status: nextStatus,
            ...(tc.approval && nextApprovalStatus !== tc.approval.status
              ? { approval: { ...tc.approval, status: nextApprovalStatus! } }
              : {}),
          },
        }
      }
      case 'task': {
        if (part.status !== 'running' && part.status !== 'pending') return part
        return { ...part, status: 'stopped' }
      }
      case 'openui': {
        if (part.status !== 'streaming') return part
        return { ...part, status: 'aborted' }
      }
      default:
        return part
    }
  })
}
