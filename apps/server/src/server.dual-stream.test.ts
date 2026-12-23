import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'a'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

/** 上游收到的请求方法（按序） */
const upstreamMethods: string[] = []
/** GET 通知流响应，按测试步骤写入 */
let notificationResponse: import('node:http').ServerResponse | undefined

afterEach(async () => {
  await app?.close()
  notificationResponse?.end()
  notificationResponse = undefined
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  app = undefined
  upstream = undefined
  upstreamMethods.length = 0
  invalidateSessionsCache()
})

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

function buildTestServer(port: number) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-dual-test-data' })
  supervisor.inspect = async (storyId) => ({
    storyId,
    port,
    cwd: 'C:\\workspaces\\story-one\\repo',
    status: 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async (storyId) => ({
    storyId,
    port,
    cwd: 'C:\\workspaces\\story-one\\repo',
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
        {
          storyId: 'STORY-1',
          title: 'Requirement',
          workspacePath: 'story-one\\repo',
        },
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

function parseSseEvents(text: string): Array<Record<string, any>> {
  return text.split(/\r?\n\r?\n/).flatMap((block) => {
    const line = block.split(/\r?\n/).find((candidate) => candidate.startsWith('data:'))
    if (!line) return []
    try {
      return [JSON.parse(line.slice(5).trim()) as Record<string, any>]
    } catch {
      return []
    }
  })
}

/**
 * 构造一条 session/update SSE 帧。
 * @param update 更新体
 * @param sessionId 事件所属会话
 * @returns SSE 帧文本
 */
function sessionUpdateFrame(update: Record<string, unknown>, sessionId = 'sess-1'): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条带稳定 messageId 的助手正文帧。 */
function updateFrame(text: string, messageId = 'msg-stable'): string {
  return sessionUpdateFrame({
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
  })
}

describe('ACP 双流归并外部行为', () => {
  it('POST 与 GET 双推同一稳定事件时页面 SSE 与回放均只出现一次', async () => {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(text) as Record<string, unknown>
        } catch {
          body = {}
        }
        const method = typeof body.method === 'string' ? body.method : (request.method ?? '')
        upstreamMethods.push(method)
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
          return
        }
        if (body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          // Node 通知流必须在 POST 运行期间持续持有；响应保持开启供测试写入 GET 独有更新。
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notificationResponse = response
          return
        }
        if (request.method === 'GET' && url.startsWith('/api/v1/sessions/')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: 'sess-1', events: [] } }))
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(updateFrame('双推正文'))
          setTimeout(() => response.end(), 50)
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream?.once('error', reject)
      upstream?.listen(0, '127.0.0.1', resolve)
    })
    app = buildTestServer((upstream.address() as AddressInfo).port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port

    const sseController = new AbortController()
    const received: Array<Record<string, any>> = []
    const ssePromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: sseController.signal,
    }).then(async (res) => {
      const reader = res.body?.getReader()
      if (!reader) return
      const decoder = new TextDecoder()
      let text = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        const boundary = text.lastIndexOf('\n\n')
        if (boundary < 0) continue
        received.push(...parseSseEvents(text.slice(0, boundary)))
        text = text.slice(boundary + 2)
      }
    })

    const accepted = await fetch(
      `http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/sessions/sess-1/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          sendId: 'send-dual',
          prompt: [{ type: 'text', text: '请总结' }],
        }),
      },
    )
    expect(accepted.status).toBe(202)
    await waitFor(() => upstreamMethods.includes('session/prompt'))
    // 当前 GET 通知流由浏览器持有；这里用真实 HTTP 订阅模拟其到达。
    const notifyController = new AbortController()
    const notifyPromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/acp`, {
      headers: { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' },
      signal: notifyController.signal,
    })
    await waitFor(() => notificationResponse !== undefined)
    notificationResponse!.write(updateFrame('双推正文'))
    await waitFor(() => received.filter((event) => event.type === 'session.update').length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 100))

    const updates = received.filter((event) => event.type === 'session.update')
    expect(updates).toHaveLength(1)
    expect(updates[0]?.update?.content?.text).toBe('双推正文')
    const replay = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(replay.statusCode).toBe(200)
    const replayEvents = replay.json<{ events: Array<Record<string, unknown>> }>().events
    expect(replayEvents).toHaveLength(1)
    expect(replayEvents[0]).toMatchObject({
      type: 'sessionUpdate',
      sessionId: 'sess-1',
    })
    sseController.abort()
    notifyController.abort()
    await Promise.all([ssePromise.catch(() => undefined), notifyPromise.catch(() => undefined)])
  }, 15000)

  it('连续相同词、GET 独有更新与工具终态在同一轮次收敛', async () => {
    const sessionId = 'sess-merge'
    const postFrames = [
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-repeat-#1',
          content: { type: 'text', text: '哈' },
        },
        sessionId,
      ),
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-repeat-#2',
          content: { type: 'text', text: '哈' },
        },
        sessionId,
      ),
      sessionUpdateFrame(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-1',
          title: '读取文件',
          status: 'in_progress',
        },
        sessionId,
      ),
    ].join('')
    const getFrames = [
      sessionUpdateFrame(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          status: 'completed',
        },
        sessionId,
      ),
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-get-only',
          content: { type: 'text', text: '仅通知流' },
        },
        sessionId,
      ),
    ].join('')
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(text) as Record<string, unknown>
        } catch {
          body = {}
        }
        upstreamMethods.push(typeof body.method === 'string' ? body.method : (request.method ?? ''))
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
          return
        }
        if (body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notificationResponse = response
          return
        }
        if (request.method === 'GET' && url.startsWith('/api/v1/sessions/')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: 'sess-merge', events: [] } }))
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(postFrames)
          setTimeout(() => response.end(), 60)
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream?.once('error', reject)
      upstream?.listen(0, '127.0.0.1', resolve)
    })
    app = buildTestServer((upstream.address() as AddressInfo).port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port

    const accepted = await fetch(
      `http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/sessions/sess-merge/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({ sendId: 'send-merge', prompt: [{ type: 'text', text: '继续' }] }),
      },
    )
    expect(accepted.status).toBe(202)
    await waitFor(() => upstreamMethods.includes('session/prompt'))
    const notifyController = new AbortController()
    const notifyPromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/acp`, {
      headers: { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' },
      signal: notifyController.signal,
    })
    await waitFor(() => notificationResponse !== undefined)
    // 首帧用 NDJSON 形式写出，避免 SSE 分帧模式等待空行时的边界抖动。
    notificationResponse!.write(getFrames)
    notificationResponse!.end()
    await new Promise((resolve) => setTimeout(resolve, 150))

    const replay = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-merge/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(replay.statusCode).toBe(200)
    const events = replay.json<{ events: Array<{ update: Record<string, unknown> }> }>().events
    const texts = events
      .filter((event) => event.update.sessionUpdate === 'agent_message_chunk')
      .map((event) => (event.update.content as { text: string }).text)
    expect(texts).toEqual(['哈', '哈', '仅通知流'])
    const toolStatuses = events
      .filter((event) => event.update.toolCallId === 'tool-1')
      .map((event) => event.update.status)
    expect(toolStatuses).toEqual(['in_progress', 'completed'])
    notifyController.abort()
    await notifyPromise.catch(() => undefined)
  }, 15000)

  it('无稳定事件身份时连续相同分片保留，跨会话同 ID 不串话', async () => {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(text) as Record<string, unknown>
        } catch {
          body = {}
        }
        upstreamMethods.push(typeof body.method === 'string' ? body.method : (request.method ?? ''))
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
          return
        }
        if (body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notificationResponse = response
          return
        }
        if (request.method === 'GET' && url.startsWith('/api/v1/sessions/')) {
          const sessionId = url.includes('sess-owner') ? 'sess-owner' : 'sess-other'
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId, events: [] } }))
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            sessionUpdateFrame(
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '重复' },
              },
              'sess-owner',
            ) +
              sessionUpdateFrame(
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '重复' },
                },
                'sess-owner',
              ),
          )
          setTimeout(() => response.end(), 60)
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream?.once('error', reject)
      upstream?.listen(0, '127.0.0.1', resolve)
    })
    app = buildTestServer((upstream.address() as AddressInfo).port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port

    const accepted = await fetch(
      `http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/sessions/sess-owner/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({ sendId: 'send-owner', prompt: [{ type: 'text', text: '继续' }] }),
      },
    )
    expect(accepted.status).toBe(202)
    await waitFor(() => upstreamMethods.includes('session/prompt'))

    const notifyController = new AbortController()
    const notifyPromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/acp`, {
      headers: { 'x-devtask-token': accessToken, 'acp-connection-id': 'conn-1' },
      signal: notifyController.signal,
    })
    await waitFor(() => notificationResponse !== undefined)
    notificationResponse!.write(
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'foreign-id',
          content: { type: 'text', text: '串话' },
        },
        'sess-other',
      ),
    )
    notificationResponse!.end()
    await new Promise((resolve) => setTimeout(resolve, 120))

    const ownerReplay = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-owner/replay',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(ownerReplay.statusCode).toBe(200)
    const ownerTexts = ownerReplay
      .json<{ events: Array<{ update: { content?: { text?: string } } }> }>()
      .events.map((event) => event.update.content?.text)
    expect(ownerTexts).toEqual(['重复', '重复'])

    // 跨会话通知不得进入当前轮次的回放；无托管轮次的会话仍保留 ticket 01/02 的既有采集行为。
    expect(ownerTexts).not.toContain('串话')
    notifyController.abort()
    await notifyPromise.catch(() => undefined)
  }, 15000)

  it('同 messageId 在 POST 连续输出的相同分片全部保留，而 GET 重复同序分片被去重', async () => {
    const sessionId = 'sess-same-msg-repeat'
    const sharedChunk = (text: string) =>
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-shared',
          content: { type: 'text', text },
        },
        sessionId,
      )
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        } catch {
          body = {}
        }
        const method = typeof body.method === 'string' ? body.method : (request.method ?? '')
        upstreamMethods.push(method)
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
          return
        }
        if (body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        if (request.method === 'GET' && url === '/api/v1/acp') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notificationResponse = response
          return
        }
        if (request.method === 'GET' && url.startsWith('/api/v1/sessions/')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId, events: [] } }))
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          // 同一 messageId 下合法连续输出三个「哈」，等待通知流连接建立后再结束以保证双推时序确定
          response.write(sharedChunk('哈') + sharedChunk('哈') + sharedChunk('哈'))
          const finishAfterNotify = async () => {
            await waitFor(() => notificationResponse !== undefined, 3000)
            notificationResponse!.write(sharedChunk('哈'))
            notificationResponse!.write(sharedChunk('！'))
            notificationResponse!.write(
              sessionUpdateFrame(
                { sessionUpdate: 'session_end', stopReason: 'end_turn' },
                sessionId,
              ),
            )
            setTimeout(() => response.end(), 30)
          }
          void finishAfterNotify()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream?.once('error', reject)
      upstream?.listen(0, '127.0.0.1', resolve)
    })
    app = buildTestServer((upstream.address() as AddressInfo).port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port

    const accepted = await fetch(
      `http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({ sendId: 'send-same-id', prompt: [{ type: 'text', text: '重复' }] }),
      },
    )
    expect(accepted.status).toBe(202)
    let texts: Array<string | undefined> = []
    // 通过轮询回放缓存确保 GET 通知与 POST 流均已落定
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const replay = await app.inject({
        method: 'GET',
        url: `/api/v1/stories/STORY-1/sessions/${sessionId}/replay`,
        headers: { 'x-devtask-token': accessToken },
      })
      expect(replay.statusCode).toBe(200)
      texts = replay
        .json<{
          events: Array<{ update: { sessionUpdate?: string; content?: { text?: string } } }>
        }>()
        .events.filter((e) => e.update?.sessionUpdate === 'agent_message_chunk')
        .map((e) => e.update.content?.text)
      if (texts.includes('！')) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(texts).toEqual(['哈', '哈', '哈', '！'])
  }, 15000)
})
