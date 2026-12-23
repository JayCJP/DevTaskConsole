import { describe, expect, it, vi } from 'vitest'
import type { CronMappingStore, CronTaskMapping } from '../aggregator/cron-data.js'
import { AcpConnectionOwner } from './acp-connection-owner.js'
import type { CodeBuddyApi } from './codebuddy-api.js'
import type { ScheduledTaskClient } from './scheduled-tasks.js'
import type { StoryServiceSupervisor } from './story-service-supervisor.js'
import { restoreCronOwners } from './cron-recovery.js'

/** 运行中的 Story 服务 */
const runningService = {
  storyId: 'STORY-1',
  port: 60299,
  cwd: 'C:/workspaces/work-one/repo-a',
  status: 'running' as const,
  updatedAt: '2026-01-01T00:00:00.000Z',
}

/** 测试世界状态 */
interface FakeWorld {
  /** 工作区当前会话列表 */
  sessions: string[]
  /** 映射表 */
  mappings: CronTaskMapping[]
  /** ACP session/new 是否抛错（模拟重建失败） */
  failAcp?: boolean
}

/**
 * 构造假的世界：可编程的 supervisor / 客户端 / API / 映射存储。
 * @param initial 初始世界状态
 * @returns 各依赖桩与调用记录
 */
function buildWorld(initial: FakeWorld) {
  const world: FakeWorld = {
    ...initial,
    sessions: [...initial.sessions],
    mappings: initial.mappings.map((m) => ({ ...m })),
  }
  const inspect = vi.fn(async (storyId?: string) =>
    storyId === 'STORY-1' ? runningService : undefined,
  )
  const supervisor = {
    inspect,
    list: vi.fn(async () => [runningService]),
    stop: vi.fn(),
    remove: vi.fn(),
  } as unknown as StoryServiceSupervisor
  const listSessionIds = vi.fn(async () => [...world.sessions])
  const update = vi.fn(
    async (
      _port: number,
      _taskId: string,
      patch: { enabled?: boolean; ownerSessionId?: string },
    ) => {
      // 上游改绑结束（含 PATCH 传 sessionId）：新会话必须在工作区会话列表里，否则上游拒绝
      if (patch.ownerSessionId && !world.sessions.includes(patch.ownerSessionId)) {
        throw new Error(`upstream rejected unknown session ${patch.ownerSessionId}`)
      }
      return { ok: true }
    },
  )
  const renameSession = vi.fn(async () => undefined)
  const deleteSession = vi.fn(async () => undefined)
  const client = {
    update,
    listSessionIds,
    renameSession,
    deleteSession,
  } as unknown as ScheduledTaskClient
  const list = vi.fn(async () => [...world.mappings].map((m) => ({ ...m })))
  const mappingsUpdate = vi.fn(async (taskId: string, patch: Partial<CronTaskMapping>) => {
    const current = world.mappings.find((m) => m.taskId === taskId)
    if (!current) return undefined
    Object.assign(current, patch)
    return { ...current }
  })
  const mappings = { list, update: mappingsUpdate } as unknown as CronMappingStore
  const request = vi.fn(async (_port: number, path: string, method: string, body?: unknown) => {
    if (path === '/api/v1/acp/connect' && method === 'POST') {
      return { connectionId: 'conn-1', sessionToken: 'token-1' }
    }
    if (path === '/api/v1/acp' && method === 'POST') {
      const record = body as Record<string, unknown>
      if (record.method === 'session/new') {
        if (world.failAcp) {
          return JSON.stringify({
            jsonrpc: '2.0',
            id: record.id,
            error: { code: -1, message: 'acp down' },
          })
        }
        const newId = 'owner-session-rebuilt'
        // 新建成功后模拟上游会话可见：写入会话列表
        if (!world.sessions.includes(newId)) world.sessions.push(newId)
        return JSON.stringify({ jsonrpc: '2.0', id: record.id, result: { sessionId: newId } })
      }
      return JSON.stringify({
        jsonrpc: '2.0',
        id: record.id,
        result: { protocolVersion: 1 },
      })
    }
    if (method === 'DELETE') return undefined
    return {}
  })
  const api = { request } as unknown as CodeBuddyApi
  return {
    world,
    deps: { mappings, supervisor, client, api, log: vi.fn() },
    stubs: {
      inspect,
      listSessionIds,
      update,
      renameSession,
      deleteSession,
      list,
      mappingsUpdate,
      request,
    },
  }
}

describe('restoreCronOwners owner 重建与恢复', () => {
  it('owner 存在时按原归属恢复启用，不重建', async () => {
    const { deps, stubs, world } = buildWorld({
      sessions: ['session-owner'],
      mappings: [
        {
          taskId: 'task-1',
          storyId: 'STORY-1',
          ownerSessionId: 'session-owner',
          mode: 'query_only',
          pausedByServiceStop: true,
        },
      ],
    })
    const result = await restoreCronOwners(deps)
    expect(result).toEqual({ restored: ['task-1'], skipped: [], failed: [] })
    expect(stubs.update).toHaveBeenCalledWith(60299, 'task-1', {
      enabled: true,
      ownerSessionId: 'session-owner',
    })
    expect(stubs.mappingsUpdate).toHaveBeenCalledWith('task-1', { pausedByServiceStop: false })
    expect(world.mappings[0]).toMatchObject({
      pausedByServiceStop: false,
      ownerSessionId: 'session-owner',
    })
    expect(stubs.request).not.toHaveBeenCalled()
  })

  it('owner 缺失时先重建专属会话、改绑映射后再启用', async () => {
    const { deps, stubs, world } = buildWorld({
      sessions: ['session-main'],
      mappings: [
        {
          taskId: 'task-1',
          storyId: 'STORY-1',
          ownerSessionId: 'session-owner-deleted',
          mode: 'query_only',
          pausedByServiceStop: true,
          ownerOrigin: 'console',
        },
      ],
    })
    const result = await restoreCronOwners(deps)
    expect(result).toEqual({ restored: ['task-1'], skipped: [], failed: [] })
    // ACP 新建专属会话
    expect(stubs.request).toHaveBeenCalledWith(60299, '/api/v1/acp/connect', 'POST', {})
    // 改绑上游任务与映射（owner_origin=console），再启用
    expect(stubs.update).toHaveBeenCalledWith(60299, 'task-1', {
      enabled: true,
      ownerSessionId: 'owner-session-rebuilt',
    })
    expect(world.mappings[0]).toMatchObject({
      ownerSessionId: 'owner-session-rebuilt',
      ownerOrigin: 'console',
      pausedByServiceStop: false,
    })
    // 不兜底主会话
    expect(stubs.update).not.toHaveBeenCalledWith(
      60299,
      'task-1',
      expect.objectContaining({ ownerSessionId: 'session-main' }),
    )
    expect(stubs.renameSession).toHaveBeenCalledWith(60299, 'owner-session-rebuilt', 'cron-task-1')
  })

  it('owner 缺失且重建失败时保持暂停并报告 failed', async () => {
    const { deps, stubs, world } = buildWorld({
      sessions: ['session-main'],
      failAcp: true,
      mappings: [
        {
          taskId: 'task-1',
          storyId: 'STORY-1',
          ownerSessionId: 'session-owner-deleted',
          mode: 'query_only',
          pausedByServiceStop: true,
        },
      ],
    })
    const result = await restoreCronOwners(deps)
    expect(result).toEqual({ restored: [], skipped: [], failed: ['task-1'] })
    // 上游启用未被调用（保持暂停）；映射保持原样
    expect(stubs.update).not.toHaveBeenCalled()
    expect(world.mappings[0]).toMatchObject({
      ownerSessionId: 'session-owner-deleted',
      pausedByServiceStop: true,
    })
    expect(deps.log).toHaveBeenCalled()
  })

  it('未因停服暂停的任务不受恢复流程影响', async () => {
    const { deps, stubs } = buildWorld({
      sessions: ['session-owner'],
      mappings: [
        {
          taskId: 'task-manual',
          storyId: 'STORY-1',
          ownerSessionId: 'session-owner',
          mode: 'query_only',
          pausedByServiceStop: false,
        },
      ],
    })
    const result = await restoreCronOwners(deps)
    expect(result).toEqual({ restored: [], skipped: [], failed: [] })
    expect(stubs.update).not.toHaveBeenCalled()
  })

  it('注入 connectionOwner 时重建缺失 owner 复用共享连接；isStoryAcpBusy 为 true 时不抢占并记入 failed', async () => {
    const { deps, stubs } = buildWorld({
      sessions: ['session-main'],
      mappings: [
        {
          taskId: 'task-1',
          storyId: 'STORY-1',
          ownerSessionId: 'session-owner-deleted',
          mode: 'query_only',
          pausedByServiceStop: true,
        },
      ],
    })
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue({
        storyId: 'STORY-1',
        port: 60299,
        cwd: 'C:/workspaces/work-one/repo-a',
        status: 'running',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      api: deps.api!,
      idleReleaseMs: 0,
    })

    // 在途忙时让路并保持任务暂停
    const busyRes = await restoreCronOwners({
      ...deps,
      connectionOwner,
      isStoryAcpBusy: () => true,
    })
    expect(busyRes).toEqual({ restored: [], skipped: [], failed: ['task-1'] })
    expect(stubs.request).not.toHaveBeenCalled()

    // 空闲时复用共享连接重建，不自行 DELETE /api/v1/acp
    const okRes = await restoreCronOwners({
      ...deps,
      connectionOwner,
      isStoryAcpBusy: () => false,
    })
    expect(okRes).toEqual({ restored: ['task-1'], skipped: [], failed: [] })
    expect(stubs.request).not.toHaveBeenCalledWith(
      60299,
      '/api/v1/acp',
      'DELETE',
      undefined,
      expect.anything(),
    )
    connectionOwner.releaseAll()
  })
})
