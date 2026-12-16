import { describe, expect, it, vi } from 'vitest'
import type { CronTaskMapping } from '../../aggregator/cron-data.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'
import {
  pauseOwnedCronTasks,
  resumePausedCronTasks,
  type CronLifecycleDeps,
} from './cron-lifecycle.js'

/**
 * 构造生命周期测试用的替身依赖：内存映射表 + 可编程的客户端桩。
 * @param initial 初始映射记录
 * @returns 依赖对象与桩引用
 */
function createFakeDeps(initial: CronTaskMapping[] = []) {
  const mappings = new Map(initial.map((item) => [item.taskId, { ...item }]))
  const store = {
    list: vi.fn(async () => [...mappings.values()].map((item) => ({ ...item }))),
    update: vi.fn(async (taskId: string, patch: Partial<CronTaskMapping>) => {
      const current = mappings.get(taskId)
      if (!current) return undefined
      const updated = { ...current, ...patch }
      mappings.set(taskId, updated)
      return updated
    }),
  }
  const client = {
    list: vi.fn(async () => [{ id: 'task-1', cron: '5,25,45 * * * *', enabled: true }]),
    update: vi.fn(async () => ({ ok: true })),
  }
  const deps: CronLifecycleDeps = {
    mappings: store,
    client: client as unknown as Pick<ScheduledTaskClient, 'list' | 'update'>,
  }
  return { deps, store, client, mappings }
}

describe('cron lifecycle single implementation', () => {
  it('pauses enabled owned tasks and marks them as paused by service stop', async () => {
    const { deps, store, client } = createFakeDeps([
      { taskId: 'task-1', storyId: 'STORY-1', ownerSessionId: 'session-a', mode: 'query_only' },
    ])

    const result = await pauseOwnedCronTasks(deps, 'STORY-1', 60299, true)

    expect(result).toEqual({ paused: ['task-1'], warnings: [] })
    expect(client.list).toHaveBeenCalledWith(60299, { sessionId: 'session-a' })
    expect(client.update).toHaveBeenCalledWith(60299, 'task-1', {
      enabled: false,
      ownerSessionId: 'session-a',
    })
    expect(store.update).toHaveBeenCalledWith('task-1', { pausedByServiceStop: true })
  })

  it('skips manually paused tasks so recovery does not re-enable them', async () => {
    const { deps, store, client } = createFakeDeps([
      { taskId: 'task-1', storyId: 'STORY-1', ownerSessionId: 'session-a', mode: 'query_only' },
    ])
    client.list.mockResolvedValue([{ id: 'task-1', cron: '5,25,45 * * * *', enabled: false }])

    const result = await pauseOwnedCronTasks(deps, 'STORY-1', 60299, true)

    expect(result).toEqual({ paused: [], warnings: [] })
    expect(store.update).not.toHaveBeenCalled()
  })

  it('warns instead of lying when the service is unreachable', async () => {
    const { deps, client } = createFakeDeps([
      { taskId: 'task-1', storyId: 'STORY-1', ownerSessionId: 'session-a', mode: 'query_only' },
    ])

    const result = await pauseOwnedCronTasks(deps, 'STORY-1', 60299, false)

    expect(result.paused).toEqual([])
    expect(result.warnings).toHaveLength(1)
    expect(client.update).not.toHaveBeenCalled()
  })

  it('re-enables tasks and clears the pause flag when resuming after a failed stop', async () => {
    const { deps, store, client } = createFakeDeps([
      {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'session-a',
        mode: 'query_only',
        pausedByServiceStop: true,
      },
    ])

    const restored = await resumePausedCronTasks(deps, 60299, ['task-1'])

    expect(restored).toBe(1)
    expect(client.update).toHaveBeenCalledWith(60299, 'task-1', {
      enabled: true,
      ownerSessionId: 'session-a',
    })
    expect(store.update).toHaveBeenCalledWith('task-1', { pausedByServiceStop: false })
  })
})
