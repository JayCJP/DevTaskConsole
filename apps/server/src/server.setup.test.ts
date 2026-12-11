import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultAgentModel } from '@devtask/shared'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { resetDatabaseForTests } from './storage/database.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建隔离的临时数据目录与配置 store，并登记到清理列表。
 * @returns 数据目录与配置 store 的组合
 */
async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-setup-'))
  dataDirectories.push(directory)
  return { directory, store: new AppSettingsStore(directory) }
}

/** 构造不触达真实 TAPD/GitLab 探测的 server。 */
function createServer(store: AppSettingsStore) {
  return buildServer({
    appSettingsStore: store,
    logger: false,
    snapshotProvider: async () => ({
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [],
      bugs: [],
      harnessBugs: [],
      openQuestions: [],
      harnessActive: [],
      inbox: [],
      jobs: [],
      crons: [],
    }),
    channelStatusProvider: async () => ({
      channels: {},
      fetchedAt: '2026-01-01T00:00:00.000Z',
      stale: false,
    }),
  })
}

/** 完整且合法的初始化配置载荷。 */
const validSetup = {
  password: 'my-secret',
  mcpConfigPath: '/tmp/mcp.json',
  tapdWorkspaceId: 12345,
  workspacesRoot: '/tmp/workspaces',
  devtaskSourceRoot: '/tmp/repos',
  tapdOwner: '蔡杰鹏',
  cacheDirectory: '/tmp/cache',
  storyLauncher: 'app-hc' as const,
}

describe('setup status API', () => {
  it('reports initialized=false when the settings table has no flags', async () => {
    const { store } = await createStore()
    const server = createServer(store)
    try {
      const response = await server.inject({ method: 'GET', url: '/api/v1/setup-status' })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ initialized: false })
    } finally {
      await server.close()
    }
  })

  it('reports initialized=true only when initialized=1 and password exists', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const response = await server.inject({ method: 'GET', url: '/api/v1/setup-status' })
      expect(response.json()).toEqual({ initialized: true })
    } finally {
      await server.close()
    }
  })
})

describe('setup API', () => {
  it('writes all fields and marks initialized on first setup', async () => {
    const { store } = await createStore()
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: validSetup,
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ initialized: true })
      expect(await store.get('initialized')).toBe('1')
      expect(await store.get('password')).toBe('my-secret')
      expect(await store.get('mcpConfigPath')).toBe('/tmp/mcp.json')
      expect(await store.get('tapdWorkspaceId')).toBe('12345')
      expect(await store.get('workspacesRoot')).toBe('/tmp/workspaces')
      expect(await store.get('devtaskSourceRoot')).toBe('/tmp/repos')
      expect(await store.get('tapdOwner')).toBe('蔡杰鹏')
      expect(await store.get('cacheDirectory')).toBe('/tmp/cache')
      expect(await store.get('storyLauncher')).toBe('app-hc')
      // setup-status 立即反映刚写入的 initialized=1
      expect((await server.inject({ method: 'GET', url: '/api/v1/setup-status' })).json()).toEqual({
        initialized: true,
      })
    } finally {
      await server.close()
    }
  })

  it('rejects a second setup without the current password (401) and accepts with it', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const noToken = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: validSetup,
      })
      expect(noToken.statusCode).toBe(401)

      const wrongToken = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: validSetup,
        headers: { 'x-devtask-token': 'wrong' },
      })
      expect(wrongToken.statusCode).toBe(401)

      const withToken = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: { ...validSetup, password: 'new-secret' },
        headers: { 'x-devtask-token': 'my-secret' },
      })
      expect(withToken.statusCode).toBe(200)
      expect(await store.get('password')).toBe('new-secret')
    } finally {
      await server.close()
    }
  })

  it('saves optional agentApiKey via POST /api/v1/setup and preserves existing key when omitted on re-setup', async () => {
    const { store } = await createStore()
    const server = createServer(store)
    try {
      const initialKey = 'cb_setup_secret_112233'
      const first = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: { ...validSetup, agentApiKey: initialKey },
      })
      expect(first.statusCode).toBe(200)
      expect(await store.get('agentApiKey')).toBe(initialKey)

      const configAfterFirst = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': validSetup.password },
      })
      expect(configAfterFirst.statusCode).toBe(200)
      expect(configAfterFirst.json()).toMatchObject({
        hasAgentApiKey: true,
        agentApiKeySource: 'settings',
        agentApiKeyMask: 'cb_s****2233',
      })
      expect(configAfterFirst.json()).not.toHaveProperty('agentApiKey')

      // 从设置页重新提交初始化但留空 CodeBuddykey 时，保留原已存 Key
      const second = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: { ...validSetup, agentApiKey: '   ' },
        headers: { 'x-devtask-token': validSetup.password },
      })
      expect(second.statusCode).toBe(200)
      expect(await store.get('agentApiKey')).toBe(initialKey)
    } finally {
      await server.close()
    }
  })

  it('rejects invalid setup payloads with 400', async () => {
    const { store } = await createStore()
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/setup',
        payload: { ...validSetup, tapdWorkspaceId: -1 },
      })
      expect(response.statusCode).toBe(400)
    } finally {
      await server.close()
    }
  })
})

describe('setup config API', () => {
  it('returns empty config when uninitialized', async () => {
    const { store } = await createStore()
    const server = createServer(store)
    try {
      const response = await server.inject({ method: 'GET', url: '/api/v1/setup-config' })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({})
    } finally {
      await server.close()
    }
  })

  it('requires the current token to read config when initialized', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const response = await server.inject({ method: 'GET', url: '/api/v1/setup-config' })
      expect(response.statusCode).toBe(401)
    } finally {
      await server.close()
    }
  })

  it('never returns the plaintext password (masked)', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    await store.set('tapdWorkspaceId', '12345')
    await store.set('tapdOwner', '蔡杰鹏')
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json() as Record<string, unknown>
      expect(JSON.stringify(body)).not.toContain('my-secret')
      expect(body.password).toBe('')
      expect(body.tapdWorkspaceId).toBe(12345)
      expect(body.tapdOwner).toBe('蔡杰鹏')
    } finally {
      await server.close()
    }
  })

  it('merges config updates and ignores password/initialized fields', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    await store.set('tapdOwner', '原处理人')
    await store.set('mcpConfigPath', '/tmp/original.json')
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: {
          tapdOwner: '新处理人',
          password: 'hacked',
          initialized: '0',
        },
      })
      expect(response.statusCode).toBe(200)
      expect(await store.get('tapdOwner')).toBe('新处理人')
      // 未提交的字段保持不变；password 与 initialized 不受 PUT 影响
      expect(await store.get('mcpConfigPath')).toBe('/tmp/original.json')
      expect(await store.get('password')).toBe('my-secret')
      expect(await store.get('initialized')).toBe('1')
    } finally {
      await server.close()
    }
  })

  it('requires the current token for config writes when initialized', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        payload: { tapdOwner: '新处理人' },
      })
      expect(response.statusCode).toBe(401)
    } finally {
      await server.close()
    }
  })

  it('stores Bear Agent settings, never returns plaintext API key, ignores empty key writes, and supports explicit clear', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const prevEnvKey = process.env.CODEBUDDY_API_KEY
    const prevEnvInternet = process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    delete process.env.CODEBUDDY_API_KEY
    delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    const server = createServer(store)
    try {
      // 初始未配置：默认 agentInternetEnv 为 'internal'，无可用 Key
      const initial = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
      })
      expect(initial.statusCode).toBe(200)
      expect(initial.json()).toMatchObject({
        hasAgentApiKey: false,
        agentApiKeySource: 'none',
        agentInternetEnv: 'internal',
        agentModel: defaultAgentModel,
      })
      expect(initial.json()).not.toHaveProperty('agentApiKey')

      // 写入新 Key、模型、最大轮数，并显式清空 agentInternetEnv 切换海外版
      const secretKey = 'cb_live_super_secret_token_9988'
      const saved = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: {
          agentApiKey: secretKey,
          agentInternetEnv: '',
          agentModel: 'claude-opus-4',
          agentMaxTurns: 30,
        },
      })
      expect(saved.statusCode).toBe(200)
      const savedBody = saved.json() as Record<string, unknown>
      expect(JSON.stringify(savedBody)).not.toContain(secretKey)
      expect(savedBody).not.toHaveProperty('agentApiKey')
      expect(savedBody).toMatchObject({
        hasAgentApiKey: true,
        agentApiKeySource: 'settings',
        agentApiKeyMask: 'cb_l****9988',
        agentInternetEnv: '',
        agentModel: 'claude-opus-4',
        agentMaxTurns: 30,
      })

      // 再次保存其它字段或传空串 agentApiKey，不得覆盖已存 Key
      const keepKey = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: {
          agentApiKey: '   ',
          agentModel: 'claude-sonnet-4',
        },
      })
      expect(keepKey.statusCode).toBe(200)
      expect(keepKey.json()).toMatchObject({
        hasAgentApiKey: true,
        agentApiKeySource: 'settings',
        agentApiKeyMask: 'cb_l****9988',
        agentModel: 'claude-sonnet-4',
        agentInternetEnv: '',
      })
      expect(await store.get('agentApiKey')).toBe(secretKey)

      // 显式清除已存 Key 与最大轮数
      const cleared = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: {
          clearAgentApiKey: true,
          agentMaxTurns: null,
        },
      })
      expect(cleared.statusCode).toBe(200)
      const clearedBody = cleared.json() as Record<string, unknown>
      expect(clearedBody).toMatchObject({
        hasAgentApiKey: false,
        agentApiKeySource: 'none',
      })
      expect(clearedBody.agentApiKeyMask).toBeUndefined()
      expect(clearedBody.agentMaxTurns).toBeUndefined()
      expect(await store.get('agentApiKey')).toBe('')
    } finally {
      await server.close()
      if (prevEnvKey !== undefined) process.env.CODEBUDDY_API_KEY = prevEnvKey
      else delete process.env.CODEBUDDY_API_KEY
      if (prevEnvInternet !== undefined)
        process.env.CODEBUDDY_INTERNET_ENVIRONMENT = prevEnvInternet
      else delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    }
  })

  it('reads CODEBUDDY_INTERNET_ENVIRONMENT fallback in setup-config while ignoring CODEBUDDY_API_KEY env var', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const prevEnvKey = process.env.CODEBUDDY_API_KEY
    const prevEnvInternet = process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    const envSecret = 'cb_env_only_key_4321'
    process.env.CODEBUDDY_API_KEY = envSecret
    process.env.CODEBUDDY_INTERNET_ENVIRONMENT = 'ioa'
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json() as Record<string, unknown>
      expect(JSON.stringify(body)).not.toContain(envSecret)
      expect(body).toMatchObject({
        hasAgentApiKey: false,
        agentApiKeySource: 'none',
        agentInternetEnv: 'ioa',
      })
      expect(body.agentApiKeyMask).toBeUndefined()
    } finally {
      await server.close()
      if (prevEnvKey !== undefined) process.env.CODEBUDDY_API_KEY = prevEnvKey
      else delete process.env.CODEBUDDY_API_KEY
      if (prevEnvInternet !== undefined)
        process.env.CODEBUDDY_INTERNET_ENVIRONMENT = prevEnvInternet
      else delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT
    }
  })

  it('rejects invalid agentMaxTurns or conflicting clearAgentApiKey with 400', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const badTurns = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: { agentMaxTurns: 0 },
      })
      expect(badTurns.statusCode).toBe(400)

      const conflict = await server.inject({
        method: 'PUT',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: { clearAgentApiKey: true, agentApiKey: 'cb_conflict_1234' },
      })
      expect(conflict.statusCode).toBe(400)
    } finally {
      await server.close()
    }
  })
})

describe('change password API', () => {
  it('changes the password after validating the old token', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const wrong = await server.inject({
        method: 'POST',
        url: '/api/v1/change-password',
        headers: { 'x-devtask-token': 'wrong' },
        payload: { oldPassword: 'wrong', newPassword: 'new-secret' },
      })
      expect(wrong.statusCode).toBe(401)

      // 请求头 token 正确但 body 旧密码错误时同样拒绝
      const wrongOld = await server.inject({
        method: 'POST',
        url: '/api/v1/change-password',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: { oldPassword: 'not-my-secret', newPassword: 'new-secret' },
      })
      expect(wrongOld.statusCode).toBe(401)
      expect(await store.get('password')).toBe('my-secret')

      const ok = await server.inject({
        method: 'POST',
        url: '/api/v1/change-password',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: { oldPassword: 'my-secret', newPassword: 'new-secret' },
      })
      expect(ok.statusCode).toBe(200)
      expect(await store.get('password')).toBe('new-secret')

      // 新密码立即生效：旧 token 失效、新 token 可用于管理接口
      const oldToken = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'my-secret' },
      })
      expect(oldToken.statusCode).toBe(401)
      const newToken = await server.inject({
        method: 'GET',
        url: '/api/v1/setup-config',
        headers: { 'x-devtask-token': 'new-secret' },
      })
      expect(newToken.statusCode).toBe(200)
    } finally {
      await server.close()
    }
  })

  it('rejects an invalid change-password payload with 400', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-secret')
    const server = createServer(store)
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/change-password',
        headers: { 'x-devtask-token': 'my-secret' },
        payload: { oldPassword: 'my-secret', newPassword: '' },
      })
      expect(response.statusCode).toBe(400)
    } finally {
      await server.close()
    }
  })
})
