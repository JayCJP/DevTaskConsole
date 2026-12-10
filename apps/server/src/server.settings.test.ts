import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardResponse } from '@devtask/shared'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { resetDatabaseForTests } from './storage/database.js'

const token = 'c'.repeat(64)
let dataDirectory: string
let repositoriesRoot: string
let appSettingsStore: AppSettingsStore

/**
 * 构造最小合法的看板响应，供注入的 boardProvider 使用。
 * @returns 合法看板响应
 */
function makeBoardResponse(): BoardResponse {
  return {
    owner: '蔡杰鹏',
    fetchedAt: '2026-11-18T00:00:00.000Z',
    ok: true,
    includeReleased: false,
    hiddenReleased: 0,
    stories: [],
    workspaces: [],
  }
}

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-settings-api-'))
  repositoriesRoot = await mkdtemp(join(tmpdir(), 'devtask-source-root-'))
  await mkdir(join(repositoriesRoot, 'project-a', '.git'), { recursive: true })
  appSettingsStore = new AppSettingsStore(dataDirectory)
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(dataDirectory, { recursive: true, force: true })
  await rm(repositoriesRoot, { recursive: true, force: true })
})

/**
 * 构造携带隔离配置存储的 server。
 * @returns server 实例
 */
function createServer() {
  return buildServer({
    token,
    logger: false,
    dataDirectory,
    appSettingsStore,
  })
}

describe('console settings API（底层统一为 app_settings）', () => {
  it('returns empty settings initially', async () => {
    const server = createServer()
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({})
    } finally {
      await server.close()
    }
  })

  it('round-trips settings and persists them across server restarts', async () => {
    const payload = {
      devtaskSourceRoot: repositoriesRoot,
      tapdOwner: '测试处理人',
      cacheDirectory: join(dataDirectory, 'custom-cache'),
    }
    const first = createServer()
    try {
      const put = await first.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
        payload,
      })
      expect(put.statusCode).toBe(200)
      expect(put.json()).toEqual(payload)
    } finally {
      await first.close()
    }

    // 用同一数据目录重建 server，验证配置从 DB 恢复
    const second = createServer()
    try {
      const get = await second.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
      })
      expect(get.json()).toEqual(payload)
    } finally {
      await second.close()
    }
  })

  it('rejects invalid settings payloads with 400', async () => {
    const server = createServer()
    try {
      const response = await server.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
        payload: { tapdOwner: 123 },
      })
      expect(response.statusCode).toBe(400)
    } finally {
      await server.close()
    }
  })

  it('uses the configured source root for repository candidates', async () => {
    await appSettingsStore.set('devtaskSourceRoot', repositoriesRoot)
    const server = createServer()
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/workspaces/candidates',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual([
        { name: 'project-a', path: join(repositoriesRoot, 'project-a') },
      ])
    } finally {
      await server.close()
    }
  })

  it('scans candidates live when refresh=1', async () => {
    await appSettingsStore.set('devtaskSourceRoot', repositoriesRoot)
    const server = createServer()
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/workspaces/candidates?refresh=1',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toHaveLength(1)
    } finally {
      await server.close()
    }
  })

  it('uses the configured TAPD owner for board requests without an explicit owner', async () => {
    await appSettingsStore.set('tapdOwner', '配置处理人')
    const boardProvider = vi.fn(async () => ({
      ...makeBoardResponse(),
      owner: '配置处理人',
    }))
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      appSettingsStore,
      boardProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/board/stories',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(boardProvider).toHaveBeenCalledWith('配置处理人', false, false)
    } finally {
      await server.close()
    }
  })

  it('keeps the cache directory setting and still scans candidates live after restart', async () => {
    const customCacheDir = join(dataDirectory, 'custom-cache')
    // 先保存配置（含自定义缓存目录与源根目录）
    const writer = createServer()
    try {
      const put = await writer.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
        payload: { devtaskSourceRoot: repositoriesRoot, cacheDirectory: customCacheDir },
      })
      expect(put.statusCode).toBe(200)
    } finally {
      await writer.close()
    }

    // 缓存已移除：cacheDirectory 设置仅保留兼容，候选列表每次实时扫描
    const restarted = createServer()
    try {
      const response = await restarted.inject({
        method: 'GET',
        url: '/api/v1/workspaces/candidates',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual([
        { name: 'project-a', path: join(repositoriesRoot, 'project-a') },
      ])
    } finally {
      await restarted.close()
    }
  })
})
