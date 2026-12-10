import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
  const directory = await mkdtemp(join(tmpdir(), 'devtask-auth-setup-'))
  dataDirectories.push(directory)
  return { directory, store: new AppSettingsStore(directory) }
}

/** 最小快照 provider：让受保护路由只走认证/权限边界，不触达真实 TAPD/GitLab 探测。 */
const stubSnapshotProvider = async () => ({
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
})

/** 最小通道状态 provider：避免白名单里的 /api/v1/channels 触发真实远端探测。 */
const stubChannelStatusProvider = async () => ({
  channels: {},
  fetchedAt: '2026-01-01T00:00:00.000Z',
  stale: false,
})

/** 白名单中「无需 token 且不受 503 拦截」的路径清单。 */
const whitelist = [
  { method: 'POST' as const, url: '/api/auth/login' },
  { method: 'GET' as const, url: '/api/v1/setup-status' },
  { method: 'POST' as const, url: '/api/v1/setup' },
  { method: 'GET' as const, url: '/api/v1/health' },
  { method: 'GET' as const, url: '/api/v1/channels' },
]

describe('initialization auth boundary', () => {
  it('lets whitelisted routes bypass the 503 gate even when uninitialized', async () => {
    const { store } = await createStore()
    // 未写 initialized=1：仍处于未初始化状态
    const server = buildServer({
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      for (const route of whitelist) {
        const response = await server.inject({ method: route.method, url: route.url })
        // 白名单不受「未初始化 503」拦截；login 缺 body 仍可因校验失败返回 401，属预期
        expect(response.statusCode).not.toBe(503)
      }
      // 有独立处理器的白名单路由应正常放行
      expect((await server.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200)
    } finally {
      await server.close()
    }
  })

  it('returns 503 for non-whitelisted api when uninitialized', async () => {
    const { store } = await createStore()
    const server = buildServer({
      token: undefined,
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/snapshot',
        headers: { 'x-devtask-token': 'any' },
      })
      expect(response.statusCode).toBe(503)
      expect(response.json().error.code).toBe('SETUP_REQUIRED')
    } finally {
      await server.close()
    }
  })

  it('returns 503 for non-whitelisted api when initialized but password is empty', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    // password 缺失（空）：按未初始化处理
    const server = buildServer({
      token: undefined,
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/snapshot',
        headers: { 'x-devtask-token': 'any' },
      })
      expect(response.statusCode).toBe(503)
    } finally {
      await server.close()
    }
  })

  it('validates login against the DB password after initialization', async () => {
    const { store } = await createStore()
    await store.set('initialized', '1')
    await store.set('password', 'my-db-secret')
    const server = buildServer({
      token: undefined,
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      const ok = await server.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: 'my-db-secret' },
      })
      expect(ok.statusCode).toBe(200)
      expect(ok.json()).toEqual({ authenticated: true })

      const bad = await server.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: 'wrong' },
      })
      expect(bad.statusCode).toBe(401)
    } finally {
      await server.close()
    }
  })

  it('uses the injected token as password even when the DB is uninitialized', async () => {
    const { store } = await createStore()
    // 注入 token 视为测试模式：以注入值为准，且绕过 503 边界
    const server = buildServer({
      token: 'injected-token',
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      const login = await server.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: 'injected-token' },
      })
      expect(login.statusCode).toBe(200)

      const protectedResponse = await server.inject({
        method: 'GET',
        url: '/api/v1/snapshot',
        headers: { 'x-devtask-token': 'c'.repeat(64) },
      })
      // 注入模式下受保护 API 走正常 token 校验，而非 503
      expect(protectedResponse.statusCode).not.toBe(503)
    } finally {
      await server.close()
    }
  })

  it('accepts the injected token on protected routes without a 503', async () => {
    const { store } = await createStore()
    const server = buildServer({
      token: 'injected',
      appSettingsStore: store,
      logger: false,
      snapshotProvider: stubSnapshotProvider,
      channelStatusProvider: stubChannelStatusProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/snapshot',
        headers: { 'x-devtask-token': 'injected' },
      })
      expect(response.statusCode).toBe(200)
    } finally {
      await server.close()
    }
  })
})
