import type { Job, JobDetail } from '@devtask/shared'
import type { JobOutputMessage } from './job-output'

/** 传给 Element-Plus-X `BubbleList` 的实例输出消息项 */
export interface JobOutputBubbleItem {
  id: string
  key: string
  placement: 'start' | 'end'
  shape: 'corner'
  variant: 'filled' | 'borderless'
  content: string
  loading: boolean
  noStyle: boolean
  maxWidth: string
  message: JobOutputMessage | null
  isPendingPlaceholder?: boolean
}

const TERMINAL_JOB_STATES = new Set(['done', 'failed', 'stopped'])

function matchingDetail(
  job: Job | null | undefined,
  detail: JobDetail | null | undefined,
): JobDetail | null {
  if (!job || !detail) return null
  if (detail.id !== job.id) return null
  if (job.storyId && detail.storyId && detail.storyId !== job.storyId) return null
  return detail
}

function isIdleDetail(detail: JobDetail | null): boolean {
  if (!detail) return false
  if (detail.status === 'idle' || detail.tempo === 'idle') return true
  return detail.detail?.trim().toLowerCase() === 'idle'
}

/**
 * 判断实例当前是否处于活跃执行/排队状态（用于决定是否展示 `Thinking` 实时指示器）。
 * CodeBuddy 重新激活或单轮执行结束的常驻 worker，`state` 仍保持 `'working'`，
 * 但 `status` / `tempo` / `detail` 会转为 `'idle'`，此时不再展示加载态。
 */
export function isJobOutputActive(job: Job | null | undefined, detail?: JobDetail | null): boolean {
  if (!job) return false
  if (TERMINAL_JOB_STATES.has(job.state) || job.status === 'stopped') return false

  const matched = matchingDetail(job, detail)
  if (matched) {
    if (
      TERMINAL_JOB_STATES.has(matched.state) ||
      matched.status === 'stopped' ||
      matched.settled === true ||
      matched.alive === false
    ) {
      return false
    }
    if (matched.state === 'queued') return true
    if (isIdleDetail(matched)) return false
    if (matched.status === 'busy') return true
  }

  if (job.state === 'queued') return true
  if (job.status === 'idle' || job.tempo === 'idle') return false
  return job.status === 'busy' || job.state === 'working'
}

/**
 * 判断实例是否已进入终结态（已完成、异常或已停止）。
 */
export function isJobOutputTerminal(
  job: Job | null | undefined,
  detail?: JobDetail | null,
): boolean {
  if (!job) return false
  if (TERMINAL_JOB_STATES.has(job.state) || job.status === 'stopped') return true
  const matched = matchingDetail(job, detail)
  if (!matched) return false
  return (
    TERMINAL_JOB_STATES.has(matched.state) ||
    matched.status === 'stopped' ||
    matched.settled === true ||
    matched.alive === false
  )
}

/**
 * 生成 `Thinking` 指示器的展示文案，优先透出上游实例当前活动摘要。
 */
export function buildJobThinkingLabel(
  job: Job | null | undefined,
  detail: JobDetail | null | undefined,
  hasMessages: boolean,
): string {
  const activity = detail?.detail?.trim()
  if (activity) return `实例执行中 · ${activity}`
  if (job?.state === 'queued') return '实例排队等待中…'
  return hasMessages ? '实例正在执行中…' : '等待实时输出…'
}

/**
 * 将 `parseJobOutput` 解析出的对话消息映射为 `BubbleList` 渲染条目。
 * - 用户输入靠右（`end`、`filled`），助手输出靠左（`start`、`borderless`）。
 * - 实例处于活跃执行且已有历史消息时，在末尾追加一条 `loading` 占位气泡承载 `Thinking` 指示器。
 */
export function mapJobOutputToBubbleItems(
  messages: readonly JobOutputMessage[],
  options: { isActive?: boolean } = {},
): JobOutputBubbleItem[] {
  const items: JobOutputBubbleItem[] = messages.map((msg, index) => {
    const isUser = msg.role === 'user'
    const key = `job-msg-${index}-${msg.role}`
    return {
      id: key,
      key,
      placement: isUser ? 'end' : 'start',
      shape: 'corner',
      variant: isUser ? 'filled' : 'borderless',
      content: msg.text,
      loading: false,
      noStyle: false,
      maxWidth: isUser ? '82%' : '90%',
      message: msg,
    }
  })

  if (options.isActive && messages.length > 0) {
    items.push({
      id: 'job-output-pending',
      key: 'job-output-pending',
      placement: 'start',
      shape: 'corner',
      variant: 'borderless',
      content: '',
      loading: true,
      noStyle: true,
      maxWidth: '90%',
      message: null,
      isPendingPlaceholder: true,
    })
  }

  return items
}
