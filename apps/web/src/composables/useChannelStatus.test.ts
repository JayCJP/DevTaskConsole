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

  it('marks all rows as unchecked when the request fails', async () => {
    mockedRequest.mockRejectedValue(new Error('offline'))
    const status = useChannelStatus()
    await status.load()

    expect(status.error.value).toBe('offline')
    expect(status.channelRows.value.every((row) => row.channel === undefined)).toBe(true)
  })
})
