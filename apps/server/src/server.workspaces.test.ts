import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { createDevtaskMcpServer, type DevtaskMcpDeps } from './agent/devtask-mcp.js'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import { WorkspaceInputError } from './workspaces/initializer.js'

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

  it('incrementally refreshes a single workspace without scanning or deleting other rows', async () => {
    // 磁盘上新增工作区不在 DB 中：增量刷新只处理目标工作区，不应顺带扫入或清理其它行
    await createWorkspaceOnDisk('feature-y')

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/workspaces/feature-x/refresh',
      headers,
    })

    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      name: string
      workspaceFile?: string
      projects: Array<{ name: string }>
    }
    expect(body.name).toBe('feature-x')
    expect(body.workspaceFile).toContain('feature-x.code-workspace')
    expect(body.projects.map((project) => project.name)).toEqual(['repo-a'])
    const rows = await bindings.listWorkspaceSummaries()
    expect(rows.map((item) => item.name).sort()).toEqual(['feature-x', 'ghost'])
    expect(rows.some((item) => item.name === 'feature-y')).toBe(false)
  })

  it('returns 404 when incrementally refreshing a workspace that does not exist', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/workspaces/ghost/refresh',
      headers,
    })

    expect(response.statusCode).toBe(404)
    expect((response.json() as { error?: { code?: string } }).error?.code).toBe(
      'WORKSPACE_NOT_FOUND',
    )
  })

  it('returns 503 without touching rows when the target workspace file is invalid', async () => {
    await writeFile(
      join(workspacesRoot, 'feature-x', 'feature-x.code-workspace'),
      '{"folders":"broken"}',
      'utf8',
    )
    const beforeRows = await bindings.listWorkspaces()

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/workspaces/feature-x/refresh',
      headers,
    })

    expect(response.statusCode).toBe(503)
    expect((response.json() as { error?: { code?: string } }).error?.code).toBe(
      'WORKSPACE_REFRESH_UNAVAILABLE',
    )
    expect(await bindings.listWorkspaces()).toEqual(beforeRows)
  })
})

/**
 * 解析 MCP 工具返回的 JSON 文本。
 * @param result MCP callTool 返回值
 * @returns 解析后的 JSON 对象
 */
function parseMcpText(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  const text = content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  return JSON.parse(text) as unknown
}

/**
 * 构造一个仅连接了工作区相关工具所需最小依赖的进程内 devtask MCP 客户端。
 * @param overrides 覆盖的依赖字段（工作区绑定存储与 supervisor 等）
 * @returns MCP 客户端与关闭函数
 */
async function connectWorkspaceMcpClient(
  overrides: Partial<DevtaskMcpDeps> & Pick<DevtaskMcpDeps, 'workspaceBindings'>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const deps = {
    workspacesRoot,
    logWarn: vi.fn(),
    ...overrides,
  } as unknown as DevtaskMcpDeps
  const serverConfig = createDevtaskMcpServer(deps)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await serverConfig.instance.connect(serverTransport)
  const client = new Client({ name: 'test-workspace-dual-entry-client', version: '1.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await serverConfig.instance.close()
    },
  }
}

describe('workspace domain error mapping parity between HTTP and MCP', () => {
  it('maps delete workspace invalid name to INVALID_WORKSPACE_REQUEST on both HTTP and MCP', async () => {
    // 非法工作区名（含路径分隔符）在 HTTP 与 MCP 两端都应映射为同一机器码
    const invalidName = 'bad/name'
    const httpResponse = await server.inject({
      method: 'DELETE',
      url: `/api/v1/workspaces/${encodeURIComponent(invalidName)}`,
      headers,
      payload: { confirmText: '确认删除' },
    })
    expect(httpResponse.statusCode).toBe(400)
    expect((httpResponse.json() as { error?: { code?: string } }).error?.code).toBe(
      'INVALID_WORKSPACE_REQUEST',
    )

    const { client, close } = await connectWorkspaceMcpClient({
      workspaceBindings: bindings,
      storyServiceSupervisor: {
        get: vi.fn(),
        stop: vi.fn(),
        remove: vi.fn(),
      } as unknown as StoryServiceSupervisor,
    })
    try {
      const result = await client.callTool({
        name: 'delete_workspace',
        arguments: { workspaceName: invalidName },
      })
      expect(result.isError).toBe(true)
      expect(parseMcpText(result)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_WORKSPACE_REQUEST' },
      })
    } finally {
      await close()
    }
  })

  it('maps bind workspace conflict to WORKSPACE_BINDING_CONFLICT on both HTTP and MCP', async () => {
    // feature-x 先绑定到需求 1138260062001031810，再把同一工作区绑定到另一需求触发冲突
    const firstStoryId = '1138260062001031810'
    const conflictStoryId = '1138260062001031811'
    await bindings.upsert({ tapdStoryId: firstStoryId, workspaceName: 'feature-x' })

    const httpResponse = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: conflictStoryId, workspaceName: 'feature-x' },
    })
    expect(httpResponse.statusCode).toBe(409)
    expect((httpResponse.json() as { error?: { code?: string } }).error?.code).toBe(
      'WORKSPACE_BINDING_CONFLICT',
    )

    const { client, close } = await connectWorkspaceMcpClient({ workspaceBindings: bindings })
    try {
      const result = await client.callTool({
        name: 'bind_workspace',
        arguments: { tapdStoryId: conflictStoryId, workspaceName: 'feature-x' },
      })
      expect(result.isError).toBe(true)
      expect(parseMcpText(result)).toMatchObject({
        ok: false,
        error: { code: 'WORKSPACE_BINDING_CONFLICT' },
      })
    } finally {
      await close()
    }
  })

  it('maps invalid workspace binding input to INVALID_WORKSPACE_BINDING on both HTTP and MCP', async () => {
    // 无法识别的 TAPD 需求 ID：HTTP 与 MCP 两端都应映射为 INVALID_WORKSPACE_BINDING
    const invalidStoryId = 'not-a-tapd-story-id'
    const httpResponse = await server.inject({
      method: 'PUT',
      url: '/api/v1/workspace-bindings',
      headers,
      payload: { tapdStoryId: invalidStoryId, workspaceName: 'feature-x' },
    })
    expect(httpResponse.statusCode).toBe(400)
    expect((httpResponse.json() as { error?: { code?: string } }).error?.code).toBe(
      'INVALID_WORKSPACE_BINDING',
    )

    const { client, close } = await connectWorkspaceMcpClient({ workspaceBindings: bindings })
    try {
      const result = await client.callTool({
        name: 'bind_workspace',
        arguments: { tapdStoryId: invalidStoryId, workspaceName: 'feature-x' },
      })
      expect(result.isError).toBe(true)
      expect(parseMcpText(result)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_WORKSPACE_BINDING' },
      })
    } finally {
      await close()
    }
  })

  it('maps invalid workspace initialization input to INVALID_WORKSPACE_REQUEST on both HTTP and MCP', async () => {
    // 初始化入参非法：HTTP 与 MCP 两端都应映射为同一机器码
    const invalidError = new WorkspaceInputError('workspace init input invalid')
    const initializer = {
      preview: vi.fn().mockRejectedValue(invalidError),
      start: vi.fn().mockRejectedValue(invalidError),
      startRemoval: vi.fn().mockRejectedValue(invalidError),
      getJob: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
    } as never
    await server.close()
    server = buildServer({
      token,
      logger: false,
      workspacesRoot,
      workspaceBindingStore: bindings,
      workspaceInitializer: initializer,
    })

    const httpResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/workspaces/initialize',
      headers,
      payload: {},
    })
    expect(httpResponse.statusCode).toBe(400)
    expect((httpResponse.json() as { error?: { code?: string } }).error?.code).toBe(
      'INVALID_WORKSPACE_REQUEST',
    )

    const { client, close } = await connectWorkspaceMcpClient({
      workspaceBindings: bindings,
      workspaceInitializer: initializer,
    })
    try {
      const result = await client.callTool({
        name: 'init_workspace',
        arguments: { workspaceName: 'ws-init', repositoryNames: ['web-live'] },
      })
      expect(result.isError).toBe(true)
      expect(parseMcpText(result)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_WORKSPACE_REQUEST' },
      })
    } finally {
      await close()
    }
  })
})
