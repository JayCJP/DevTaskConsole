import type { Job, JobDetail } from '@devtask/shared'

/** 自动重启前必须满足的终态列表：active 状态不触发，避免误伤正在运行的实例 */
const TERMINAL_STATES: readonly Job['state'][] = ['done', 'stopped', 'failed']

/**
 * 判断选中一个历史实例时是否需要自动重启后再回复。
 *
 * 判定依据（见 docs/DevTask-Console-需求规格.md 的历史实例定义）：
 * - 详情必须已加载，且 `settled === true && alive === false` 表示进程已退出；
 * - 详情 id 必须与当前选中实例一致，防止旧请求详情覆盖新选中实例后被误判；
 * - 实例状态必须处于终态，避免 working/blocked 等中间态被误重启（重启会开新会话）。
 *
 * 进程已退出时直接发消息，CodeBuddy 会把消息落盘为「下次会话启动再发」，
 * 因此需要先重启让会话恢复存活，消息才能即时投递。
 *
 * @param detail 当前选中实例的详情（来自详情接口）
 * @param job 当前选中的实例
 * @returns 需要自动重启返回 true，否则返回 false
 */
export function needsRespawnBeforeReply(detail: JobDetail | null, job: Job | null): boolean {
  if (!detail || !job) return false
  if (detail.id !== job.id) return false
  if (detail.settled !== true || detail.alive !== false) return false
  return TERMINAL_STATES.includes(job.state)
}

/**
 * 判断实例是否已就绪可直接回复（轮询等待重启生效时使用）。
 * 与 needsRespawnBeforeReply 的区别：只依据目标详情自身判定，不依赖实时选中项，
 * 避免轮询期间用户切换实例造成误判。
 * @param detail 目标实例的最新详情
 * @param storyId 目标 Story 标识
 * @param jobId 目标实例 ID
 * @returns 详情匹配目标且进程已恢复存活返回 true
 */
export function isJobReadyForReply(
  detail: JobDetail | null,
  storyId: string,
  jobId: string,
): boolean {
  if (!detail) return false
  if (detail.id !== jobId || detail.storyId !== storyId) return false
  return detail.settled !== true || detail.alive !== false
}
