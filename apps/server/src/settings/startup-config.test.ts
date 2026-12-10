import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getWorkspacesRoot } from '../aggregator/snapshot.js'
import { getMcpConfigPath } from '../integrations/mcp-config.js'
import { resolveStoryServiceLauncherFromConfig } from '../services/herdr-story-service.js'
import { resetDatabaseForTests } from '../storage/database.js'
import { AppSettingsStore, resolveConfigSync } from './app-settings-store.js'
import { resolveCacheDirectory } from './cache-directory.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/** 创建隔离的临时数据目录，并在用例结束后清理。 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-startup-config-'))
  dataDirectories.push(directory)
  return directory
}

describe('AppSettingsStore 同步读取', () => {
  it('getSync 读取配置表中的值', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('workspacesRoot', 'D:\\from-db')
    expect(store.getSync('workspacesRoot')).toBe('D:\\from-db')
  })

  it('getSync 在键不存在时返回 undefined', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    expect(store.getSync('missing')).toBeUndefined()
  })

  it('resolveConfigSync 优先 DB 值，空值时回退环境变量', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('a', 'DB值')
    await store.set('b', '')
    expect(resolveConfigSync('a', 'ENV值', store)).toBe('DB值')
    expect(resolveConfigSync('b', 'ENV值', store)).toBe('ENV值')
    expect(resolveConfigSync('c', 'ENV值', store)).toBe('ENV值')
  })
})

describe('启动期字段接入配置表', () => {
  it('getWorkspacesRoot 优先读取 app_settings.workspacesRoot', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('workspacesRoot', 'D:\\configured-workspaces')
    expect(getWorkspacesRoot(store)).toBe('D:\\configured-workspaces')
  })

  it('getWorkspacesRoot 在配置为空时回退环境变量', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('workspacesRoot', '')
    const previous = process.env.DEVTASK_WORKSPACES_ROOT
    process.env.DEVTASK_WORKSPACES_ROOT = 'D:\\env-workspaces'
    try {
      expect(getWorkspacesRoot(store)).toBe('D:\\env-workspaces')
    } finally {
      if (previous === undefined) delete process.env.DEVTASK_WORKSPACES_ROOT
      else process.env.DEVTASK_WORKSPACES_ROOT = previous
    }
  })

  it('getMcpConfigPath 优先读取 app_settings.mcpConfigPath', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('mcpConfigPath', 'D:\\configured\\mcp.json')
    expect(getMcpConfigPath(store)).toBe('D:\\configured\\mcp.json')
  })

  it('getMcpConfigPath 在配置为空时回退环境变量', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    const previous = process.env.DEVTASK_MCP_CONFIG
    process.env.DEVTASK_MCP_CONFIG = 'D:\\env\\mcp.json'
    try {
      expect(getMcpConfigPath(store)).toBe('D:\\env\\mcp.json')
    } finally {
      if (previous === undefined) delete process.env.DEVTASK_MCP_CONFIG
      else process.env.DEVTASK_MCP_CONFIG = previous
    }
  })

  it('resolveCacheDirectory 优先读取 app_settings.cacheDirectory', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('cacheDirectory', 'D:\\configured-cache')
    expect(resolveCacheDirectory(undefined, store)).toBe('D:\\configured-cache')
  })

  it('resolveCacheDirectory 显式 settings 参数优先于配置表', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('cacheDirectory', 'D:\\configured-cache')
    expect(resolveCacheDirectory({ cacheDirectory: 'D:\\explicit-cache' }, store)).toBe(
      'D:\\explicit-cache',
    )
  })

  it('storyLauncher 从配置表读取并覆盖环境变量', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('storyLauncher', 'herdr')
    expect(resolveStoryServiceLauncherFromConfig({ DEVTASK_STORY_LAUNCHER: 'spawn' }, store)).toBe(
      'herdr',
    )
  })

  it('storyLauncher 配置为空时回退环境变量', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('storyLauncher', '')
    expect(resolveStoryServiceLauncherFromConfig({ DEVTASK_STORY_LAUNCHER: 'spawn' }, store)).toBe(
      'spawn',
    )
  })
})
