import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDetail } from '@devtask/shared'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { useJobExtras } from './useJobExtras'

const mockedRequest = vi.mocked(apiRequest)

function makeDetail(overrides: Partial<JobDetail> = {}): JobDetail {
  return {
    id: 'job-1',
    name: 'Respawned job',
    cwd: '/repo',
    state: 'working',
    status: 'busy',
    storyId: 'STORY-1',
    detail: 'running',
    alive: true,
    settled: false,
    ...overrides,
  }
}

describe('useJobExtras', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('refreshes matching detail silently without toggling detailLoading or wiping existing detail on failure', async () => {
    const extras = useJobExtras()
    mockedRequest.mockResolvedValueOnce(makeDetail())
    await extras.loadDetail('STORY-1', 'job-1')
    expect(extras.detail.value?.detail).toBe('running')
    expect(extras.detailLoading.value).toBe(false)

    // 静默轮询刷新：不进入 detailLoading，拿到 idle 后直接更新
    let sawLoadingDuringSilentPoll = false
    mockedRequest.mockImplementationOnce(async () => {
      sawLoadingDuringSilentPoll = extras.detailLoading.value
      return makeDetail({ status: 'idle', tempo: 'idle', detail: 'idle' })
    })
    await extras.loadDetail('STORY-1', 'job-1', { silent: true })
    expect(sawLoadingDuringSilentPoll).toBe(false)
    expect(extras.detailLoading.value).toBe(false)
    expect(extras.detail.value).toMatchObject({ status: 'idle', tempo: 'idle', detail: 'idle' })

    // 静默轮询偶发失败时保留现有详情，不闪出错误清空页面
    mockedRequest.mockRejectedValueOnce(new Error('temporary error'))
    await extras.loadDetail('STORY-1', 'job-1', { silent: true })
    expect(extras.detail.value?.detail).toBe('idle')
    expect(extras.detailError.value).toBe('')
  })
})
