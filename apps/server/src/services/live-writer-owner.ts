import {
  codeBuddyLiveSessionSchema,
  type CodeBuddyLiveSession,
  type WriterOwner,
} from '@devtask/shared'
import type { AcpConnectionOwner } from './acp-connection-owner.js'
import type { AcpTurnManager } from './acp-turn-manager.js'
import { CodeBuddyApiError, unwrapCodeBuddyData, type CodeBuddyApi } from './codebuddy-api.js'
import type { StoryService } from './story-service-supervisor.js'

/** 写入归属裁决依赖 */
export interface LiveWriterOwnerDeps {
  connectionOwner?: AcpConnectionOwner
  turnManager?: Pick<AcpTurnManager, 'hasActiveSessionTurn'>
  isCronSessionBusy?: (storyId: string, sessionId: string) => boolean
}

/**
 * 结合上游活会话状态、定时巡检占用、托管轮次与连接有效性裁决写入归属：
 * - 上游未占锁 → `'none'`
 * - 定时巡检正在该会话预热或派发 → `'cron'`
 * - 存在托管活动轮次 → `'self'`
 * - 连接空闲持锁、最后激活会话一致且校验连接仍有效 → `'self'`
 * - 其余占锁场景（无托管连接、会话不一致、或连接已被外部抢占踢掉）→ `'external'`
 */
export async function resolveLiveWriterOwner(
  deps: LiveWriterOwnerDeps,
  storyId: string,
  service: Pick<StoryService, 'port'>,
  live: { sessionId: string | null; writerOccupied: boolean },
): Promise<WriterOwner> {
  if (!live.writerOccupied) return 'none'
  const sessionId = live.sessionId
  if (
    sessionId &&
    (deps.isCronSessionBusy?.(storyId, sessionId) ||
      deps.connectionOwner?.isCronSessionBusy(storyId, sessionId))
  ) {
    return 'cron'
  }
  if (sessionId && deps.turnManager?.hasActiveSessionTurn(storyId, sessionId)) {
    return 'self'
  }
  if (
    sessionId &&
    deps.connectionOwner &&
    deps.connectionOwner.getActiveSessionId(storyId) === sessionId
  ) {
    const valid = await deps.connectionOwner.verifyConnection(storyId, service)
    if (valid) return 'self'
  }
  return 'external'
}

/**
 * 探测上游 `/api/v1/sessions/live` 并由 Node 裁决 `writerOwner`。
 */
export async function probeLiveSessionWithOwner(
  deps: LiveWriterOwnerDeps & { api: Pick<CodeBuddyApi, 'request'> },
  storyId: string,
  service: Pick<StoryService, 'port'>,
  timeoutMs: number,
): Promise<CodeBuddyLiveSession> {
  const result = await deps.api.request(
    service.port,
    '/api/v1/sessions/live',
    'GET',
    undefined,
    timeoutMs,
  )
  const parsed = codeBuddyLiveSessionSchema.safeParse(unwrapCodeBuddyData(result))
  if (!parsed.success) {
    throw new CodeBuddyApiError(502, 'CodeBuddy returned an invalid live session response.')
  }
  const writerOwner = await resolveLiveWriterOwner(deps, storyId, service, parsed.data)
  return { ...parsed.data, writerOwner }
}
