import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelState, ViewerIdentity } from '@devtask/shared'
import {
  CHANNEL_STATUS_TTL_MS,
  invalidateCachedChannel,
  loadChannelStatus,
  resetChannelStatusCacheForTests,
  type ChannelStatusDeps,
} from './channel-status.js'

/** 构造一条可用的通道状态，便于断言探测函数是否被调用。 */
function stateAt(fetchedAt: string): ChannelState {
  return { fetchedAt, ok: true, stale: false }
}

/**
 * 构造每次调用自增计数的 7 通道探针，计数用于验证缓存命中与 force 失效。
 * @returns 探针集合与读取各通道调用次数的函数
 */
function createProbes() {
  const calls = new Map<string, number>()
  const probe =
    (key: string) =>
    async (fetchedAt: string): Promise<ChannelState> => {
      calls.set(key, (calls.get(key) ?? 0) + 1)
      return stateAt(fetchedAt)
    }
  const deps: ChannelStatusDeps = {
    tapd: probe('tapd'),
    gitlab: probe('gitlab'),
    devops: probe('devops'),
    codebuddy: probe('codebuddy'),
    crons: probe('crons'),
    localHarness: probe('localHarness'),
    agent: probe('agent'),
  }
  return { deps, calls }
}

beforeEach(() => {
  resetChannelStatusCacheForTests()
})

describe('channel status cache', () => {
  it('probes all seven channels on a cold cache and returns seven keys', async () => {
    const { deps, calls } = createProbes()
    const result = await loadChannelStatus('2026-01-01T00:00:00.000Z', false, deps)

    expect(Object.keys(result.channels).sort()).toEqual(
      ['agent', 'codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
    )
    expect([...calls.values()]).toEqual([1, 1, 1, 1, 1, 1, 1])
    expect(result.stale).toBe(false)
  })

  it('remains compatible with legacy six-channel probe sets without agent', async () => {
    const { deps, calls } = createProbes()
    const { agent: _agent, ...sixDeps } = deps
    void _agent
    const result = await loadChannelStatus('2026-01-01T00:00:00.000Z', false, sixDeps)

    expect(Object.keys(result.channels).sort()).toEqual(
      ['codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
    )
    expect([...calls.values()]).toEqual([1, 1, 1, 1, 1, 1])
  })

  it('reuses cached channels on a warm cache without probing again', async () => {
    const { deps, calls } = createProbes()
    await loadChannelStatus('2026-01-01T00:00:00.000Z', false, deps)
    const second = await loadChannelStatus('2026-01-01T01:00:00.000Z', false, deps)

    expect(second.channels.tapd?.fetchedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(second.fetchedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(second.stale).toBe(true)
    expect([...calls.values()]).toEqual([1, 1, 1, 1, 1, 1, 1])
  })

  it('re-probes only the invalidated agent channel on warm cache reads', async () => {
    const { deps, calls } = createProbes()
    await loadChannelStatus('2026-01-01T00:00:00.000Z', false, deps)
    invalidateCachedChannel('agent')
    const refreshed = await loadChannelStatus('2026-01-01T00:05:00.000Z', false, deps)

    expect(refreshed.channels.agent?.fetchedAt).toBe('2026-01-01T00:05:00.000Z')
    expect(refreshed.channels.tapd?.fetchedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(calls.get('agent')).toBe(2)
    expect(calls.get('tapd')).toBe(1)
  })

  it('re-probes all seven channels on force', async () => {
    const { deps, calls } = createProbes()
    await loadChannelStatus('2026-01-01T00:00:00.000Z', false, deps)
    const forced = await loadChannelStatus('2026-01-01T01:00:00.000Z', true, deps)

    expect(forced.stale).toBe(false)
    expect(forced.fetchedAt).toBe('2026-01-01T01:00:00.000Z')
    expect([...calls.values()]).toEqual([2, 2, 2, 2, 2, 2, 2])
  })

  it('re-probes when the cache is older than the TTL', async () => {
    const { deps, calls } = createProbes()
    const nowSpy = vi.spyOn(Date, 'now')
    try {
      nowSpy.mockReturnValue(1_000)
      await loadChannelStatus('2026-01-01T00:00:00.000Z', false, deps)
      nowSpy.mockReturnValue(1_000 + CHANNEL_STATUS_TTL_MS)
      await loadChannelStatus('2026-01-01T01:00:00.000Z', false, deps)
      expect([...calls.values()]).toEqual([2, 2, 2, 2, 2, 2, 2])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('keeps the cached viewer identity and reflects it in subsequent reads', async () => {
    const viewer: ViewerIdentity = { gitlabUsername: 'tester' }
    const { deps } = createProbes()
    const withViewer: ChannelStatusDeps = { ...deps, viewer: async () => viewer }
    await loadChannelStatus('2026-01-01T00:00:00.000Z', false, withViewer)
    const result = await loadChannelStatus('2026-01-01T01:00:00.000Z', false, deps)

    expect(result.viewer).toEqual(viewer)
  })
})
