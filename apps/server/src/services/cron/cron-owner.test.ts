import { describe, expect, it, vi } from 'vitest'
import { AcpConnectionOwner } from '../acp-connection-owner.js'
import { CodeBuddyApiError, type CodeBuddyApi } from '../codebuddy-api.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'
import {
  createSessionViaAcp,
  creatingOwnerSessionName,
  CRON_OWNER_BUSY_CODE,
  CronError,
  cronOwnerSessionName,
  deleteCronOwnerSession,
  dispatchPromptViaAcp,
  ensureCronOwnerSession,
  findCronOwnerTasksForSession,
  isCronOwnerSessionBusy,
  ownerSessionIdOf,
  primeCronOwnerSession,
  renameCronOwnerSession,
} from './cron-owner.js'

/** 运行中的 Story 服务（端口与 cwd） */
const runningService = { port: 60299, cwd: 'C:/workspaces/work-one/repo-a' }

/**
 * 构造支持 ACP 分发的假 API：connect 返回连接凭证，POST /api/v1/acp 根据 JSON-RPC method 回放结果，
 * DELETE /api/v1/acp 断开。可覆盖 acpRespond 自定义 session/new 结果或抛错。
 * @param options 覆盖项：acpRespond 处理单次 JSON-RPC POST 请求；sessionId session/new 返回的会话 ID
 * @returns 假 API 与调用记录
 */
function stubApi(
  options: {
    sessionId?: string
    acpRespond?: (record: Record<string, unknown>) => unknown
  } = {},
): { api: CodeBuddyApi; request: ReturnType<typeof vi.fn>; calls: unknown[][] } {
  const calls: unknown[][] = []
  const request = vi.fn(
    async (
      port: number,
      path: string,
      method: string,
      body?: unknown,
      reqOptions?: { headers?: Record<string, string>; accept?: string },
    ): Promise<unknown> => {
      calls.push(
        reqOptions === undefined
          ? [port, path, method, body]
          : [port, path, method, body, reqOptions],
      )
      if (path === '/api/v1/acp/connect' && method === 'POST') {
        return { connectionId: 'conn-1', sessionToken: 'token-1' }
      }
      // 与真实上游一致：POST /api/v1/acp 必须带 acp-connection-id 请求头，否则 HTTP 400
      const headers = reqOptions?.headers
      if (path === '/api/v1/acp' && method === 'POST' && !headers?.['acp-connection-id']) {
        throw new CodeBuddyApiError(
          400,
          'CodeBuddy request failed with HTTP 400: Missing acp-connection-id header',
        )
      }
      const acceptHeader = headers?.accept ?? reqOptions?.accept ?? ''
      if (
        path === '/api/v1/acp' &&
        method === 'POST' &&
        !acceptHeader.includes('text/event-stream')
      ) {
        throw new CodeBuddyApiError(
          406,
          'CodeBuddy request failed with HTTP 406: Not Acceptable: Client must accept both application/json and text/event-stream',
        )
      }
      if (path === '/api/v1/acp' && method === 'POST') {
        const record = body as Record<string, unknown>
        if (options.acpRespond) return options.acpRespond(record)
        return {
          jsonrpc: '2.0',
          id: record.id,
          result:
            record.method === 'session/new'
              ? { sessionId: options.sessionId ?? 'owner-session-new' }
              : { protocolVersion: 1 },
        }
      }
      if (method === 'DELETE') return undefined
      return {}
    },
  )
  return { api: { request } as unknown as CodeBuddyApi, request, calls }
}

/**
 * 构造定时任务客户端桩（只含会话重命名/删除）。
 * @returns 桩与各方法引用
 */
function stubClient(): {
  client: Pick<ScheduledTaskClient, 'renameSession' | 'deleteSession'>
  renameSession: ReturnType<typeof vi.fn>
  deleteSession: ReturnType<typeof vi.fn>
} {
  const renameSession = vi.fn().mockResolvedValue(undefined)
  const deleteSession = vi.fn().mockResolvedValue(undefined)
  return {
    client: { renameSession, deleteSession } as unknown as Pick<
      ScheduledTaskClient,
      'renameSession' | 'deleteSession'
    >,
    renameSession,
    deleteSession,
  }
}

describe('cron-owner naming', () => {
  it('临时名为 _creating-{uuid}，最终名为 cron-{taskId}', () => {
    const name = creatingOwnerSessionName('11111111-2222-3333-4444-555555555555')
    expect(name).toBe('_creating-11111111-2222-3333-4444-555555555555')
    expect(creatingOwnerSessionName()).toMatch(/^_creating-[0-9a-f-]+$/)
    expect(cronOwnerSessionName('task-42')).toBe('cron-task-42')
  })
})

describe('createSessionViaAcp', () => {
  it('按 connect → initialize → session/new → DELETE 顺序执行，session/new 必须带 cwd 与 mcpServers: []', async () => {
    const { api, calls } = stubApi({ sessionId: 'session-from-acp' })
    const sessionId = await createSessionViaAcp(api, runningService)
    expect(sessionId).toBe('session-from-acp')

    // 1) connect
    expect(calls[0]).toEqual([runningService.port, '/api/v1/acp/connect', 'POST', {}])
    // 2) initialize
    expect(calls[1]?.[1]).toBe('/api/v1/acp')
    expect(calls[1]?.[3]).toMatchObject({ method: 'initialize' })
    // 3) session/new：cwd 与 mcpServers: [] 为硬性要求
    expect(calls[2]?.[3]).toMatchObject({
      method: 'session/new',
      params: { cwd: runningService.cwd, mcpServers: [] },
    })
    // 4) DELETE /api/v1/acp 断开临时连接，释放 writer
    expect(calls[3]?.slice(0, 3)).toEqual([runningService.port, '/api/v1/acp', 'DELETE'])
    // 5) 所有 /api/v1/acp 请求（initialize / session/new / DELETE）都必须携带 acp-connection-id 头，否则真实上游 400
    for (const call of calls.filter((item) => item[1] === '/api/v1/acp')) {
      expect((call[4] as { headers?: Record<string, string> } | undefined)?.headers).toMatchObject({
        'acp-connection-id': 'conn-1',
      })
    }
  })

  it('session/new 失败时仍会断开临时连接', async () => {
    const { api, calls } = stubApi({
      acpRespond: (record) => {
        if (record.method === 'session/new') {
          throw new CodeBuddyApiError(500, 'session/new failed')
        }
        return { jsonrpc: '2.0', id: record.id, result: { protocolVersion: 1 } }
      },
    })
    await expect(createSessionViaAcp(api, runningService)).rejects.toThrow('session/new failed')
    // 仍尝试了 DELETE /api/v1/acp
    const deleteCall = calls.find((call) => call[1] === '/api/v1/acp' && call[2] === 'DELETE')
    expect(deleteCall).toBeDefined()
  })

  it('connect 未返回 connectionId 时直接失败', async () => {
    const api = {
      request: vi.fn().mockResolvedValue({}),
    } as unknown as CodeBuddyApi
    await expect(createSessionViaAcp(api, runningService)).rejects.toThrow('connectionId')
  })

  it('JSON-RPC error 时抛出明确错误', async () => {
    const { api } = stubApi({
      acpRespond: (record) =>
        record.method === 'session/new'
          ? { jsonrpc: '2.0', id: record.id, error: { code: -32603, message: 'cwd required' } }
          : { jsonrpc: '2.0', id: record.id, result: { protocolVersion: 1 } },
    })
    await expect(createSessionViaAcp(api, runningService)).rejects.toThrow('cwd required')
  })

  it('SSE/NDJSON 文本响应中先到的 notification 被跳过，命中匹配 id 的 response', async () => {
    const { api } = stubApi({
      acpRespond: (record) => {
        const noise = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })
        const response = JSON.stringify({
          jsonrpc: '2.0',
          id: record.id,
          result:
            record.method === 'session/new'
              ? { sessionId: 'session-from-sse' }
              : { protocolVersion: 1 },
        })
        return `${noise}\n${response}\n`
      },
    })
    await expect(createSessionViaAcp(api, runningService)).resolves.toBe('session-from-sse')
  })

  it('response 被 data: 前缀包装（标准 SSE）时也能解析', async () => {
    const { api } = stubApi({
      acpRespond: (record) =>
        `data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: record.id,
          result: record.method === 'session/new' ? { sessionId: 'session-from-data' } : {},
        })}\n\n`,
    })
    await expect(createSessionViaAcp(api, runningService)).resolves.toBe('session-from-data')
  })
})

describe('ensureCronOwnerSession', () => {
  it('新建专属会话后立即设置为 _creating-{uuid} 临时名', async () => {
    const { api } = stubApi({ sessionId: 'owner-1' })
    const { client, renameSession } = stubClient()
    const result = await ensureCronOwnerSession(api, runningService, client)
    expect(result.ownerSessionId).toBe('owner-1')
    expect(result.tempName).toMatch(/^_creating-/)
    expect(renameSession).toHaveBeenCalledWith(runningService.port, 'owner-1', result.tempName)
  })

  it('临时名设置失败不影响会话创建结果（仍返回会话 ID）', async () => {
    const { api } = stubApi({ sessionId: 'owner-2' })
    const { client, renameSession } = stubClient()
    renameSession.mockRejectedValueOnce(new Error('rename failed'))
    const result = await ensureCronOwnerSession(api, runningService, client)
    expect(result.ownerSessionId).toBe('owner-2')
  })
})

describe('renameCronOwnerSession / deleteCronOwnerSession', () => {
  it('重命名失败返回 false，成功返回 true', async () => {
    const { client, renameSession } = stubClient()
    await expect(renameCronOwnerSession(client, runningService, 'owner-1', 'task-1')).resolves.toBe(
      true,
    )
    expect(renameSession).toHaveBeenCalledWith(runningService.port, 'owner-1', 'cron-task-1')
    renameSession.mockRejectedValueOnce(new Error('rename failed'))
    await expect(renameCronOwnerSession(client, runningService, 'owner-1', 'task-1')).resolves.toBe(
      false,
    )
  })

  it('回滚删除会话按端口 + cwd 调用，失败时回调日志且返回 false', async () => {
    const { client, deleteSession } = stubClient()
    await expect(deleteCronOwnerSession(client, runningService, 'owner-1')).resolves.toBe(true)
    expect(deleteSession).toHaveBeenCalledWith(runningService.port, 'owner-1', runningService.cwd)

    deleteSession.mockRejectedValueOnce(new Error('delete failed'))
    const log = vi.fn()
    await expect(deleteCronOwnerSession(client, runningService, 'owner-1', log)).resolves.toBe(
      false,
    )
    expect(log).toHaveBeenCalledWith(expect.stringContaining('delete failed'))
  })
})

describe('cron-owner 删除守卫与 owner 取值', () => {
  it('findCronOwnerTasksForSession 只返回该会话在指定 Story 下的专属任务', () => {
    const mappings = [
      {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'session-owner',
        mode: 'query_only' as const,
      },
      {
        taskId: 'task-2',
        storyId: 'STORY-1',
        ownerSessionId: 'session-other',
        mode: 'query_only' as const,
      },
      {
        taskId: 'task-3',
        storyId: 'STORY-2',
        ownerSessionId: 'session-owner',
        mode: 'query_only' as const,
      },
    ]
    expect(findCronOwnerTasksForSession(mappings, 'session-owner').map((m) => m.taskId)).toEqual([
      'task-1',
      'task-3',
    ])
    expect(
      findCronOwnerTasksForSession(mappings, 'session-owner', 'STORY-1').map((m) => m.taskId),
    ).toEqual(['task-1'])
    expect(findCronOwnerTasksForSession(mappings, 'session-none')).toEqual([])
  })

  it('ownerSessionIdOf 优先映射里的 owner，其次任务自身绑定，不取上游回显 sessionId', () => {
    expect(
      ownerSessionIdOf(
        { ownerSessionId: 'cron-owner', sessionId: 'echo' },
        { ownerSessionId: 'map-owner' },
      ),
    ).toBe('map-owner')
    expect(ownerSessionIdOf({ ownerSessionId: 'cron-owner', sessionId: 'echo' })).toBe('cron-owner')
    expect(ownerSessionIdOf({ sessionId: 'echo' })).toBeUndefined()
  })
})

describe('dispatchPromptViaAcp / isCronOwnerSessionBusy', () => {
  it('按 connect → initialize → session/resume → session/prompt → DELETE 顺序直发专属会话', async () => {
    const { api, request, calls } = stubApi({
      acpRespond: (record) => {
        const noise = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })
        const response = JSON.stringify({
          jsonrpc: '2.0',
          id: record.id,
          result:
            record.method === 'session/prompt'
              ? { stopReason: 'end_turn' }
              : record.method === 'session/resume'
                ? { models: { availableModels: [] } }
                : { protocolVersion: 1 },
        })
        return `${noise}\n${response}\n`
      },
    })
    const result = await dispatchPromptViaAcp(api, runningService, 'owner-1', '检查缺陷')
    void request
    expect(result).toEqual({ stopReason: 'end_turn' })
    expect(calls[0]).toEqual([runningService.port, '/api/v1/acp/connect', 'POST', {}])
    // initialize / session/resume / session/prompt 均为 POST /api/v1/acp
    const acpPosts = calls.filter((call) => call[1] === '/api/v1/acp' && call[2] === 'POST')
    expect(acpPosts.map((call) => (call[3] as Record<string, unknown>).method)).toEqual([
      'initialize',
      'session/resume',
      'session/prompt',
    ])
    expect(acpPosts[1]?.[3]).toMatchObject({
      method: 'session/resume',
      params: { sessionId: 'owner-1', cwd: runningService.cwd },
    })
    expect(acpPosts[2]?.[3]).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 'owner-1', prompt: [{ type: 'text', text: '检查缺陷' }] },
    })
    // 最后断开临时连接释放 writer
    const last = calls[calls.length - 1]
    expect(last?.slice(0, 3)).toEqual([runningService.port, '/api/v1/acp', 'DELETE'])
  })

  it('resume 返回 JSON-RPC 占用错误时抛出错误且仍断开连接、不发送 prompt', async () => {
    const { api, calls } = stubApi({
      acpRespond: (record) => {
        if (record.method === 'session/resume') {
          return {
            jsonrpc: '2.0',
            id: record.id,
            error: { code: -32000, message: 'session busy 409' },
          }
        }
        return { jsonrpc: '2.0', id: record.id, result: {} }
      },
    })
    await expect(dispatchPromptViaAcp(api, runningService, 'owner-1', '检查缺陷')).rejects.toThrow(
      'session busy 409',
    )
    const methods = calls
      .filter((call) => call[1] === '/api/v1/acp' && call[2] === 'POST')
      .map((call) => (call[3] as Record<string, unknown>).method)
    expect(methods).not.toContain('session/prompt')
    // 仍断开连接
    expect(calls[calls.length - 1]?.slice(1, 3)).toEqual(['/api/v1/acp', 'DELETE'])
  })

  it('isCronOwnerSessionBusy 仅当目标会话为当前活会话且 writerOccupied=true 时返回 true', async () => {
    const makeApi = (payload: unknown) =>
      ({
        request: vi.fn().mockResolvedValue(payload),
      }) as unknown as CodeBuddyApi
    await expect(
      isCronOwnerSessionBusy(
        makeApi({ data: { sessionId: 'owner-1', writerOccupied: true } }),
        runningService,
        'owner-1',
      ),
    ).resolves.toBe(true)
    // 当前活会话是别人且被占用：不影响本专属会话
    await expect(
      isCronOwnerSessionBusy(
        makeApi({ data: { sessionId: 'session-main', writerOccupied: true } }),
        runningService,
        'owner-1',
      ),
    ).resolves.toBe(false)
    // 目标会话是活会话但未被占用
    await expect(
      isCronOwnerSessionBusy(
        makeApi({ data: { sessionId: 'owner-1', writerOccupied: false } }),
        runningService,
        'owner-1',
      ),
    ).resolves.toBe(false)
    // 接口不可用时不阻断
    const failing = {
      request: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as CodeBuddyApi
    await expect(isCronOwnerSessionBusy(failing, runningService, 'owner-1')).resolves.toBe(false)
    expect(CRON_OWNER_BUSY_CODE).toBe('CRON_OWNER_BUSY')
  })
})

describe('cron-owner 共享 AcpConnectionOwner 通道与在途守卫', () => {
  it('注入 connectionOwner 时复用单一共享连接完成 session/new、prime 与 dispatch，不自行 connect/initialize/DELETE', async () => {
    const { api, calls } = stubApi({ sessionId: 'shared-owner-1' })
    const storyService = { ...runningService, storyId: 'STORY-1' }
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue(storyService),
      api,
      idleReleaseMs: 0,
    })

    const sessionId = await createSessionViaAcp(api, storyService, {
      connectionOwner,
      isStoryBusy: () => false,
    })
    expect(sessionId).toBe('shared-owner-1')

    await primeCronOwnerSession(api, storyService, sessionId, {
      connectionOwner,
      isStoryBusy: () => false,
    })
    const dispatchRes = await dispatchPromptViaAcp(api, storyService, sessionId, '执行巡检', {
      connectionOwner,
      isStoryBusy: () => false,
    })
    expect(dispatchRes).toEqual({ protocolVersion: 1 })

    // 只通过 AcpConnectionOwner 建立与 initialize 过一次连接，未自行调用 DELETE /api/v1/acp
    const connectCalls = calls.filter(
      (call) => call[1] === '/api/v1/acp/connect' && call[2] === 'POST',
    )
    const initializeCalls = calls.filter(
      (call) =>
        call[1] === '/api/v1/acp' &&
        call[2] === 'POST' &&
        (call[3] as Record<string, unknown>).method === 'initialize',
    )
    const deleteCalls = calls.filter((call) => call[1] === '/api/v1/acp' && call[2] === 'DELETE')
    expect(connectCalls).toHaveLength(1)
    expect(initializeCalls).toHaveLength(1)
    expect(deleteCalls).toHaveLength(0)

    const methods = calls
      .filter((call) => call[1] === '/api/v1/acp' && call[2] === 'POST')
      .map((call) => (call[3] as Record<string, unknown>).method)
    expect(methods).toEqual([
      'initialize',
      'session/new',
      'session/resume',
      'session/prompt',
      'session/resume',
      'session/prompt',
    ])
    connectionOwner.releaseAll()
  })

  it('createSessionViaAcp 通过 runWithConnection 遇到连接失效（404）会自动重建一次；dispatchPromptViaAcp 走 withConnection 绝不自动重放', async () => {
    let connectCount = 0
    let failFirstNew = true
    const methods: string[] = []
    const api = {
      request: vi.fn(async (_port: number, path: string, method: string, body?: unknown) => {
        if (path === '/api/v1/acp/connect' && method === 'POST') {
          connectCount += 1
          return { connectionId: `conn-${connectCount}` }
        }
        if (path === '/api/v1/acp' && method === 'POST') {
          const record = body as { id: unknown; method: string }
          methods.push(record.method)
          if (record.method === 'session/new' && failFirstNew) {
            failFirstNew = false
            throw new CodeBuddyApiError(404, 'connection expired')
          }
          if (record.method === 'session/prompt') {
            throw new CodeBuddyApiError(404, 'connection expired mid prompt')
          }
          return {
            jsonrpc: '2.0',
            id: record.id,
            result:
              record.method === 'session/new'
                ? { sessionId: 'recovered-owner' }
                : { protocolVersion: 1 },
          }
        }
        return undefined
      }),
    } as unknown as CodeBuddyApi
    const storyService = { ...runningService, storyId: 'STORY-1' }
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue(storyService),
      api,
      idleReleaseMs: 0,
    })

    const created = await createSessionViaAcp(api, storyService, { connectionOwner })
    expect(created).toBe('recovered-owner')

    // dispatchPromptViaAcp 使用 withConnection：session/prompt 失败直接抛出，不自动重放
    await expect(
      dispatchPromptViaAcp(api, storyService, 'recovered-owner', '巡检', { connectionOwner }),
    ).rejects.toThrow('connection expired mid prompt')
    expect(methods.filter((m) => m === 'session/prompt')).toHaveLength(1)
    connectionOwner.releaseAll()
  })

  it('同 Story 存在在途轮次（isStoryBusy=true）时立即抛出 409 CRON_OWNER_BUSY，不抢占连接', async () => {
    const { api, request } = stubApi()
    const storyService = { ...runningService, storyId: 'STORY-1' }
    const connectionOwner = new AcpConnectionOwner({
      ensureStoryService: vi.fn().mockResolvedValue(storyService),
      api,
      idleReleaseMs: 0,
    })
    const channel = { connectionOwner, isStoryBusy: () => true }

    await expect(createSessionViaAcp(api, storyService, channel)).rejects.toMatchObject({
      name: 'CronError',
      code: CRON_OWNER_BUSY_CODE,
      status: 409,
    })
    await expect(
      primeCronOwnerSession(api, storyService, 'owner-1', channel),
    ).rejects.toBeInstanceOf(CronError)
    await expect(
      dispatchPromptViaAcp(api, storyService, 'owner-1', '检查缺陷', channel),
    ).rejects.toMatchObject({
      code: CRON_OWNER_BUSY_CODE,
      status: 409,
    })
    expect(request).not.toHaveBeenCalled()
  })
})
