import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelState } from '@devtask/shared'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { formatAgentChannelSummary, hasChannelWarning } from '../utils/channels'
import { useChannelStatus } from './useChannelStatus'

const mockedRequest = vi.mocked(apiRequest)

/** 构造 7 通道齐全的响应。 */
function response(fetchedAt: string, stale: boolean, agentOverride?: Partial<ChannelState>) {
  const channel: ChannelState = { fetchedAt, ok: true, stale: false }
  return {
    channels: {
      tapd: channel,
      gitlab: channel,
      devops: channel,
      codebuddy: channel,
      crons: channel,
      localHarness: channel,
      agent: {
        fetchedAt,
        ok: true,
        stale: false,
        meta: {
          configured: true,
          source: 'settings' as const,
          model: 'claude-sonnet-4',
          internetEnv: 'internal',
        },
        ...agentOverride,
      },
    },
    fetchedAt,
    stale,
  }
}

beforeEach(() => {
  mockedRequest.mockReset()
})

describe('useChannelStatus', () => {
  it('loads cached channels from the dedicated endpoint and builds seven ordered rows including agent metadata', async () => {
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
      'agent',
    ])
    expect(status.channelRows.value[6]?.label).toBe('小熊 Agent')
    expect(status.channels.value.agent?.meta).toEqual({
      configured: true,
      source: 'settings',
      model: 'claude-sonnet-4',
      internetEnv: 'internal',
    })
    expect(status.stale.value).toBe(true)
    expect(status.channelUnavailable.value).toBe(false)
  })

  it('flags channelUnavailable and topbar hasChannelWarning when the 7th agent channel is not ready', async () => {
    mockedRequest.mockResolvedValue(
      response('2026-01-01T00:00:00.000Z', false, {
        ok: false,
        error: '小熊 Agent 未配置 CODEBUDDY_API_KEY。',
        meta: { configured: false, source: 'none', internetEnv: 'internal' },
      }),
    )
    const status = useChannelStatus()
    await status.load()

    expect(status.channelUnavailable.value).toBe(true)
    expect(hasChannelWarning(status.channels.value, false)).toBe(true)

    // 所有 7 条通道均就绪时顶栏告警解除
    mockedRequest.mockResolvedValue(response('2026-01-01T00:05:00.000Z', false))
    await status.load()
    expect(status.channelUnavailable.value).toBe(false)
    expect(hasChannelWarning(status.channels.value, false)).toBe(false)
  })

  it('formats agent channel summary with source, model, and network environment', () => {
    expect(
      formatAgentChannelSummary({
        fetchedAt: '2026-01-01T00:00:00.000Z',
        ok: true,
        stale: false,
        meta: {
          configured: true,
          source: 'env',
          model: 'claude-opus-4',
          internetEnv: '',
        },
      }),
    ).toBe('来源：环境变量 · 模型：claude-opus-4 · 海外版')

    expect(
      formatAgentChannelSummary({
        fetchedAt: '2026-01-01T00:00:00.000Z',
        ok: false,
        stale: false,
        error: '小熊 Agent 未配置 CODEBUDDY_API_KEY。',
        meta: { configured: false, source: 'none', internetEnv: 'internal' },
      }),
    ).toContain('未配置')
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
