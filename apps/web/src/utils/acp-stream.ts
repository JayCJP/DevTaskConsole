/**
 * ACP 流式输出辅助工具：
 * - 帧级合并（FrameCoalescer）：把同一帧内到达的多条 SessionUpdate 回调合并为一次执行，
 *   将重渲染次数从「每 chunk 一次」降到「每帧一次」，避免高频 agent_message_chunk / thought_chunk
 *   造成 Vue 组件反复重渲染与滚动抖动。
 * - Agent 阶段（AgentPhaseInfo）→ 中文阶段标签：消费 `session_info_update._meta["codebuddy.ai/agentPhase"]`，
 *   供实例页展示「正在请求模型 / 正在调用工具 / 等待权限确认…」等真实阶段。
 *
 * 数据口径来自 docs/codebuddy-openapi.json 的 AgentPhaseInfo / SessionUpdate 定义。
 */

/** ACP 流式帧合并器 */
export interface FrameCoalescer {
  /** 追加一条待执行任务；同一帧内多次调用只调度一次 flush */
  push(task: () => void): void
  /** 立即同步执行所有待执行任务（用于终结事件，保证顺序） */
  flushNow(): void
  /** 释放内部定时器（组件卸载 / 切换会话时调用） */
  cancel(): void
}

/**
 * 调度一次「下一帧」回调，返回取消函数。
 * 浏览器环境优先 requestAnimationFrame；无 rAF 时退回 setTimeout(16)。
 * @param callback 帧回调
 * @returns 取消调度函数
 */
function scheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => callback())
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    }
  }
  const timer = setTimeout(callback, 16)
  return () => clearTimeout(timer)
}

/**
 * 创建 ACP 帧合并器：同一帧内的多条更新合并为一次批量执行。
 * 使用场景：SSE 解析出的每条 session/update 先 push 到队列，由 flush 统一执行，
 * 避免「一 chunk 一渲染」。
 * @returns 帧合并器
 */
export function createFrameCoalescer(): FrameCoalescer {
  let queue: Array<() => void> = []
  let cancelScheduled: (() => void) | null = null

  /** 执行并清空队列；任务抛错不影响后续任务执行 */
  const runQueue = (): void => {
    cancelScheduled = null
    if (!queue.length) return
    const batch = queue
    queue = []
    for (const task of batch) {
      try {
        task()
      } catch {
        // 单个任务异常不阻断批量执行
      }
    }
  }

  return {
    push(task: () => void): void {
      queue.push(task)
      if (!cancelScheduled) {
        cancelScheduled = scheduleFrame(runQueue)
      }
    },
    flushNow(): void {
      cancelScheduled?.()
      runQueue()
    },
    cancel(): void {
      cancelScheduled?.()
      cancelScheduled = null
      queue = []
    },
  }
}

/** ACP Agent 阶段（与 OpenAPI AgentPhaseInfo.phase 对齐） */
export type AcpAgentPhase =
  | 'preparing'
  | 'model_requesting'
  | 'model_streaming'
  | 'model_done'
  | 'tool_executing'
  | 'waiting_for_permission'
  | 'waiting_for_user'
  | 'retrying'
  | 'idle'

/** 九种上游阶段与空闲（顺序与 OpenAPI AgentPhaseInfo.phase 一致） */
export const ACP_AGENT_PHASES: readonly AcpAgentPhase[] = [
  'preparing',
  'model_requesting',
  'model_streaming',
  'model_done',
  'tool_executing',
  'waiting_for_permission',
  'waiting_for_user',
  'retrying',
  'idle',
]

/** Agent 阶段展示文案 */
export interface AcpAgentPhaseLabel {
  /** 中文阶段摘要，如「正在调用工具」 */
  label: string
  /** 阶段性质：驱动前端选择状态色 */
  tone: 'neutral' | 'brand' | 'warning' | 'success'
}

/**
 * 将 ACP Agent 阶段映射为中文展示文案与色调。
 * @param phase AgentPhaseInfo.phase 原始取值
 * @param toolName 当前执行工具名（仅 tool_executing 阶段有效，可空）
 * @returns 阶段标签；未知阶段返回 null
 */
export function resolveAgentPhaseLabel(
  phase: string | undefined,
  toolName?: string,
): AcpAgentPhaseLabel | null {
  switch (phase) {
    case 'preparing':
      return { label: '准备中', tone: 'neutral' }
    case 'model_requesting':
      return { label: '等待模型响应', tone: 'brand' }
    case 'model_streaming':
      return { label: '模型输出中', tone: 'brand' }
    case 'model_done':
      return { label: '模型输出完成', tone: 'neutral' }
    case 'tool_executing':
      return {
        label: toolName ? `正在执行 ${toolName}` : '正在执行工具',
        tone: 'brand',
      }
    case 'waiting_for_permission':
      return { label: '等待权限确认', tone: 'warning' }
    case 'waiting_for_user':
      return { label: '等待你的回答', tone: 'warning' }
    case 'retrying':
      return { label: '正在重试', tone: 'warning' }
    case 'idle':
      return { label: '空闲', tone: 'success' }
    default:
      return null
  }
}

/**
 * 将轮次执行阶段（来自 node `turn.status` / 轮次状态快照）映射为展示文案与色调。
 * 复用 `resolveAgentPhaseLabel`，未知阶段不猜测、返回 null。
 * @param phase 阶段值
 * @param toolName 当前执行工具名（仅 tool_executing / waiting_for_permission 有值）
 * @returns 阶段标签或 null
 */
export function resolveTurnPhaseLabel(
  phase: string | undefined,
  toolName?: string,
): AcpAgentPhaseLabel | null {
  return resolveAgentPhaseLabel(phase, toolName)
}

/**
 * 格式化「已用时间」：用于长时间无新正文时给出持续计时，避免被误判为卡死。
 * @param startedAt 起始时间戳（毫秒）
 * @param now 当前时间（毫秒）
 * @returns 如「0 秒」「1 分 4 秒」「1 小时 1 分」；入参非法返回 null
 */
export function formatElapsed(startedAt: number | undefined, now: number): string | null {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null
  const elapsedMs = Math.max(0, now - startedAt)
  const totalSeconds = Math.floor(elapsedMs / 1000)
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return `${totalMinutes} 分 ${seconds} 秒`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours} 小时 ${minutes} 分`
}

/**
 * 当前流式回复的「进行中」阶段判定：供实例页在等待模型 / 执行工具时展示实时进度，
 * 避免只显示静态的「正在思考」。返回 null 表示阶段已结束（idle）或未知。
 * @param phase 会话最近一次 agentPhase
 * @returns 是否仍在进行中的布尔值；无法判定时返回 null
 */
export function isActiveAgentPhase(phase: string | undefined): boolean | null {
  if (!phase) return null
  if (phase === 'idle') return false
  return (
    phase === 'preparing' ||
    phase === 'model_requesting' ||
    phase === 'model_streaming' ||
    phase === 'model_done' ||
    phase === 'tool_executing' ||
    phase === 'waiting_for_permission' ||
    phase === 'waiting_for_user' ||
    phase === 'retrying'
  )
}

/** ACP 上下文用量（来自 usage_update 事件） */
export interface AcpUsageInfo {
  /** 已使用 token 数 */
  used: number
  /** 上下文窗口大小（token） */
  size: number
}

/**
 * 将 usage_update 事件解析为用量信息；字段非法时返回 null。
 * @param update SessionUpdate 原始对象（应为 usage_update）
 * @returns 用量信息或 null
 */
export function extractUsageInfo(update: Record<string, unknown>): AcpUsageInfo | null {
  const used = typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : null
  const size = typeof update.size === 'number' && Number.isFinite(update.size) ? update.size : null
  if (used === null || size === null || size <= 0) return null
  return { used, size }
}

/**
 * 格式化上下文用量百分比文案，如「上下文 8%」。
 * @param usage 用量信息
 * @returns 百分比文案；无效时返回 null
 */
export function formatUsagePercent(usage: AcpUsageInfo): string | null {
  const pct = Math.round((usage.used / usage.size) * 100)
  return Number.isFinite(pct) ? `上下文 ${Math.max(0, pct)}%` : null
}
