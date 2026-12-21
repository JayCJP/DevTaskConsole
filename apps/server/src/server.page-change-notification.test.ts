import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@devtask/shared'
import { createPageChangeNotifier } from './aggregator/page-change-notifier.js'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import type { WorkspaceInitializer } from './workspaces/initializer.js'

const token = 'n'.repeat(64)
const headers = { 'x-devtask-token': token }
const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 构造用于验证本页字段挑选与缓存命中的最小页面快照。
 * @returns 快照对象
 */
function emptyPageSnapshot(): Snapshot {
  return {
    snapshotAt: '2026-01-01T00:00:00.000Z',
    channels: {},
    requirements: [],
    bugs: [],
    harnessBugs: [],
    openQuestions: [],
    harnessActive: [],
    inbox: [],
    crons: [],
    workspacePipelines: [],
  }
}

/**
 * 创建临时目录并登记清理。
 * @param prefix 目录前缀
 * @returns 临时目录绝对路径
 */
async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

/**
 * 在磁盘创建最小工作区。
 * @param root 工作区根目录
 * @param name 工作区名
 */
async function createWorkspace(root: string, name: string): Promise<void> {
  await mkdir(join(root, name, 'repo-a', '.git'), { recursive: true })
  await writeFile(join(root, name, 'repo-a', '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(
    join(root, name, `${name}.code-workspace`),
    JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    'utf8',
  )
}

describe('page change notifier mapping', () => {
  it('maps change categories to the centrally defined page sets', () => {
    const invalidate = vi.fn()
    const notifier = createPageChangeNotifier(invalidate)

    notifier.workspaceChanged()
    expect(invalidate).toHaveBeenLastCalledWith('inbox', 'instances', 'crons')
    notifier.serviceChanged()
    expect(invalidate).toHaveBeenLastCalledWith('instances', 'crons')
    notifier.cronChanged()
    expect(invalidate).toHaveBeenLastCalledWith('crons')
  })
})

describe('page cache invalidation through server actions', () => {
  it('invalidates inbox/instances/crons after workspace deletion', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      for (const page of ['inbox', 'instances', 'crons']) {
        const res = await server.inject({ method: 'GET', url: `/api/v1/pages/${page}`, headers })
        expect(res.statusCode).toBe(200)
      }
      expect(pageProvider).toHaveBeenCalledTimes(3)
      // 命中缓存：再次读取不重建
      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(3)

      const removed = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspaces/feature-x',
        headers,
        payload: { confirmText: '确认删除' },
      })
      expect(removed.statusCode).toBe(200)

      for (const page of ['inbox', 'instances', 'crons']) {
        await server.inject({ method: 'GET', url: `/api/v1/pages/${page}`, headers })
      }
      expect(pageProvider).toHaveBeenCalledTimes(6)
    } finally {
      await server.close()
    }
  })

  it('repeated unbind with no binding does not invalidate page cache', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    await bindings.upsert({ tapdStoryId: 'T-1', workspaceName: 'feature-x' })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const firstUnbind = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspace-bindings/T-1',
        headers,
      })
      expect(firstUnbind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      const secondUnbind = await server.inject({
        method: 'DELETE',
        url: '/api/v1/workspace-bindings/T-1',
        headers,
      })
      expect(secondUnbind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)
    } finally {
      await server.close()
    }
  })

  it('repeated bind with unchanged binding does not invalidate page cache; changed binding does', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    await createWorkspace(workspacesRoot, 'feature-x')
    const bindings = new WorkspaceBindingStore(dataDirectory)
    await bindings.upsertScan({
      name: 'feature-x',
      path: join(workspacesRoot, 'feature-x'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceBindingStore: bindings,
      pageDataProvider: pageProvider,
    })
    try {
      const pageUrl = '/api/v1/pages/crons'
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const payload = { tapdStoryId: '1138260062001031810', workspaceName: 'feature-x' }
      const firstBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload,
      })
      expect(firstBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      // 完全相同的绑定重复保存：无实际变化，不失效页面缓存
      const repeatedBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload,
      })
      expect(repeatedBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(2)

      // 绑定字段实际变化：失效页面缓存
      const changedBind = await server.inject({
        method: 'PUT',
        url: '/api/v1/workspace-bindings',
        headers,
        payload: { ...payload, storyTitle: '需求标题变更' },
      })
      expect(changedBind.statusCode).toBe(200)
      await server.inject({ method: 'GET', url: pageUrl, headers })
      expect(pageProvider).toHaveBeenCalledTimes(3)
    } finally {
      await server.close()
    }
  })

  it('initialize 202 and job terminal state do not trigger premature invalidation', async () => {
    const dataDirectory = await tempDir('devtask-notify-data-')
    const workspacesRoot = await tempDir('devtask-notify-ws-')
    const jobId = '11111111-1111-4111-8111-111111111111'
    const initializer = {
      start: vi.fn(async () => ({ id: jobId, status: 'running' })),
      getJob: vi.fn(async () => ({ id: jobId, status: 'succeeded' })),
      flush: vi.fn(async () => undefined),
    } as unknown as WorkspaceInitializer
    const pageProvider = vi.fn(async () => emptyPageSnapshot())
    const server = buildServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot,
      workspaceInitializer: initializer,
      pageDataProvider: pageProvider,
    })
    try {
      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)

      const start = await server.inject({
        method: 'POST',
        url: '/api/v1/workspaces/initialize',
        headers,
        payload: {},
      })
      expect(start.statusCode).toBe(202)
      const job = await server.inject({
        method: 'GET',
        url: `/api/v1/workspaces/initialize/${jobId}`,
        headers,
      })
      expect(job.statusCode).toBe(200)

      await server.inject({ method: 'GET', url: '/api/v1/pages/crons', headers })
      expect(pageProvider).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })
})
