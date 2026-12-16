import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Job } from '@devtask/shared'
import { INSTANCES_CACHE_TTL_MS, invalidateInstancesCache, loadInstancesPage } from './snapshot.js'

/** 构造一条最小 Job，仅用于缓存测试 */
function makeJob(id: string): Job {
  return {
    id,
    storyId: 'story-1',
    name: `job-${id}`,
    cwd: '/tmp/workspace',
    state: 'working',
    status: 'busy',
  } satisfies Job
}

describe('instances 页内存缓存', () => {
  beforeEach(() => {
    invalidateInstancesCache()
    vi.restoreAllMocks()
  })

  it('TTL 内重复读取命中缓存，不重复调用重建函数', async () => {
    const rebuild = vi.fn(async () => ({
      jobs: [makeJob('a')],
      snapshotAt: '2026-01-01T00:00:01.000Z',
    }))
    const first = await loadInstancesPage(rebuild)
    const second = await loadInstancesPage(rebuild)

    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
    expect(INSTANCES_CACHE_TTL_MS).toBeGreaterThan(0)
  })

  it('force 强制绕开缓存并刷新缓存值', async () => {
    const rebuild = vi
      .fn()
      .mockResolvedValueOnce({ jobs: [makeJob('a')], snapshotAt: 't1' })
      .mockResolvedValueOnce({ jobs: [makeJob('b')], snapshotAt: 't2' })

    await loadInstancesPage(rebuild)
    const forced = await loadInstancesPage(rebuild, true)
    const afterForce = await loadInstancesPage(rebuild)

    expect(rebuild).toHaveBeenCalledTimes(2)
    expect(forced.jobs[0].id).toBe('b')
    expect(afterForce.jobs[0].id).toBe('b')
  })

  it('写操作失效后重新调用重建函数', async () => {
    const rebuild = vi
      .fn()
      .mockResolvedValueOnce({ jobs: [makeJob('a')], snapshotAt: 't1' })
      .mockResolvedValueOnce({ jobs: [makeJob('b')], snapshotAt: 't2' })

    await loadInstancesPage(rebuild)
    invalidateInstancesCache()
    const refreshed = await loadInstancesPage(rebuild)

    expect(rebuild).toHaveBeenCalledTimes(2)
    expect(refreshed.jobs[0].id).toBe('b')
  })

  it('缓存值只包含 jobs 与 snapshotAt，调用方按最小快照消费', async () => {
    const result = await loadInstancesPage(async () => ({
      jobs: [makeJob('a')],
      snapshotAt: 't1',
    }))
    expect(Object.keys(result).sort()).toEqual(['jobs', 'snapshotAt'])
  })
})
