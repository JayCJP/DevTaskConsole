import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'

const token = 'w'.repeat(64)
const headers = { 'x-devtask-token': token }

let workspacesRoot: string
let dataDirectory: string
let bindings: WorkspaceBindingStore
let server: ReturnType<typeof buildServer>

/**
 * 创建一个由 *.code-workspace 声明的工作区目录。
 * @param name 工作区名
 * @returns Promise<void>
 */
async function createWorkspaceOnDisk(name: string): Promise<void> {
  await mkdir(join(workspacesRoot, name, 'repo-a', '.git'), { recursive: true })
  await writeFile(
    join(workspacesRoot, name, 'repo-a', '.git', 'HEAD'),
    'ref: refs/heads/main\n',
    'utf8',
  )
  await writeFile(
    join(workspacesRoot, name, `${name}.code-workspace`),
    JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    'utf8',
  )
}

beforeEach(async () => {
  workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-workspaces-root-'))
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-workspaces-data-'))
  await createWorkspaceOnDisk('feature-x')
  bindings = new WorkspaceBindingStore(dataDirectory)
  // 预置两行：feature-x 对应真实目录，ghost 只存在于 DB 中
  await bindings.upsertScan({
    name: 'feature-x',
    path: join(workspacesRoot, 'feature-x'),
    projectsJson: JSON.stringify([{ name: 'repo-a', path: 'x', worktree: true, branch: 'main' }]),
    missingProjectsJson: '[]',
  })
  await bindings.upsertScan({
    name: 'ghost',
    path: '/only/in/db',
    projectsJson: '[]',
    missingProjectsJson: '[]',
  })
  server = buildServer({ token, logger: false, workspacesRoot, workspaceBindingStore: bindings })
})

afterEach(async () => {
  await server.close()
  resetDatabaseForTests()
  await rm(workspacesRoot, { recursive: true, force: true })
  await rm(dataDirectory, { recursive: true, force: true })
})

describe('workspace listing read path', () => {
  it('reads workspaces from DB without scanning the filesystem', async () => {
    const response = await server.inject({ method: 'GET', url: '/api/v1/workspaces', headers })

    expect(response.statusCode).toBe(200)
    // ghost 在磁盘上不存在却仍被返回，证明常规读没有扫盘
    expect(
      response
        .json()
        .map((item: { name: string }) => item.name)
        .sort(),
    ).toEqual(['feature-x', 'ghost'])
  })

  it('re-scans the filesystem and syncs DB on refresh=1', async () => {
    await createWorkspaceOnDisk('feature-y')

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/workspaces?refresh=1',
      headers,
    })

    expect(response.statusCode).toBe(200)
    const names = response.json().map((item: { name: string }) => item.name)
    // 刷新请求返回本次真实扫描结果
    expect(names.sort()).toEqual(['feature-x', 'feature-y'])
    // 写库是全量同步：磁盘已不存在的 ghost 行被清理
    expect((await bindings.listWorkspaceSummaries()).map((item) => item.name).sort()).toEqual([
      'feature-x',
      'feature-y',
    ])
  })

  it('rejects an incomplete manual refresh without exposing partial or stale data', async () => {
    // 新增一个暂时写坏的声明：本轮扫描不完整，手动刷新必须显式失败并保留旧数据
    await mkdir(join(workspacesRoot, 'broken'), { recursive: true })
    await writeFile(
      join(workspacesRoot, 'broken', 'broken.code-workspace'),
      '{"folders":"broken"}',
      'utf8',
    )
    const beforeRows = await bindings.listWorkspaces()

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/workspaces?refresh=1',
      headers,
    })

    expect(response.statusCode).toBe(503)
    const body = response.json() as {
      error?: { code?: string; message?: string }
      workspaces?: unknown
    }
    expect(body.error?.code).toBe('WORKSPACE_LIST_UNAVAILABLE')
    expect(body.error?.message).toContain('入口：HTTP 手动刷新')
    expect(body.error?.message).toContain('broken/broken.code-workspace')
    expect(body.error?.message).not.toContain(workspacesRoot)
    expect(body.workspaces).toBeUndefined()
    expect(await bindings.listWorkspaces()).toEqual(beforeRows)
  })

  it('rejects an invalid refresh parameter', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/workspaces?refresh=maybe',
      headers,
    })
    expect(response.statusCode).toBe(400)
  })

  it('falls back to a live scan when the binding target exists only on disk', async () => {
    // 模拟工作区已创建但派生表未同步：DB 无记录、磁盘有 *.code-workspace。
    await createWorkspaceOnDisk('feature-y')

    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: '1138260062001031810', workspaceName: 'feature-y' },
    })

    expect(response.statusCode).toBe(200)
    expect(await bindings.findByWorkspace('feature-y')).toMatchObject({
      tapdStoryId: '1138260062001031810',
    })
  })

  it('binds a workspace using DB data even when the filesystem root is unavailable', async () => {
    // 把工作区根目录改名为不存在，确保 PUT 不会再扫盘
    const unavailableRoot = `${workspacesRoot}-moved`
    await server.close()
    server = buildServer({
      token,
      logger: false,
      workspacesRoot: unavailableRoot,
      workspaceBindingStore: bindings,
    })

    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: '1138260062001031810', workspaceName: 'feature-x' },
    })

    expect(response.statusCode).toBe(200)
    expect(await bindings.findByWorkspace('feature-x')).toMatchObject({
      tapdStoryId: '1138260062001031810',
    })
  })

  it('removes the DB row after a workspace is deleted', async () => {
    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect((await bindings.listWorkspaceSummaries()).map((item) => item.name)).toEqual(['ghost'])
  })
})
