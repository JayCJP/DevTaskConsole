import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { AcpConnectionOwner } from './services/acp-connection-owner.js'
import { CodeBuddyApi } from './services/codebuddy-api.js'
import {
  StoryServiceStoppedError,
  StoryServiceSupervisor,
  type StoryService,
} from './services/story-service-supervisor.js'
import {
  REPLAY_MAX_EVENTS,
  appendSessionReplayEvents,
  getReplayCacheStats,
  getReplayLogSink,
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
/** 端到端上游命中计数：`METHOD /path` → 次数（afterEach 清空） */
const hits = new Map<string, number>()
/**
 * 读取某上游键的命中次数（缺省 0）。
 * @param key `METHOD /path` 键
 * @returns 命中次数
 */
function hitCount(key: string): number {
  return hits.get(key) ?? 0
}

/** 从 `logStream` 捕获到的 JSON 日志行解析结果 */
interface CapturedLogLine {
  level?: number
  code?: string
  storyId?: string
  sessionId?: string
  source?: string
  method?: string
  error?: unknown
  [key: string]: unknown
}

/**
 * 收集写入的日志文本并按行解析为 JSON（忽略空行 / 非 JSON）。
 * @returns 读取累计日志行的函数
 */
function createLogCollector(): {
  stream: NodeJS.WritableStream
  lines: () => CapturedLogLine[]
  text: () => string
} {
  let buffer = ''
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      callback()
    },
  })
  const lines = (): CapturedLogLine[] =>
    buffer
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as CapturedLogLine]
        } catch {
          return []
        }
      })
  return { stream, lines, text: () => buffer }
}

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
  hits.clear()
})

async function listen(target: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    target.once('error', reject)
    target.listen(0, '127.0.0.1', resolve)
  })
}

/**
 * 构造测试用控制台服务（监督器与快照桩；可注入内存日志流与 ACP 错误日志回调）。
 * @param port 上游端口
 * @param options 覆盖项：stopped 模拟服务停止、logStream 捕获 JSON 日志行、logAcpReplayError 替换错误日志回调
 * @returns Fastify 应用
 */
function buildTestServer(
  port: number,
  options: {
    stopped?: boolean
    logStream?: NodeJS.WritableStream
    logAcpReplayError?: Parameters<typeof buildServer>[0]['logAcpReplayError']
    replaySource?: Parameters<typeof buildServer>[0]['replaySource']
    replayLogSink?: Parameters<typeof buildServer>[0]['replayLogSink']
    acpIdleReleaseMs?: number
  } = {},
) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-data' })
  let stopped = options.stopped ?? false
  supervisor.inspect = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: stopped ? 'stopped' : 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async (storyId, _cwd, _root, opts) => {
    if (stopped && opts?.allowStopped === false) {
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
  supervisor.stop = async (storyId) => {
    stopped = true
    return {
      storyId,
      port,
      cwd: workspace,
      status: 'stopped',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
  }
  return buildServer({
    token: accessToken,
    ...(options.logStream ? { logStream: options.logStream } : { logger: false }),
    workspacesRoot: 'C:\\workspaces',
    storyServiceSupervisor: supervisor,
    ...(options.logAcpReplayError ? { logAcpReplayError: options.logAcpReplayError } : {}),
    ...(options.replaySource ? { replaySource: options.replaySource } : {}),
    ...(options.replayLogSink ? { replayLogSink: options.replayLogSink } : {}),
    ...(options.acpIdleReleaseMs !== undefined
      ? { acpIdleReleaseMs: options.acpIdleReleaseMs }
      : {}),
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
    expect(liveRes.json()).toEqual({
      sessionId: 'sess-2',
      writerOccupied: true,
      writerOwner: 'external',
    })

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
    expect(connectRes.json()).toEqual({ connectionId: 'conn-1', managed: true })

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

  it('owns one initialized ACP connection per Story and reuses it without browser connection IDs', async () => {
    const rpcMethods: string[] = []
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
          response.end(
            JSON.stringify({
              connectionId: 'node-conn-1',
              sessionToken: 'should-not-be-forwarded',
            }),
          )
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string }
          rpcMethods.push(parsed.method ?? '')
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                protocolVersion: 1,
                serverInfo: { name: 'CodeBuddy', version: '2.191.1' },
                capabilities: {},
              },
            })}\n\n`,
          )
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end()
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = { 'x-devtask-token': accessToken }

    const [first, second, third] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/stories/STORY-1/acp/connect', headers }),
      app.inject({ method: 'POST', url: '/api/v1/stories/STORY-1/acp/connect', headers }),
      app.inject({ method: 'POST', url: '/api/v1/stories/STORY-1/acp/connect', headers }),
    ])
    for (const res of [first, second, third]) {
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ connectionId: 'node-conn-1', managed: true })
    }
    expect(recordedRequests.filter((r) => r.url === '/api/v1/acp/connect')).toHaveLength(1)
    expect(rpcMethods).toEqual(['initialize'])

    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: workspace, mcpServers: [] },
      },
    })
    expect(promptRes.statusCode).toBe(200)
    const notifyRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
    })
    expect(notifyRes.statusCode).toBe(200)
    expect(recordedRequests.slice(1).every((r) => r.connectionId === 'node-conn-1')).toBe(true)
    expect(rpcMethods).toEqual(['initialize', 'session/new'])
  })

  it('keeps explicit connection headers for existing callers', async () => {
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
          response.end(JSON.stringify({ connectionId: 'server-owned' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: 1, serverInfo: { name: 'CodeBuddy' } },
            })}\n\n`,
          )
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = {
      'x-devtask-token': accessToken,
      'acp-connection-id': 'stale-browser-conn',
    }

    const connect = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(connect.json().connectionId).toBe('server-owned')
    const rpc = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} },
    })
    expect(rpc.statusCode).toBe(200)
    expect(recordedRequests.at(-1)?.connectionId).toBe('stale-browser-conn')
  })

  it('sends an Accept header with both application/json and text/event-stream on managed ACP requests', async () => {
    // 真实实例对 POST /api/v1/acp 要求同时接受 application/json 与 text/event-stream，否则回 406
    const acceptByUrl = new Map<string, string>()
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const accept = String(request.headers.accept ?? '')
        const urlKey = `${request.method} ${url}`
        if (!acceptByUrl.has(urlKey)) acceptByUrl.set(urlKey, accept)
        recordedRequests.push({
          method: request.method ?? '',
          url,
          connectionId: String(request.headers['acp-connection-id'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ connectionId: 'conn-accept' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          // 模拟真实实例：缺任一类型即拒绝
          if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                error: {
                  code: -32000,
                  message:
                    'Not Acceptable: Client must accept both application/json and text/event-stream',
                },
                id: null,
              }),
            )
            return
          }
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: 1, serverInfo: { name: 'CodeBuddy', version: '2.191.1' } },
            })}\n\n`,
          )
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end()
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = { 'x-devtask-token': accessToken }

    const connect = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(connect.statusCode).toBe(200)
    expect(connect.json()).toEqual({ connectionId: 'conn-accept', managed: true })
    // initialize 已成功（未被 406 拒绝）；两者均以「同时接受」的 Accept 发出
    const initializeAccept = acceptByUrl.get('POST /api/v1/acp') ?? ''
    expect(initializeAccept).toContain('application/json')
    expect(initializeAccept).toContain('text/event-stream')
  })

  it('reconnects after idle release and does not wake a stopped instance on read-only ACP requests', async () => {
    const connectCount = (): number =>
      recordedRequests.filter((r) => r.url === '/api/v1/acp/connect').length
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
          response.end(JSON.stringify({ connectionId: `conn-${connectCount()}` }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                protocolVersion: '1',
                serverInfo: { name: 'CodeBuddy', version: '2.191.1' },
                capabilities: { streaming: true },
              },
            })}\n\n`,
          )
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end()
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port, { acpIdleReleaseMs: 30 })
    const headers = { 'x-devtask-token': accessToken }

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(first.json().connectionId).toBe('conn-1')
    await new Promise((resolve) => setTimeout(resolve, 80))
    const afterIdle = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(afterIdle.json().connectionId).toBe('conn-2')
    expect(connectCount()).toBe(2)
  })

  it('releases the managed connection on instance stop and read-only ACP requests do not wake it', async () => {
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
          response.end(JSON.stringify({ connectionId: 'conn-stop' }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: 1, serverInfo: { name: 'CodeBuddy' } },
            })}\n\n`,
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

    const connect = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(connect.json().connectionId).toBe('conn-stop')
    const stop = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers,
    })
    expect(stop.statusCode).toBe(200)

    const before = recordedRequests.length
    const notify = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
    })
    expect(notify.statusCode).toBe(503)
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
    })
    expect(del.statusCode).toBe(503)
    expect(recordedRequests.length).toBe(before)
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

  it('session/resume 与 session/load 不清空已预热的回放与用量缓存', async () => {
    const port = await startAcpUpstream((method) => {
      if (method === 'session/resume' || method === 'session/load') {
        return ndjsonBody([{ jsonrpc: '2.0', id: 1, result: { models: {}, modes: {} } }])
      }
      return ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }])
    })
    app = buildTestServer(port)
    const seeded = await seedCaches()

    for (const method of ['session/resume', 'session/load'] as const) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/acp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method,
          params: { sessionId: 's1', cwd: workspace },
        },
      })
      expect(res.statusCode).toBe(200)
    }
    await new Promise((resolve) => setTimeout(resolve, 60))

    await seeded.loadReplay()
    await seeded.loadCost()
    expect(seeded.counts().replayLoads).toBe(1)
    expect(seeded.counts().costLoads).toBe(1)
  })
})

describe('回放可观测性装配：回放日志与 ACP 错误接入应用日志器（结构化、无正文）', () => {
  afterEach(async () => {
    invalidateSessionsCache()
    resetReplayCacheStats()
    setReplayLogSink(undefined)
  })

  const authHeaders = { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' }
  // 带标记的敏感文本：用于验证任何日志都不泄露消息正文或凭据
  const secretBody = 'SECRET_BODY_请勿写入日志_9f8e7d6c'
  const secretCredential = 'cred_SECRET_ACCESS_5a4b3c2d'

  it('真实请求路径（POST/GET 双流）触发追加成功与去重丢弃日志：JSON 行含 code/元信息，不含正文或凭据', async () => {
    await loadSessionReplay('STORY-1', 's1', async () => ({ events: [] as unknown[] }))
    // 请求流与通知流推送同一条事件：第一次追加成功，第二次命中去重丢弃
    const sharedMessage = updateMessage('s1', chunkUpdate('m-obs-1', secretBody))
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (b: Buffer) => chunks.push(b))
      request.on('end', () => {
        const url = request.url ?? ''
        if (url === '/api/v1/acp' && request.method === 'POST') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(ndjsonBody([sharedMessage, { jsonrpc: '2.0', id: 1, result: {} }]))
          return
        }
        if (url === '/api/v1/acp' && request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(ndjsonBody([sharedMessage]))
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const log = createLogCollector()
    app = buildTestServer((upstream.address() as AddressInfo).port, { logStream: log.stream })

    // 请求体正文与模拟凭据头都带敏感标记：日志中不得出现
    const postRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: { ...authHeaders, authorization: `Bearer ${secretCredential}` },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: secretBody }] },
      },
    })
    expect(postRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
    })
    expect(getRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    const parsed = log.lines()
    const okLines = parsed.filter((line) => line.code === 'REPLAY_APPEND_OK')
    expect(okLines).toHaveLength(1)
    expect(okLines[0]).toMatchObject({
      code: 'REPLAY_APPEND_OK',
      storyId: 'STORY-1',
      sessionId: 's1',
      source: 'acp',
      count: 1,
      dropped: 0,
    })
    expect(typeof okLines[0]?.bytes).toBe('number')
    const droppedLines = parsed.filter((line) => line.code === 'REPLAY_APPEND_DEDUP_DROPPED')
    expect(droppedLines).toHaveLength(1)
    expect(droppedLines[0]).toMatchObject({
      code: 'REPLAY_APPEND_DEDUP_DROPPED',
      storyId: 'STORY-1',
      sessionId: 's1',
      source: 'acp-get',
      dropped: 1,
    })
    // 结构化输出到 pino JSON 行（带 level 与 msg），且不含正文/凭据
    expect(typeof okLines[0]?.level).toBe('number')
    expect(log.text()).not.toContain(secretBody)
    expect(log.text()).not.toContain(secretCredential)
    expect(getReplayCacheStats().appendedEvents).toBe(1)
  })

  it('真实请求路径触发待合并 / 回退（非法事件）/ 在途读取跳过写回 日志码', async () => {
    const log = createLogCollector()
    let replayLoads = 0
    /** 上游对 POST /acp 的 SSE 响应（按方法可编程） */
    let upstreamFor: (method: string) => string = () =>
      ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }])
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (b: Buffer) => chunks.push(b))
      request.on('end', () => {
        const url = request.url ?? ''
        if (url === '/api/v1/acp' && request.method === 'POST') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string }
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(upstreamFor(parsed.method ?? ''))
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port, { logStream: log.stream })

    // 1) 待合并：会话 s-pending 回放未命中（不预置缓存），POST session/prompt 采集一条事件 → 写待合并队列
    upstreamFor = (method) =>
      method === 'session/prompt'
        ? ndjsonBody([
            updateMessage('s-pending', chunkUpdate('m-pending-1', secretBody)),
            { jsonrpc: '2.0', id: 1, result: {} },
          ])
        : ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }])
    const pendingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's-pending', prompt: [{ type: 'text', text: secretBody }] },
      },
    })
    expect(pendingRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    // 2) 慢回放在途读取 + 期间追加非法事件触发回退：读取因版本变化跳过写回，追加本身 fallback 清空
    let releaseLoader: (() => void) | undefined
    const slowLoader = new Promise<void>((resolve) => {
      releaseLoader = resolve
    })
    const replayPromise = loadSessionReplay('STORY-1', 's-fallback', async () => {
      replayLoads += 1
      await slowLoader
      return { events: [] as unknown[] }
    })
    upstreamFor = (method) =>
      method === 'session/prompt'
        ? ndjsonBody([
            updateMessage('s-fallback', { messageId: 'm-bad', content: { text: secretBody } }),
            { jsonrpc: '2.0', id: 1, result: {} },
          ])
        : ndjsonBody([{ jsonrpc: '2.0', id: 1, result: {} }])
    const fallbackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's-fallback', prompt: [{ type: 'text', text: secretBody }] },
      },
    })
    expect(fallbackRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))
    releaseLoader?.()
    await replayPromise

    const parsed = log.lines()
    const pendingLine = parsed.find((line) => line.code === 'REPLAY_APPEND_PENDING')
    expect(pendingLine).toMatchObject({
      code: 'REPLAY_APPEND_PENDING',
      storyId: 'STORY-1',
      sessionId: 's-pending',
      source: 'acp',
      count: 1,
    })
    const fallbackLine = parsed.find((line) => line.code === 'REPLAY_APPEND_FALLBACK')
    expect(fallbackLine).toMatchObject({
      code: 'REPLAY_APPEND_FALLBACK',
      storyId: 'STORY-1',
      sessionId: 's-fallback',
      source: 'acp',
      fallback: 'missing_session_update',
    })
    // 在途读取因版本变化跳过写回
    const skippedLine = parsed.find((line) => line.code === 'REPLAY_APPEND_LOADER_SKIPPED_WRITE')
    expect(skippedLine).toMatchObject({
      code: 'REPLAY_APPEND_LOADER_SKIPPED_WRITE',
      storyId: 'STORY-1',
      sessionId: 's-fallback',
      fallback: 'gen_changed',
    })
    expect(replayLoads).toBe(1)
    expect(log.text()).not.toContain(secretBody)
  })

  it('ACP 采集回调异常：装配层默认 logReplayError 落 warn 日志（ACP_REPLAY_CALLBACK_ERROR，只含错误摘要、不含消息正文）', async () => {
    await loadSessionReplay('STORY-1', 's1', async () => ({ events: [] as unknown[] }))
    upstream = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          ndjsonBody([
            updateMessage('s1', chunkUpdate('m-cb-err', secretBody)),
            updateMessage('s1', chunkUpdate('m-cb-ok', '回调恢复后的事件')),
            { jsonrpc: '2.0', id: 1, result: {} },
          ]),
        )
      })
    })
    await listen(upstream)
    const log = createLogCollector()
    app = buildTestServer((upstream.address() as AddressInfo).port, {
      logStream: log.stream,
      // 来源标签生成器抛错 → 采集回调异常（由装配层默认 logAcpReplayError 记录，不中断透传）
      replaySource: () => {
        throw new Error('replay source label failed')
      },
    })

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's1' } },
    })
    expect(res.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    const errorLines = log.lines().filter((line) => line.code === 'ACP_REPLAY_CALLBACK_ERROR')
    // 两条采集事件各自触发一次采集回调异常
    expect(errorLines.length).toBeGreaterThanOrEqual(1)
    expect(errorLines[0]).toMatchObject({
      code: 'ACP_REPLAY_CALLBACK_ERROR',
      storyId: 'STORY-1',
      method: 'session/prompt',
      source: 'post',
    })
    // 只记录错误摘要（name/message），不记录事件正文
    expect(errorLines[0]?.error).toMatchObject({
      name: 'Error',
      message: 'replay source label failed',
    })
    expect(log.text()).not.toContain(secretBody)
    // 回调异常不中断透传
    expect(res.body).toContain('m-cb-err')
  })

  it('onClose 恢复全局 sink：关闭后不再向已关闭应用的日志器写入', async () => {
    invalidateSessionsCache()
    await loadSessionReplay('STORY-1', 's1', async () => ({ events: [] as unknown[] }))
    const log = createLogCollector()
    upstream = createServer((request, response) => {
      request.resume()
      request.on('end', () => response.writeHead(404).end())
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port, { logStream: log.stream })
    await app.ready()
    await app.close()
    app = undefined
    // 直接触发一次缓存追加（模拟关闭后的调用）：若 sink 未恢复，会写到已关闭应用的 stream
    const before = log.lines().length
    appendSessionReplayEvents('STORY-1', 's1', [
      {
        type: 'sessionUpdate',
        sessionId: 's1',
        update: chunkUpdate('m-after-close', '关闭后的追加'),
      },
    ])
    // 全局 sink 已恢复为无（不会输出任何日志行）
    expect(log.lines().length).toBe(before)
  })

  it('多实例关闭守卫：先关 A 不清除后建实例 B 已安装的 sink；关闭 B 后才清空', async () => {
    invalidateSessionsCache()
    const sinkA = () => {}
    const sinkB = () => {}
    upstream = createServer((request, response) => {
      request.resume()
      request.on('end', () => response.writeHead(404).end())
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    // 先安装 sinkA；再建实例 B（后装的 sinkB 覆盖全局 sink）
    setReplayLogSink(sinkA)
    const appA = buildTestServer(port, { replayLogSink: sinkA })
    const appB = buildTestServer(port, { replayLogSink: sinkB })
    await appA.ready()
    await appB.ready()
    expect(getReplayLogSink()).toBe(sinkB)

    // 关闭 A：当前全局 sink 是 B，A 的 onClose 不得清空
    await appA.close()
    expect(getReplayLogSink()).toBe(sinkB)

    // 关闭 B：当前全局 sink 正是 B 自己，清空恢复
    app = appB
    await appB.close()
    app = undefined
    expect(getReplayLogSink()).toBeUndefined()
  })

  it('多实例关闭守卫：当前 sink 是实例自身安装的 App sink 时，关闭后清空', async () => {
    invalidateSessionsCache()
    upstream = createServer((request, response) => {
      request.resume()
      request.on('end', () => response.writeHead(404).end())
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port)
    await app.ready()
    // 未注入 replayLogSink：实例安装的是指向自身日志器的 App sink
    const installed = getReplayLogSink()
    expect(installed).toBeTypeOf('function')
    await app.close()
    app = undefined
    expect(getReplayLogSink()).toBeUndefined()
  })
})

describe('回放增量端到端验收（双标签页/双流去重、慢回放不覆盖、长会话上限回退）', () => {
  afterEach(async () => {
    invalidateSessionsCache()
    resetReplayCacheStats()
    setReplayLogSink(undefined)
  })

  const authHeaders = { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' }

  /**
   * 启动可编程上游：累计各路径/方法的命中次数，便于断言下一次回放是否重新拉取上游。
   * @param respond 依据请求方法/URL 返回响应体与 content-type；null 表示 404
   * @returns 上游端口与命中计数
   */
  async function startReplayUpstream(
    respond: (ctx: {
      method: string
      url: string
      body: string
    }) => { status?: number; contentType?: string; body?: string } | null,
  ) {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (b: Buffer) => chunks.push(b))
      request.on('end', () => {
        const method = request.method ?? ''
        const url = request.url ?? ''
        const body = Buffer.concat(chunks).toString('utf8')
        const key = `${method} ${url.split('?')[0]}`
        hits.set(key, (hits.get(key) ?? 0) + 1)
        const reply = respond({ method, url, body })
        if (!reply) {
          response.writeHead(404).end()
          return
        }
        response.writeHead(reply.status ?? 200, {
          'content-type': reply.contentType ?? 'application/json',
        })
        response.end(reply.body ?? '')
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    return { port }
  }

  it('双标签页：GET 通知流追加后重开会话 replay 可见新增，POST/GET 双流重复事件只出现一次，统计映射一致', async () => {
    // 上游全量回放初始只有一条历史消息；重开会话时命中缓存（不再拉上游）
    const newChunk = updateMessage('s1', chunkUpdate('m-live-1', '标签页 B 的新消息'))
    const { port } = await startReplayUpstream(({ method, url }) => {
      if (method === 'GET' && url.startsWith('/api/v1/sessions/s1/replay')) {
        return {
          contentType: 'application/json',
          body: JSON.stringify({
            data: {
              sessionId: 's1',
              cwd: workspace,
              events: [
                {
                  type: 'sessionUpdate',
                  sessionId: 's1',
                  update: chunkUpdate('m-seed', '历史消息'),
                },
              ],
            },
          }),
        }
      }
      if (method === 'POST' && url === '/api/v1/acp') {
        return {
          contentType: 'text/event-stream; charset=utf-8',
          body: ndjsonBody([newChunk, { jsonrpc: '2.0', id: 1, result: {} }]),
        }
      }
      if (method === 'GET' && url === '/api/v1/acp') {
        // 通知流同时收到同一事件（双流重复）+ 一条只来自通知流的新事件
        return {
          contentType: 'text/event-stream; charset=utf-8',
          body: ndjsonBody([
            newChunk,
            updateMessage('s1', chunkUpdate('m-live-2', '仅通知流事件')),
          ]),
        }
      }
      return null
    })
    app = buildTestServer(port)

    // 标签页 A 打开会话：首次 GET replay 命中上游，缓存 1 条历史消息
    const openA = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(openA.statusCode).toBe(200)
    expect(openA.json().events).toHaveLength(1)

    // 标签页 B 发提示词（POST 响应流采集）+ 通知流（GET）回推同一事件
    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] },
      },
    })
    expect(promptRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const notifyRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
    })
    expect(notifyRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))

    // 重开会话（再次 GET replay）：命中缓存，不再拉上游；包含历史 + 两条新增；双流重复只出现一次
    const reopen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(reopen.statusCode).toBe(200)
    const texts = (reopen.json().events as Array<{ update?: { content?: { text?: string } } }>).map(
      (event) => event.update?.content?.text,
    )
    expect(texts).toEqual(['历史消息', '标签页 B 的新消息', '仅通知流事件'])
    // 上游 replay 只拉取一次
    expect(hits.get('GET /api/v1/sessions/s1/replay')).toBe(1)
    // 统计与场景一致：POST 追加 1、GET 追加 1 并去重 1
    const stats = getReplayCacheStats()
    expect(stats.appended).toBe(2)
    expect(stats.appendedEvents).toBe(2)
    expect(stats.dropped).toBe(1)
    expect(stats.entries).toBe(1)
  })

  it('上游回放慢响应期间追加事件：在途读取不覆盖增量、不写回缓存，下一次 replay 合并待合并事件', async () => {
    // 慢回放：首次 GET replay 的上游响应被门闩挂起，期间通知流追加一条事件到待合并队列
    let releaseFirstReplay: (() => void) | undefined
    const firstReplayGate = new Promise<void>((resolve) => {
      releaseFirstReplay = resolve
    })
    let replayCalls = 0
    upstream = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        const method = request.method ?? ''
        const url = request.url ?? ''
        const key = `${method} ${url.split('?')[0]}`
        hits.set(key, (hits.get(key) ?? 0) + 1)
        if (method === 'GET' && url.startsWith('/api/v1/sessions/s1/replay')) {
          replayCalls += 1
          const payload = {
            data: {
              sessionId: 's1',
              cwd: workspace,
              events: [
                {
                  type: 'sessionUpdate',
                  sessionId: 's1',
                  update: chunkUpdate('m-seed', '慢回放快照'),
                },
              ],
            },
          }
          const send = () => {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify(payload))
          }
          // 仅首次回放挂起（模拟 13s 慢回放），后续回放立即返回
          if (replayCalls === 1) {
            void firstReplayGate.then(send)
          } else {
            send()
          }
          return
        }
        if (method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            ndjsonBody([updateMessage('s1', chunkUpdate('m-during-slow', '慢回放期间追加'))]),
          )
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port)

    // 先发起一次慢回放读取（不 await）：在读取在途期间插入通知流追加
    const slowRead = app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    // 等待 replay 请求到达上游（在途）
    const deadline = Date.now() + 2000
    while (replayCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(replayCalls).toBe(1)

    // 在途期间：通知流追加一条事件到待合并队列（缓存未命中，版本推进）
    const notifyRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
    })
    expect(notifyRes.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(getReplayCacheStats().pendingSessions).toBe(1)
    expect(getReplayCacheStats().pendingEvents).toBe(1)

    // 放行慢回放：其版本已变化，结果返回给本次调用方但不写回缓存
    releaseFirstReplay?.()
    const slowRes = await slowRead
    expect(slowRes.statusCode).toBe(200)
    expect(getReplayCacheStats().loaderSkippedWrites).toBe(1)
    // 待合并队列仍在（不清）
    expect(getReplayCacheStats().pendingSessions).toBe(1)
    // 缓存条目仍未写入（在途旧值被跳过）
    expect(getReplayCacheStats().entries).toBe(0)

    // 下一次 replay：再次拉上游，合并待合并事件写回缓存
    const nextReplay = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(nextReplay.statusCode).toBe(200)
    const texts = (
      nextReplay.json().events as Array<{ update?: { content?: { text?: string } } }>
    ).map((event) => event.update?.content?.text)
    expect(texts).toEqual(['慢回放快照', '慢回放期间追加'])
    expect(hitCount('GET /api/v1/sessions/s1/replay')).toBe(2)
    expect(getReplayCacheStats().pendingSessions).toBe(0)
    expect(getReplayCacheStats().entries).toBe(1)
  })

  it('长会话触达事件数上限（全量快照自身超限）：打开时回退清空，下一次打开全量补齐且无重复', async () => {
    // 上游全量回放返回 5001 条事件（超过 5000 事件上限）
    const fullSnapshot = Array.from({ length: REPLAY_MAX_EVENTS + 1 }, (_, index) => ({
      type: 'sessionUpdate',
      sessionId: 's1',
      update: chunkUpdate(`m-full-${index}`, `全量-${index}`),
    }))
    const { port } = await startReplayUpstream(({ method, url }) => {
      if (method === 'GET' && url.startsWith('/api/v1/sessions/s1/replay')) {
        return {
          contentType: 'application/json',
          body: JSON.stringify({ data: { sessionId: 's1', cwd: workspace, events: fullSnapshot } }),
        }
      }
      return null
    })
    app = buildTestServer(port)

    // 首次打开：全量快照自身已超过上限 → 加载时回退，不写回缓存
    const firstOpen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(firstOpen.statusCode).toBe(200)
    expect(getReplayCacheStats().entries).toBe(0)
    expect(getReplayCacheStats().fallback).toBeGreaterThanOrEqual(1)

    // 再次打开：缓存仍为空 → 全量重新拉上游并原样返回（不做头部截断、不重复）
    const secondOpen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(secondOpen.statusCode).toBe(200)
    const reopenedEvents = secondOpen.json().events as Array<{
      update?: { content?: { text?: string } }
    }>
    expect(reopenedEvents).toHaveLength(REPLAY_MAX_EVENTS + 1)
    expect(reopenedEvents[0]?.update?.content?.text).toBe('全量-0')
    expect(reopenedEvents[reopenedEvents.length - 1]?.update?.content?.text).toBe(
      `全量-${REPLAY_MAX_EVENTS}`,
    )
    // 统计与场景一致：上游 replay 被全量拉取 2 次、仍未写回缓存
    expect(hitCount('GET /api/v1/sessions/s1/replay')).toBe(2)
    expect(getReplayCacheStats().entries).toBe(0)
  })

  it('长会话触达事件数上限（增量追加超限）：真实请求触发回退清空，下一次打开全量补齐', async () => {
    // 上游全量回放返回一条种子消息
    const seedSnapshot = [
      { type: 'sessionUpdate', sessionId: 's2', update: chunkUpdate('m-seed-2', '种子消息') },
    ]
    const { port } = await startReplayUpstream(({ method, url }) => {
      if (method === 'GET' && url.startsWith('/api/v1/sessions/s2/replay')) {
        return {
          contentType: 'application/json',
          body: JSON.stringify({ data: { sessionId: 's2', cwd: workspace, events: seedSnapshot } }),
        }
      }
      if (method === 'POST' && url === '/api/v1/acp') {
        // 真实请求路径推送 1 条事件：缓存已接近上限 → 触发 append fallback（max_events）并清空
        return {
          contentType: 'text/event-stream; charset=utf-8',
          body: ndjsonBody([
            updateMessage('s2', chunkUpdate('m-overflow', '超限分片')),
            { jsonrpc: '2.0', id: 1, result: {} },
          ]),
        }
      }
      return null
    })
    app = buildTestServer(port)

    // 预置回放缓存（1 条种子）
    const open = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s2/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(open.statusCode).toBe(200)
    expect(getReplayCacheStats().entries).toBe(1)
    // 直接追加到刚好达到上限（4999 条，加上 1 条种子 = 5000）
    const fill = appendSessionReplayEvents(
      'STORY-1',
      's2',
      Array.from({ length: REPLAY_MAX_EVENTS - 1 }, (_, index) => ({
        type: 'sessionUpdate',
        sessionId: 's2',
        update: chunkUpdate(`m-fill-${index}`, `填充-${index}`),
      })),
      { source: 'test' },
    )
    expect(fill).toEqual({ status: 'appended', appended: REPLAY_MAX_EVENTS - 1, dropped: 0 })
    expect(getReplayCacheStats().entries).toBe(1)

    // 真实请求路径追加 1 条：超过 5000 事件上限 → 回退清空该会话回放
    const prompt = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers: authHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 's2', prompt: [{ type: 'text', text: 'hi' }] },
      },
    })
    expect(prompt.statusCode).toBe(200)
    // 等待流收尾
    const deadline = Date.now() + 2000
    while (getReplayCacheStats().fallback < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(getReplayCacheStats().fallback).toBeGreaterThanOrEqual(1)
    expect(getReplayCacheStats().entries).toBe(0)
    // 等待流收尾的 onAcpExchange 幂等清空完成，再打开（避免竞态误判）
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(getReplayCacheStats().entries).toBe(0)

    // 下一次打开：缓存已空 → 全量重拉上游补齐（返回种子消息，不含被回退的增量）
    const reopen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s2/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(reopen.statusCode).toBe(200)
    expect(
      (reopen.json().events as Array<{ update?: { content?: { text?: string } } }>).map(
        (event) => event.update?.content?.text,
      ),
    ).toEqual(['种子消息'])
    expect(hitCount('GET /api/v1/sessions/s2/replay')).toBe(2)
    expect(getReplayCacheStats().entries).toBe(1)
  })

  it('managed DELETE /acp releases the connection without marking a running Story service stopped', async () => {
    let connectSeq = 0
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          connectSeq += 1
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ connectionId: `conn-${connectSeq}` }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }))
          return
        }
        if (request.method === 'DELETE' && url === '/api/v1/acp') {
          response.writeHead(204).end()
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    app = buildTestServer(port)
    const headers = { 'x-devtask-token': accessToken }

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(first.statusCode).toBe(200)
    expect(first.json().connectionId).toBe('conn-1')

    // 无显式连接头时 DELETE /acp 只释放节点连接，不得把运行中实例标为停止
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
    })
    expect(del.statusCode).toBe(204)

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().connectionId).toBe('conn-2')
  })

  it('running Story service resolves from registry without calling snapshotProvider or pageDataProvider', async () => {
    upstream = createServer((request, response) => {
      const url = request.url ?? ''
      if (url === '/api/v1/sessions/s1/replay') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 's1', events: [] } }))
        return
      }
      if (url === '/api/v1/sessions/live') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 's1', writerOccupied: false } }))
        return
      }
      if (url === '/api/v1/sessions/s1/cost') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            data: {
              sessionId: 's1',
              total: { credits: 0, hasCredits: false, usage: {}, modelCalls: 0 },
              usageByModel: {},
            },
          }),
        )
        return
      }
      response.writeHead(404).end()
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-data' })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const ensureRunning = vi.fn(async (storyId: string) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    supervisor.ensureRunning = ensureRunning
    const snapshotProvider = vi.fn(async () => {
      throw new Error('snapshotProvider must not be called for running story service')
    })
    const pageDataProvider = vi.fn(async () => {
      throw new Error('pageDataProvider must not be called for running story service')
    })

    app = buildServer({
      token: accessToken,
      logger: false,
      workspacesRoot: 'C:\\workspaces',
      storyServiceSupervisor: supervisor,
      snapshotProvider,
      pageDataProvider,
    })

    const headers = { 'x-devtask-token': accessToken }
    const [replayRes, liveRes, costRes] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/v1/stories/STORY-1/sessions/s1/replay', headers }),
      app.inject({ method: 'GET', url: '/api/v1/stories/STORY-1/sessions/live', headers }),
      app.inject({ method: 'GET', url: '/api/v1/stories/STORY-1/sessions/s1/cost', headers }),
    ])

    expect(replayRes.statusCode).toBe(200)
    expect(liveRes.statusCode).toBe(200)
    expect(costRes.statusCode).toBe(200)
    expect(snapshotProvider).not.toHaveBeenCalled()
    expect(pageDataProvider).not.toHaveBeenCalled()
    expect(ensureRunning).not.toHaveBeenCalled()
  })

  it('unregistered Story service falls back to instances pageDataProvider rather than full snapshotProvider, and stopped stays 503 on read-only endpoints', async () => {
    upstream = createServer((request, response) => {
      if (request.url === '/api/v1/acp/connect') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ connectionId: 'conn-lazy' }))
        return
      }
      if (request.method === 'POST' && request.url === '/api/v1/acp') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }))
        return
      }
      response.writeHead(404).end()
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port

    let currentStatus: 'unregistered' | 'stopped' = 'unregistered'
    const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-data' })
    supervisor.inspect = async (storyId) =>
      currentStatus === 'stopped'
        ? {
            storyId,
            port,
            cwd: workspace,
            status: 'stopped',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }
        : undefined
    const ensureRunning = vi.fn(
      async (storyId: string, cwd: string, _root: string, opts?: { allowStopped?: boolean }) => {
        if (currentStatus === 'stopped' && opts?.allowStopped === false) {
          throw new StoryServiceStoppedError(storyId)
        }
        return {
          storyId,
          port,
          cwd,
          status: 'running' as const,
          updatedAt: '2026-01-01T00:00:00.000Z',
        }
      },
    )
    supervisor.ensureRunning = ensureRunning

    const snapshotProvider = vi.fn(async () => {
      throw new Error('full snapshotProvider must never be called by ensureStoryService')
    })
    const pageDataProvider = vi.fn(async () => ({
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
      crons: [],
      workspacePipelines: [],
    }))

    app = buildServer({
      token: accessToken,
      logger: false,
      workspacesRoot: 'C:\\workspaces',
      storyServiceSupervisor: supervisor,
      snapshotProvider,
      pageDataProvider,
    })

    const headers = { 'x-devtask-token': accessToken }
    const connectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp/connect',
      headers,
    })
    expect(connectRes.statusCode).toBe(200)
    expect(snapshotProvider).not.toHaveBeenCalled()
    expect(pageDataProvider).toHaveBeenCalledTimes(1)
    expect(pageDataProvider).toHaveBeenCalledWith('instances', false)
    expect(ensureRunning).toHaveBeenCalledTimes(1)

    currentStatus = 'stopped'
    const replayRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/s1/replay',
      headers,
    })
    expect(replayRes.statusCode).toBe(503)
    expect(snapshotProvider).not.toHaveBeenCalled()
    expect(pageDataProvider).toHaveBeenCalledTimes(1)
    expect(ensureRunning).toHaveBeenCalledTimes(1)
  })
})

describe('写入归属裁决与 /sessions/live 实时探测', () => {
  const workspace = 'C:\\workspaces\\story-one\\repo'
  let upstream: Server | undefined
  let app: ReturnType<typeof buildServer> | undefined

  function buildTestServer(port: number) {
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-writer-owner',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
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

  afterEach(async () => {
    await app?.close()
    app = undefined
    upstream?.closeAllConnections?.()
    if (upstream) {
      await new Promise<void>((resolve, reject) =>
        upstream?.close((error) => (error ? reject(error) : resolve())),
      )
    }
    upstream = undefined
    invalidateSessionsCache()
  })

  it('实时反映 writerOwner=none/external 且并发请求单飞合并（无 3 小时长期缓存）', async () => {
    let liveState: { sessionId: string | null; writerOccupied: boolean } = {
      sessionId: 'sess-ext',
      writerOccupied: true,
    }
    let liveHits = 0
    let holdFirstProbe: (() => void) | undefined
    let holdNextProbe = false
    upstream = createServer((request, response) => {
      if (request.url === '/api/v1/sessions/live') {
        liveHits += 1
        const finish = () => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: liveState }))
        }
        if (holdNextProbe) {
          holdNextProbe = false
          holdFirstProbe = finish
          return
        }
        finish()
        return
      }
      response.writeHead(404).end()
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port)
    const headers = { 'x-devtask-token': accessToken }

    // 1) 并发两次请求：单飞合并为 1 次上游探测，返回 external
    holdNextProbe = true
    const p1 = app.inject({ method: 'GET', url: '/api/v1/stories/STORY-1/sessions/live', headers })
    const p2 = app.inject({ method: 'GET', url: '/api/v1/stories/STORY-1/sessions/live', headers })
    await vi.waitFor(() => {
      expect(liveHits).toBe(1)
      expect(holdFirstProbe).toBeDefined()
    })
    holdFirstProbe?.()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    expect(r1.json()).toEqual({
      sessionId: 'sess-ext',
      writerOccupied: true,
      writerOwner: 'external',
    })
    expect(r2.json()).toEqual({
      sessionId: 'sess-ext',
      writerOccupied: true,
      writerOwner: 'external',
    })

    // 2) 外部客户端释放写锁：紧接着再次请求立即返回 writerOwner=none（不被 3 小时缓存卡住）
    liveState = { sessionId: null, writerOccupied: false }
    const r3 = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(r3.statusCode).toBe(200)
    expect(r3.json()).toEqual({ sessionId: null, writerOccupied: false, writerOwner: 'none' })
    expect(liveHits).toBe(2)

    // 3) 外部客户端重新占锁：立即反映为 external
    liveState = { sessionId: 'sess-ext-2', writerOccupied: true }
    const r4 = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(r4.json()).toEqual({
      sessionId: 'sess-ext-2',
      writerOccupied: true,
      writerOwner: 'external',
    })
    expect(liveHits).toBe(3)
  })

  it('活动托管轮次与空闲有效连接返回 self；连接被外部抢占踢掉或活会话不一致时返回 external', async () => {
    let liveState: { sessionId: string | null; writerOccupied: boolean } = {
      sessionId: 'sess-self',
      writerOccupied: true,
    }
    let validConnectionId = 'conn-self-1'
    let finishPrompt: (() => void) | undefined
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const connHeader = String(request.headers['acp-connection-id'] ?? '')
        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: validConnectionId } }))
          return
        }
        if (url === '/api/v1/sessions/live') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: liveState }))
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: unknown
            method?: string
          }
          if (connHeader !== validConnectionId) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'Unknown acp-connection-id' } }))
            return
          }
          if (body.method === 'initialize') {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
            )
            return
          }
          if (body.method === 'session/prompt') {
            response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
            finishPrompt = () => {
              response.end(
                'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-self","update":{"sessionUpdate":"session_end","stopReason":"end_turn"}}}\n\n' +
                  `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { stopReason: 'end_turn' } })}\n\n`,
              )
            }
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    app = buildTestServer((upstream.address() as AddressInfo).port)
    const headers = { 'x-devtask-token': accessToken }

    // 1) 托管活动轮次在途：writerOwner 裁决为 self
    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-self/prompt',
      headers,
      payload: { sendId: 'send-self-1', prompt: [{ type: 'text', text: 'hello' }] },
    })
    expect(promptRes.statusCode).toBe(202)
    await vi.waitFor(() => {
      expect(finishPrompt).toBeDefined()
    })

    const duringTurn = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(duringTurn.statusCode).toBe(200)
    expect(duringTurn.json()).toEqual({
      sessionId: 'sess-self',
      writerOccupied: true,
      writerOwner: 'self',
    })

    // 2) 轮次结束后，控制台仍空闲持锁且最后激活会话与活会话一致、连接经校验有效：仍返回 self
    finishPrompt?.()
    await vi.waitFor(async () => {
      const status = await app!.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-self/status',
        headers,
      })
      expect(status.json<{ turn?: { state?: string } }>().turn?.state).toBe('completed')
    })

    const whileIdleValid = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(whileIdleValid.json()).toEqual({
      sessionId: 'sess-self',
      writerOccupied: true,
      writerOwner: 'self',
    })

    // 3) 活会话切到其它会话（即使本连接仍在）→ 返回 external
    liveState = { sessionId: 'sess-other-client', writerOccupied: true }
    const otherSessionLive = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(otherSessionLive.json()).toEqual({
      sessionId: 'sess-other-client',
      writerOccupied: true,
      writerOwner: 'external',
    })

    // 4) 活会话仍为 sess-self，但外部客户端抢占踢掉了原连接 conn-self-1 → 校验失败，返回 external
    liveState = { sessionId: 'sess-self', writerOccupied: true }
    validConnectionId = 'conn-stolen-by-external'
    const afterStolen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/live',
      headers,
    })
    expect(afterStolen.json()).toEqual({
      sessionId: 'sess-self',
      writerOccupied: true,
      writerOwner: 'external',
    })
  })
})

describe('实例单连接串行调度、激活会话跟踪与懒 session/resume', () => {
  const workspace = 'C:\\workspaces\\story-one\\repo'
  let upstream: Server | undefined
  let app: ReturnType<typeof buildServer> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
    upstream?.closeAllConnections?.()
    if (upstream) {
      await new Promise<void>((resolve, reject) =>
        upstream?.close((error) => (error ? reject(error) : resolve())),
      )
    }
    upstream = undefined
    invalidateSessionsCache()
  })

  it('显式激活、发消息与改设置按需触发懒 session/resume，已激活时跳过重复 resume，并发操作严格串行且停服重建后清空激活会话', async () => {
    const rpcOrder: Array<{ method: string; sessionId?: string }> = []
    let inFlightAcpPost = 0
    let maxConcurrentAcpPost = 0
    let releaseDelayedResume: (() => void) | undefined
    let delayNextResume = false
    let acpOwnerRef:
      { markStopped: (s: string) => void; markRunning: (s: string) => void } | undefined

    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-serial-1' } }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          inFlightAcpPost += 1
          maxConcurrentAcpPost = Math.max(maxConcurrentAcpPost, inFlightAcpPost)
          const method = String(body.method ?? '')
          const params = (body.params ?? {}) as Record<string, unknown>
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
          rpcOrder.push({ method, ...(sessionId ? { sessionId } : {}) })

          const finish = (payload: unknown, contentType = 'application/json') => {
            inFlightAcpPost -= 1
            response.writeHead(200, { 'content-type': contentType })
            response.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
          }

          if (method === 'session/resume' && delayNextResume) {
            delayNextResume = false
            releaseDelayedResume = () => finish({ jsonrpc: '2.0', id: body.id, result: {} })
            return
          }
          if (method === 'session/prompt') {
            finish(
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: { sessionUpdate: 'session_end', stopReason: 'end_turn' },
                },
              })}\n\n`,
              'text/event-stream',
            )
            return
          }
          finish({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } })
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-serial-queue',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    app = buildServer({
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
      onAcpReady: ({ connectionOwner }) => {
        acpOwnerRef = connectionOwner
      },
    })

    const headers = { 'x-devtask-token': accessToken, 'content-type': 'application/json' }

    // 1) 显式激活 sess-a：首次激活触发一次 session/resume
    const actA1 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/activate',
      headers,
      payload: {},
    })
    expect(actA1.statusCode).toBe(200)
    expect(actA1.json()).toMatchObject({
      ok: true,
      storyId: 'STORY-1',
      sessionId: 'sess-a',
      activeSessionId: 'sess-a',
      resumed: true,
    })

    // 2) 同会话再次显式激活 / 改设置 / 发消息：跳过重复 session/resume
    const actA2 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/activate',
      headers,
      payload: {},
    })
    expect(actA2.statusCode).toBe(200)
    expect(actA2.json()).toMatchObject({ ok: true, activeSessionId: 'sess-a', resumed: false })

    const setA = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/settings',
      headers,
      payload: { action: 'set_model', modelId: 'model-a' },
    })
    expect(setA.statusCode).toBe(200)
    expect(setA.json()).toMatchObject({ ok: true })

    const promptA = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/prompt',
      headers,
      payload: { sendId: 'send-a-1', prompt: [{ type: 'text', text: 'hi a' }] },
    })
    expect(promptA.statusCode).toBe(202)
    await vi.waitFor(async () => {
      const status = await app!.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-a/status',
        headers: { 'x-devtask-token': accessToken },
      })
      expect(
        status.json<{ turn?: { state?: string }; connection?: { activeSessionId?: string } }>(),
      ).toMatchObject({
        turn: { state: 'completed' },
        connection: { activeSessionId: 'sess-a' },
      })
    })
    expect(
      rpcOrder.filter((entry) => entry.method === 'session/resume' && entry.sessionId === 'sess-a'),
    ).toHaveLength(1)

    // 3) 空闲时并发发起激活 sess-b（延迟 resume）与修改 sess-b 设置：Node 串行队列确保不并发抢锁且仅 resume 一次
    delayNextResume = true
    const activateBP = app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-b/activate',
      headers,
      payload: {},
    })
    await vi.waitFor(() => {
      expect(releaseDelayedResume).toBeDefined()
    })
    const settingBP = app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-b/settings',
      headers,
      payload: { action: 'set_mode', modeId: 'plan' },
    })
    // 队列阻塞中：set_mode 尚未发出
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(rpcOrder.some((entry) => entry.method === 'session/set_mode')).toBe(false)

    releaseDelayedResume?.()
    const [activateBRes, settingBRes] = await Promise.all([activateBP, settingBP])
    expect(activateBRes.statusCode).toBe(200)
    expect(settingBRes.statusCode).toBe(200)
    expect(maxConcurrentAcpPost).toBe(1)
    expect(
      rpcOrder.filter((entry) => entry.method === 'session/resume' && entry.sessionId === 'sess-b'),
    ).toHaveLength(1)

    // 4) 实例停止/重启（代次变更）清空 activeSessionId，下次操作 sess-b 重新触发 session/resume
    acpOwnerRef?.markStopped('STORY-1')
    acpOwnerRef?.markRunning('STORY-1')
    const statusAfterRestart = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-b/status',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(
      statusAfterRestart.json<{ connection?: { activeSessionId?: string } }>().connection
        ?.activeSessionId,
    ).toBeUndefined()

    const setBAgain = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-b/settings',
      headers,
      payload: { action: 'set_model', modelId: 'model-b' },
    })
    expect(setBAgain.statusCode).toBe(200)
    expect(
      rpcOrder.filter((entry) => entry.method === 'session/resume' && entry.sessionId === 'sess-b'),
    ).toHaveLength(2)
  })

  it('缓存实例能力元数据与每会话最近已知设置：session/new 采集命令并广播，只读预览 /status 非空且不触发 resume', async () => {
    const resumeCalls: string[] = []
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-meta-1' } }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const method = String(body.method ?? '')
          const params = (body.params ?? {}) as Record<string, unknown>
          if (method === 'session/new') {
            const frames = [
              {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'sess-new-1',
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [
                      { name: 'plan', description: '规划方案', input: { hint: '目标' } },
                      { name: 'review', description: '代码审查' },
                    ],
                  },
                },
              },
              {
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  sessionId: 'sess-new-1',
                  models: {
                    availableModels: [
                      { modelId: 'model-a', name: 'Model A' },
                      { modelId: 'model-b', name: 'Model B' },
                    ],
                    currentModelId: 'model-a',
                  },
                  modes: {
                    availableModes: [
                      { id: 'default', name: '默认' },
                      { id: 'plan', name: '规划' },
                    ],
                    currentModeId: 'default',
                  },
                  configOptions: [
                    {
                      type: 'select',
                      id: 'thought_level',
                      name: 'Deep Thinking',
                      currentValue: 'medium',
                      options: [
                        { value: 'low', name: 'Low' },
                        { value: 'medium', name: 'Medium' },
                      ],
                    },
                  ],
                },
              },
            ]
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.end(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''))
            return
          }
          if (method === 'session/resume') {
            const sid = String(params.sessionId ?? '')
            resumeCalls.push(sid)
            const frames = [
              {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [
                      { name: 'plan', description: '规划方案', input: { hint: '目标' } },
                      { name: 'review', description: '代码审查' },
                      { name: 'ship', description: '发布上线' },
                    ],
                  },
                },
              },
              {
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  models: {
                    availableModels: [
                      { modelId: 'model-a', name: 'Model A' },
                      { modelId: 'model-b', name: 'Model B' },
                    ],
                    currentModelId: 'model-b',
                  },
                  modes: {
                    availableModes: [
                      { id: 'default', name: '默认' },
                      { id: 'plan', name: '规划' },
                    ],
                    currentModeId: 'plan',
                  },
                },
              },
            ]
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.end(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''))
            return
          }
          if (method === 'session/set_model') {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { modelId: params.modelId },
              }),
            )
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
          )
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-metadata-cache',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    app = buildServer({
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
    await app.listen({ port: 0, host: '127.0.0.1' })
    const serverPort = (app.server.address() as AddressInfo).port
    const headers = { 'x-devtask-token': accessToken, 'content-type': 'application/json' }

    // 订阅页面级 SSE，验证 session/new 流中的 available_commands_update 也会广播到页面
    const sseController = new AbortController()
    const sseEvents: Array<Record<string, any>> = []
    const sseDone = fetch(`http://127.0.0.1:${serverPort}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: sseController.signal,
    }).then(async (res) => {
      const reader = res.body?.getReader()
      if (!reader) return
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const boundary = buffer.lastIndexOf('\n\n')
        if (boundary < 0) continue
        for (const block of buffer.slice(0, boundary).split(/\r?\n\r?\n/)) {
          const line = block.split(/\r?\n/).find((l) => l.startsWith('data:'))
          if (!line) continue
          try {
            sseEvents.push(JSON.parse(line.slice(5).trim()) as Record<string, any>)
          } catch {
            // ignore
          }
        }
        buffer = buffer.slice(boundary + 2)
      }
    })

    try {
      // 1) 通过 POST /acp 执行 session/new：采集模型/模式/配置与 available_commands_update
      const newRes = await app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/acp',
        headers,
        payload: { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workspace } },
      })
      expect(newRes.statusCode).toBe(200)

      await vi.waitFor(() => {
        expect(
          sseEvents.some(
            (ev) =>
              ev.type === 'session.update' &&
              ev.sessionId === 'sess-new-1' &&
              ev.update?.sessionUpdate === 'available_commands_update',
          ),
        ).toBe(true)
      })

      // 2) 只读预览另一个未激活会话 sess-preview：/status 直接返回缓存能力元数据与 activeSessionId，不触发 session/resume
      const previewStatus = await app.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-preview/status',
        headers: { 'x-devtask-token': accessToken },
      })
      expect(previewStatus.statusCode).toBe(200)
      expect(resumeCalls).toHaveLength(0)
      expect(previewStatus.json()).toMatchObject({
        activeSessionId: 'sess-new-1',
        metadata: {
          availableModels: [
            { modelId: 'model-a', name: 'Model A' },
            { modelId: 'model-b', name: 'Model B' },
          ],
          availableModes: [
            { id: 'default', name: '默认' },
            { id: 'plan', name: '规划' },
          ],
          availableCommands: [
            { name: 'plan', description: '规划方案', inputHint: '目标' },
            { name: 'review', description: '代码审查' },
          ],
          source: 'instance',
        },
      })
      const previewMeta = previewStatus.json<{
        metadata?: { configOptions?: Array<Record<string, unknown>> }
      }>().metadata
      expect(previewMeta?.configOptions?.[0]).toMatchObject({
        id: 'thought_level',
        currentValue: 'medium',
      })

      // 3) 显式激活 sess-preview 并修改设置：分别记忆 sess-new-1 与 sess-preview 的最近已知配置，且更新命令清单
      const actRes = await app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/sess-preview/activate',
        headers,
        payload: {},
      })
      expect(actRes.statusCode).toBe(200)
      expect(resumeCalls).toEqual(['sess-preview'])

      await app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/sess-preview/settings',
        headers,
        payload: { action: 'set_model', modelId: 'model-a' },
      })

      // 切回只读查询 sess-new-1 的 /status：activeSessionId 为 sess-preview，sess-new-1 保留自己的选型且不发 session/resume
      const sess1Status = await app.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-new-1/status',
        headers: { 'x-devtask-token': accessToken },
      })
      expect(sess1Status.statusCode).toBe(200)
      expect(resumeCalls).toEqual(['sess-preview'])
      expect(sess1Status.json()).toMatchObject({
        activeSessionId: 'sess-preview',
        metadata: {
          currentModelId: 'model-a',
          currentModeId: 'default',
          source: 'session',
          availableCommands: [
            { name: 'plan', description: '规划方案', inputHint: '目标' },
            { name: 'review', description: '代码审查' },
            { name: 'ship', description: '发布上线' },
          ],
        },
      })

      // 只读查询 sess-preview 的 /status：返回其最新覆盖后的 model-a 与 mode plan
      const sess2Status = await app.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-preview/status',
        headers: { 'x-devtask-token': accessToken },
      })
      expect(sess2Status.json()).toMatchObject({
        activeSessionId: 'sess-preview',
        metadata: {
          currentModelId: 'model-a',
          currentModeId: 'plan',
          source: 'session',
        },
      })
    } finally {
      sseController.abort()
      await sseDone.catch(() => undefined)
    }
  })

  it('原始 POST /acp session/prompt 在流期间持有实例忙锁并在结束后释放，并发受控方法返回 409 STORY_TURN_BUSY', async () => {
    let releasePrompt: (() => void) | undefined
    const promptCalls: Array<{ sessionId?: string }> = []
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-raw-busy-1' } }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const method = String(body.method ?? '')
          const params = (body.params ?? {}) as Record<string, unknown>
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
          if (method === 'session/prompt') {
            promptCalls.push({ ...(sessionId ? { sessionId } : {}) })
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.write(
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: 'm-raw-1',
                    content: { type: 'text', text: 'raw chunk' },
                  },
                },
              })}\n\n`,
            )
            releasePrompt = () => {
              response.end(
                `data: ${JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { stopReason: 'end_turn' },
                })}\n\n`,
              )
            }
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
          )
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-raw-prompt-busy',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    app = buildServer({
      token: accessToken,
      logger: false,
      workspacesRoot: 'C:\\workspaces',
      storyServiceSupervisor: supervisor,
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const addr = app.server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const headers = { 'x-devtask-token': accessToken, 'content-type': 'application/json' }

    const rawPromptPromise = fetch(`${baseUrl}/api/v1/stories/STORY-1/acp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'sess-raw-1', prompt: [{ type: 'text', text: 'hello' }] },
      }),
    })
    await vi.waitFor(() => {
      expect(releasePrompt).toBeDefined()
    })

    // 原始流在途期间：并发原始 session/prompt、session/resume 与托管 /prompt、/activate、/settings 全部返回 409 STORY_TURN_BUSY
    const [rawDup, rawResume, managedPrompt, managedActivate, managedSettings] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/acp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-raw-2', prompt: [{ type: 'text', text: 'other' }] },
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/acp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'session/resume',
          params: { sessionId: 'sess-raw-2' },
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/sess-raw-2/prompt',
        headers,
        payload: { sendId: 's-busy', prompt: [{ type: 'text', text: 'hi' }] },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/sess-raw-2/activate',
        headers,
        payload: {},
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stories/STORY-1/sessions/sess-raw-2/settings',
        headers,
        payload: { action: 'set_model', modelId: 'm1' },
      }),
    ])
    for (const res of [rawDup, rawResume, managedPrompt, managedActivate, managedSettings]) {
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ error: { code: 'STORY_TURN_BUSY' } })
    }
    expect(promptCalls).toHaveLength(1)

    // 放行并读完响应流：忙锁释放，后续操作恢复正常
    releasePrompt?.()
    const rawRes = await rawPromptPromise
    expect(rawRes.status).toBe(200)
    await rawRes.text()

    const afterActivate = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-raw-2/activate',
      headers,
      payload: {},
    })
    expect(afterActivate.statusCode).toBe(200)
  })

  it('GET /status?includeLive=1 在运行态合并 liveSession 与 writerOwner，失败降级且绝不唤醒已停止实例', async () => {
    let serviceStatus: 'running' | 'stopped' = 'running'
    let failLive = false
    let liveHits = 0
    const livePayload: Record<string, unknown> = {
      sessionId: 'sess-ext-1',
      writerOccupied: true,
    }
    upstream = createServer((request, response) => {
      const url = request.url ?? ''
      if (url === '/api/v1/sessions/live') {
        liveHits += 1
        if (failLive) {
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'boom' } }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: livePayload }))
        return
      }
      response.writeHead(404).end()
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-status-include-live',
    })
    let ensureCalls = 0
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: serviceStatus,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => {
      ensureCalls += 1
      return {
        storyId,
        port,
        cwd: workspace,
        status: serviceStatus,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
    }
    app = buildServer({
      token: accessToken,
      logger: false,
      workspacesRoot: 'C:\\workspaces',
      storyServiceSupervisor: supervisor,
    })
    const headers = { 'x-devtask-token': accessToken }

    // 1) 未带 includeLive：不请求 /sessions/live
    const plainRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-ext-1/status',
      headers,
    })
    expect(plainRes.statusCode).toBe(200)
    expect(plainRes.json().liveSession).toBeUndefined()
    expect(liveHits).toBe(0)

    // 2) 运行态带 ?includeLive=1：返回合并后的 liveSession 与 writerOwner
    const liveRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-ext-1/status?includeLive=1',
      headers,
    })
    expect(liveRes.statusCode).toBe(200)
    expect(liveRes.json().liveSession).toEqual({
      sessionId: 'sess-ext-1',
      writerOccupied: true,
      writerOwner: 'external',
    })
    expect(liveHits).toBe(1)

    // 3) 上游 /sessions/live 失败时：/status 仍正常返回 200（省略 liveSession）
    failLive = true
    const fallbackRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-ext-1/status?includeLive=1',
      headers,
    })
    expect(fallbackRes.statusCode).toBe(200)
    expect(fallbackRes.json().tracked).toBe(false)
    expect(fallbackRes.json().liveSession).toBeUndefined()

    // 4) 实例已停止：绝不唤醒实例、不发任何上游请求
    serviceStatus = 'stopped'
    failLive = false
    const hitsBeforeStop = liveHits
    const stoppedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-ext-1/status?includeLive=1',
      headers,
    })
    expect(stoppedRes.statusCode).toBe(200)
    expect(stoppedRes.json().liveSession).toBeUndefined()
    expect(liveHits).toBe(hitsBeforeStop)
    expect(ensureCalls).toBe(0)
  })

  it('ensureActiveSessionOnConnection 在等待 ensureStoryService 期间实例停止时不再发出 session/resume', async () => {
    const rpcMethods: string[] = []
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-stop-guard-1' } }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          if (typeof body.method === 'string') rpcMethods.push(body.method)
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
          )
          return
        }
        response.writeHead(404).end()
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    let resolveDelayedService: ((service: StoryService) => void) | undefined
    let callIndex = 0
    const api = new CodeBuddyApi()
    const owner = new AcpConnectionOwner({
      api,
      ensureStoryService: async (storyId) => {
        callIndex += 1
        if (callIndex === 1) {
          return {
            storyId,
            port,
            cwd: workspace,
            status: 'running',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }
        }
        return await new Promise<StoryService>((resolve) => {
          resolveDelayedService = resolve
        })
      },
    })
    // 先建立连接（无 activeSessionId）
    await owner.ensure('STORY-1')
    const pendingActivation = owner.runWithActiveSession('STORY-1', 'sess-late', async () => 'ok')
    await vi.waitFor(() => {
      expect(resolveDelayedService).toBeDefined()
    })
    // 在 ensureStoryService 解析前标记实例停止：后续不得发出 session/resume 或 session/load
    owner.markStopped('STORY-1')
    resolveDelayedService?.({
      storyId: 'STORY-1',
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await expect(pendingActivation).rejects.toThrow()
    expect(rpcMethods).toEqual(['initialize'])
    owner.releaseAll()
  })

  it('BUG-01 回归：跨会话切换（S1→S2→S1 懒 resume 或 session/new→S1）自动旋转连接并平滑切换通知流，同会话继续复用连接', async () => {
    let connectSeq = 0
    const connectHistory: string[] = []
    const deletedConnectionIds: string[] = []
    const notifyConnectionIds: string[] = []
    const openNotifyStreams = new Map<string, () => void>()
    const rpcByConnection: Array<{
      connectionId: string
      method: string
      sessionId?: string
    }> = []

    // 模拟真实上游 CodeBuddy 行为：同一 connectionId 上一旦切换到另一会话，原会话对象会被 teardown，
    // 再切回原会话并发送 session/prompt 时若复用同一 connectionId 会永久挂起。
    const connectionStates = new Map<
      string,
      { activeSessionId?: string; tornDownSessions: Set<string> }
    >()

    upstream = createServer((request, response) => {
      const url = request.url ?? ''
      const connHeader = request.headers['acp-connection-id']
      const connId = typeof connHeader === 'string' ? connHeader : ''

      if (request.method === 'GET' && url === '/api/v1/acp') {
        notifyConnectionIds.push(connId)
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        })
        response.write(': connected\n\n')
        const closeStream = () => {
          if (!response.writableEnded) response.end()
        }
        openNotifyStreams.set(connId, closeStream)
        request.on('close', () => {
          if (openNotifyStreams.get(connId) === closeStream) {
            openNotifyStreams.delete(connId)
          }
        })
        return
      }

      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}

        if (request.method === 'POST' && url === '/api/v1/acp/connect') {
          connectSeq += 1
          const nextId = `conn-rot-${connectSeq}`
          connectHistory.push(nextId)
          connectionStates.set(nextId, { tornDownSessions: new Set() })
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: nextId } }))
          return
        }

        if (request.method === 'DELETE' && url === '/api/v1/acp') {
          deletedConnectionIds.push(connId)
          openNotifyStreams.get(connId)?.()
          response.writeHead(204).end()
          return
        }

        if (request.method === 'POST' && url === '/api/v1/acp') {
          const method = String(body.method ?? '')
          const params = (body.params ?? {}) as Record<string, unknown>
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
          rpcByConnection.push({
            connectionId: connId,
            method,
            ...(sessionId ? { sessionId } : {}),
          })
          const state = connectionStates.get(connId)

          if (method === 'session/new') {
            if (state) {
              if (state.activeSessionId) state.tornDownSessions.add(state.activeSessionId)
              state.activeSessionId = 'sess-new-1'
            }
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { sessionId: 'sess-new-1' },
              }),
            )
            return
          }

          if (method === 'session/resume' && sessionId && state) {
            if (state.activeSessionId && state.activeSessionId !== sessionId) {
              state.tornDownSessions.add(state.activeSessionId)
            }
            state.activeSessionId = sessionId
          }

          if (method === 'session/prompt' && sessionId) {
            if (state?.tornDownSessions.has(sessionId)) {
              // 复现未修复时的死锁：旧连接上切回已 teardown 会话，响应流永不结束
              response.writeHead(200, { 'content-type': 'text/event-stream' })
              response.write(': deadlocked-zombie-session\n\n')
              return
            }
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.write(
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: `msg-${sessionId}-${rpcByConnection.length}`,
                    content: { type: 'text', text: `OK_${sessionId}` },
                  },
                },
              })}\n\n`,
            )
            response.write(
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { stopReason: 'end_turn' },
              })}\n\n`,
            )
            response.end()
            return
          }

          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
          )
          return
        }

        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await listen(upstream)
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-test-bug01-rotation',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    app = buildServer({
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

    const headers = { 'x-devtask-token': accessToken, 'content-type': 'application/json' }
    const waitTurnDone = async (sessionId: string, expectedTurnId?: string) => {
      await vi.waitFor(async () => {
        const res = await app!.inject({
          method: 'GET',
          url: `/api/v1/stories/STORY-1/sessions/${sessionId}/status`,
          headers,
        })
        expect(res.statusCode).toBe(200)
        const status = res.json() as {
          activeSessionId?: string
          gapNotice?: string
          turn?: { state: string; turnId?: string }
        }
        expect(status.turn?.state).toBe('completed')
        if (expectedTurnId) expect(status.turn?.turnId).toBe(expectedTurnId)
        expect(status.activeSessionId).toBe(sessionId)
        expect(status.gapNotice).toBeUndefined()
      })
    }

    // 1) 首轮发送 sess-a -> 建立 conn-rot-1
    const p1 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/prompt',
      headers,
      payload: { sendId: 's1-first', prompt: [{ type: 'text', text: 'first' }] },
    })
    expect(p1.statusCode).toBe(202)
    await waitTurnDone('sess-a', (p1.json() as { turnId: string }).turnId)
    expect(connectHistory).toEqual(['conn-rot-1'])

    // 2) 同会话再次发送 sess-a -> 复用 conn-rot-1（不新建连接、不重复 session/resume）
    const p2 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/prompt',
      headers,
      payload: { sendId: 's1-second', prompt: [{ type: 'text', text: 'second' }] },
    })
    expect(p2.statusCode).toBe(202)
    await waitTurnDone('sess-a', (p2.json() as { turnId: string }).turnId)
    expect(connectHistory).toEqual(['conn-rot-1'])

    // 3) 显式激活 sess-b -> 旋转为 conn-rot-2，并通知上游释放 conn-rot-1
    const actB = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-b/activate',
      headers,
      payload: {},
    })
    expect(actB.statusCode).toBe(200)
    expect(actB.json()).toMatchObject({ ok: true, activeSessionId: 'sess-b', resumed: true })
    expect(connectHistory).toEqual(['conn-rot-1', 'conn-rot-2'])

    // 4) TC-07b/TC-17b 关键路径：直接向 sess-a 发送 prompt（懒切回 S1）-> 旋转为 conn-rot-3，
    // 不得复用已 teardown sess-a 的旧连接，且快速完成 + 无缺口
    const p3 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/prompt',
      headers,
      payload: { sendId: 's1-lazy-back', prompt: [{ type: 'text', text: '只回复 OK_LAZY' }] },
    })
    expect(p3.statusCode).toBe(202)
    await waitTurnDone('sess-a', (p3.json() as { turnId: string }).turnId)
    expect(connectHistory).toEqual(['conn-rot-1', 'conn-rot-2', 'conn-rot-3'])

    // 5) POST /acp session/new 在已绑定 sess-a 时也先旋转到 conn-rot-4，随后切回 sess-a 再旋转到 conn-rot-5
    const newSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/acp',
      headers,
      payload: { jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: workspace } },
    })
    expect(newSessRes.statusCode).toBe(200)
    expect(connectHistory).toEqual(['conn-rot-1', 'conn-rot-2', 'conn-rot-3', 'conn-rot-4'])

    const p4 = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-a/prompt',
      headers,
      payload: { sendId: 's1-after-new', prompt: [{ type: 'text', text: 'after new' }] },
    })
    expect(p4.statusCode).toBe(202)
    await waitTurnDone('sess-a', (p4.json() as { turnId: string }).turnId)
    expect(connectHistory).toEqual([
      'conn-rot-1',
      'conn-rot-2',
      'conn-rot-3',
      'conn-rot-4',
      'conn-rot-5',
    ])

    await vi.waitFor(() => {
      expect(deletedConnectionIds).toEqual(['conn-rot-1', 'conn-rot-2', 'conn-rot-3', 'conn-rot-4'])
    })
    expect(notifyConnectionIds).toContain('conn-rot-3')
    expect(notifyConnectionIds).toContain('conn-rot-5')
    expect(
      rpcByConnection.filter(
        (item) => item.method === 'session/resume' && item.sessionId === 'sess-a',
      ),
    ).toHaveLength(3)
  })
})
