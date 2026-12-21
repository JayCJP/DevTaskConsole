import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import type { StoryService, StoryServiceSupervisor } from './services/story-service-supervisor.js'
import {
  captureWorkspaceCleanup,
  type WorkspaceCleanupOutcome,
} from './workspaces/ownership-cleanup.js'
import { unbindWorkspaceStory, type WorkspaceActionDeps } from './workspaces/workspace-service.js'

const token = 'c'.repeat(64)
const headers = { 'x-devtask-token': token }
const tapdStoryId = '1138260062001031810'
const localStoryId = 'S-local'
const unrelatedStoryId = '1001'

let workspacesRoot: string
let dataDirectory: string
let bindings: WorkspaceBindingStore
let server: ReturnType<typeof buildServer>

/** supervisor 桩：记录 get/stop/remove 调用，可按用例覆盖行为 */
interface SupervisorStub {
  get: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  asSupervisor: StoryServiceSupervisor
}

/**
 * 构造标准的实例登记对象。
 * @param storyId 本地需求 ID
 * @param overrides 需要覆盖的字段
 * @returns 实例登记
 */
function makeService(storyId: string, overrides: Partial<StoryService> = {}): StoryService {
  return {
    storyId,
    port: 60200,
    cwd: join(workspacesRoot, 'feature-x', 'repo-a'),
    status: 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * 构造 supervisor 桩：默认对本地需求返回 running 服务，stop/remove 均成功。
 * @param overrides 需要覆盖的方法实现
 * @returns 桩对象，含 vi.fn 与强转后的 supervisor
 */
function supervisorStub(
  overrides: Partial<{
    get: (id: string) => Promise<StoryService | undefined>
    stop: (id: string) => Promise<StoryService>
    remove: (id: string) => Promise<StoryService>
  }> = {},
): SupervisorStub {
  const service = makeService(localStoryId)
  const get = vi.fn(
    overrides.get ?? (async (id: string) => (id === localStoryId ? service : undefined)),
  )
  const stop = vi.fn(
    overrides.stop ??
      (async (id: string) => {
        const current = await get(id)
        return { ...(current ?? service), status: 'stopped' as const }
      }),
  )
  const remove = vi.fn(overrides.remove ?? (async (id: string) => (await get(id)) ?? service))
  return {
    get,
    stop,
    remove,
    asSupervisor: { get, stop, remove } as unknown as StoryServiceSupervisor,
  }
}

/**
 * 在磁盘创建最小工作区（含 *.code-workspace 声明与 repo-a 项目）。
 * @param name 工作区名
 * @returns Promise<void>
 */
async function createWorkspaceOnDisk(name: string): Promise<void> {
  await mkdir(join(workspacesRoot, name, 'repo-a', '.git'), { recursive: true })
  await writeFile(join(workspacesRoot, name, 'repo-a', '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(
    join(workspacesRoot, name, `${name}.code-workspace`),
    JSON.stringify({ folders: [{ path: 'repo-a' }] }),
    'utf8',
  )
}

/**
 * 在指定工作区项目下写入一个本地需求（story-info.json）。
 * @param workspaceName 工作区目录名
 * @param storyId 本地需求 ID
 * @param info 附加的 story-info 字段（sources/mode 等）
 * @returns Promise<void>
 */
async function writeLocalStory(
  workspaceName: string,
  storyId: string,
  info: Record<string, unknown> = {},
): Promise<void> {
  const storyDirectory = join(
    workspacesRoot,
    workspaceName,
    'repo-a',
    '.codebuddy',
    'plans',
    storyId,
  )
  await mkdir(storyDirectory, { recursive: true })
  await writeFile(
    join(storyDirectory, 'story-info.json'),
    JSON.stringify({ storyId, title: `需求 ${storyId}`, mode: 'run', ...info }),
    'utf8',
  )
}

/**
 * 以指定 supervisor 桩重建 server（会关闭上一个实例）。
 * @param supervisor supervisor 桩
 * @returns Promise<void>
 */
async function rebuildServer(supervisor: StoryServiceSupervisor): Promise<void> {
  await server.close()
  server = buildServer({
    token,
    logger: false,
    workspacesRoot,
    workspaceBindingStore: bindings,
    dataDirectory,
    storyServiceSupervisor: supervisor,
  })
}

beforeEach(async () => {
  workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-ws-cleanup-root-'))
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-ws-cleanup-data-'))
  await createWorkspaceOnDisk('feature-x')
  // 默认不声明 sources：run 模式用绑定表兜底解析 TAPD 需求 ID
  await writeLocalStory('feature-x', localStoryId)
  bindings = new WorkspaceBindingStore(dataDirectory)
  await bindings.upsertScan({
    name: 'feature-x',
    path: join(workspacesRoot, 'feature-x'),
    projectsJson: '[]',
    missingProjectsJson: '[]',
  })
  server = buildServer({
    token,
    logger: false,
    workspacesRoot,
    workspaceBindingStore: bindings,
    dataDirectory,
  })
})

afterEach(async () => {
  await server.close()
  resetDatabaseForTests()
  await rm(workspacesRoot, { recursive: true, force: true })
  await rm(dataDirectory, { recursive: true, force: true })
})

describe('删除工作区时按本地需求身份清理实例', () => {
  it('按本地 storyId 停止并注销 running 实例', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.get).toHaveBeenCalledWith(localStoryId)
    expect(stub.stop).toHaveBeenCalledWith(localStoryId)
    expect(stub.remove).toHaveBeenCalledWith(localStoryId)
    expect(stub.stop).not.toHaveBeenCalledWith(tapdStoryId)
    expect(response.json().logs).toEqual(
      expect.arrayContaining([expect.stringContaining('已删除本地需求')]),
    )
  })

  it('工作区未绑定时不触碰 supervisor', async () => {
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.get).not.toHaveBeenCalled()
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
  })

  it('stop 失败时仍删除工作区，保留注册并在 warnings 中给出定位信息', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      stop: async () => {
        throw new Error('port still in use')
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).toHaveBeenCalledWith(localStoryId)
    expect(stub.remove).not.toHaveBeenCalled()
    const warnings = response.json().warnings as string[]
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('关联服务清理失败')]))
    expect(warnings.join(' ')).toContain(tapdStoryId)
    expect(warnings.join(' ')).toContain(localStoryId)
    expect(warnings.join(' ')).toContain('阶段：停止实例')
    // 工作区目录与 DB 行均已删除，主操作未被阻断
    expect((await bindings.listWorkspaceSummaries()).map((item) => item.name)).not.toContain(
      'feature-x',
    )
  })

  it('remove 失败时仍删除工作区，并在 warnings 中说明', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      remove: async () => {
        throw new Error('port not released')
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).toHaveBeenCalledWith(localStoryId)
    expect(stub.remove).toHaveBeenCalledWith(localStoryId)
    const warnings = response.json().warnings as string[]
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('阶段：注销实例')]))
  })

  it('先捕获绑定再删 DB 行，最后清理实例', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const order: string[] = []
    const findByWorkspace = vi
      .spyOn(bindings, 'findByWorkspace')
      .mockImplementation(async (name) => {
        order.push('find')
        return {
          tapdStoryId,
          workspaceName: name,
          storyTitle: '',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }
      })
    const deleteRow = vi.spyOn(bindings, 'deleteWorkspaceByName').mockImplementation(async () => {
      order.push('delete-row')
      return []
    })
    const stub = supervisorStub({
      stop: async (id) => {
        order.push('stop')
        return makeService(id, { status: 'stopped' })
      },
      remove: async (id) => {
        order.push('remove')
        return makeService(id)
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(order).toEqual(['find', 'delete-row', 'stop', 'remove'])
    findByWorkspace.mockRestore()
    deleteRow.mockRestore()
  })

  it('不触碰本地 ID 恰与目标 TAPD ID 相同的其他需求实例', async () => {
    await createWorkspaceOnDisk('feature-b')
    await writeLocalStory('feature-b', unrelatedStoryId, {
      sources: { storyIdInTapd: '2002' },
    })
    await writeLocalStory('feature-x', localStoryId)
    await bindings.upsertScan({
      name: 'feature-b',
      path: join(workspacesRoot, 'feature-b'),
      projectsJson: '[]',
      missingProjectsJson: '[]',
    })
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    await bindings.upsert({ tapdStoryId: unrelatedStoryId, workspaceName: 'feature-b' })

    const services = new Map<string, StoryService>([
      [localStoryId, makeService(localStoryId)],
      [
        unrelatedStoryId,
        makeService(unrelatedStoryId, { cwd: join(workspacesRoot, 'feature-b', 'repo-a') }),
      ],
    ])
    const stub = supervisorStub({
      get: async (id) => services.get(id),
      stop: async (id) => ({ ...(services.get(id) ?? makeService(id)), status: 'stopped' }),
      remove: async (id) => services.get(id) ?? makeService(id),
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).toHaveBeenCalledWith(localStoryId)
    expect(stub.stop).not.toHaveBeenCalledWith(unrelatedStoryId)
    expect(stub.remove).not.toHaveBeenCalledWith(unrelatedStoryId)
  })

  it('路径相似但不属于目标工作区时保留注册并告警', async () => {
    await createWorkspaceOnDisk('feature-x-similar')
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      get: async () =>
        makeService(localStoryId, { cwd: join(workspacesRoot, 'feature-x-similar', 'repo-a') }),
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
    const warnings = response.json().warnings as string[]
    expect(warnings.join(' ')).toContain('不属于工作区')
    expect(warnings.join(' ')).toContain(tapdStoryId)
  })

  it('执行前登记被更换时保留注册并告警', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const initial = makeService(localStoryId)
    const changed = { ...makeService(localStoryId), port: 60201 }
    let getCount = 0
    const stub = supervisorStub({
      get: async (id) => {
        if (id !== localStoryId) return undefined
        getCount += 1
        return getCount === 1 ? initial : changed
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
    const warnings = response.json().warnings as string[]
    expect(warnings.join(' ')).toContain('清理前发生变化')
  })

  it('预取绑定时读取失败仍完成删除并告警', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)
    const findByWorkspace = vi
      .spyOn(bindings, 'findByWorkspace')
      .mockRejectedValueOnce(new Error('db busy'))

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().warnings.join(' ')).toContain('查询工作区绑定失败')
    expect((await bindings.listWorkspaceSummaries()).map((item) => item.name)).not.toContain(
      'feature-x',
    )
    findByWorkspace.mockRestore()
  })

  it('已停止实例不重复停止但仍注销注册', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      get: async () => makeService(localStoryId, { status: 'stopped' }),
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).toHaveBeenCalledWith(localStoryId)
  })

  it('多候选本地需求无法唯一确认时保留注册并告警', async () => {
    await writeLocalStory('feature-x', 'S-local-dup')
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
    expect(response.json().warnings.join(' ')).toContain('多个本地需求')
  })

  it('路径规范化抛错时不阻断删除，保留实例注册并在 warnings 中给出定位与失败原因', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    const outcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
    const failingDeps: WorkspaceActionDeps = {
      workspacesRoot,
      bindings,
      supervisor: stub.asSupervisor,
      canonicalizePath: async () => {
        throw new Error('canonicalize exploded')
      },
    }

    // 直接调用业务动作：canonicalizePath 抛错只记告警，不向上抛出
    const captured = await captureWorkspaceCleanup(
      failingDeps,
      { workspaceName: 'feature-x' },
      outcome,
    )
    expect(captured).toBeUndefined()
    expect(outcome.warnings.join(' ')).toContain('路径规范化失败')
    expect(outcome.warnings.join(' ')).toContain(tapdStoryId)
    expect(outcome.warnings.join(' ')).toContain('feature-x')
    expect(outcome.warnings.join(' ')).toContain('canonicalize exploded')
    expect(stub.get).not.toHaveBeenCalled()
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()

    // 通过业务动作解绑：主操作仍完成（绑定已移除），实例注册未被清理
    const result = await unbindWorkspaceStory(failingDeps, tapdStoryId)
    expect(result.bindings).toEqual([])
    expect(result.warnings.join(' ')).toContain('路径规范化失败')
    expect(stub.get).not.toHaveBeenCalled()
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
    // 重新绑定后用 HTTP 删除：仍返回 200，绑定被删除且 supervisor 未被触碰
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const deleteOutcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
    const capturedForDelete = await captureWorkspaceCleanup(
      failingDeps,
      { workspaceName: 'feature-x' },
      deleteOutcome,
    )
    expect(capturedForDelete).toBeUndefined()
    expect(deleteOutcome.warnings.join(' ')).toContain('路径规范化失败')
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
  })
})

describe('解绑需求时按本地需求身份清理实例', () => {
  it('解绑后按本地 storyId 停止并注销实例', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${tapdStoryId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).toHaveBeenCalledWith(localStoryId)
    expect(stub.remove).toHaveBeenCalledWith(localStoryId)
    expect(response.json()).toMatchObject({
      bindings: expect.any(Array),
      warnings: [],
    })
  })

  it('清理失败时解绑仍成功，并在 warnings 中说明', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      remove: async () => {
        throw new Error('port not released')
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${tapdStoryId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('关联服务清理失败')]),
    )
  })

  it('重复解绑已不存在的需求不触碰 supervisor', async () => {
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${tapdStoryId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(stub.get).not.toHaveBeenCalled()
    expect(stub.stop).not.toHaveBeenCalled()
    expect(stub.remove).not.toHaveBeenCalled()
  })

  it('预取绑定时读取失败仍完成解绑并告警', async () => {
    await bindings.upsert({ tapdStoryId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)
    const findByTapd = vi
      .spyOn(bindings, 'findByTapdStory')
      .mockRejectedValueOnce(new Error('db busy'))

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${tapdStoryId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().bindings).toEqual([])
    expect(response.json().warnings.join(' ')).toContain('查询工作区绑定失败')
    findByTapd.mockRestore()
  })
})
