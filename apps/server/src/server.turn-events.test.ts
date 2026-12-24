import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'e'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

/** 上游收到的 JSON-RPC 请求体（按序） */
const upstreamBodies: Array<Record<string, unknown>> = []
/** 上游 prompt 请求是否已发出 */
let promptStarted: (() => void) | undefined
/** 上游 prompt 响应是否结束（模拟浏览器断开后继续输出） */
let finishPrompt: (() => void) | undefined

afterEach(async () => {
  await app?.close()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  app = undefined
  upstream = undefined
  upstreamBodies.length = 0
  promptStarted = undefined
  finishPrompt = undefined
  invalidateSessionsCache()
})

/** 等待条件成立。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 构造可控制 prompt 流的测试服务。 */
function buildTestServer(port: number) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-turn-test-data' })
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

/** 读取 SSE 响应文本中的 data 载荷。 */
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

describe('Node 托管轮次与页面级 SSE', () => {
  it('受理即返回 turnId，SSE 推送带归属字段的事件，浏览器断开不中止上游', async () => {
    const promptGate = new Promise<void>((resolve) => {
      finishPrompt = resolve
    })
    let promptStartedResolve: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      promptStartedResolve = resolve
    })
    promptStarted = promptStartedResolve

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
        upstreamBodies.push(body)
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
          return
        }
        if (url === '/api/v1/acp' && body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
          )
          return
        }
        if (url === '/api/v1/acp' && body.method === 'session/prompt') {
          promptStarted?.()
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'msg-1',
                  content: { type: 'text', text: '第一段' },
                },
              },
            })}\n\n`,
          )
          void promptGate.then(() => response.end())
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
    const receivedEvents: Array<Record<string, any>> = []
    const eventsPromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/events`, {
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
        const complete = text.slice(0, boundary)
        text = text.slice(boundary + 2)
        receivedEvents.push(...parseSseEvents(complete))
      }
    })

    const acceptResponse = await fetch(
      `http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/sessions/sess-1/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          sendId: 'send-1',
          prompt: [{ type: 'text', text: '请总结 README' }],
        }),
      },
    )
    expect(acceptResponse.status).toBe(202)
    const accepted = (await acceptResponse.json()) as { turnId: string; status: string }
    expect(accepted.turnId).toBeTruthy()
    expect(accepted.status).toBe('accepted')

    await started
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    await waitFor(() => receivedEvents.some((event) => event.type === 'session.update'))

    const updateEvent = receivedEvents.find((event) => event.type === 'session.update')!
    expect(updateEvent.storyId).toBe('STORY-1')
    expect(updateEvent.sessionId).toBe('sess-1')
    expect(updateEvent.turnId).toBe(accepted.turnId)
    expect(typeof updateEvent.sequence).toBe('number')
    expect(updateEvent.update.sessionUpdate).toBe('agent_message_chunk')

    // 浏览器关闭订阅连接；上游 prompt 不应收到 abort/cancel。
    sseController.abort()
    await eventsPromise.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(upstreamBodies.filter((body) => body.method === 'session/cancel')).toHaveLength(0)

    // 重新订阅可见已采集内容（快照），无须重新发送 prompt。
    const resubscribeController = new AbortController()
    const snapshotText = await fetch(`http://127.0.0.1:${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: resubscribeController.signal,
    }).then(async (res) => {
      expect(res.status).toBe(200)
      const reader = res.body?.getReader()
      if (!reader) return ''
      const { value } = await reader.read()
      resubscribeController.abort()
      return new TextDecoder().decode((value ?? new Uint8Array()) as Uint8Array)
    })
    expect(snapshotText).toContain('第一段')

    finishPrompt?.()
    sseController.abort()
    await eventsPromise.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }, 15000)

  it('同一 sendId 在同一会话重复提交返回原 turnId 且不重复执行', async () => {
    let releasePrompt: (() => void) | undefined
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const bodyRaw = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(bodyRaw) as Record<string, unknown>
        } catch {
          body = {}
        }
        upstreamBodies.push(body)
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
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-dedupe","update":{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"hi"}}}}\n\n',
          )
          void promptGate.then(() => response.end())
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

    const payload = {
      sendId: 'same-send',
      prompt: [{ type: 'text', text: '同一条消息' }],
    }
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-dedupe/prompt',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      payload,
    })
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-dedupe/prompt',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      payload,
    })
    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(202)
    expect(second.json<{ turnId: string }>().turnId).toBe(first.json<{ turnId: string }>().turnId)
    await waitFor(
      () => upstreamBodies.filter((body) => body.method === 'session/prompt').length === 1,
    )
    releasePrompt?.()
  })

  it('turn.settled 明确终态后不再写入或广播滞后的 session.update', async () => {
    let promptRes: ServerResponse | undefined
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
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          promptRes = response
          response.write(
            'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-settled","update":{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"正常正文"}}}}\n\n',
          )
          response.write(
            'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-settled","update":{"sessionUpdate":"session_end","stopReason":"end_turn"}}}\n\n',
          )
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
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    const eventsTask = fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    }).then(async (res) => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        const boundary = text.lastIndexOf('\n\n')
        if (boundary < 0) continue
        events.push(...parseSseEvents(text.slice(0, boundary)))
        text = text.slice(boundary + 2)
      }
    })

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-settled/prompt',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      payload: { sendId: 'send-settled', prompt: [{ type: 'text', text: '开始' }] },
    })
    expect(accepted.statusCode).toBe(202)
    await waitFor(() => events.some((event) => event.type === 'turn.finished'))

    const updateCountBefore = events.filter((event) => event.type === 'session.update').length
    // 在明确终态已落定后，上游滞后补发一条分片（POST 与 GET 场景均不应再广播或入账）
    promptRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-settled","update":{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"滞后分片"}}}}\n\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    promptRes!.end()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const updates = events.filter((event) => event.type === 'session.update')
    expect(updates).toHaveLength(updateCountBefore)
    expect(updates.some((event) => event.update?.content?.text === '滞后分片')).toBe(false)
    controller.abort()
    await eventsTask.catch(() => undefined)
  }, 15000)

  it('POST 进行中时 receiveNotifyUpdate 即时透传 interruption_request 与关键状态通知，普通分片仍暂存', async () => {
    let promptRes: ServerResponse | undefined
    let notifyRes: ServerResponse | undefined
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
          notifyRes = response
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          promptRes = response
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
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    const eventsTask = fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    }).then(async (res) => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        const boundary = text.lastIndexOf('\n\n')
        if (boundary < 0) continue
        events.push(...parseSseEvents(text.slice(0, boundary)))
        text = text.slice(boundary + 2)
      }
    })

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-notify-immediate/prompt',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      payload: { sendId: 'send-immediate', prompt: [{ type: 'text', text: '需要审批' }] },
    })
    expect(accepted.statusCode).toBe(202)
    await waitFor(() => Boolean(promptRes) && Boolean(notifyRes))

    // POST 流保持打开（postActive === true）：
    // 1) 普通文本分片通过 GET 到达时仍暂存，避免与 POST 双流乱序
    notifyRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-notify-immediate","update":{"sessionUpdate":"agent_message_chunk","messageId":"m-get","content":{"type":"text","text":"普通通知分片"}}}}\n\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(events.some((event) => event.update?.content?.text === '普通通知分片')).toBe(false)

    // 2) interruption_request / agentPhase 通过 GET 到达时必须即时广播，不等待 POST 结束
    notifyRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-notify-immediate","update":{"sessionUpdate":"session_info_update","_meta":{"codebuddy.ai/agentPhase":{"phase":"waiting_for_permission","startedAt":1000}}}}}\n\n' +
        'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-notify-immediate","update":{"sessionUpdate":"interruption_request","interruptionId":"intr-immediate","toolCallId":"call-imm","toolName":"Write","reason":"需要写入确认","options":["allow","deny"]}}}\n\n',
    )
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'turn.interaction' &&
          event.pendingInteractions?.some(
            (item: { interruptionId?: string }) => item.interruptionId === 'intr-immediate',
          ),
      ),
    )
    expect(
      events.some(
        (event) =>
          event.type === 'session.update' &&
          event.update?.sessionUpdate === 'interruption_request' &&
          event.update?.interruptionId === 'intr-immediate',
      ),
    ).toBe(true)

    // 3) POST 结束后，之前暂存的普通分片随之 flush，接着 session_end 立即收敛
    promptRes!.end()
    await waitFor(() => events.some((event) => event.update?.content?.text === '普通通知分片'))
    notifyRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-notify-immediate","update":{"sessionUpdate":"session_end","stopReason":"end_turn"}}}\n\n',
    )
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.status === 'completed'),
    )
    controller.abort()
    await eventsTask.catch(() => undefined)
  }, 15000)

  it('已按 cancelled 终态收尾的轮次在 POST 结束 flushNotifyBuffer 时不补推残留的 GET 分片', async () => {
    let promptRes: ServerResponse | undefined
    let notifyRes: ServerResponse | undefined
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
          notifyRes = response
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          promptRes = response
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
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    const eventsTask = fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    }).then(async (res) => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        const boundary = text.lastIndexOf('\n\n')
        if (boundary < 0) continue
        events.push(...parseSseEvents(text.slice(0, boundary)))
        text = text.slice(boundary + 2)
      }
    })

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-cancel-flush/prompt',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      payload: { sendId: 'send-cancel-flush', prompt: [{ type: 'text', text: '测试取消不补推' }] },
    })
    expect(accepted.statusCode).toBe(202)
    await waitFor(() => Boolean(promptRes) && Boolean(notifyRes))

    // POST 进行中时 GET 先推入普通分片（进 notifyBuffers 暂存），随后通过 GET 提前送达 cancelled 终态
    notifyRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel-flush","update":{"sessionUpdate":"agent_message_chunk","messageId":"m-cf","content":{"type":"text","text":"取消前残留缓冲"}}}}\n\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    notifyRes!.write(
      'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel-flush","update":{"sessionUpdate":"session_end","stopReason":"cancelled"}}}\n\n',
    )
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.status === 'cancelled'),
    )

    // POST 结束触发 flushNotifyBuffer：已取消的轮次不得再把刚才暂存的 GET 分片广播到 SSE
    promptRes!.end()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(events.some((event) => event.update?.content?.text === '取消前残留缓冲')).toBe(false)

    controller.abort()
    await eventsTask.catch(() => undefined)
  }, 15000)
})
