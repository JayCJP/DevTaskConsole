import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardResponse } from '@devtask/shared'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { SettingsStore } from './settings/settings-store.js'
import { resetDatabaseForTests } from './storage/database.js'

const token = 'd'.repeat(64)
let dataDirectory: string
let repositoriesRoot: string
let appSettingsStore: AppSettingsStore
let legacySettingsStore: SettingsStore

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
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-settings-db-'))
  repositoriesRoot = await mkdtemp(join(tmpdir(), 'devtask-source-root-'))
  await mkdir(join(repositoriesRoot, 'project-a', '.git'), { recursive: true })
  appSettingsStore = new AppSettingsStore(dataDirectory)
  // 旧 JSON 存储写入冲突值，用来证明读取端优先使用 DB 值
  legacySettingsStore = new SettingsStore(dataDirectory)
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(dataDirectory, { recursive: true, force: true })
  await rm(repositoriesRoot, { recursive: true, force: true })
})

describe('配置读取端统一到 app_settings', () => {
  it('旧 /api/v1/settings 路由从 app_settings 读写', async () => {
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      appSettingsStore,
      settingsStore: legacySettingsStore,
    })
    try {
      const put = await server.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
        payload: { tapdOwner: 'DB处理人', devtaskSourceRoot: repositoriesRoot },
      })
      expect(put.statusCode).toBe(200)
      expect(await appSettingsStore.get('tapdOwner')).toBe('DB处理人')
      expect(await appSettingsStore.get('devtaskSourceRoot')).toBe(repositoriesRoot)
      // 旧 JSON 文件不应被写入
      expect(await legacySettingsStore.get()).toEqual({})

      const get = await server.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { 'x-devtask-token': token },
      })
      expect(get.json()).toEqual({
        tapdOwner: 'DB处理人',
        devtaskSourceRoot: repositoriesRoot,
      })
    } finally {
      await server.close()
    }
  })

  it('看板路由的缺省处理人只读 app_settings，旧 JSON 冲突值被忽略', async () => {
    await legacySettingsStore.update({ tapdOwner: '旧JSON处理人' })
    await appSettingsStore.set('tapdOwner', 'DB处理人')
    const boardProvider = vi.fn(async () => makeBoardResponse())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      appSettingsStore,
      settingsStore: legacySettingsStore,
      boardProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/board/stories',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      expect(boardProvider).toHaveBeenCalledWith('DB处理人', false, false)
    } finally {
      await server.close()
    }
  })

  it('DB 未配置时旧 JSON 的值被忽略，看板回退到默认处理人', async () => {
    // Q17=B：忽略旧 json、全部重填。DB 无 tapdOwner 时不应读旧 JSON 的冲突值
    await legacySettingsStore.update({ tapdOwner: '旧JSON处理人' })
    const boardProvider = vi.fn(async () => makeBoardResponse())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      appSettingsStore,
      settingsStore: legacySettingsStore,
      boardProvider,
    })
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/v1/board/stories',
        headers: { 'x-devtask-token': token },
      })
      expect(response.statusCode).toBe(200)
      // 旧 JSON 的值被忽略，回退到共享默认处理人蔡杰鹏
      expect(boardProvider).toHaveBeenCalledWith('蔡杰鹏', false, false)
    } finally {
      await server.close()
    }
  })

  it('工作区候选页的源根目录优先读 app_settings 而非旧 JSON', async () => {
    await legacySettingsStore.update({ devtaskSourceRoot: join(tmpdir(), 'legacy-does-not-exist') })
    await appSettingsStore.set('devtaskSourceRoot', repositoriesRoot)
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      appSettingsStore,
      settingsStore: legacySettingsStore,
    })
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
})
