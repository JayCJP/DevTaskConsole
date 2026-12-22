import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import {
  StoryServiceStoppedError,
  StoryServiceSupervisor,
} from './services/story-service-supervisor.js'
import {
  getReplayCacheStats,
  invalidateSessionsCache,
  loadLiveSession,
  loadSessionCost,
  loadSessionReplay,
  loadSessionsPage,
  resetReplayCacheStats,
  setReplayLogSink,
} from './aggregator/sessions-cache.js'

const accessToken = 'd'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

const recordedRequests: Array<{
  method: string
  url: string
  connectionId: string
  body: string
}> = []

afterEach(async () => {
  await app?.close()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  app = undefined
  upstream = undefined
  recordedRequests.length = 0
})

async function listen(target: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    target.once('error', reject)
    target.listen(0, '127.0.0.1', resolve)
  })
}

function buildTestServer(port: number, options: { stopped?: boolean } = {}) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-data' })
  supervisor.inspect = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: options.stopped ? 'stopped' : 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async (storyId, _cwd, _root, opts) => {
    if (options.stopped && opts?.allowStopped === false) {
      throw new StoryServiceStoppedError(storyId)
    }
    return {
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
  }
  return buildServer({
    token: accessToken,
    logger: false,
    workspacesRoot: 'C:\\workspaces',
    storyServiceSupervisor: supervisor,
    snapshotProvider: async () => ({
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [
        { storyId: 'STORY-1', title: 'Requirement', workspacePath: 'story-one\\repo' },
      ],
      bugs: [],
      harnessBugs: [],
      openQuestions: [],
      harnessActive: [],
      inbox: [],
      jobs: [],
      crons: [],
    }),
  })
}

describe('CodeBuddy Sessions & ACP proxy routes', () => {
  it('proxies session list with pins, replay, cost, live, rename, reply, and delete', async () => {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        recordedRequests.push({
          method: request.method ?? '',
          url,
          connectionId: String(request.headers['acp-connection-id'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        })

        if (url.startsWith('/api/v1/sessions/pins')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { pinned: ['sess-1'] } }))
          return
        }
        if (url.startsWith('/api/v1/sessions/live')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: 'sess-2', writerOccupied: true } }))
          return
        }
        if (url.startsWith('/api/v1/sessions/sess-1/replay')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: {
                sessionId: 'sess-1',
                cwd: workspace,
                events: [
                  { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
                ],
              },
            }),
          )
          return
        }
        if (url.startsWith('/api/v1/sessions/sess-1/cost')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: {
                version: 1,
                scope: 'session',
                sessionId: 'sess-1',
                source: 'persisted',
                members: [],
                total: {
                  credits: 1.5,
                  hasCredits: true,
                  modelCalls: 2,
                  usage: { totalTokens: 1200 },
                },
                usageByModel: {},
              },
            }),
          )
          return
        }
        if (url.startsWith('/api/v1/sessions/sess-1/rename')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { ok: true } }))
          return
        }
        if (url.startsWith('/api/v1/sessions/sess-2/reply')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { delivered: true } }))
          return
        }
        if (request.method === 'DELETE' && url.startsWith('/api/v1/sessions/sess-1')) {
          response.writeHead(204).end()
          return
        }
        if (url.startsWith('/api/v1/sessions?')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: {
                sessions: [
                  {
                    id: 'sess-2',
                    name: 'Newer session',
                    createdAt: 1000,
                    updatedAt: 2000,
                    messageCount: 3,
                    isCurrent: true,
                  },
                  {
                    id: 'sess-1',
                    name: 'Pinned older session',
                    createdAt: 500,
                    updatedAt: 1000,
                    messageCount: 5,
                    isCurrent: false,
                  },
                ],
              },
            }),
          )
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = { 'x-devtask-token': accessToken }

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions',
      headers,
    })
    expect(listRes.statusCode).toBe(200)
    // 置顶会话应排在前面
    expect(listRes.json()).toMatchObject({
      pinned: ['sess-1'],
      sessions: [
        { id: 'sess-1', pinned: true, storyId: 'STORY-1' },
        { id: 'sess-2', pinned: false, storyId: 'STORY-1' },
      ],
    })

    const pinRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/stories/STORY-1/sessions/pins',
      headers,
      payload: { sessionId: 'sess-1', pinned: true },
    })
    expect(pinRes.statusCode).toBe(200)
    expect(pinRes.json()).toEqual({ pinned: ['sess-1'] })

    const liveRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(liveRes.statusCode).toBe(200)
    expect(liveRes.json()).toEqual({ sessionId: 'sess-2', writerOccupied: true })

    const replayRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/replay',
      headers,
    })
    expect(replayRes.statusCode).toBe(200)
    expect(replayRes.json().events).toHaveLength(1)

    const costRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/cost',
      headers,
    })
    expect(costRes.statusCode).toBe(200)
    expect(costRes.json().total.credits).toBe(1.5)

    const renameRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/rename',
      headers,
      payload: { name: 'Renamed' },
    })
    expect(renameRes.statusCode).toBe(200)

    const replyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-2/reply',
      headers,
      payload: { text: 'hello' },
    })
    expect(replyRes.statusCode).toBe(200)
    expect(replyRes.json()).toEqual({ delivered: true })

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/sess-1',
      headers,
    })
    expect(delRes.statusCode).toBe(200)
    expect(delRes.json()).toMatchObject({ deleted: true, sessionId: 'sess-1', affectedTasks: [] })
  })

  it('proxies ACP connect, JSON-RPC SSE POST, notification GET, and DELETE', async () => {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        recordedRequests.push({
          method: request.method ?? '',
          url,
          connectionId: String(request.headers['acp-connection-id'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ connectionId: 'conn-1', sessionToken: 'tok-1' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string }
          if (parsed.method === 'session/cancel') {
            response.writeHead(204).end()
            return
          }
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.write(
            'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}}}\n\n',
          )
          response.end('data: {"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}\n\n')
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","title":"Auto title"}}}\n\n',
          )
          return
        }
        if (request.method === 'DELETE' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ disconnected: true }))
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = { 'x-devtask-token': accessToken }

    const connectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(connectRes.statusCode).toBe(200)
    expect(connectRes.json()).toEqual({ connectionId: 'conn-1', sessionToken: 'tok-1' })

    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: { ...headers, 'acp-connection-id': 'conn-1' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] },
      },
    })
    expect(promptRes.statusCode).toBe(200)
    expect(promptRes.headers['content-type']).toContain('text/event-stream')
    expect(promptRes.body).toContain('agent_message_chunk')
    expect(promptRes.body).toContain('end_turn')

    const cancelRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: { ...headers, 'acp-connection-id': 'conn-1' },
      payload: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } },
    })
    expect(cancelRes.statusCode).toBe(204)

    const notifyRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers: { ...headers, 'acp-connection-id': 'conn-1' },
    })
    expect(notifyRes.statusCode).toBe(200)
    expect(notifyRes.body).toContain('Auto title')

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/acp',
      headers: { ...headers, 'acp-connection-id': 'conn-1' },
    })
    expect(delRes.statusCode).toBe(204)

    expect(recordedRequests.every((r) => r.url.startsWith('/api/v1/acp'))).toBe(true)
    expect(recordedRequests.slice(1).every((r) => r.connectionId === 'conn-1')).toBe(true)
  })

  it('never wakes up a stopped Story service on read-only session endpoints', async () => {
    upstream = createServer((_req, res) => res.writeHead(200).end())
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port, { stopped: true })
    const headers = { 'x-devtask-token': accessToken }

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions',
      headers,
    })
    const replayRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers,
    })
    const liveRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(listRes.statusCode).toBe(503)
    expect(replayRes.statusCode).toBe(503)
    expect(liveRes.statusCode).toBe(503)
  })
})

/** 构造一条 SSE `session/update` JSON-RPC 消息 */
function updateMessage(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }
}

/** 构造 `agent_message_chunk` 更新体 */
function chunkUpdate(messageId: string, text: string): Record<string, unknown> {
  return {
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
    _meta: { 'codebuddy.ai/messageId': messageId },
  }
}

/** 把 JSON-RPC 消息数组编码为 SSE/NDJSON 响应文本 */
function ndjsonBody(messages: Array<Record<string, unknown>>): string {
  return messages.map((msg) => `data: ${JSON.stringify(msg)}\n\n`).join('')
}

describe('ACP 提示词回放增量与失效切换（服务装配）', () => {
  afterEach(async () => {
    invalidateSessionsCache()
    resetReplayCacheStats()
    setReplayLogSink(undefined)
  })

  /**
   * 启动可编程上游：按请求的 JSON-RPC method 返回 SSE 文本（bodyFor 返回 null 时回 204）。
   * @param bodyFor 根据 method 返回 SSE 文本或 null
   * @returns 上游端口
   */
  async function startAcpUpstream(
    bodyFor: (method: string) => string | null,
  ): Promise<AddressInfo['port']> {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ connectionId: 'conn-1', sessionToken: 'tok-1' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string }
          const body = bodyFor(parsed.method ?? '')
          if (body === null) {
            response.writeHead(204).end()
            return
          }
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(body)
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    return (upstream.address() as AddressInfo).port
  }

  /**
   * 预置某会话的会话列表/实时/回放/用量缓存，便于断言各失效分支。
   * @returns 各缓存计数与读取器
   */
  async function seedCaches() {
    let replayLoads = 0
    let costLoads = 0
    let liveLoads = 0
    const loadReplay = () =>
      loadSessionReplay('STORY-1', 's1', async () => {
        replayLoads += 1
        return { events: [] as Record<string, unknown>[] }
      })
    const loadCost = () =>
      loadSessionCost('STORY-1', 's1', async () => {
        costLoads += 1
        return { total: { credits: 1 } }
      })
    const loadLive = () =>
      loadLiveSession('STORY-1', async () => {
        liveLoads += 1
        return { sessionId: 's1' }
      })
    await loadReplay()
    await loadCost()
    await loadLive()
    return {
      loadReplay,
      loadCost,
      loadLive,
      counts: () => ({ replayLoads, costLoads, liveLoads }),
    }
  }

  const headers = { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' }

  it('session/prompt 采集到事件：保留回放增量（不再清空回放），用量与实时缓存仍失效', async () => {
    const port = await startAcpUpstream((method) =>
      method === 'session/prompt'
        ? ndjsonBody([
            updateMessage('s1', chunkUpdate('m-1', 'hi')),
            { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
          ])
        : ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }]),
    )
    app = buildTestServer(port)
    const seeded = await seedCaches()

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] },
      },
    })
    expect(res.statusCode).toBe(200)
    // 等待服务端收尾完成（onAcpExchange 在流结束后执行）
    await new Promise((resolve) => setTimeout(resolve, 60))

    // 回放增量保留：仍命中缓存（loader 不被再次调用），且包含刚采集的事件
    const replay = (await seeded.loadReplay()) as unknown as {
      events: Array<{ update?: { content?: { text?: string } } }>
    }
    expect(replay.events).toHaveLength(1)
    expect(replay.events[0]?.update?.content?.text).toBe('hi')
    expect(seeded.counts().replayLoads).toBe(1)
    expect(getReplayCacheStats().appendedEvents).toBe(1)

    // 用量与实时缓存仍失效：需要重新加载
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
  })

  it('session/prompt 未采集到事件（仅返回 result）：回退清空该会话回放，用量与实时仍失效', async () => {
    const port = await startAcpUpstream((method) =>
      method === 'session/prompt'
        ? ndjsonBody([{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }])
        : ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }]),
    )
    app = buildTestServer(port)
    const seeded = await seedCaches()

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] },
      },
    })
    expect(res.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    // 回放被清空：再次读取需要重新加载
    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(2)
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
  })

  it('session/prompt 非 SSE 响应（204）：未采集事件，回退清空该会话回放', async () => {
    const port = await startAcpUpstream((method) => (method === 'session/prompt' ? null : null))
    app = buildTestServer(port)
    const seeded = await seedCaches()

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] },
      },
    })
    expect(res.statusCode).toBe(204)
    await new Promise((resolve) => setTimeout(resolve, 60))
    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(2)
  })

  it('session/new 全量失效：清该需求会话列表、全部会话明细与实时缓存', async () => {
    const port = await startAcpUpstream((method) =>
      method === 'session/new'
        ? ndjsonBody([{ jsonrpc: '2.0', id: 1, result: { sessionId: 's-new' } }])
        : ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }]),
    )
    app = buildTestServer(port)
    // 预置：会话列表 + s1 回放/用量/实时
    let listLoads = 0
    await loadSessionsPage('STORY-1', async () => {
      listLoads += 1
      return { sessions: [], pinned: [] }
    })
    expect(listLoads).toBe(1)
    const seeded = await seedCaches()

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: workspace, mcpServers: [] },
      },
    })
    expect(res.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    // 列表缓存被清：下一次读取重新调用上游 loader（invalidateSessionsCache 后 loader 结果不写回；手动调一次）
    await loadSessionsPage('STORY-1', async () => {
      listLoads += 1
      return { sessions: [], pinned: [] }
    })
    expect(listLoads).toBe(2)
    // 会话明细（回放/用量）与实时缓存也被清
    await seeded.loadReplay()
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().replayLoads).toBe(2)
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
  })

  it('session/prompt 流异常（上游连接中断）：回退清空该会话回放', async () => {
    // 上游收到 session/prompt 后先推一条事件再直接销毁连接，模拟流出错
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ connectionId: 'conn-1', sessionToken: 'tok-1' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.write(ndjsonBody([updateMessage('s1', chunkUpdate('m-err', '中断前'))]))
          // 异常断开：首帧已被代理读取后再未正常结束响应即销毁 socket，模拟上游流中断
          setTimeout(() => response.destroy(), 40)
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const seeded = await seedCaches()

    let statusCode = 0
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/acp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'session/prompt',
          params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] },
        },
      })
      statusCode = res.statusCode
    } catch {
      // 流异常时 inject 可能抛 ERR_STREAM_PREMATURE_CLOSE / terminated，属于预期
    }
    expect(statusCode).toBeGreaterThanOrEqual(0)
    await new Promise((resolve) => setTimeout(resolve, 200))

    // 流异常回退：回放被清空，需要重新加载
    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(2)
  })
})
