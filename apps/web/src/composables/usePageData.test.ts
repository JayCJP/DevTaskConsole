import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelState } from '@devtask/shared'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { usePageData } from './usePageData'

const mockedRequest = vi.mocked(apiRequest)
const snapshotAt = '2026-12-09T10:00:00.000Z'
const channel: ChannelState = { fetchedAt: snapshotAt, ok: true, stale: false }

/** 每个页面接口的最小合法响应（空数组即可通过 zod 校验） */
function responseFor(path: string): unknown {
  if (path.includes('/pages/inbox')) {
    return { inbox: [], requirements: [], workspacePipelines: [], openQuestions: [], snapshotAt }
  }
  if (path.includes('/pages/crons')) {
    return { crons: [], workspacePipelines: [], requirements: [], snapshotAt }
  }
  if (path.includes('/pages/instances')) {
    return { workspacePipelines: [], requirements: [], snapshotAt }
  }
  if (path.includes('/pages/release-gate')) {
    return { harnessActive: [], channels: { devops: channel }, snapshotAt }
  }
  return { bugs: [], harnessBugs: [], openQuestions: [], requirements: [], snapshotAt }
}

beforeEach(() => {
  mockedRequest.mockReset()
  mockedRequest.mockImplementation(async (path: string) => responseFor(path))
})

describe('usePageData', () => {
  it('loads each page from its own endpoint', async () => {
    const data = usePageData()
    await Promise.all([
      data.loadInbox(),
      data.loadInstances(),
      data.loadCrons(),
      data.loadReleaseGate(),
    ])

    const paths = mockedRequest.mock.calls.map(([path]) => path)
    expect(paths).toContain('/api/v1/pages/inbox')
    expect(paths).toContain('/api/v1/pages/instances')
    expect(paths).toContain('/api/v1/pages/crons')
    expect(paths).toContain('/api/v1/pages/release-gate')
    // 实例页只请求自己的轻量接口，不再借道收件箱接口
    expect(paths.filter((path) => path === '/api/v1/pages/inbox').length).toBe(1)
    expect(data.loaded.value).toBe(true)
    expect(data.devopsChannel.value).toEqual(channel)
  })

  it('uses refresh=1 on forced reload', async () => {
    const data = usePageData()
    await data.loadCrons(true)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/pages/crons?refresh=1')
  })

  it('loads story detail by encoded story id and ignores stale responses', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined
    mockedRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    const data = usePageData()
    const first = data.loadDetail('story/1')
    await Promise.resolve() // 让第一个请求发出并设置目标 storyId
    const second = data.loadDetail('story-2')
    resolveFirst?.(responseFor('/pages/stories/story/1/detail'))
    await first
    await second

    expect(mockedRequest.mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/pages/stories/story%2F1/detail',
      '/api/v1/pages/stories/story-2/detail',
    ])
    expect(mockedRequest.mock.calls.length).toBe(2)
  })

  it('records errors without throwing', async () => {
    mockedRequest.mockRejectedValueOnce(new Error('网络异常'))
    const data = usePageData()
    await expect(data.loadInbox()).resolves.toBeUndefined()
    expect(data.error.value).toBe('网络异常')
  })

  it('writes inbox open questions used by answer suggestions', async () => {
    const question = {
      id: 'Q1',
      storyId: 'S1',
      question: '待确认',
      state: 'pending_confirmation',
      resolution: '建议答案',
    }
    mockedRequest.mockImplementation(async (path: string) =>
      path.includes('/pages/inbox')
        ? {
            inbox: [],
            requirements: [],
            workspacePipelines: [],
            openQuestions: [question],
            snapshotAt,
          }
        : responseFor(path),
    )
    const data = usePageData()
    await data.loadInbox()
    expect(data.inboxOpenQuestions.value).toEqual([question])
  })

  it('loads instances page through its own endpoint without requesting inbox', async () => {
    const data = usePageData()
    await data.loadInstances()
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/pages/instances')
    expect(mockedRequest.mock.calls.some(([path]) => path.includes('/pages/inbox'))).toBe(false)
    expect(data.loaded.value).toBe(true)
  })

  it('loads crons page without requesting inbox and writes requirements', async () => {
    mockedRequest.mockImplementation(async (path: string) =>
      path.includes('/pages/crons')
        ? {
            crons: [],
            workspacePipelines: [],
            requirements: [{ storyId: 'S1', title: '需求一' }],
            snapshotAt,
          }
        : responseFor(path),
    )
    const data = usePageData()
    await data.loadCrons()
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/pages/crons')
    expect(mockedRequest.mock.calls.some(([path]) => path.includes('/pages/inbox'))).toBe(false)
    expect(data.requirements.value).toEqual([{ storyId: 'S1', title: '需求一' }])
  })

  it('loads board context without requesting inbox', async () => {
    const data = usePageData()
    await data.loadBoardContext()
    const paths = mockedRequest.mock.calls.map(([path]) => path)
    expect(paths).toContain('/api/v1/pages/instances')
    expect(paths).toContain('/api/v1/pages/release-gate')
    expect(paths.some((path) => path.includes('/pages/inbox'))).toBe(false)
  })
})
