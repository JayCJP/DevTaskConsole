import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import {
  StoryServiceStoppedError,
  StoryServiceSupervisor,
} from './services/story-service-supervisor.js'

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
