import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'
import { registerAcpRoutes } from './routes/acp.js'
import { AcpConnectionOwner } from './services/acp-connection-owner.js'
import { AcpTurnManager } from './services/acp-turn-manager.js'
import { CodeBuddyApi } from './services/codebuddy-api.js'
import type { FastifyInstance } from 'fastify'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const accessToken = 'd'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
const controllers: AbortController[] = []
const upstreamWrites: ServerResponse[] = []

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort()
  await app?.close()
  app = undefined
  upstream?.closeAllConnections?.()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  upstream = undefined
  upstreamWrites.length = 0
  invalidateSessionsCache()
})

/** 等待条件成立。 */
async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 构造一条 session/update SSE 帧。 */
function sessionUpdateFrame(update: Record<string, unknown>, sessionId: string): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条可见的正文分片帧。 */
function textFrame(text: string, sessionId: string, messageId = 'msg-1'): string {
  return sessionUpdateFrame(
    { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    sessionId,
  )
}

/** 解析 SSE 文本块为事件数组。 */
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
 * 订阅页面级 SSE 并把收到的事件解析进数组。
 * @param baseUrl 控制台地址
 * @param query 额外查询串（如续传游标）
 * @returns 事件数组与结束句柄
 */
function openEventStream(baseUrl: string, query = '') {
  const events: Array<Record<string, any>> = []
  const controller = new AbortController()
  controllers.push(controller)
  const done = fetch(`${baseUrl}/api/v1/events${query}`, {
    headers: { 'x-devtask-token': accessToken },
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok || !res.body) return
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (true) {
        const { done: finished, value } = await reader.read()
        if (finished) break
        text += decoder.decode(value, { stream: true })
        const boundary = text.lastIndexOf('\n\n')
        if (boundary < 0) continue
        events.push(...parseSseEvents(text.slice(0, boundary)))
        text = text.slice(boundary + 2)
      }
    })
    .catch(() => undefined)
  return { events, controller, done }
}

/**
 * 启动可控上游与测试服务。每个 session/prompt 均返回一个可继续写入的 SSE 响应。
 * @returns baseUrl、已打开的上游响应写入器（与上游收到的 prompt 方法计数）
 */
async function startEnvironment(options: { acpSseHeartbeatMs?: number } = {}) {
  const upstreamBodies: Array<Record<string, unknown>> = []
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
      upstreamBodies.push(body)
      if (url === '/api/v1/acp/connect') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
        return
      }
      if (body.method === 'initialize' || body.method === '_codebuddy.ai/resolveInterruption') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
        return
      }
      if (url.startsWith('/api/v1/sessions/')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 'sess-1', events: [] } }))
        return
      }
      if (url === '/api/v1/acp' && body.method === 'POST') {
        // 通用 JSON-RPC 请求（如审批决策）：记录并返回空对象
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
        return
      }
      if (body.method === 'session/prompt') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        upstreamWrites.push(response)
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
  const port = (upstream.address() as AddressInfo).port
  const supervisor = new StoryServiceSupervisor({
    dataDirectory: 'C:\\devtask-sse-resume-test-data',
  })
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
  app = buildServer({
    token: accessToken,
    logger: false,
    ...(options.acpSseHeartbeatMs !== undefined
      ? { acpSseHeartbeatMs: options.acpSseHeartbeatMs }
      : {}),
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
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  return { baseUrl, upstreamBodies }
}

/** POST /prompt 并返回 202 响应体。 */
async function acceptPrompt(baseUrl: string, sessionId: string, sendId: string) {
  const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/prompt`, {
    method: 'POST',
    headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
    body: JSON.stringify({ sendId, prompt: [{ type: 'text', text: '执行任务' }] }),
  })
  expect(response.status).toBe(202)
  return (await response.json()) as { turnId: string; status: string }
}

describe('页面级 SSE 自动重连与增量补齐（服务端契约）', () => {
  it('带游标续传：只补发游标之后的增量，不发快照、不重复已消费事件', async () => {
    const { baseUrl } = await startEnvironment()
    const first = openEventStream(baseUrl)
    await waitFor(() => first.events.some((event) => event.stream === 'snapshot'))
    const generation: number = first.events.find((event) => event.stream === 'snapshot')!.cursor
      .generation

    const sessionId = 'sess-resume'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-1')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(textFrame('第一段', sessionId) + textFrame('第二段', sessionId))
    await waitFor(
      () =>
        first.events.filter(
          (event) => event.type === 'session.update' && event.turnId === accepted.turnId,
        ).length === 2,
    )
    const consumed = first.events.filter(
      (event) => event.type !== 'heartbeat' && event.stream !== 'snapshot',
    )
    const cursorSequence = Math.max(...consumed.map((event) => event.sequence))
    const cursorGeneration = consumed[0].generation
    expect(cursorGeneration).toBe(generation)
    // 浏览器断开
    first.controller.abort()
    await first.done

    // 断线期间上游继续输出（浏览器不可见）
    upstreamRes.write(textFrame('第三段', sessionId))
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 重连携带本地游标
    const resumed = openEventStream(
      baseUrl,
      `?afterSequence=${cursorSequence}&generation=${cursorGeneration}`,
    )
    await waitFor(() =>
      resumed.events.some(
        (event) => event.type === 'session.update' && event.update?.content?.text === '第三段',
      ),
    )
    // 不再发快照
    expect(resumed.events.some((event) => event.stream === 'snapshot')).toBe(false)
    // 只补发游标之后的增量：不重放已消费事件
    const replayedSeqs = resumed.events.map((event) => event.sequence)
    expect(replayedSeqs.every((seq) => seq > cursorSequence)).toBe(true)
    expect(resumed.events.some((event) => event.update?.content?.text === '第一段')).toBe(false)
    expect(resumed.events.some((event) => event.update?.content?.text === '第二段')).toBe(false)
    // 恢复实时：后续增量继续送达
    upstreamRes.write(textFrame('第四段', sessionId))
    await waitFor(() => resumed.events.some((event) => event.update?.content?.text === '第四段'))
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('首次订阅与重连的「快照 + 增量」在同一序列边界衔接，无遗漏无重复', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-boundary'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-boundary')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(textFrame('早到', sessionId))
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 晚订阅者：边界处先收快照，随后增量恰好从边界 +1 开始，两者不重叠
    const stream = openEventStream(baseUrl)
    await waitFor(() => stream.events.some((event) => event.stream === 'snapshot'))
    const snapshot = stream.events.find((event) => event.stream === 'snapshot')!
    const boundary = snapshot.cursor.sequence as number
    upstreamRes.write(textFrame('边界后一', sessionId))
    await waitFor(() =>
      stream.events.some(
        (event) => event.type === 'session.update' && event.update?.content?.text === '边界后一',
      ),
    )
    const sessionEvents = stream.events.filter(
      (event) => event.type !== 'heartbeat' && event.stream === undefined,
    )
    // 快照之前采集的事件（turn.accepted / 早到）都在快照内（早于边界），增量只含边界之后
    const incremental = sessionEvents.filter((event) => event.update?.content?.text === '边界后一')
    expect(incremental).toHaveLength(1)
    expect(incremental[0]!.sequence).toBe(boundary + 1)
    expect(incremental[0]!.turnId).toBe(accepted.turnId)
    // 增量里没有早于/等于边界的事件（已由快照覆盖）
    expect(
      sessionEvents.every(
        (event) => event.update?.content?.text !== '边界后一' || event.sequence > boundary,
      ),
    ).toBe(true)

    // 重复重连：同一游标重放一次，头部不切分丢事件，仍只收到边界之后的增量
    stream.controller.abort()
    await stream.done
    upstreamRes.write(textFrame('边界后二', sessionId))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const resumeController = new AbortController()
    controllers.push(resumeController)
    const text = await fetch(
      `${baseUrl}/api/v1/events?afterSequence=${boundary + 1}&generation=${snapshot.cursor.generation}`,
      { headers: { 'x-devtask-token': accessToken }, signal: resumeController.signal },
    ).then(async (res) => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      const deadline = Date.now() + 3000
      while (!received.includes('边界后二') && Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done) break
        received += decoder.decode(value, { stream: true })
      }
      resumeController.abort()
      return received
    })
    const resumedEvents = parseSseEvents(text)
    expect(resumedEvents.some((event) => event.update?.content?.text === '边界后一')).toBe(false)
    expect(resumedEvents.some((event) => event.update?.content?.text === '边界后二')).toBe(true)
    expect(resumedEvents.every((event) => event.sequence > boundary + 1)).toBe(true)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('过期游标 / 代次不符触发重新同步：先发出缺口提示，再以同一边界快照 + 增量续发', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-stale'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-stale')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(textFrame('一', sessionId))

    // 1) 代次不符：服务重启动后本地游标属于旧代次
    const staleGeneration = openEventStream(baseUrl, '?afterSequence=1&generation=1')
    await waitFor(() => staleGeneration.events.some((event) => event.stream === 'snapshot'))
    const resyncIndex = staleGeneration.events.findIndex(
      (event) => event.stream === 'resync.required',
    )
    const snapshotIndex = staleGeneration.events.findIndex((event) => event.stream === 'snapshot')
    expect(resyncIndex).toBeGreaterThanOrEqual(0)
    expect(snapshotIndex).toBe(resyncIndex + 1)
    const resync = staleGeneration.events[resyncIndex]!
    expect(resync.requestedCursor).toMatchObject({ sequence: 1, generation: 1 })
    const snapshot = staleGeneration.events[snapshotIndex]!
    // 快照游标是当前服务代次与最新序号
    expect(snapshot.cursor.generation).not.toBe(1)
    upstreamRes.write(textFrame('二', sessionId))
    await waitFor(() =>
      staleGeneration.events.some(
        (event) => event.type === 'session.update' && event.update?.content?.text === '二',
      ),
    )
    const afterSnapshot = staleGeneration.events.filter(
      (event) => event.sequence > snapshot.cursor.sequence,
    )
    expect(afterSnapshot.every((event) => event.stream === undefined)).toBe(true)
    expect(afterSnapshot[0]!.turnId).toBe(accepted.turnId)
    staleGeneration.controller.abort()
    await staleGeneration.done

    // 2) 游标领先于服务端当前边界（如服务端已重启、内存缓冲清空）同样触发重新同步
    const ahead = openEventStream(
      baseUrl,
      `?afterSequence=999999&generation=${snapshot.cursor.generation}`,
    )
    await waitFor(() => ahead.events.some((event) => event.stream === 'snapshot'))
    expect(ahead.events.some((event) => event.stream === 'resync.required')).toBe(true)
    expect(ahead.events.find((event) => event.stream === 'snapshot')!.cursor.sequence).toBeLessThan(
      999999,
    )
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('重复重连：同一浏览器多次重连（含重叠连接）不导致服务端重复订阅或重复广播', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-dup'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-dup')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(textFrame('一', sessionId))
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 模拟多次重连：旧连接未及时关闭时又发起新连接，最终只保留一个活跃连接
    const broken = openEventStream(baseUrl)
    await waitFor(() => broken.events.some((event) => event.stream === 'snapshot'))
    const cursor = broken.events.find((event) => event.stream === 'snapshot')!.cursor
    const connections = [0, 1, 2].map(() =>
      openEventStream(baseUrl, `?afterSequence=${cursor.sequence}&generation=${cursor.generation}`),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 主动断开旧连接与重复连接，仅保留最后一个
    broken.controller.abort()
    connections[0]!.controller.abort()
    connections[1]!.controller.abort()
    await Promise.all([broken.done, connections[0]!.done, connections[1]!.done])
    const live = connections[2]!
    upstreamRes.write(textFrame('二', sessionId))
    await waitFor(() => live.events.some((event) => event.update?.content?.text === '二'))
    const target = live.events.filter(
      (event) => event.update?.content?.text === '二' && event.turnId === accepted.turnId,
    )
    expect(target).toHaveLength(1)
    // 已断开连接在关闭后不再收到新事件
    const staleCountAfterClose = broken.events.length
    upstreamRes.write(textFrame('三', sessionId))
    await waitFor(() => live.events.some((event) => event.update?.content?.text === '三'))
    expect(broken.events.length).toBe(staleCountAfterClose)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('无法补齐时明确提示缺口：重连阶段不重发提示词、不重发审批决策', async () => {
    const { baseUrl, upstreamBodies } = await startEnvironment()
    const sessionId = 'sess-nodup'
    await acceptPrompt(baseUrl, sessionId, 'send-once')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(textFrame('一', sessionId))
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 模拟审批决策已通过 ACP POST 提交一次
    const decision = await fetch(`${baseUrl}/api/v1/stories/STORY-1/acp`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: '_codebuddy.ai/resolveInterruption',
        params: { sessionId, toolCallId: 'call-1', decision: 'allow' },
      }),
    })
    expect(decision.ok).toBe(true)

    // 断网后带一个无法续上的过期游标重连（触发缺口提示 + 自动重新同步）
    const script = [
      { status: 503, body: 'unavailable' },
      { status: 200, cursor: '?afterSequence=1&generation=999' },
    ]
    let attempt = 0
    const events: Array<Record<string, any>> = []
    for (const step of script) {
      attempt += 1
      if (step.status !== 200) continue
      const controller = new AbortController()
      controllers.push(controller)
      const response = await fetch(`${baseUrl}/api/v1/events${step.cursor}`, {
        headers: { 'x-devtask-token': accessToken },
        signal: controller.signal,
      })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (!text.includes('"stream":"snapshot"')) {
        const { value } = await reader.read()
        text += decoder.decode(value, { stream: true })
      }
      events.push(...parseSseEvents(text))
      controller.abort()
    }
    expect(attempt).toBe(2)
    expect(events.some((event) => event.stream === 'resync.required')).toBe(true)
    // 重新同步后的快照仍可看到当前会话内容
    const snapshot = events.find((event) => event.stream === 'snapshot')!
    expect(snapshot.cursor.sequence).toBeGreaterThanOrEqual(1)

    // 重连全流程：提示词只发过一次，审批决策只提交过一次（无 session/cancel 自动重发）
    expect(upstreamBodies.filter((body) => body.method === 'session/prompt')).toHaveLength(1)
    expect(
      upstreamBodies.filter((body) => body.method === '_codebuddy.ai/resolveInterruption'),
    ).toHaveLength(1)
    expect(upstreamBodies.filter((body) => body.method === 'session/cancel')).toHaveLength(0)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('SSE /api/v1/events 定期写出 : keepalive 注释帧而不污染 JSON 事件流', async () => {
    const { baseUrl } = await startEnvironment({ acpSseHeartbeatMs: 25 })
    const controller = new AbortController()
    controllers.push(controller)
    const response = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let rawText = ''
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const keepaliveCount = rawText.split(': keepalive\n\n').length - 1
      if (keepaliveCount >= 2) break
      const { done, value } = await reader.read()
      if (done) break
      rawText += decoder.decode(value, { stream: true })
    }
    expect(rawText).toContain(': keepalive\n\n')
    const jsonEvents = parseSseEvents(rawText)
    // 仅包含初始 snapshot 控制帧，心跳注释不会污染 JSON 事件列表
    expect(jsonEvents).toHaveLength(1)
    expect(jsonEvents[0]?.stream).toBe('snapshot')
    controller.abort()
  })

  it('SSE 心跳在写入异常或连接关闭时立即清理定时器并记录 client_gone', async () => {
    vi.useFakeTimers()
    try {
      const getHandlers = new Map<string, (req: unknown, rep: unknown) => unknown>()
      const onCloseHooks: Array<() => Promise<void>> = []
      const fakeApp = {
        get: (path: string, handler: (req: unknown, rep: unknown) => unknown) => {
          getHandlers.set(path, handler)
        },
        post: vi.fn(),
        delete: vi.fn(),
        addHook: (name: string, fn: () => Promise<void>) => {
          if (name === 'onClose') onCloseHooks.push(fn)
        },
      } as unknown as FastifyInstance
      const api = new CodeBuddyApi()
      const ensureStoryService = async (storyId: string) => ({
        storyId,
        port: 1,
        cwd: 'C:\\workspaces\\s1',
        status: 'running' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      const connectionOwner = new AcpConnectionOwner({ ensureStoryService, api })
      const turnManager = new AcpTurnManager({ ensureStoryService, api, connectionOwner })
      const subscriberLogs: Array<Record<string, unknown>> = []
      registerAcpRoutes(fakeApp, {
        ensureStoryService,
        api,
        connectionOwner,
        turnManager,
        sseHeartbeatMs: 50,
        logAcpSubscriber: (entry) =>
          subscriberLogs.push(entry as unknown as Record<string, unknown>),
      })

      const eventsHandler = getHandlers.get('/api/v1/events')
      expect(eventsHandler).toBeDefined()

      const rawRes = new PassThrough() as PassThrough & {
        writeHead: ReturnType<typeof vi.fn>
        flushHeaders: ReturnType<typeof vi.fn>
        setTimeout: ReturnType<typeof vi.fn>
      }
      rawRes.writeHead = vi.fn()
      rawRes.flushHeaders = vi.fn()
      rawRes.setTimeout = vi.fn()
      const rawReq = Object.assign(new EventEmitter(), { setTimeout: vi.fn() })

      let writeCount = 0
      const origWrite = rawRes.write.bind(rawRes)
      rawRes.write = ((chunk: unknown, ...rest: unknown[]) => {
        writeCount += 1
        if (String(chunk).includes(': keepalive')) {
          throw new Error('socket write failed')
        }
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof rawRes.write

      const fakeReply = {
        raw: rawRes,
        hijack: vi.fn(),
        code: vi.fn(() => fakeReply),
        send: vi.fn(),
      }
      const fakeRequest = { raw: rawReq, query: {} }
      eventsHandler!(fakeRequest, fakeReply)
      expect(rawReq.setTimeout).toHaveBeenCalledWith(0)
      expect(rawRes.setTimeout).toHaveBeenCalledWith(0)

      const writesBeforeTick = writeCount
      await vi.advanceTimersByTimeAsync(50)
      expect(writeCount).toBe(writesBeforeTick + 1)
      expect(
        subscriberLogs.some(
          (entry) => entry.reason === 'client_gone' && entry.outcome === 'dropped',
        ),
      ).toBe(true)

      // 定时器已清理：继续推进不再写入
      const writesAfterGone = writeCount
      await vi.advanceTimersByTimeAsync(200)
      expect(writeCount).toBe(writesAfterGone)

      for (const hook of onCloseHooks) await hook()
      await turnManager.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('SSE 心跳受慢订阅者写背压门限约束：积压超过阈值不堆积心跳，持续三次触发 overflow 隔离', async () => {
    vi.useFakeTimers()
    try {
      const getHandlers = new Map<string, (req: unknown, rep: unknown) => unknown>()
      const onCloseHooks: Array<() => Promise<void>> = []
      const fakeApp = {
        get: (path: string, handler: (req: unknown, rep: unknown) => unknown) => {
          getHandlers.set(path, handler)
        },
        post: vi.fn(),
        delete: vi.fn(),
        addHook: (name: string, fn: () => Promise<void>) => {
          if (name === 'onClose') onCloseHooks.push(fn)
        },
      } as unknown as FastifyInstance
      const api = new CodeBuddyApi()
      const ensureStoryService = async (storyId: string) => ({
        storyId,
        port: 1,
        cwd: 'C:\\workspaces\\s1',
        status: 'running' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      const connectionOwner = new AcpConnectionOwner({ ensureStoryService, api })
      const turnManager = new AcpTurnManager({ ensureStoryService, api, connectionOwner })
      const subscriberLogs: Array<Record<string, unknown>> = []
      registerAcpRoutes(fakeApp, {
        ensureStoryService,
        api,
        connectionOwner,
        turnManager,
        sseHeartbeatMs: 50,
        logAcpSubscriber: (entry) =>
          subscriberLogs.push(entry as unknown as Record<string, unknown>),
      })

      const eventsHandler = getHandlers.get('/api/v1/events')
      const rawRes = new PassThrough() as PassThrough & {
        writeHead: ReturnType<typeof vi.fn>
        flushHeaders: ReturnType<typeof vi.fn>
        setTimeout: ReturnType<typeof vi.fn>
      }
      rawRes.writeHead = vi.fn()
      rawRes.flushHeaders = vi.fn()
      rawRes.setTimeout = vi.fn()
      let simulatedBackpressure = 0
      Object.defineProperty(rawRes, 'writableLength', {
        get: () => simulatedBackpressure,
        configurable: true,
      })
      const rawReq = Object.assign(new EventEmitter(), { setTimeout: vi.fn() })
      const writtenChunks: string[] = []
      const origWrite = rawRes.write.bind(rawRes)
      rawRes.write = ((chunk: unknown, ...rest: unknown[]) => {
        writtenChunks.push(String(chunk))
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof rawRes.write

      const fakeReply = {
        raw: rawRes,
        hijack: vi.fn(),
        code: vi.fn(() => fakeReply),
        send: vi.fn(),
      }
      eventsHandler!({ raw: rawReq, query: {} }, fakeReply)
      // 初始 snapshot 写出后，模拟客户端 TCP 拥塞导致的写缓冲积压
      simulatedBackpressure = 5 * 1024 * 1024

      // 前两次心跳检测到积压，仅记录 strike 而不追加写 `: keepalive\n\n`
      await vi.advanceTimersByTimeAsync(100)
      expect(writtenChunks.some((c) => c.includes(': keepalive'))).toBe(false)
      expect(subscriberLogs).toHaveLength(0)

      // 第三次心跳达到慢订阅者阈值：关闭连接并发送 resync.required
      await vi.advanceTimersByTimeAsync(50)
      expect(writtenChunks.some((c) => c.includes(': keepalive'))).toBe(false)
      expect(writtenChunks.some((c) => c.includes('resync.required'))).toBe(true)
      expect(
        subscriberLogs.some(
          (entry) => entry.reason === 'write_backpressure' && entry.outcome === 'dropped',
        ),
      ).toBe(true)

      for (const hook of onCloseHooks) await hook()
      await turnManager.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('携带最新游标重连且无遗漏事件时，服务端立即写出 : connected 注释帧避免代理阻塞等待首个心跳', async () => {
    const { baseUrl } = await startEnvironment({ acpSseHeartbeatMs: 60_000 })
    const initial = openEventStream(baseUrl)
    await waitFor(() => initial.events.some((event) => event.stream === 'snapshot'))
    const snapshot = initial.events.find((event) => event.stream === 'snapshot')!
    initial.controller.abort()
    await initial.done

    const controller = new AbortController()
    controllers.push(controller)
    const startedAt = Date.now()
    const res = await fetch(
      `${baseUrl}/api/v1/events?afterSequence=${snapshot.cursor.sequence}&generation=${snapshot.cursor.generation}`,
      {
        headers: { 'x-devtask-token': accessToken },
        signal: controller.signal,
      },
    )
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const { value, done } = await reader.read()
    const elapsedMs = Date.now() - startedAt
    expect(done).toBe(false)
    expect(decoder.decode(value)).toContain(': connected\n\n')
    // 首包注释必须毫秒级到达（远小于 60s 心跳周期）
    expect(elapsedMs).toBeLessThan(2000)
    controller.abort()
  })
})
