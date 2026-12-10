import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'
import {
  normalizeTapdStoryId,
  workspaceRecordToSummary,
  WorkspaceBindingConflictError,
  WorkspaceBindingInputError,
  WorkspaceBindingStore,
} from './bindings.js'

let dataDirectory: string | undefined

afterEach(async () => {
  resetDatabaseForTests()
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

/**
 * 创建使用临时数据目录的绑定存储。
 * @returns 绑定存储实例
 */
async function createStore(): Promise<WorkspaceBindingStore> {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-workspaces-'))
  return new WorkspaceBindingStore(dataDirectory)
}

describe('workspace store bindings', () => {
  it('persists one binding per workspace and per TAPD story', async () => {
    const store = await createStore()

    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })
    const bindings = await store.upsert({ tapdStoryId: '1002', workspaceName: 'feature-y' })

    expect(bindings).toHaveLength(2)
    await expect(new WorkspaceBindingStore(dataDirectory!).list()).resolves.toMatchObject([
      { tapdStoryId: '1001', workspaceName: 'feature-x' },
      { tapdStoryId: '1002', workspaceName: 'feature-y' },
    ])
  })

  it('treats re-saving the same story as an edit and switches its workspace', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    // 工作区扫描结果先落库，绑定 upsert 必须保留其既有元信息
    await store.upsertScan({
      name: 'feature-x',
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/feature-x.code-workspace',
      projectsJson: '[]',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await store.upsertScan({
      name: 'feature-y',
      path: '/workspaces/feature-y',
      workspaceFile: '/workspaces/feature-y.code-workspace',
      projectsJson: '[]',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })

    const bindings = await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-y' })

    expect(bindings).toEqual([
      expect.objectContaining({ tapdStoryId: '1001', workspaceName: 'feature-y' }),
    ])
    const rows = await store.listWorkspaces()
    expect(rows.find((row) => row.name === 'feature-x')?.tapdStoryId).toBeUndefined()
    expect(rows.find((row) => row.name === 'feature-y')?.tapdStoryId).toBe('1001')
  })

  it('moves a story to another workspace when re-saving the same binding', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    const bindings = await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-y' })

    expect(bindings).toEqual([
      expect.objectContaining({ tapdStoryId: '1001', workspaceName: 'feature-y' }),
    ])
  })

  it('rejects a workspace that is already bound to another story', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    await expect(
      store.upsert({ tapdStoryId: '1002', workspaceName: 'feature-x' }),
    ).rejects.toBeInstanceOf(WorkspaceBindingConflictError)
  })

  it('removes an existing binding without touching the others', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })
    await store.upsert({ tapdStoryId: '1002', workspaceName: 'feature-y' })

    const bindings = await store.remove('1001')

    expect(bindings.map((binding) => binding.tapdStoryId)).toEqual(['1002'])
  })

  it('persists rows in the workspaces table whose unique constraints reject duplicates', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    const readRows = () =>
      getDatabase(dataDirectory!)
        .prepare('SELECT name, path, tapd_story_id, updated_at FROM workspaces')
        .all() as Array<{
        name: string
        path: string
        tapd_story_id: string | null
        updated_at: string
      }>
    expect(readRows()).toHaveLength(1)
    expect(readRows()[0]).toMatchObject({
      name: 'feature-x',
      tapd_story_id: '1001',
    })

    // 数据库自身的唯一约束拦截绕过 store 的写入：同一需求不能被两个工作区占用
    const insert = getDatabase(dataDirectory!).prepare(
      'INSERT INTO workspaces (name, path, tapd_story_id, updated_at) VALUES (?, ?, ?, ?)',
    )
    expect(() =>
      insert.run('feature-z', '/workspaces/feature-z', '1001', new Date().toISOString()),
    ).toThrow()
    // 主键冲突：同一工作区名不能重复落库
    expect(() =>
      insert.run('feature-x', '/workspaces/feature-x', '1002', new Date().toISOString()),
    ).toThrow()

    // store 的公开接口把工作区被占用的冲突映射为领域错误
    await expect(
      store.upsert({ tapdStoryId: '1003', workspaceName: 'feature-x' }),
    ).rejects.toBeInstanceOf(WorkspaceBindingConflictError)
  })

  it('keeps workspace scan metadata and binding on the same row', async () => {
    const store = await createStore()
    await store.upsertScan({
      name: 'feature-x',
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/feature-x.code-workspace',
      projectsJson: '[{"name":"repo"}]',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    const rows = await store.listWorkspaces()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      name: 'feature-x',
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/feature-x.code-workspace',
      projectsJson: '[{"name":"repo"}]',
      tapdStoryId: '1001',
    })
    expect(rows[0].updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('upsertScan only writes scan metadata and never migrates bindings', async () => {
    const store = await createStore()
    await store.upsertScan({
      name: 'feature-x',
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/feature-x.code-workspace',
      projectsJson: '[{"name":"repo"}]',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    // 同名配置文件因扫描前缀变化而改名：path 不变，新 name 作为独立行写入。
    // upsertScan 只负责扫描结果落库，不清理同名旧行、不迁移绑定；
    // 绑定的增删改由 upsert/remove 负责，避免扫描隐式改写归属。
    await store.upsertScan({
      name: 'renamed-feature-x',
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/renamed-feature-x.code-workspace',
      projectsJson: '[]',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })

    const rows = await store.listWorkspaces()
    // 旧 row 保留原绑定，新 row 是未绑定状态
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.name === 'feature-x')).toMatchObject({
      path: '/workspaces/feature-x',
      tapdStoryId: '1001',
      projectsJson: '[{"name":"repo"}]',
    })
    expect(rows.find((row) => row.name === 'renamed-feature-x')).toMatchObject({
      path: '/workspaces/feature-x',
      workspaceFile: '/workspaces/renamed-feature-x.code-workspace',
      projectsJson: '[]',
    })
    expect(rows.find((row) => row.name === 'renamed-feature-x')?.tapdStoryId).toBeUndefined()
    // 绑定仍可通过 store 的公共接口迁移
    const moved = await store.upsert({ tapdStoryId: '1001', workspaceName: 'renamed-feature-x' })
    expect(moved).toEqual([
      expect.objectContaining({ tapdStoryId: '1001', workspaceName: 'renamed-feature-x' }),
    ])
  })

  it('looks up binding by workspace name without scanning the filesystem', async () => {
    const store = await createStore()
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })

    await expect(store.findByWorkspace('feature-x')).resolves.toMatchObject({
      tapdStoryId: '1001',
      workspaceName: 'feature-x',
    })
    await expect(store.findByWorkspace('missing')).resolves.toBeUndefined()
  })
})

describe('workspace summaries read from DB', () => {
  it('round-trips scan metadata into a WorkspaceSummary without scanning the filesystem', async () => {
    const store = await createStore()
    const projects = [
      { name: 'repo-a', path: '/ws/feature-x/repo-a', worktree: true, branch: 'feat/x' },
      { name: 'repo-b', path: '/ws/feature-x/repo-b', worktree: false },
    ]
    await store.upsertScan({
      name: 'feature-x',
      path: '/ws/feature-x',
      workspaceFile: '/ws/feature-x.code-workspace',
      projectsJson: JSON.stringify(projects),
      missingProjectsJson: JSON.stringify(['repo-missing']),
      updatedAt: '2026-01-01T00:00:00.000Z',
    })

    const summaries = await store.listWorkspaceSummaries()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({
      name: 'feature-x',
      path: '/ws/feature-x',
      workspaceFile: '/ws/feature-x.code-workspace',
      updatedAt: '2026-01-01T00:00:00.000Z',
      missingProjects: ['repo-missing'],
    })
    // folders 声明顺序是流水线锚点，不能被排序打乱
    expect(summaries[0]?.projects.map((project) => project.name)).toEqual(['repo-a', 'repo-b'])
  })

  it('degrades a single malformed row without failing the whole list', async () => {
    const store = await createStore()
    await store.upsertScan({
      name: 'broken',
      path: '/ws/broken',
      projectsJson: '{not json',
      missingProjectsJson: '[]',
    })
    await store.upsertScan({
      name: 'healthy',
      path: '/ws/healthy',
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })

    const summaries = await store.listWorkspaceSummaries()
    expect(summaries.map((summary) => summary.name)).toEqual(['healthy'])
    expect(
      workspaceRecordToSummary({
        name: 'broken',
        path: '/ws/broken',
        projectsJson: '{not json',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toBeUndefined()
  })

  it('preserves bindings when a scan row is refreshed', async () => {
    const store = await createStore()
    await store.upsertScan({
      name: 'feature-x',
      path: '/ws/feature-x',
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'feature-x' })
    await store.upsertScan({
      name: 'feature-x',
      path: '/ws/feature-x-new',
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })

    const rows = await store.listWorkspaces()
    expect(rows.find((row) => row.name === 'feature-x')).toMatchObject({
      path: '/ws/feature-x-new',
      tapdStoryId: '1001',
    })
  })

  it('replaces all rows on a full scan sync', async () => {
    const store = await createStore()
    await store.syncScanRows([
      { name: 'feature-x', path: '/ws/x', projectsJson: '[]', missingProjectsJson: '[]' },
      { name: 'ghost', path: '/ws/ghost', projectsJson: '[]', missingProjectsJson: '[]' },
    ])
    await store.syncScanRows([
      { name: 'feature-y', path: '/ws/y', projectsJson: '[]', missingProjectsJson: '[]' },
    ])

    expect((await store.listWorkspaces()).map((row) => row.name)).toEqual(['feature-y'])
  })

  it('keeps placeholder bindings when a full scan sync removes real workspaces', async () => {
    const store = await createStore()
    // upsert 为尚未扫描到的工作区创建 path='' 的占位绑定行
    await store.upsert({ tapdStoryId: '1001', workspaceName: 'pending-workspace' })
    // 一个真实工作区随后被磁盘删除
    await store.syncScanRows([
      { name: 'deleted-workspace', path: '/ws/deleted', projectsJson: '[]' },
    ])
    await store.upsert({ tapdStoryId: '1002', workspaceName: 'deleted-workspace' })

    // 启动全量同步：真实工作区已消失，占位行仍在
    await store.syncScanRows([
      { name: 'feature-y', path: '/ws/y', projectsJson: '[]', missingProjectsJson: '[]' },
    ])

    const rows = await store.listWorkspaces()
    expect(rows.map((row) => row.name).sort()).toEqual(['feature-y', 'pending-workspace'])
    await expect(store.findByTapdStory('1001')).resolves.toMatchObject({
      workspaceName: 'pending-workspace',
    })
    // 已删除的真实工作区连同其绑定一起被清理
    await expect(store.findByTapdStory('1002')).resolves.toBeUndefined()
  })

  it('deletes a workspace row by name', async () => {
    const store = await createStore()
    await store.upsertScan({ name: 'feature-x', path: '/ws/x', projectsJson: '[]' })
    await store.upsertScan({ name: 'feature-y', path: '/ws/y', projectsJson: '[]' })

    const rows = await store.deleteWorkspaceByName('feature-x')
    expect(rows.map((row) => row.name)).toEqual(['feature-y'])
    expect(await store.listWorkspaceSummaries()).toHaveLength(1)
  })
})

describe('TAPD story id normalization', () => {
  it('accepts plain ids and story links', () => {
    expect(normalizeTapdStoryId(' 1138260062001031810 ')).toBe('1138260062001031810')
    expect(
      normalizeTapdStoryId('https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810'),
    ).toBe('1138260062001031810')
    expect(
      normalizeTapdStoryId(
        'https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810?from=search',
      ),
    ).toBe('1138260062001031810')
  })

  it('rejects input without a recognizable id', () => {
    expect(() => normalizeTapdStoryId('   ')).toThrow(WorkspaceBindingInputError)
    expect(() => normalizeTapdStoryId('not-a-story')).toThrow(WorkspaceBindingInputError)
  })
})
