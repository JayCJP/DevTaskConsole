import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelState } from '@devtask/shared'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { useChannelStatus } from './useChannelStatus'

const mockedRequest = vi.mocked(apiRequest)

/** 构造 6 通道齐全的响应。 */
function response(fetchedAt: string, stale: boolean) {
  const channel: ChannelState = { fetchedAt, ok: true, stale: false }
  return {
    channels: {
      tapd: channel,
      gitlab: channel,
      devops: channel,
      codebuddy: channel,
      crons: channel,
      localHarness: channel,
    },
    fetchedAt,
    stale,
  }
}

beforeEach(() => {
  mockedRequest.mockReset()
})

describe('useChannelStatus', () => {
  it('loads cached channels from the dedicated endpoint and builds six ordered rows', async () => {
    mockedRequest.mockResolvedValue(response('2026-01-01T00:00:00.000Z', true))
    const status = useChannelStatus()
    await status.load()

    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/channels')
    expect(status.channelRows.value.map((row) => row.key)).toEqual([
      'tapd',
      'gitlab',
      'devops',
      'codebuddy',
      'crons',
      'localHarness',
    ])
    expect(status.stale.value).toBe(true)
  })

  it('forces re-probe via refresh=1 and clears stale', async () => {
    mockedRequest.mockResolvedValue(response('2026-01-01T01:00:00.000Z', false))
    const status = useChannelStatus()
    await status.refresh()

    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/channels?refresh=1')
    expect(status.stale.value).toBe(false)
  })

  it('shows loading rows before the first response instead of claiming channels are unchecked', async () => {
    let resolveRequest: (value: unknown) => void = () => {}
    mockedRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve
        }),
    )
    const status = useChannelStatus()
    const pending = status.load()
    // 首屏请求在途：标记为 loading，不能误报「未检测」
    expect(status.channelRows.value.every((row) => row.status === 'loading')).toBe(true)
    expect(status.channelUnavailable.value).toBe(false)
    resolveRequest(response('2026-01-01T00:00:00.000Z', false))
    await pending
    expect(status.channelRows.value.every((row) => row.status === 'ready')).toBe(true)
  })

  it('shows error rows when the first request fails', async () => {
    mockedRequest.mockRejectedValue(new Error('offline'))
    const status = useChannelStatus()
    await status.load()

    expect(status.error.value).toBe('offline')
    expect(status.channelRows.value.every((row) => row.status === 'error')).toBe(true)
    // 错误态不误报「通道不可用」
    expect(status.channelUnavailable.value).toBe(false)
  })

  it('marks missing only after a successful response with incomplete channels', async () => {
    mockedRequest.mockResolvedValue({
      channels: {},
      fetchedAt: '2026-01-01T00:00:00.000Z',
      stale: false,
    })
    const status = useChannelStatus()
    await status.load()

    expect(status.channelRows.value.every((row) => row.status === 'missing')).toBe(true)
    expect(status.channelUnavailable.value).toBe(true)
  })
})
