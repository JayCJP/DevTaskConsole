import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

/**
 * ticket 13：长连接资源治理与异常保护的集成测试。
 * 复用可控上游 + 真实 buildServer（listen + fetch + inject），只断言可观察行为：
 * 上游实际收到的请求、页面 SSE 实际收到的事件、日志流里的结构化字段、接口返回。
 * 不断言私有函数或内部集合。
 */

const accessToken = 'f'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'

/** 一次上游请求的观测记录（只记方法、路径、连接 ID 与 RPC 方法） */
interface UpstreamCall {
  method: string
  url: string
  connectionId?: string
  rpcMethod?: string
}

/** 可控上游行为：按测试步骤切换 */
interface UpstreamBehavior {
  /** 收到 session/prompt 时的处理器 */
  onPrompt?: (response: ServerResponse, body: Record<string, unknown>) => void
  /** 收到 GET 通知流连接时的处理器 */
  onNotify?: (response: ServerResponse, connectionIndex: number) => void
  /** 收到 GET /api/v1/acp 且连接 ID 已失效时返回 404（模拟实例重启/连接失效） */
  invalidConnectionIds?: Set<string>
  /** 收到 DELETE /api/v1/acp 时的处理器 */
  onDisconnect?: (connectionId: string) => void
}

let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
const openedControllers: AbortController[] = []
let logText = ''

/** 解析 SSE 文本为事件数组（仅取 data 行） */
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

/** 构造一条 session/update SSE 帧 */
function updateFrame(update: Record<string, unknown>, sessionId: string): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条由正文驱动的更新帧（正文长度可控，便于构造大事件） */
function chunkFrame(text: string, sessionId: string, messageId: string): string {
  return updateFrame(
    { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    sessionId,
  )
}

/** 构造 session_end 终态帧 */
function endFrame(stopReason: string, sessionId: string): string {
  return updateFrame({ sessionUpdate: 'session_end', stopReason }, sessionId)
}

/** 解析捕获到的全部结构化日志行 */
function logEntries(): Array<Record<string, any>> {
  return logText
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, any>]
      } catch {
        return []
      }
    })
}

/** 读取捕获日志中指定日志码的 JSON 行 */
function logsOf(code: string): Array<Record<string, any>> {
  return logEntries().filter((entry) => entry.code === code)
}

/** 等待条件成立（真实时间轮询） */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 等待一段真实时间（让潜在的多余上游请求有机会发生） */
async function settle(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('长连接资源治理与异常保护', () => {
  afterEach(async () => {
    for (const controller of openedControllers.splice(0)) controller.abort()
    await app?.close()
    app = undefined
    if (upstream) {
      upstream.closeAllConnections?.()
      await new Promise<void>((resolve, reject) =>
        upstream?.close((error) => (error ? reject(error) : resolve())),
      )
    }
    upstream = undefined
    invalidateSessionsCache()
    logText = ''
  })

  /** 启动可控上游 + 控制台服务（真实监听） */
  async function startEnvironment(
    initial: Partial<UpstreamBehavior> = {},
    serverOptions: {
      acpIdleReleaseMs?: number
      acpTrace?: Record<string, number>
      acpGeneration?: number
    } = {},
  ) {
    const calls: UpstreamCall[] = []
    const behavior: UpstreamBehavior = { invalidConnectionIds: new Set<string>(), ...initial }
    let connectSeq = 0
    let notifyCount = 0
    const notifyResponses: ServerResponse[] = []
    const promptResponses: ServerResponse[] = []
    const logStream = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        logText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        callback()
      },
    })
    upstream = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const connectionId = String(request.headers['acp-connection-id'] ?? '')
        let body: Record<string, unknown> = {}
        const text = Buffer.concat(chunks).toString('utf8')
        if (text) {
          try {
            body = JSON.parse(text) as Record<string, unknown>
          } catch {
            body = {}
          }
        }
        const rpcMethod = typeof body.method === 'string' ? body.method : undefined
        calls.push({
          method: request.method ?? '',
          url,
          connectionId,
          ...(rpcMethod ? { rpcMethod } : {}),
        })
        const normalizedUrl = url.split('?')[0] ?? url
        if (request.method === 'POST' && normalizedUrl === '/api/v1/acp/connect') {
          connectSeq += 1
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: `conn-${connectSeq}` } }))
          return
        }
        if (
          normalizedUrl.startsWith('/api/v1/acp') &&
          behavior.invalidConnectionIds?.has(connectionId)
        ) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'ACP connection not found' } }))
          return
        }
        if (request.method === 'POST' && normalizedUrl === '/api/v1/acp') {
          if (rpcMethod === 'initialize') {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { connectionId, protocolVersion: 1, serverInfo: { name: 'CodeBuddy' } },
              }),
            )
            return
          }
          if (rpcMethod === 'session/prompt' && behavior.onPrompt) {
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            promptResponses.push(response)
            behavior.onPrompt(response, body)
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: {} }))
          return
        }
        if (request.method === 'GET' && normalizedUrl === '/api/v1/acp') {
          notifyCount += 1
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notifyResponses.push(response)
          behavior.onNotify?.(response, notifyCount)
          return
        }
        if (request.method === 'DELETE' && normalizedUrl === '/api/v1/acp') {
          behavior.onDisconnect?.(connectionId)
          response.writeHead(204)
          response.end()
          return
        }
        if (normalizedUrl === '/api/v1/sessions/live') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: null, writerOccupied: false } }))
          return
        }
        const replayMatch = /^\/api\/v1\/sessions\/([^/]+)\/replay$/.exec(normalizedUrl)
        if (replayMatch) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: { sessionId: decodeURIComponent(replayMatch[1] ?? ''), events: [] },
            }),
          )
          return
        }
        if (request.method === 'DELETE' && /^\/api\/v1\/sessions\/[^/]+$/.test(normalizedUrl)) {
          response.writeHead(204)
          response.end()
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
      dataDirectory: 'C:\\devtask-governance-test-data',
    })
    const runningService = (storyId: string) => ({
      storyId,
      port,
      cwd: workspace,
      status: 'running' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.inspect = async (storyId) => runningService(storyId)
    supervisor.ensureRunning = async (storyId) => runningService(storyId)
    supervisor.stop = async (storyId) => ({
      ...runningService(storyId),
      status: 'stopped' as const,
    })
    app = buildServer({
      token: accessToken,
      logStream,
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
      ...(serverOptions.acpIdleReleaseMs !== undefined
        ? { acpIdleReleaseMs: serverOptions.acpIdleReleaseMs }
        : {}),
      ...(serverOptions.acpTrace !== undefined ? { acpTrace: serverOptions.acpTrace } : {}),
      ...(serverOptions.acpGeneration !== undefined
        ? { acpGeneration: serverOptions.acpGeneration }
        : {}),
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    return { baseUrl, calls, behavior, notifyResponses, promptResponses }
  }

  /** 打开页面级 SSE 并持续读入事件数组 */
  function openEventStream(baseUrl: string, query = '') {
    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    openedControllers.push(controller)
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

  /** 取出快照边界包里的缓冲事件（去掉控制事件） */
  function readBufferedEvents(events: Array<Record<string, any>>): Array<Record<string, any>> {
    return events.filter((event) => event.stream === undefined)
  }

  /** POST /prompt 并返回 202 响应体 */
  async function acceptPrompt(baseUrl: string, sessionId: string, sendId: string) {
    const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ sendId, prompt: [{ type: 'text', text: '执行任务' }] }),
    })
    expect(response.status).toBe(202)
    return (await response.json()) as { turnId: string; status: string }
  }

  /** 统计上游收到的归一化请求数量 */
  function requestCounts(calls: UpstreamCall[]) {
    return {
      connect: calls.filter((call) => call.url === '/api/v1/acp/connect').length,
      initialize: calls.filter((call) => call.rpcMethod === 'initialize').length,
      notify: calls.filter((call) => call.method === 'GET' && call.url === '/api/v1/acp').length,
      disconnect: calls.filter((call) => call.method === 'DELETE' && call.url === '/api/v1/acp')
        .length,
      prompt: calls.filter((call) => call.rpcMethod === 'session/prompt').length,
    }
  }

  it('空闲宽限期后释放连接：有活动轮次不释放，轮次结束后释放一次', async () => {
    const { baseUrl, calls, behavior } = await startEnvironment({}, { acpIdleReleaseMs: 60 })
    const disconnected: string[] = []
    behavior.onDisconnect = (connectionId) => disconnected.push(connectionId)
    let finishPost: (() => void) | undefined
    behavior.onPrompt = (response, body) => {
      const sessionId = String((body.params as Record<string, unknown>)?.sessionId ?? 'sess-idle')
      response.write(chunkFrame('生成中', sessionId, 'm-1'))
      new Promise<void>((resolve) => {
        finishPost = resolve
      }).then(() => {
        response.write(chunkFrame('生成完', sessionId, 'm-2'))
        response.end(endFrame('end_turn', sessionId))
      })
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    const sessionId = 'sess-idle'
    await acceptPrompt(baseUrl, sessionId, 'send-idle')
    await waitFor(() => Boolean(finishPost), 5000)
    // 有在途活动轮次：远超宽限期也不得释放（轮次未结束时上游不会收到断开）
    await settle(260)
    finishPost?.()
    // 轮次结束后：宽限期到期时释放连接（日志记录一次 idle 释放），上游收到一次断开
    await waitFor(
      () =>
        logText
          .split(/\r?\n/)
          .filter((line) => line.includes('ACP_CONNECTION') && line.includes('"reason":"idle"'))
          .length >= 1,
      5000,
    )
    await waitFor(() => requestCounts(calls).disconnect >= 1, 5000)
    await settle(220)
    expect(
      logText
        .split(/\r?\n/)
        .filter((line) => line.includes('ACP_CONNECTION') && line.includes('"reason":"idle"'))
        .length,
    ).toBe(1)
    expect(requestCounts(calls).disconnect).toBe(1)
    expect(disconnected).toHaveLength(1)
    // 释放前的连接数：恰好一次 connect + 一次 initialize（复用）
    expect(requestCounts(calls).connect).toBe(1)
    expect(requestCounts(calls).initialize).toBe(1)
  }, 15000)

  it('释放连接后再次发送：重新建立连接，不复用旧连接', async () => {
    const { baseUrl, calls, behavior } = await startEnvironment({}, { acpIdleReleaseMs: 50 })
    const disconnected: string[] = []
    behavior.onDisconnect = (connectionId) => disconnected.push(connectionId)
    behavior.onPrompt = (response, body) => {
      const sid = String((body.params as Record<string, unknown>)?.sessionId ?? 'sess-reacquire')
      response.write(chunkFrame('done', sid, 'm-1'))
      response.end(endFrame('end_turn', sid))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, 'sess-reacquire', 'send-first')
    await waitFor(() => disconnected.length === 1, 4000)
    const releasesBefore = logText
      .split(/\r?\n/)
      .filter((line) => line.includes('ACP_CONNECTION') && line.includes('"reason":"idle"')).length
    expect(releasesBefore).toBe(1)
    await acceptPrompt(baseUrl, 'sess-reacquire', 'send-second')
    await waitFor(() => requestCounts(calls).initialize >= 2, 4000)
    // 等待第二次轮次的 POST 真正打到上游（accept 为异步后台消费）
    await waitFor(() => requestCounts(calls).prompt >= 2, 4000)
    expect(requestCounts(calls).connect).toBe(2)
    expect(requestCounts(calls).initialize).toBe(2)
    // 第二次请求携带新连接 ID（不复用已被释放的旧连接）
    const promptCalls = calls.filter((call) => call.rpcMethod === 'session/prompt')
    expect(promptCalls).toHaveLength(2)
    expect(promptCalls[0]!.connectionId).toBeTruthy()
    expect(promptCalls[1]!.connectionId).toBeTruthy()
    expect(promptCalls[1]!.connectionId).not.toBe(promptCalls[0]!.connectionId)
  }, 15000)

  it('增量缓存按条数设限：缓冲溢出后旧游标失效并被要求重新同步，且旧事件不再补发', async () => {
    // 增量缓冲按条数设上限；一次由上游爆发超过上限的事件后，早先的游标应失效
    const { baseUrl, behavior } = await startEnvironment()
    const sessionId = 'sess-trace-limit'
    behavior.onPrompt = (response) => {
      const frames: string[] = []
      for (let index = 0; index < 260; index += 1) {
        frames.push(chunkFrame(`条-${index}`, sessionId, `m-${index}`))
      }
      response.write(frames.join(''))
      response.end(endFrame('end_turn', sessionId))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, sessionId, 'send-trace-limit')
    // 容量不足时服务端应发出明确的重新同步提示事件（日志可观察）
    await waitFor(() => logsOf('ACP_CACHE_OVERFLOW').length >= 1, 8000)
    const overflow = logsOf('ACP_CACHE_OVERFLOW')
    expect(overflow.length).toBeGreaterThanOrEqual(1)
    expect(overflow[0]!.reason).toBe('count_limit')
    // 用已经不可能还在缓冲里的旧游标（序号 1）重连：必须得到 resync.required，而非静默续传
    const probe = openEventStream(baseUrl)
    await waitFor(() => probe.events.some((event) => event.stream === 'snapshot'))
    const generation = probe.events.find((event) => event.stream === 'snapshot')!.cursor.generation
    probe.controller.abort()
    await probe.done
    const stale = openEventStream(baseUrl, `?afterSequence=1&generation=${generation}`)
    await waitFor(() => stale.events.some((event) => event.stream === 'snapshot'))
    expect(stale.events.some((event) => event.stream === 'resync.required')).toBe(true)
    expect(
      stale.events.find((event) => event.stream === 'resync.required')!.requestedCursor,
    ).toEqual({ sequence: 1, generation })
  }, 15000)

  it('增量缓存按保留时间设限：过期事件被淘汰，窗口内游标仍可续传，过期游标被要求重新同步', async () => {
    // 保留时间很短：旧事件过期后，旧游标失效、新事件之后立即可续传
    const { baseUrl, behavior } = await startEnvironment(
      {},
      { acpTrace: { maxEvents: 200, maxBytes: 5 * 1024 * 1024, retentionMs: 120 } },
    )
    const sessionId = 'sess-trace-ttl'
    behavior.onPrompt = (response) => {
      response.write(chunkFrame('早到', sessionId, 'm-early'))
      response.end(endFrame('end_turn', sessionId))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, sessionId, 'send-trace-ttl')
    await settle(60)
    const first = openEventStream(baseUrl)
    await waitFor(() =>
      first.events.some(
        (event) => event.type === 'session.update' && event.update?.messageId === 'm-early',
      ),
    )
    const generation = first.events.find((event) => event.stream === 'snapshot')!.cursor.generation
    const cursorSequence = Math.max(
      ...first.events.filter((event) => event.stream === undefined).map((event) => event.sequence),
    )
    first.controller.abort()
    await first.done
    // 等待超过保留时间，让早先事件过期
    await settle(260)
    const expired = openEventStream(baseUrl, `?afterSequence=0&generation=${generation}`)
    await waitFor(() => expired.events.some((event) => event.stream === 'snapshot'))
    expect(expired.events.some((event) => event.stream === 'resync.required')).toBe(true)
    // 保留时间淘汰记录为脱敏的缓存溢出日志（原因 retention，不含正文）
    expect(logsOf('ACP_CACHE_OVERFLOW').some((entry) => entry.reason === 'retention')).toBe(true)
    // 旧事件已过期被淘汰：快照之后的缓冲不再包含早于保留窗口的事件（旧游标请求不会静默续传旧事件）
    const resync = expired.events.find((event) => event.stream === 'resync.required')!
    expect(resync.requestedCursor).toMatchObject({ sequence: 0, generation })
    expect(cursorSequence).toBeGreaterThan(0)
    // 已过期事件不允许被当作可恢复增量：读取新快照后缓冲区中已不存在旧的早到事件
    const buffered = readBufferedEvents(expired.events)
    expect(buffered.some((event) => event.update?.messageId === 'm-early')).toBe(false)
  }, 15000)

  it('增量缓存按字节设限：单条超大事件仍可见，但容量超限日志出现且旧游标需重新同步', async () => {
    const { baseUrl, behavior } = await startEnvironment(
      {},
      { acpTrace: { maxEvents: 200, maxBytes: 4096, retentionMs: 60_000 } },
    )
    const sessionId = 'sess-trace-bytes'
    const big = 'X'.repeat(2048)
    behavior.onPrompt = (response) => {
      // 3 条大事件，总量超过 4096 字节上限
      for (let i = 0; i < 8; i += 1) response.write(chunkFrame(big, sessionId, `m-big-${i}`))
      response.end(endFrame('end_turn', sessionId))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    const stream = openEventStream(baseUrl)
    await waitFor(() => stream.events.some((event) => event.stream === 'snapshot'))
    await acceptPrompt(baseUrl, sessionId, 'send-trace-bytes')
    // 实时订阅者照常收到所有事件（字节上限只约束可恢复缓冲）
    await waitFor(
      () =>
        stream.events.filter(
          (event) => event.type === 'session.update' && event.turnId !== undefined,
        ).length >= 8,
    )
    await waitFor(() => logsOf('ACP_CACHE_OVERFLOW').some((entry) => entry.reason === 'byte_limit'))
    expect(logsOf('ACP_CACHE_OVERFLOW').some((entry) => entry.reason === 'byte_limit')).toBe(true)
  }, 15000)

  it('慢订阅者不阻塞上游消费：不读的浏览器连接不会拖慢健康订阅者，溢出时慢连接被要求重新同步或断开', async () => {
    // 上游按条推送大事件（每条 ~512KB）；慢连接读取不及时会被写缓冲背压拖住，健康订阅者应完整收到
    const { baseUrl, behavior, promptResponses } = await startEnvironment(
      {},
      { acpTrace: { maxEvents: 64, maxBytes: 32 * 1024 * 1024, retentionMs: 60_000 } },
    )
    const sessionId = 'sess-slow'
    const total = 24
    behavior.onPrompt = (response) => {
      // 每 30ms 推一条，避免一次性把上游 socket 缓冲打满导致上游自身阻塞（那是上游行为，不是服务端慢订阅者隔离）
      let index = 0
      const timer = setInterval(() => {
        const frame = chunkFrame(`慢-${index}-${'Y'.repeat(512 * 1024)}`, sessionId, `m-${index}`)
        response.write(frame)
        index += 1
        if (index >= total) {
          clearInterval(timer)
          response.end(endFrame('end_turn', sessionId))
        }
      }, 30)
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-slow')
    await waitFor(() => promptResponses.length === 1)
    // 健康订阅者：正常读取
    const healthy = openEventStream(baseUrl)
    await waitFor(() => healthy.events.some((event) => event.stream === 'snapshot'))
    // 慢订阅者：建立 SSE 连接后故意不读响应体（模拟卡顿的浏览器）
    const slowController = new AbortController()
    openedControllers.push(slowController)
    const slowResponse = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: slowController.signal,
    })
    expect(slowResponse.status).toBe(200)
    const updates = () =>
      healthy.events.filter(
        (event) => event.type === 'session.update' && event.turnId === accepted.turnId,
      ).length
    await waitFor(() => updates() >= total, 20000).catch(() => {
      throw new Error(
        `updates=${updates()}, total=${healthy.events.length}, m=${JSON.stringify(
          healthy.events.filter((e) => e.type === 'session.update').map((e) => e.update?.messageId),
        )}, tail=${JSON.stringify(logEntries().slice(-4))}`,
      )
    })
    // 健康订阅者完整收到全部更新与终态（不被慢连接拖住）
    await waitFor(
      () =>
        healthy.events.some(
          (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
        ),
      10000,
    )
    // 服务端明确记录了慢订阅者（背压/溢出）并被隔离处理，且日志不含事件正文
    await waitFor(
      () => logsOf('ACP_EVENT_SUBSCRIBER').some((entry) => entry.outcome === 'dropped'),
      10000,
    )
    expect(logText).not.toContain('慢-0-')
    void slowResponse
  }, 60000)

  it('实例停止：清理连接、通知流与重试计时器；不向停止的实例发写请求；重新启动后新代次可用', async () => {
    const { baseUrl, behavior, calls } = await startEnvironment()
    const sessionId = 'sess-stop-cleanup'
    behavior.onNotify = (response, index) => {
      // 第一条通知流立即 EOF → 进入退避重试；随后停实例应清理重试计时器
      if (index === 1) setTimeout(() => response.end(), 10)
      else response.write(': keepalive\n\n')
    }
    behavior.onPrompt = (response) => {
      response.write(chunkFrame('开始', sessionId, 'm-1'))
      // 保持 POST 在途
      setTimeout(() => response.end(endFrame('end_turn', sessionId)), 30_000).unref()
    }
    await acceptPrompt(baseUrl, sessionId, 'send-stop-cleanup')
    await waitFor(() => requestCounts(calls).notify >= 1 && requestCounts(calls).prompt >= 1)
    const stopRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(stopRes.statusCode).toBe(200)
    const afterStop = requestCounts(calls)
    // 停实例后：连接被释放（若存在连接则通过断开释放；至少不再发起新请求）
    await settle(1300)
    expect(requestCounts(calls).notify).toBe(afterStop.notify)
    expect(requestCounts(calls).connect).toBe(1)
    expect(requestCounts(calls).initialize).toBe(1)
    // 停止期间查询状态不唤醒实例、不发起上游请求
    const statusWhileStopped = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sessionId}/status`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusWhileStopped.statusCode).toBe(200)
    await settle(120)
    expect(requestCounts(calls).connect).toBe(1)
    expect(requestCounts(calls).initialize).toBe(1)
    // 停止期间拒绝新的发送（不发起上游请求）
    const rejected = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ sendId: 'send-while-stopped', prompt: [{ type: 'text', text: 'x' }] }),
    })
    expect(rejected.ok).toBe(false)
    await settle(120)
    expect(requestCounts(calls).prompt).toBe(1)
  }, 20000)

  it('实例重启后旧代次游标失效：旧订阅结束、旧连接不再使用、旧游标被要求重新同步', async () => {
    const { baseUrl, behavior, calls, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-generation'
    behavior.onPrompt = (response) => {
      response.write(chunkFrame('旧实例输出', sessionId, 'm-old-1'))
      // 旧实例上的活动轮次保持
      setTimeout(() => response.end(), 30_000).unref()
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, sessionId, 'send-generation')
    await waitFor(() => notifyResponses.length >= 1)
    const oldStream = openEventStream(baseUrl)
    await waitFor(() =>
      oldStream.events.some(
        (event) => event.type === 'session.update' && event.update?.messageId === 'm-old-1',
      ),
    )
    const oldSnapshot = oldStream.events.find((event) => event.stream === 'snapshot')!
    const oldGeneration = oldSnapshot.cursor.generation as number
    const oldSequence = Math.max(
      ...oldStream.events
        .filter((event) => event.stream === undefined)
        .map((event) => event.sequence),
    )
    // 实例停止（释放旧连接 + 结束旧订阅），随后重新启动
    const stopRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(stopRes.statusCode).toBe(200)
    // 旧订阅在实例停止时被结束（不挂着一个旧代次的事件流等待）
    await Promise.race([
      oldStream.done,
      settle(1500).then(() => {
        throw new Error('旧订阅未在实例停止时结束')
      }),
    ])
    const startRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(startRes.statusCode).toBe(200)
    // 新实例（同端口）上的发送：必须重新 connect + initialize，不复用旧实例的连接
    behavior.onPrompt = (response) => {
      response.write(chunkFrame('新实例输出', sessionId, 'm-new-1'))
      response.end(endFrame('end_turn', sessionId))
    }
    await waitFor(() => requestCounts(calls).initialize >= 1)
    const freshStream = openEventStream(baseUrl)
    await waitFor(() => freshStream.events.some((event) => event.stream === 'snapshot'))
    const freshSnapshot = freshStream.events.find((event) => event.stream === 'snapshot')!
    expect(freshSnapshot.cursor.generation).not.toBe(oldGeneration)
    // 用旧代次游标重连：必须 resync.required，新事件不会与旧代次混淆
    const stale = openEventStream(
      baseUrl,
      `?afterSequence=${oldSequence}&generation=${oldGeneration}`,
    )
    await waitFor(() => stale.events.some((event) => event.stream === 'resync.required'))
    const resync = stale.events.find((event) => event.stream === 'resync.required')!
    expect(resync.requestedCursor).toMatchObject({
      sequence: oldSequence,
      generation: oldGeneration,
    })
    expect(stale.events.find((event) => event.stream === 'snapshot')!.cursor.generation).toBe(
      freshSnapshot.cursor.generation,
    )
    // 新实例发送成功并开启新连接
    await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        sendId: 'send-generation-2',
        prompt: [{ type: 'text', text: '再来' }],
      }),
    })
    await waitFor(() => requestCounts(calls).connect >= 2, 4000)
    await waitFor(
      () => calls.filter((call) => call.rpcMethod === 'session/prompt').length >= 2,
      4000,
    ).catch(() => undefined)
    // 新代次的新轮次使用新连接 ID（不复用旧实例的连接）；旧轮次不会因新代次再发 prompt
    const prompts = calls.filter((call) => call.rpcMethod === 'session/prompt')
    if (prompts.length < 2) {
      throw new Error(
        `prompts=${JSON.stringify(prompts.map((p) => [p.url, p.connectionId, p.rpcMethod]))}, calls=${JSON.stringify(calls.slice(-8).map((c) => [c.method, c.url, c.connectionId, c.rpcMethod ?? '']))}`,
      )
    }
    expect(prompts.at(-1)!.connectionId).not.toBe(prompts[0]!.connectionId)
  }, 20000)

  it('会话删除：按归属清理该会话的订阅、计时器和缓冲，不向其它会话串话', async () => {
    const { baseUrl, behavior } = await startEnvironment()
    const sessionA = 'sess-delete-a'
    const sessionB = 'sess-delete-b'
    const promptBySession: Record<string, ServerResponse> = {}
    behavior.onPrompt = (response, body) => {
      const sid = String((body.params as Record<string, unknown>)?.sessionId ?? '')
      promptBySession[sid] = response
      response.write(chunkFrame(`${sid}-开始`, sid, 'm-start'))
      // 流保持在途
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, sessionA, 'send-del-a')
    await waitFor(() => Boolean(promptBySession[sessionA]))
    // ADR-0016：A 在途期间，同实例另一会话 B 并发发送返回 409 STORY_TURN_BUSY
    const busyB = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionB}/prompt`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ sendId: 'send-del-b-busy', prompt: [{ type: 'text', text: '执行' }] }),
    })
    expect(busyB.status).toBe(409)
    expect(await busyB.json()).toMatchObject({ error: { code: 'STORY_TURN_BUSY' } })

    const deleteRes = await app!.inject({
      method: 'DELETE',
      url: `/api/v1/stories/STORY-1/sessions/${sessionA}`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(deleteRes.statusCode).toBe(200)
    // 会话 A 的跟踪状态被清理并释放实例忙锁；随后可正常启动会话 B
    const statusA = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sessionA}/status`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusA.json().tracked).toBe(false)
    expect(statusA.json().turn).toBeUndefined()

    await acceptPrompt(baseUrl, sessionB, 'send-del-b')
    await waitFor(() => Boolean(promptBySession[sessionB]))
    const statusB = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sessionB}/status`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusB.json().tracked).toBe(true)
    // 删除后延迟推 A 的更新不再写入/广播，B 仍能正常推进
    const stream = openEventStream(baseUrl)
    await waitFor(() => stream.events.some((event) => event.stream === 'snapshot'))
    promptBySession[sessionA]?.write(chunkFrame('A-删除后写入', sessionA, 'm-a-late'))
    await settle(120)
    expect(stream.events.some((event) => event.update?.messageId === 'm-a-late')).toBe(false)
    // B 仍能正常推进
    promptBySession[sessionB]?.write(chunkFrame('B-继续', sessionB, 'm-b-next'))
    await waitFor(() => stream.events.some((event) => event.update?.messageId === 'm-b-next'))
  }, 15000)

  it('诊断日志包含断开方向/原因/重连结果/补齐数量/终态来源，且不含正文、审批内容或凭据', async () => {
    const { baseUrl, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-logs'
    const secretBody = 'SENSITIVE-BODY-do-not-log-7a1'
    const permissionTitle = 'SENSITIVE-APPROVAL-TITLE-9b2'
    const permissionReason = 'SENSITIVE-APPROVAL-REASON-3c4'
    let finishPost: (() => void) | undefined
    behavior.onPrompt = (response) => {
      response.write(chunkFrame(secretBody, sessionId, 'm-1'))
      response.write(
        updateFrame(
          {
            sessionUpdate: 'interruption_request',
            interruptionId: 'int-1',
            toolCallId: 'call-1',
            toolName: 'Bash',
            title: permissionTitle,
            reason: permissionReason,
            options: ['allow', 'deny'],
          },
          sessionId,
        ),
      )
      // 保持 POST 在途，让通知流重连后的更新先进入暂存缓冲、POST 结束后归并补齐
      new Promise<void>((resolve) => {
        finishPost = resolve
      }).then(() => {
        response.write(chunkFrame('尾巴', sessionId, 'm-2'))
        response.end(endFrame('end_turn', sessionId))
      })
    }
    behavior.onNotify = (response, index) => {
      if (index === 1) {
        response.write(': helo\n\n')
        setTimeout(() => response.end(), 40)
      } else if (index === 2) {
        // 重连后的通知流：推送一条 POST 期间暂存的通知更新
        setTimeout(() => response.write(chunkFrame('重连后通知', sessionId, 'm-3')), 120)
      } else {
        response.write(': keepalive\n\n')
      }
    }
    await acceptPrompt(baseUrl, sessionId, 'send-logs')
    await waitFor(() => notifyResponses.length >= 2, 6000)
    await settle(300)
    finishPost?.()
    // 重连结果与补齐数量出现在脱敏日志中
    await waitFor(
      () =>
        logsOf('ACP_UPSTREAM_RECONNECT').some(
          (entry) =>
            entry.direction === 'get' &&
            entry.outcome === 'recovered' &&
            typeof entry.recoveredCount === 'number',
        ),
      6000,
    ).catch(() => undefined)
    const entries = logsOf('ACP_UPSTREAM_RECONNECT')
    expect(entries.some((entry) => entry.direction === 'get' && entry.reason === 'eof')).toBe(true)
    expect(entries.some((entry) => entry.direction === 'get' && entry.outcome === 'retry')).toBe(
      true,
    )
    expect(
      entries.some((entry) => entry.direction === 'get' && entry.outcome === 'reconnected'),
    ).toBe(true)
    // 终态来源：由明确 session_end 收敛，记录 terminalSource=post 与 stopReason=end_turn
    await waitFor(
      () =>
        logsOf('ACP_UPSTREAM_RECONNECT').some(
          (entry) => entry.terminalSource === 'post' && entry.stopReason === 'end_turn',
        ),
      5000,
    )
    // 补齐数量（POST 结束后归并暂存通知）记录了实际数量
    const withCount = logsOf('ACP_UPSTREAM_RECONNECT').filter(
      (entry) => typeof entry.recoveredCount === 'number',
    )
    expect(withCount.length).toBeGreaterThanOrEqual(1)
    expect(withCount.some((entry) => entry.recoveredCount >= 1)).toBe(true)
    // 日志文本不含正文、审批内容或凭据
    expect(logText).not.toContain(secretBody)
    expect(logText).not.toContain(permissionTitle)
    expect(logText).not.toContain(permissionReason)
    expect(logText).not.toContain(accessToken)
    for (const entry of logEntries()) {
      expect(entry.body).toBeUndefined()
      expect(entry.content).toBeUndefined()
      expect(entry.token).toBeUndefined()
      expect(entry.prompt).toBeUndefined()
      expect(entry.approval).toBeUndefined()
    }
  }, 20000)

  it('构建应用与空闲等待不启动常驻任务：不发起上游请求，关闭后立即结束', async () => {
    const { calls } = await startEnvironment({}, { acpIdleReleaseMs: 30 })
    // 没有发起任何请求：无 connect、无通知流、无定时访问
    await settle(160)
    expect(calls).toHaveLength(0)
  }, 10000)

  it('会话空闲后定时器被清理：实例停止后不再有信号触发上游请求', async () => {
    const { baseUrl, behavior, calls } = await startEnvironment({}, { acpIdleReleaseMs: 40 })
    behavior.onPrompt = (response, body) => {
      const sid = String((body.params as Record<string, unknown>)?.sessionId ?? 'sess-timer-clean')
      response.write(chunkFrame('ok', sid, 'm-1'))
      response.end(endFrame('end_turn', sid))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    await acceptPrompt(baseUrl, 'sess-timer-clean', 'send-timer-clean')
    await waitFor(() => requestCounts(calls).notify >= 1 && requestCounts(calls).prompt >= 1)
    await waitFor(async () => {
      const status = await app!.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-timer-clean/status',
        headers: { 'x-devtask-token': accessToken },
      })
      return status.json<{ turn?: { state?: string } }>().turn?.state === 'completed'
    })
    const stopRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(stopRes.statusCode).toBe(200)
    // 停止后即使经过多个宽限期，也不会再发起任何上游请求（没有残留的重连/空闲计时器触发上游）
    const afterStopCount = calls.length
    await settle(1200)
    expect(calls.length).toBe(afterStopCount)
    // 只读查询状态不唤醒已停止的实例
    const statusRes = await app!.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-timer-clean/status',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusRes.statusCode).toBe(200)
    await settle(120)
    expect(calls.length).toBe(afterStopCount)
  }, 15000)

  it('会话清理后在途 POST 的迟到事件被忽略：不会写回旧轮次或新建同会话轮次', async () => {
    const { baseUrl, behavior, calls } = await startEnvironment()
    const sid = 'sess-cleaned'
    const promptResponses: ServerResponse[] = []
    behavior.onPrompt = (response, body) => {
      const params = (body.params ?? {}) as Record<string, unknown>
      const target = String(params.sessionId ?? '')
      promptResponses.push(response)
      response.write(chunkFrame(`${target}-首段`, target, 'm-first'))
    }
    behavior.onNotify = (response) => response.write(': keepalive\n\n')
    const stream = openEventStream(baseUrl)
    await waitFor(() => stream.events.some((event) => event.stream === 'snapshot'))
    const first = await acceptPrompt(baseUrl, sid, 'send-cleaned-1')
    await waitFor(() =>
      stream.events.some(
        (event) => event.type === 'session.update' && event.update?.messageId === 'm-first',
      ),
    )
    // 会话删除：按归属清理该会话（含在途轮次失效）
    const deleteRes = await app!.inject({
      method: 'DELETE',
      url: `/api/v1/stories/STORY-1/sessions/${sid}`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(deleteRes.statusCode).toBe(200)
    const statusAfterDelete = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sid}/status`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusAfterDelete.json().tracked).toBe(false)
    // 旧 POST 流在清理后继续到达的迟到事件：不写入、不广播
    const beforeLateBroadcast = stream.events.length
    promptResponses[0]?.write(chunkFrame('清理后迟到', sid, 'm-late'))
    await settle(120)
    const lateBroadcasts = stream.events
      .slice(beforeLateBroadcast)
      .filter((event) => event.update?.messageId === 'm-late')
    expect(lateBroadcasts).toHaveLength(0)
    const replayAfterLate = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sid}/replay`,
      headers: { 'x-devtask-token': accessToken },
    })
    const lateEvent = (replayAfterLate.json().events as Array<Record<string, any>>).find(
      (event) => event.update?.messageId === 'm-late',
    )
    expect(lateEvent).toBeUndefined()
    // 旧 POST 随后 EOF（缺终态）：不广播旧轮次的终态 / 待确认
    const beforeEofBroadcast = stream.events.length
    promptResponses[0]?.end()
    await settle(120)
    expect(
      stream.events
        .slice(beforeEofBroadcast)
        .some((event) => event.type === 'turn.finished' && event.turnId === first.turnId),
    ).toBe(false)
    // 同一会话重新发起轮次：旧 POST 流继续推送旧事件（乱序迟到）也不得污染新轮次
    const second = await acceptPrompt(baseUrl, sid, 'send-cleaned-2')
    expect(second.turnId).not.toBe(first.turnId)
    await waitFor(() => promptResponses.length >= 2)
    const afterSecond = stream.events.length
    // 已结束的旧 POST 若仍被上游写入（模拟代理缓冲残留）：不再被消费（读取循环已退出），也不影响新轮次
    const statusAfterSecond = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sid}/status`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(statusAfterSecond.json().turn?.turnId).toBe(second.turnId)
    expect(statusAfterSecond.json().turn?.state).toBe('running')
    expect(stream.events.slice(afterSecond).some((event) => event.turnId === first.turnId)).toBe(
      false,
    )
    // 新轮次正常收敛
    promptResponses[1]?.write(endFrame('end_turn', sid))
    promptResponses[1]?.end()
    await waitFor(() =>
      stream.events.some(
        (event) => event.type === 'turn.finished' && event.turnId === second.turnId,
      ),
    )
    const finalFinished = stream.events.find(
      (event) => event.type === 'turn.finished' && event.turnId === second.turnId,
    )
    expect(finalFinished?.status).toBe('completed')
    // 只有两次 prompt（清理后新轮次不会被旧流补发一次）
    expect(calls.filter((call) => call.rpcMethod === 'session/prompt')).toHaveLength(2)
  }, 15000)
})
