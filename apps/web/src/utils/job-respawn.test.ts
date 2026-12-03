import { describe, expect, it } from 'vitest'
import type { Job, JobDetail } from '@devtask/shared'
import { isJobReadyForReply, needsRespawnBeforeReply } from './job-respawn'

/** 构造一个列表中可见的已完成实例 */
function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: '轮次 1',
    cwd: '/workspace',
    state: 'done',
    storyId: 'STORY-1',
    ...overrides,
  }
}

/** 构造一个已退出进程的实例详情 */
function makeDetail(overrides: Partial<JobDetail> = {}): JobDetail {
  return {
    id: 'job-1',
    name: '轮次 1',
    cwd: '/workspace',
    state: 'done',
    storyId: 'STORY-1',
    settled: true,
    alive: false,
    ...overrides,
  }
}

describe('needsRespawnBeforeReply', () => {
  it('历史实例（settled 且 !alive 且终态）需要重启', () => {
    expect(needsRespawnBeforeReply(makeDetail(), makeJob())).toBe(true)
  })

  it('进程仍存活时不需要重启', () => {
    expect(needsRespawnBeforeReply(makeDetail({ alive: true }), makeJob())).toBe(false)
  })

  it('尚未终结的详情不需要重启', () => {
    expect(needsRespawnBeforeReply(makeDetail({ settled: false }), makeJob())).toBe(false)
  })

  it('详情未加载或没有选中实例时不重启', () => {
    expect(needsRespawnBeforeReply(null, makeJob())).toBe(false)
    expect(needsRespawnBeforeReply(makeDetail(), null)).toBe(false)
  })

  it('详情与选中实例不一致时不重启（防止旧详情误触）', () => {
    expect(needsRespawnBeforeReply(makeDetail({ id: 'job-old' }), makeJob())).toBe(false)
  })

  it('非终态实例即使命中 settled/alive 也不重启', () => {
    expect(
      needsRespawnBeforeReply(
        makeDetail({ state: 'working', settled: true, alive: false }),
        makeJob({ state: 'working' }),
      ),
    ).toBe(false)
  })

  it('failed 与 stopped 终态同样需要重启', () => {
    expect(
      needsRespawnBeforeReply(makeDetail({ state: 'failed' }), makeJob({ state: 'failed' })),
    ).toBe(true)
    expect(
      needsRespawnBeforeReply(makeDetail({ state: 'stopped' }), makeJob({ state: 'stopped' })),
    ).toBe(true)
  })
})

describe('isJobReadyForReply', () => {
  it('目标详情脱离历史终态后就绪', () => {
    expect(isJobReadyForReply(makeDetail({ alive: true }), 'STORY-1', 'job-1')).toBe(true)
    expect(isJobReadyForReply(makeDetail({ settled: false }), 'STORY-1', 'job-1')).toBe(true)
  })

  it('仍是历史终态时未就绪', () => {
    expect(isJobReadyForReply(makeDetail(), 'STORY-1', 'job-1')).toBe(false)
    expect(isJobReadyForReply(null, 'STORY-1', 'job-1')).toBe(false)
  })

  it('详情不属于目标实例时不就绪（避免轮询期间切实例误判）', () => {
    expect(isJobReadyForReply(makeDetail(), 'STORY-2', 'job-1')).toBe(false)
    expect(isJobReadyForReply(makeDetail(), 'STORY-1', 'job-2')).toBe(false)
  })
})
