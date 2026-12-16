/**
 * 定时巡检专属会话的展示辅助。
 * 定时巡检任务与实例页会话列表共用同一套口径：谁拥有某个专属会话、缺失时如何提示。
 */
import type { Cron } from '@devtask/shared'

/** 专属会话丢失后的固定提示文案：写路径会自动重建，读路径只标记 */
export const CRON_OWNER_MISSING_HINT = '专属会话已丢失，下次操作将自动重建'

/**
 * 读取任务绑定的专属会话 ID。
 * 统一以 ownerSessionId 为真源；上游回显的 sessionId 仅在缺省时作展示兜底。
 * @param cron 定时任务
 * @returns 专属会话 ID；未绑定时返回空字符串
 */
export function cronOwnerSessionId(cron: Pick<Cron, 'ownerSessionId' | 'sessionId'>): string {
  return cron.ownerSessionId ?? cron.sessionId ?? ''
}

/**
 * 判断任务在只读路径下是否标记为专属会话丢失。
 * @param cron 定时任务
 * @returns ownerState 为 owner_missing 时返回 true
 */
export function isCronOwnerMissing(cron: Pick<Cron, 'ownerState'>): boolean {
  return cron.ownerState === 'owner_missing'
}

/**
 * 判断会话是否被某个定时任务作为专属会话占用。
 * 服务端在创建/重建专属会话时会把会话重命名为 cron-{taskId}，据此识别。
 * @param sessionId 会话 ID
 * @returns 命中返回 true
 */
export function isCronOwnerSessionId(sessionId: string): boolean {
  return sessionId.startsWith('cron-')
}

/**
 * 从任务列表汇总「专属会话 ID → 占用该会话的任务」映射。
 * 任务未绑定会话时忽略；多个任务指向同一会话时保留全部任务。
 * @param crons 定时任务列表
 * @returns 专属会话 ID 到任务列表的映射
 */
export function cronOwnerSessionTasks(crons: readonly Cron[]): Map<string, Cron[]> {
  const map = new Map<string, Cron[]>()
  for (const cron of crons) {
    const sessionId = cron.ownerSessionId
    if (!sessionId) continue
    const bucket = map.get(sessionId)
    if (bucket) bucket.push(cron)
    else map.set(sessionId, [cron])
  }
  return map
}

/**
 * 读取某任务在界面上展示的专属会话文案。
 * @param cron 定时任务
 * @returns 专属会话 ID；缺失时返回空字符串
 */
export function cronOwnerSessionText(cron: Pick<Cron, 'ownerSessionId' | 'sessionId'>): string {
  return cronOwnerSessionId(cron)
}
