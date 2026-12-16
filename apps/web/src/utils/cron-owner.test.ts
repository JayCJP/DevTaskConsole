import { describe, expect, it } from 'vitest'
import type { Cron } from '@devtask/shared'
import {
  CRON_OWNER_MISSING_HINT,
  cronOwnerSessionId,
  cronOwnerSessionTasks,
  cronOwnerSessionText,
  isCronOwnerMissing,
  isCronOwnerSessionId,
} from './cron-owner'

describe('utils/cron-owner', () => {
  it('以 ownerSessionId 为唯一真源，仅在缺省时回退 sessionId', () => {
    expect(cronOwnerSessionId({ ownerSessionId: 'cron-1', sessionId: 'upstream-1' })).toBe('cron-1')
    expect(cronOwnerSessionId({ sessionId: 'upstream-1' })).toBe('upstream-1')
    expect(cronOwnerSessionId({})).toBe('')
  })

  it('识别 owner_missing 与专属会话固定提示文案', () => {
    expect(isCronOwnerMissing({ ownerState: 'owner_missing' })).toBe(true)
    expect(isCronOwnerMissing({ ownerState: 'ok' })).toBe(false)
    expect(CRON_OWNER_MISSING_HINT).toBe('专属会话已丢失，下次操作将自动重建')
  })

  it('按 cron- 前缀识别专属会话并汇总会话到任务的映射', () => {
    expect(isCronOwnerSessionId('cron-task-1')).toBe(true)
    expect(isCronOwnerSessionId('session-plain')).toBe(false)
    const crons = [
      { id: 'task-1', cron: '15 * * * *', ownerSessionId: 'cron-task-1' },
      { id: 'task-2', cron: '45 * * * *', ownerSessionId: 'cron-task-1' },
      { id: 'task-3', cron: '5 * * * *' },
    ] as unknown as Cron[]
    const tasks = cronOwnerSessionTasks(crons)
    expect(tasks.get('cron-task-1')?.map((item) => item.id)).toEqual(['task-1', 'task-2'])
    expect(tasks.has('')).toBe(false)
    expect(cronOwnerSessionText({ ownerSessionId: 'cron-task-1' })).toBe('cron-task-1')
  })
})
