import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { GitLabAdapter } from './integrations/gitlab.js'
import { DevOpsAdapter } from './integrations/devops.js'
import { TapdAdapter } from './integrations/tapd.js'

const token = 'c'.repeat(64)

/** 构造一条通道状态，fetchedAt 用于区分缓存命中与重测。 */
function channelState(fetchedAt: string) {
  return { fetchedAt, ok: true, stale: false }
}

/** 6 通道齐全的状态，供注入的 provider 返回。 */
function sixChannels(fetchedAt: string) {
  return {
    tapd: channelState(fetchedAt),
    gitlab: channelState(fetchedAt),
    devops: channelState(fetchedAt),
    codebuddy: channelState(fetchedAt),
    crons: channelState(fetchedAt),
    localHarness: channelState(fetchedAt),
  }
}

describe('channels API', () => {
  it('returns all six cached channels with stale flag', async () => {
    const provider = vi.fn(async () => ({
      channels: sixChannels('2026-01-01T00:00:00.000Z'),
      fetchedAt: '2026-01-01T00:00:00.000Z',
      stale: true,
    }))
    const server = buildServer({ token, logger: false, channelStatusProvider: provider })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/channels',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json()
      expect(Object.keys(body.channels).sort()).toEqual(
        ['codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
      )
      expect(body.stale).toBe(true)
      expect(provider).toHaveBeenCalledWith(false)
    } finally {
      await server.close()
    }
  })

  it('forces a re-probe when refresh=1', async () => {
    const provider = vi.fn(async (force?: boolean) => ({
      channels: sixChannels('2026-01-01T01:00:00.000Z'),
      fetchedAt: '2026-01-01T01:00:00.000Z',
      stale: false,
      // 用 force 决定 fetchedAt 次要字段，既满足类型签名又避免未使用参数
      forced: force === true,
    }))
    const server = buildServer({ token, logger: false, channelStatusProvider: provider })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/channels?refresh=1',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json().stale).toBe(false)
      expect(provider).toHaveBeenCalledWith(true)
    } finally {
      await server.close()
    }
  })

  it('returns six keys from the default provider backed by snapshot probes', async () => {
    // 默认 provider 复用 snapshot.ts 的模块级适配器；用原型桩避免真实 GitLab/DevOps/TAPD
    // 远端探测（10s/30s HTTP 与 MCP listTools）在并行全量测试中造成超时。
    const spies = [
      vi.spyOn(GitLabAdapter.prototype, 'checkConnection').mockResolvedValue(false),
      vi.spyOn(GitLabAdapter.prototype, 'getCurrentUser').mockResolvedValue(null),
      vi.spyOn(DevOpsAdapter.prototype, 'checkConnection').mockResolvedValue(false),
      vi.spyOn(DevOpsAdapter.prototype, 'getLoginUser').mockResolvedValue(null),
      vi.spyOn(TapdAdapter.prototype, 'checkConnection').mockResolvedValue(false),
    ]
    const root = await mkdtemp(join(tmpdir(), 'devtask-channels-default-'))
    const server = buildServer({ token, logger: false, workspacesRoot: root })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/channels',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(Object.keys(response.json().channels).sort()).toEqual(
        ['codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
      )
    } finally {
      await server.close()
      await rm(root, { recursive: true, force: true })
      for (const spy of spies) spy.mockRestore()
    }
  })

  it('rejects an invalid refresh value with 400', async () => {
    const provider = vi.fn(async () => ({
      channels: sixChannels('2026-01-01T00:00:00.000Z'),
      fetchedAt: '2026-01-01T00:00:00.000Z',
      stale: false,
    }))
    const server = buildServer({ token, logger: false, channelStatusProvider: provider })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/channels?refresh=2',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(400)
      expect(provider).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })
})
