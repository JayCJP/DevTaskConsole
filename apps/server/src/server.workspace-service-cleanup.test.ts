import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import type { StoryService, StoryServiceSupervisor } from './services/story-service-supervisor.js'

const token = 'c'.repeat(64)
const headers = { 'x-devtask-token': token }
const storyId = '1138260062001031810'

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
 * 构造 supervisor 桩：默认返回一个 running 的服务，stop/remove 均成功。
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
  const service: StoryService = {
    storyId,
    port: 60200,
    cwd: join(workspacesRoot, 'feature-x'),
    status: 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const get = vi.fn(overrides.get ?? (async () => service))
  const stop = vi.fn(overrides.stop ?? (async () => ({ ...service, status: 'stopped' as const })))
  const remove = vi.fn(overrides.remove ?? (async () => service))
  return {
    get,
    stop,
    remove,
    asSupervisor: { get, stop, remove } as unknown as StoryServiceSupervisor,
  }
}

/**
 * 在磁盘创建最小工作区（含 *.code-workspace 声明）。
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

describe('删除工作区时联动清理服务注册', () => {
  it('绑定存在且服务 running 时，停止服务并删除注册', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(stub.get).toHaveBeenCalledWith(storyId)
    expect(stub.stop).toHaveBeenCalledWith(storyId)
    expect(stub.remove).toHaveBeenCalledWith(storyId)
    expect(response.json().logs).toEqual(
      expect.arrayContaining([expect.stringContaining('已删除 Story')]),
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

  it('stop 失败时仍删除工作区，并在 warnings 中说明', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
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
    expect(stub.stop).toHaveBeenCalledWith(storyId)
    expect(stub.remove).not.toHaveBeenCalled()
    expect(response.json().warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('关联服务清理失败')]),
    )
    // 工作区目录与 DB 行均已删除，主操作未被阻断
    expect((await bindings.listWorkspaceSummaries()).map((item) => item.name)).not.toContain(
      'feature-x',
    )
  })

  it('remove 失败时仍删除工作区，并在 warnings 中说明', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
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
    expect(stub.stop).toHaveBeenCalledWith(storyId)
    expect(stub.remove).toHaveBeenCalledWith(storyId)
    expect(response.json().warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('关联服务清理失败')]),
    )
  })

  it('先查绑定再删 DB 行，保证 tapdStoryId 不丢失', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
    const calls: string[] = []
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const findByWorkspace = vi
      .spyOn(bindings, 'findByWorkspace')
      .mockImplementation(async (name) => {
        calls.push(`find:${name}`)
        return {
          tapdStoryId: storyId,
          workspaceName: name,
          storyTitle: '',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }
      })
    const deleteRow = vi
      .spyOn(bindings, 'deleteWorkspaceByName')
      .mockImplementation(async (name) => {
        calls.push(`delete:${name}`)
        return []
      })

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/workspaces/feature-x',
      headers,
      payload: { confirmText: '确认删除' },
    })

    expect(response.statusCode).toBe(200)
    expect(calls).toEqual(['find:feature-x', 'delete:feature-x'])
    expect(stub.remove).toHaveBeenCalledWith(storyId)
    findByWorkspace.mockRestore()
    deleteRow.mockRestore()
  })
})

describe('解绑需求时联动清理服务注册', () => {
  it('解绑后停止并删除关联服务注册', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
    const stub = supervisorStub()
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${storyId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(stub.stop).toHaveBeenCalledWith(storyId)
    expect(stub.remove).toHaveBeenCalledWith(storyId)
    expect(response.json()).toMatchObject({
      bindings: expect.any(Array),
      warnings: [],
    })
  })

  it('清理失败时解绑仍成功，并在 warnings 中说明', async () => {
    await bindings.upsert({ tapdStoryId: storyId, workspaceName: 'feature-x' })
    const stub = supervisorStub({
      remove: async () => {
        throw new Error('port not released')
      },
    })
    await rebuildServer(stub.asSupervisor)

    const response = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspace-bindings/${storyId}`,
      headers,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('关联服务清理失败')]),
    )
  })
})
