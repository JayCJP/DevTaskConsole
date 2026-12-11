import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { resetChannelStatusCacheForTests } from './aggregator/channel-status.js'
import { GitLabAdapter } from './integrations/gitlab.js'
import { DevOpsAdapter } from './integrations/devops.js'
import { TapdAdapter } from './integrations/tapd.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { resetDatabaseForTests } from './storage/database.js'

const token = 'c'.repeat(64)

/** 构造一条通道状态，fetchedAt 用于区分缓存命中与重测。 */
function channelState(fetchedAt: string) {
  return { fetchedAt, ok: true, stale: false }
}

/** 7 通道齐全的状态，供注入的 provider 返回。 */
function sevenChannels(fetchedAt: string) {
  return {
    tapd: channelState(fetchedAt),
    gitlab: channelState(fetchedAt),
    devops: channelState(fetchedAt),
    codebuddy: channelState(fetchedAt),
    crons: channelState(fetchedAt),
    localHarness: channelState(fetchedAt),
    agent: {
      ...channelState(fetchedAt),
      meta: { configured: true, source: 'settings' as const, model: 'claude-sonnet-4' },
    },
  }
}

beforeEach(() => {
  resetChannelStatusCacheForTests()
})

afterEach(() => {
  resetChannelStatusCacheForTests()
  resetDatabaseForTests()
})

describe('channels API', () => {
  it('returns all seven cached channels with stale flag', async () => {
    const provider = vi.fn(async () => ({
      channels: sevenChannels('2026-01-01T00:00:00.000Z'),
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
        ['agent', 'codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
      )
      expect(body.stale).toBe(true)
      expect(provider).toHaveBeenCalledWith(false)
    } finally {
      await server.close()
    }
  })

  it('forces a re-probe when refresh=1', async () => {
    const provider = vi.fn(async (force?: boolean) => ({
      channels: sevenChannels('2026-01-01T01:00:00.000Z'),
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

  it('returns seven keys including agent channel and reflects setup-config updates immediately', async () => {
    // 默认 provider 复用 snapshot.ts 的模块级适配器；用原型桩避免真实 GitLab/DevOps/TAPD
    // 远端探测（10s/30s HTTP 与 MCP listTools）在并行全量测试中造成超时。
    const spies = [
      vi.spyOn(GitLabAdapter.prototype, 'checkConnection').mockResolvedValue(false),
      vi.spyOn(GitLabAdapter.prototype, 'getCurrentUser').mockResolvedValue(null),
      vi.spyOn(DevOpsAdapter.prototype, 'checkConnection').mockResolvedValue(false),
      vi.spyOn(DevOpsAdapter.prototype, 'getLoginUser').mockResolvedValue(null),
      vi.spyOn(TapdAdapter.prototype, 'checkConnection').mockResolvedValue(false),
    ]
    const prevEnvKey = process.env.CODEBUDDY_API_KEY
    const prevEnvModel = process.env.CODEBUDDY_MODEL
    delete process.env.CODEBUDDY_API_KEY
    delete process.env.CODEBUDDY_MODEL

    const root = await mkdtemp(join(tmpdir(), 'devtask-channels-default-'))
    const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-channels-db-'))
    const appSettingsStore = new AppSettingsStore(dataDirectory)
    const server = buildServer({
      token,
      logger: false,
      workspacesRoot: root,
      dataDirectory,
      appSettingsStore,
    })
    try {
      // 未配置 API Key 时：返回 7 通道，agent 为未就绪
      const initial = await server.inject({
        method: 'GET',
        url: '/api/v1/channels',
        headers: { 'x-devtask-token': token },
      })
      expect(initial.statusCode).toBe(200)
      const initialBody = initial.json()
      expect(Object.keys(initialBody.channels).sort()).toEqual(
        ['agent', 'codebuddy', 'crons', 'devops', 'gitlab', 'localHarness', 'tapd'].sort(),
      )
      expect(initialBody.channels.agent).toMatchObject({
        ok: false,
        meta: { configured: false, source: 'none', internetEnv: 'internal' },
      })

      // 通过配置接口保存 API Key 与模型后，不传 refresh=1 也能立即看到 agent 就绪且不泄露明文
      const secretKey = 'cb_channel_secret_776655'
      const saveRes = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': token },
        payload: {
          agentApiKey: secretKey,
          agentModel: 'claude-opus-4',
          agentInternetEnv: '',
        },
      })
      expect(saveRes.statusCode).toBe(200)

      const afterSave = await server.inject({
        method: 'GET',
        url: '/api/v1/channels',
        headers: { 'x-devtask-token': token },
      })
      expect(afterSave.statusCode).toBe(200)
      const afterBody = afterSave.json()
      expect(JSON.stringify(afterBody)).not.toContain(secretKey)
      expect(afterBody.channels.agent).toMatchObject({
        ok: true,
        meta: {
          configured: true,
          source: 'settings',
          model: 'claude-opus-4',
          internetEnv: '',
        },
      })

      // 显式清除已存 Key 后，即使存在服务端环境变量 CODEBUDDY_API_KEY 也不回退，反映 source='none'
      const envKey = 'cb_env_channel_secret_1122'
      process.env.CODEBUDDY_API_KEY = envKey
      const clearRes = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': token },
        payload: { clearAgentApiKey: true, agentModel: '' },
      })
      expect(clearRes.statusCode).toBe(200)

      const afterClear = await server.inject({
        method: 'GET',
        url: '/api/v1/channels',
        headers: { 'x-devtask-token': token },
      })
      expect(afterClear.statusCode).toBe(200)
      const afterClearBody = afterClear.json()
      expect(JSON.stringify(afterClearBody)).not.toContain(envKey)
      expect(afterClearBody.channels.agent).toMatchObject({
        ok: false,
        meta: {
          configured: false,
          source: 'none',
          internetEnv: '',
        },
      })
    } finally {
      await server.close()
      resetDatabaseForTests()
      await rm(root, { recursive: true, force: true })
      await rm(dataDirectory, { recursive: true, force: true })
      for (const spy of spies) spy.mockRestore()
      if (prevEnvKey !== undefined) process.env.CODEBUDDY_API_KEY = prevEnvKey
      else delete process.env.CODEBUDDY_API_KEY
      if (prevEnvModel !== undefined) process.env.CODEBUDDY_MODEL = prevEnvModel
      else delete process.env.CODEBUDDY_MODEL
    }
  })

  it('rejects an invalid refresh value with 400', async () => {
    const provider = vi.fn(async () => ({
      channels: sevenChannels('2026-01-01T00:00:00.000Z'),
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
