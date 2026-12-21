import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetDatabaseForTests } from '../storage/database.js'
import { WorkspaceBindingStore } from './bindings.js'
import { syncWorkspaceRegistry } from './scan-sync.js'
import { syncWorkspaceScanOnStartup } from './bootstrap.js'
import {
  scanWorkspaces,
  WorkspaceScanIncompleteError,
  type WorkspaceScanResult,
} from './registry.js'

const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建临时工作区根目录并登记清理。
 * @returns 临时根目录绝对路径
 */
async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'devtask-scan-sync-'))
  directories.push(root)
  return root
}

/**
 * 在磁盘上创建一个有效工作区（声明 repo-a 项目并带 git HEAD）。
 * @param root 工作区根目录
 * @param name 工作区目录与配置文件名
 * @param options 可选覆盖声明内容或项目 HEAD
 */
async function createWorkspace(
  root: string,
  name: string,
  options: { declaration?: string; skipProject?: boolean } = {},
): Promise<void> {
  const workspacePath = join(root, name)
  if (!options.skipProject) {
    await mkdir(join(workspacePath, 'repo-a', '.git'), { recursive: true })
    await writeFile(join(workspacePath, 'repo-a', '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  }
  await mkdir(workspacePath, { recursive: true })
  await writeFile(
    join(workspacePath, `${name}.code-workspace`),
    options.declaration ?? JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    'utf8',
  )
}

/**
 * 在本地 SQLite 预置一条带绑定的工作区行。
 * @param bindings 绑定存储
 * @param root 工作区根目录
 * @param name 工作区名
 * @param tapdStoryId 绑定需求 ID
 */
async function seedBoundWorkspace(
  bindings: WorkspaceBindingStore,
  root: string,
  name: string,
  tapdStoryId: string,
): Promise<void> {
  const workspacePath = join(root, name)
  await bindings.upsertScan({
    name,
    path: workspacePath,
    workspaceFile: join(workspacePath, `${name}.code-workspace`),
    projectsJson: JSON.stringify([
      { name: 'repo-a', path: join(workspacePath, 'repo-a'), worktree: false, branch: 'main' },
    ]),
    missingProjectsJson: '[]',
  })
  await bindings.upsert({ tapdStoryId, workspaceName: name })
}

/**
 * 创建临时数据目录并构造绑定存储。
 * @returns 数据目录与绑定存储
 */
async function createBindings(): Promise<{
  dataDirectory: string
  bindings: WorkspaceBindingStore
}> {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-scan-sync-data-'))
  directories.push(dataDirectory)
  return { dataDirectory, bindings: new WorkspaceBindingStore(dataDirectory) }
}

describe('workspace scan completeness', () => {
  it('treats malformed JSON and invalid folders as incomplete declarations', async () => {
    const root = await createRoot()
    await createWorkspace(root, 'good')
    await createWorkspace(root, 'broken-json', { declaration: '{not-json' })
    await createWorkspace(root, 'broken-folders', {
      declaration: JSON.stringify({ folders: 'not-an-array' }),
    })
    await createWorkspace(root, 'broken-folder-item', {
      declaration: JSON.stringify({ folders: [{ path: '' }] }),
    })

    const result: WorkspaceScanResult = await scanWorkspaces(root)

    expect(result.complete).toBe(false)
    expect(result.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'parse',
          path: 'broken-json/broken-json.code-workspace',
        }),
        expect.objectContaining({
          stage: 'parse',
          path: 'broken-folders/broken-folders.code-workspace',
        }),
        expect.objectContaining({
          stage: 'parse',
          path: 'broken-folder-item/broken-folder-item.code-workspace',
        }),
      ]),
    )
    // 部分有效结果可返回诊断，但调用方必须依据 complete 拒绝写库
    expect(result.workspaces.map((item) => item.name)).toEqual(['good'])
  })

  it('keeps older derived data and bindings when a scan is incomplete', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    await createWorkspace(root, 'good')
    await seedBoundWorkspace(bindings, root, 'good', 'T-good')
    await seedBoundWorkspace(bindings, root, 'broken', 'T-broken')
    await bindings.upsert({ tapdStoryId: 'T-placeholder', workspaceName: 'placeholder' })
    await createWorkspace(root, 'broken', { declaration: '{"folders":[{"path":""}]}' })

    const beforeRows = await bindings.listWorkspaces()
    const beforeBindings = await bindings.list()
    const logWarn = vi.fn()

    let caught: unknown
    try {
      await syncWorkspaceRegistry(root, bindings, logWarn, { entryLabel: 'HTTP 手动刷新' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(WorkspaceScanIncompleteError)
    const message = (caught as Error).message
    expect(message).toContain('入口：HTTP 手动刷新')
    expect(message).toContain('解析声明')
    expect(message).toContain('broken/broken.code-workspace')
    expect(message).not.toContain(root)
    expect(await bindings.listWorkspaces()).toEqual(beforeRows)
    expect(await bindings.list()).toEqual(beforeBindings)
    expect(logWarn).toHaveBeenCalledTimes(1)
  })

  it('reports root unavailable as an incomplete root failure', async () => {
    const root = join(tmpdir(), `missing-devtask-scan-${Date.now()}`)
    const { bindings } = await createBindings()
    await bindings.upsert({ tapdStoryId: 'T-keep', workspaceName: 'keep' })

    const result = await scanWorkspaces(root)
    expect(result.complete).toBe(false)
    expect(result.failures[0]).toMatchObject({ stage: 'root', path: '.' })

    await expect(
      syncWorkspaceRegistry(root, bindings, undefined, { entryLabel: '启动扫描' }),
    ).rejects.toBeInstanceOf(WorkspaceScanIncompleteError)
    expect(await bindings.list()).toHaveLength(1)
  })

  it('keeps old data when writing scan rows fails', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    await createWorkspace(root, 'good')
    await seedBoundWorkspace(bindings, root, 'good', 'T-good')
    const beforeRows = await bindings.listWorkspaces()
    vi.spyOn(bindings, 'syncScanRows').mockRejectedValueOnce(new Error('disk full'))

    await expect(
      syncWorkspaceRegistry(root, bindings, undefined, { entryLabel: 'HTTP 手动刷新' }),
    ).rejects.toThrow('工作区扫描结果写入失败（入口：HTTP 手动刷新）：disk full')
    expect(await bindings.listWorkspaces()).toEqual(beforeRows)
  })

  it('cleans real paths on a complete empty root while keeping placeholder bindings', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    await seedBoundWorkspace(bindings, root, 'deleted', 'T-deleted')
    await bindings.upsert({ tapdStoryId: 'T-placeholder', workspaceName: 'placeholder' })

    const summaries = await syncWorkspaceRegistry(root, bindings, undefined, {
      entryLabel: 'HTTP 手动刷新',
    })

    expect(summaries).toEqual([])
    const rows = await bindings.listWorkspaces()
    expect(rows.map((row) => row.name)).toEqual(['placeholder'])
    expect(rows[0]).toMatchObject({ name: 'placeholder', path: '', tapdStoryId: 'T-placeholder' })
  })

  it('keeps missing project dirs as missingProjects without marking the scan incomplete', async () => {
    const root = await createRoot()
    await createWorkspace(root, 'partial', {
      declaration: JSON.stringify({ folders: [{ path: 'repo-a' }, { path: 'repo-missing' }] }),
    })

    const result = await scanWorkspaces(root)

    expect(result.complete).toBe(true)
    expect(result.workspaces[0]?.missingProjects).toEqual(['repo-missing'])
  })

  it('logs startup scan failures without touching existing rows', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    await createWorkspace(root, 'good')
    await seedBoundWorkspace(bindings, root, 'good', 'T-good')
    await createWorkspace(root, 'bad', { declaration: 'oops' })
    const beforeRows = await bindings.listWorkspaces()
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as FastifyInstance['log']

    await expect(syncWorkspaceScanOnStartup(root, bindings, log)).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalled()
    expect(await bindings.listWorkspaces()).toEqual(beforeRows)
  })

  it('notifies only when synced derived data actually changes', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    await createWorkspace(root, 'good')
    const onChanged = vi.fn()

    await syncWorkspaceRegistry(root, bindings, undefined, { entryLabel: '启动扫描', onChanged })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 内容未变：不重复通知
    await syncWorkspaceRegistry(root, bindings, undefined, {
      entryLabel: 'HTTP 手动刷新',
      onChanged,
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 新增工作区：内容变化后通知
    await createWorkspace(root, 'good-2')
    await syncWorkspaceRegistry(root, bindings, undefined, {
      entryLabel: 'HTTP 手动刷新',
      onChanged,
    })
    expect(onChanged).toHaveBeenCalledTimes(2)

    // 扫描不完整：失败且不触发通知
    await createWorkspace(root, 'broken', { declaration: 'oops' })
    await expect(
      syncWorkspaceRegistry(root, bindings, undefined, { entryLabel: 'HTTP 手动刷新', onChanged }),
    ).rejects.toBeInstanceOf(WorkspaceScanIncompleteError)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('serializes overlapping scans per root so an older scan cannot overwrite a newer commit', async () => {
    const root = await createRoot()
    const { bindings } = await createBindings()
    // 初始磁盘只有工作区 A
    await createWorkspace(root, 'A')

    const writtenNames: string[][] = []
    let firstEnteredResolve: () => void = () => {}
    const firstEntered = new Promise<void>((resolveEntered) => {
      firstEnteredResolve = resolveEntered
    })
    let releaseFirstGate: () => void = () => {}
    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirstGate = resolveGate
    })

    // 第一次调用在真正写入前等待 gate；后续调用走原实现
    const originalSyncScanRows = bindings.syncScanRows.bind(bindings)
    let callCount = 0
    const syncScanRowsSpy = vi.spyOn(bindings, 'syncScanRows').mockImplementation(async (rows) => {
      callCount += 1
      if (callCount === 1) {
        firstEnteredResolve()
        await firstGate
      }
      writtenNames.push(rows.map((row) => row.name))
      return originalSyncScanRows(rows)
    })

    try {
      // 扫描一：扫完 A 后停在写入前
      const firstScan = syncWorkspaceRegistry(root, bindings, undefined, {
        entryLabel: '并发扫描一',
      })
      await firstEntered

      // 扫描二：应立即排队等待扫描一提交，不会提前扫盘
      const secondScan = syncWorkspaceRegistry(root, bindings, undefined, {
        entryLabel: '并发扫描二',
      })
      // 给扫描二一个短 tick：若未串行化，它此时已完成扫盘与提交
      await new Promise((resolveTick) => setTimeout(resolveTick, 30))
      expect(writtenNames).toEqual([])

      // 磁盘切换为 B，再放行扫描一
      await rm(join(root, 'A'), { recursive: true, force: true })
      await createWorkspace(root, 'B')
      releaseFirstGate()

      const [firstResult, secondResult] = await Promise.all([firstScan, secondScan])

      // 最终 DB 以第二次扫描的 B 为准，较早扫描没有覆盖较新提交
      expect((await bindings.listWorkspaces()).map((row) => row.name)).toEqual(['B'])
      expect(firstResult.map((item) => item.name)).toEqual(['A'])
      expect(secondResult.map((item) => item.name)).toEqual(['B'])
      // 写入顺序为 A 后 B：第二次扫描在第一次提交后才开始扫盘
      expect(writtenNames).toEqual([['A'], ['B']])
    } finally {
      syncScanRowsSpy.mockRestore()
    }
  }, 5_000)
})
