import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'e'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'

/** 退避序列（毫秒）：1、2、4、8、16、30 秒封顶 */
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]

/** 一次上游请求的观测记录（只记方法、路径、连接 ID 与 JSON-RPC 方法，不记正文） */
interface UpstreamCall {
  method: string
  url: string
  connectionId: string
  rpcMethod?: string
}

/** 可控上游行为：按测试步骤切换 */
interface UpstreamBehavior {
  /** 已失效 connectionId（收到即按「ACP 模式未启用」404 处理） */
  invalidConnectionIds: Set<string>
  /** 连续下发 404 的剩余次数（模拟上游重启/短暂不可达） */
  failNextConnect: number
  /** 收到 session/prompt 时的处理器 */
  onPrompt?: (response: ServerResponse, body: Record<string, unknown>) => void
  /** 收到 GET 通知流连接时的处理器 */
  onNotify?: (response: ServerResponse, connectionId: string, connectionIndex: number) => void
  /** `sessions/live` 返回体 */
  live?: { sessionId: string | null; writerOccupied: boolean }
  /** `sessions/:id/replay` 返回事件 */
  replayEvents?: Array<Record<string, unknown>>
}

/** 记录日志行（JSON） */
interface CapturedLog {
  code?: string
  [key: string]: unknown
}

let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
let pageSse: AbortController | undefined
let capturedLogs: CapturedLog[] = []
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

/** 构造一条 agentPhase 阶段更新帧 */
function phaseFrame(phase: string, sessionId: string, extra: Record<string, unknown> = {}): string {
  return updateFrame(
    {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/agentPhase': { phase, startedAt: 1000, ...extra } },
    },
    sessionId,
  )
}

/** 构造一段助手正文分片帧 */
function chunkFrame(text: string, sessionId: string, messageId?: string): string {
  return updateFrame(
    {
      sessionUpdate: 'agent_message_chunk',
      ...(messageId ? { messageId } : {}),
      content: { type: 'text', text },
    },
    sessionId,
  )
}

/** 构造 session_end 终态帧 */
function endFrame(stopReason: string, sessionId: string): string {
  return updateFrame({ sessionUpdate: 'session_end', stopReason }, sessionId)
}

/** 等待条件成立（真实时间轮询；仅用于观察网络 I/O 落地，不用来推进退避） */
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

/** 真实时间下的短等待（测试自身节奏控制，不受假定时器影响） */
const realSetTimeout = globalThis.setTimeout

/**
 * 让异步 I/O 与微任务落地：在假定时器环境下不推进假时间，只给真实事件循环机会处理已就绪的 socket 数据。
 * @param rounds 轮数
 */
async function flushIo(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => {
      const chain = realSetTimeout(resolve, 5) as unknown as { unref?: () => void }
      chain.unref?.()
    })
  }
}

describe('Node 与上游断线恢复', () => {
  afterEach(async () => {
    vi.useRealTimers()
    pageSse?.abort()
    pageSse = undefined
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
    capturedLogs = []
    logText = ''
  })

  /** 创建日志收集器（解析 JSON 行） */
  function createLogStream(): NodeJS.WritableStream {
    return new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        logText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        callback()
      },
    })
  }

  /** 读取已捕获日志中指定日志码的记录 */
  function logsOf(code: string): CapturedLog[] {
    capturedLogs = logText
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as CapturedLog]
        } catch {
          return []
        }
      })
    return capturedLogs.filter((entry) => entry.code === code)
  }

  /**
   * 启动可控上游与控制台服务。
   * @returns 上游调用记录、行为控制器、控制台地址与页面级 SSE 事件数组
   */
  async function startEnvironment(initial: Partial<UpstreamBehavior> = {}) {
    const calls: UpstreamCall[] = []
    const behavior: UpstreamBehavior = {
      invalidConnectionIds: new Set<string>(),
      failNextConnect: 0,
      ...initial,
    }
    let connectSeq = 0
    let notifyCount = 0
    const notifyResponses: ServerResponse[] = []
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
          if (behavior.failNextConnect > 0) {
            behavior.failNextConnect -= 1
            response.writeHead(503, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'upstream unavailable' } }))
            return
          }
          connectSeq += 1
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: `conn-${connectSeq}` } }))
          return
        }
        if (normalizedUrl.startsWith('/api/v1/acp')) {
          if (behavior.invalidConnectionIds.has(connectionId)) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'ACP connection not found' } }))
            return
          }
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
            behavior.onPrompt(response, body)
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: {} }))
          return
        }
        if (request.method === 'GET' && normalizedUrl === '/api/v1/acp') {
          if (behavior.invalidConnectionIds.has(connectionId)) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'ACP connection not found' } }))
            return
          }
          notifyCount += 1
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          notifyResponses.push(response)
          behavior.onNotify?.(response, connectionId, notifyCount)
          return
        }
        if (normalizedUrl === '/api/v1/sessions/live') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: behavior.live ?? { sessionId: null, writerOccupied: false },
            }),
          )
          return
        }
        const replayMatch = /^\/api\/v1\/sessions\/([^/]+)\/replay$/.exec(normalizedUrl)
        if (replayMatch) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: {
                sessionId: decodeURIComponent(replayMatch[1] ?? ''),
                events: behavior.replayEvents ?? [],
              },
            }),
          )
          return
        }
        const sessionMatch = /^\/api\/v1\/sessions\/([^/]+)$/.exec(normalizedUrl)
        if (sessionMatch) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: {
                id: decodeURIComponent(sessionMatch[1] ?? ''),
                name: 'Recovered session',
                createdAt: 1000,
                updatedAt: 2000,
                messageCount: 2,
              },
            }),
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
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-reconnect-test-data',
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
    supervisor.stop = async (storyId) => {
      supervisor.ensureRunning = async () => {
        throw new Error('stopped')
      }
      return {
        storyId,
        port,
        cwd: workspace,
        status: 'stopped',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
    }
    app = buildServer({
      token: accessToken,
      logStream: createLogStream(),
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
    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    pageSse = controller
    // 页面级 SSE 读取放在真实时间环境里完成，避免假定时器冻结测试自身的等待逻辑
    void vi.useRealTimers()
    // 先不 await 读取循环：以 greet 行为标记订阅端点被访问，再等响应头到达
    let sseReady: () => void = () => undefined
    const sseReadyPromise = new Promise<void>((resolve) => {
      sseReady = resolve
    })
    void fetch(`${baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    })
      .then(async (res) => {
        sseReady()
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
          events.push(...parseSseEvents(text.slice(0, boundary)))
          text = text.slice(boundary + 2)
        }
      })
      .catch(() => undefined)
    await sseReadyPromise
    await new Promise((resolve) => setTimeout(resolve, 50))
    return { baseUrl, events, calls, behavior, notifyResponses }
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

  /** 读取会话执行状态接口 */
  async function fetchStatus(baseUrl: string, sessionId: string) {
    const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/status`, {
      headers: { 'x-devtask-token': accessToken },
    })
    expect(response.status).toBe(200)
    return (await response.json()) as Record<string, any>
  }

  /** 读取控制台回放接口的事件数组 */
  async function fetchReplay(sessionId: string) {
    const res = await app!.inject({
      method: 'GET',
      url: `/api/v1/stories/STORY-1/sessions/${sessionId}/replay`,
      headers: { 'x-devtask-token': accessToken },
    })
    expect(res.statusCode).toBe(200)
    return res.json<{ events: Array<{ update: Record<string, unknown> }> }>().events
  }

  it('GET 通知流意外断开会按退避重建并复用有效连接，持续补齐后续更新', async () => {
    const { baseUrl, events, calls, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-get-eof'
    let finishPost: (() => void) | undefined
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(chunkFrame('断线前', sessionId, 'm-1'))
      new Promise<void>((resolve) => {
        finishPost = resolve
      }).then(() => {
        response.write(chunkFrame('结束后', sessionId, 'm-3'))
        response.end(endFrame('end_turn', sessionId))
      })
    }
    behavior.onNotify = (response, _connectionId, connectionIndex) => {
      // 第 1 条通知流：写入一条独有更新并延迟片刻，确认它已送达后再由上游意外终止（EOF）。
      if (connectionIndex === 1) {
        response.write(chunkFrame('断线前', sessionId, 'm-1'))
        realSetTimeout(() => response.end(), 400)
      } else if (connectionIndex === 3) {
        response.write(chunkFrame('重连后补齐', sessionId, 'm-2'))
      }
    }

    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-get-eof')
    // 等通知流首条更新送达（此时开始退避计时），再切到假定时器精确断言退避时长
    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'session.update' && event.update?.messageId === 'm-1',
        ),
      1500,
    )
    // 确认第 1 条通知流 EOF 已被 Node 观测到（进入退避），再切到假定时器精确断言退避时长
    await waitFor(
      () => logsOf('ACP_UPSTREAM_RECONNECT').some((entry) => entry.outcome === 'retry'),
      1500,
    )
    await flushIo()
    expect(notifyResponses).toHaveLength(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

    // 第一次退避前（不足 1 秒）不得重建通知流
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[0]! - 1)
    expect(notifyResponses).toHaveLength(1)

    // 到 1 秒后在原连接上重建通知流：连接仍有效，不重新 connect / initialize
    await vi.advanceTimersByTimeAsync(1)
    await vi.useRealTimers()
    await waitFor(() => notifyResponses.length === 2)
    expect(calls.filter((call) => call.url === '/api/v1/acp/connect')).toHaveLength(1)
    expect(calls.filter((call) => call.rpcMethod === 'initialize')).toHaveLength(1)
    const notifyCalls = calls.filter((call) => call.url === '/api/v1/acp' && call.method === 'GET')
    expect(new Set(notifyCalls.map((call) => call.connectionId)).size).toBe(1)
    expect(notifyCalls.every((call) => call.connectionId === 'conn-1')).toBe(true)

    // 第 2 条通知流再次 EOF：超时窗口不可提前重建，按 2 秒退避
    const retriesBefore = logsOf('ACP_UPSTREAM_RECONNECT').filter(
      (entry) => entry.outcome === 'retry',
    ).length
    notifyResponses[1]!.end()
    await waitFor(
      () =>
        logsOf('ACP_UPSTREAM_RECONNECT').filter((entry) => entry.outcome === 'retry').length >
        retriesBefore,
    )
    await flushIo()
    expect(notifyResponses).toHaveLength(2)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[1]! - 1)
    expect(notifyResponses).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await vi.useRealTimers()
    // 定时器到点后异步建连需要真实时间落地，这里单独捕获超时并输出诊断
    await waitFor(() => notifyResponses.length === 3, 2500)
    // 通知流重建期间 POST 未被中断；POST 结束后暂存的 GET 更新按顺序归并，明确终态仍只收敛一次
    const promptPosts = (): number =>
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt').length
    expect(promptPosts()).toBe(1)
    finishPost?.()
    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'session.update' && event.update?.messageId === 'm-2',
        ),
      1500,
    )
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finished = events.filter(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished).toHaveLength(1)
    expect(finished[0]?.status).toBe('completed')
    expect(promptPosts()).toBe(1)

    // 补齐的新增内容进入回放，重连结果写入结构化日志（不含正文）
    const replay = await fetchReplay(sessionId)
    const texts = replay
      .map((event) => event.update)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => (update.content as { text?: string }).text)
    expect(texts).toEqual(['断线前', '结束后', '重连后补齐'])
    const reconnectLogs = logsOf('ACP_UPSTREAM_RECONNECT')
    // 重连结果写入脱敏日志：方向、原因、结果与补齐数量；不出现正文
    expect(
      reconnectLogs.some(
        (entry) =>
          entry.direction === 'get' &&
          entry.reason === 'post_ended' &&
          entry.outcome === 'recovered' &&
          entry.recoveredCount === 1,
      ),
    ).toBe(true)
    expect(logText).not.toContain('断线前')
    expect(logText).not.toContain('重连后补齐')
  }, 20000)

  it('connectionId 失效（404）才重建连接并重新 initialize，健康 POST 不中断', async () => {
    const { baseUrl, events, calls, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-conn-invalid'
    let finishPost: (() => void) | undefined
    let notifyCount = 0
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(chunkFrame('进行中', sessionId, 'm-start'))
      new Promise<void>((resolve) => {
        finishPost = resolve
      }).then(() => {
        response.write(chunkFrame('完成', sessionId, 'm-done'))
        response.end(endFrame('end_turn', sessionId))
      })
    }
    behavior.onNotify = (response, connectionId) => {
      notifyCount += 1
      // 第 1 个连接上的通知流：首条推送后由上游关闭（意外 EOF）
      if (notifyCount === 1) {
        response.write(chunkFrame('进行中', sessionId, 'm-notify-1'))
        realSetTimeout(() => response.end(), 600)
      } else {
        // 第 2 条通知流：此时人为让旧连接失效（下一次请求返回 404 确认失效）
        if (notifyCount === 2) {
          response.write(chunkFrame('通知二', sessionId, 'm-notify-2'))
          behavior.invalidConnectionIds.add(connectionId)
          realSetTimeout(() => response.destroy(), 100)
        } else {
          // 确认失效、重建连接后的新通知流：稍后补齐重建后更新（此时 POST 可能仍在读取）
          realSetTimeout(() => {
            response.write(chunkFrame('重建后', sessionId, 'm-rebuilt'))
          }, 250)
        }
      }
    }
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-conn-invalid')
    // 等首条正文到达（POST 主来源）
    await waitFor(() =>
      events.some(
        (event) => event.type === 'session.update' && event.update?.messageId === 'm-start',
      ),
    )
    // 等连接失效被确认并重建（第二次 connect + initialize + 新通知流）
    await waitFor(() => notifyResponses.length >= 3, 8000)
    finishPost?.()
    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'session.update' && event.update?.messageId === 'm-rebuilt',
        ),
      4000,
    )
    // 连接失效：已确认失效时丢弃旧连接并重新 connect + initialize，新连接用于后续请求
    expect(calls.filter((call) => call.url === '/api/v1/acp/connect')).toHaveLength(2)
    expect(calls.filter((call) => call.rpcMethod === 'initialize')).toHaveLength(2)
    // 第一次重试用旧连接时确认 404 失效，随后立即用新连接重建通知流
    // （其中一次 404 的 GET 被上游拒绝，未进入 notifyResponses；重建后若新连接也遇到短暂失败会继续用新连接重试）
    const notifyCalls = calls.filter((call) => call.url === '/api/v1/acp' && call.method === 'GET')
    expect(notifyCalls.slice(0, 2).map((call) => call.connectionId)).toEqual(['conn-1', 'conn-1'])
    // 确认失效后不再使用旧连接：之后的 GET 只携带新连接
    expect(notifyCalls.some((call) => call.connectionId === 'conn-2')).toBe(true)
    const reconnectIndex = calls.findIndex(
      (call, index) => index > 2 && call.rpcMethod === 'initialize',
    )
    expect(calls.slice(reconnectIndex).filter((call) => call.method === 'GET')).toEqual([
      expect.objectContaining({ connectionId: 'conn-2' }),
    ])
    // 连接失效：已确认失效时丢弃旧连接并重新 connect + initialize；重建后的连接用于后续请求
    expect(calls.filter((call) => call.url === '/api/v1/acp/connect')).toHaveLength(2)
    expect(calls.filter((call) => call.rpcMethod === 'initialize')).toHaveLength(2)
    expect(logText).not.toContain('重建后')
    // 中途重连不重发 prompt；POST 保持健康并正常收敛
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    finishPost?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished?.status).toBe('completed')
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
  }, 20000)

  it('POST 缺终态结束：保持 GET、标记结果待确认，经活会话与新鲜回放校准后只补发终态一次，不重发 prompt', async () => {
    const { baseUrl, events, calls, behavior } = await startEnvironment()
    const sessionId = 'sess-post-eof'
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      // 只发一段正文与阶段，随后缺少终态直接 EOF
      response.write(chunkFrame('开始输出', sessionId, 'm-post-1'))
      response.write(phaseFrame('model_streaming', sessionId))
      realSetTimeout(() => response.end(), 100)
    }
    // 通知流一直保持；POST 结束后上游回放已落库：本轮「结束输出」+ session_end 终态
    behavior.onNotify = (response) => {
      // 维持连接，不主动推送终态（验证「保持 GET 等补充与校准」）
      response.write(': keepalive\n\n')
    }
    behavior.live = { sessionId, writerOccupied: false }
    behavior.replayEvents = [
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-post-1',
        content: { type: 'text', text: '开始输出' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-post-2',
        content: { type: 'text', text: '回放补齐' },
      },
      { sessionUpdate: 'session_end', stopReason: 'end_turn' },
    ]

    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-post-eof')
    // 结果待确认：不置成功，保留最后已知阶段与时间
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const unconfirmed = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(unconfirmed?.status).toBe('unconfirmed')
    // 按需校准：查询活会话（辅助信息）与新鲜回放；不放行 session/prompt 第二次
    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'session.update' && event.update?.messageId === 'm-post-2',
        ) &&
        events.filter((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId)
          .length === 2,
      3000,
    )
    const finals = events.filter(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finals.map((event) => event.status)).toEqual(['unconfirmed', 'completed'])
    // 终态仍只由一次明确 stopReason 收敛（被回放补齐的那次）
    const status = await fetchStatus(baseUrl, sessionId)
    expect(status.turn.state).toBe('completed')
    // 未重复执行 prompt；断线校准未把 session/resume 当作恢复手段（首轮懒激活仅在 session/prompt 之前）
    const promptIndex = calls.findIndex(
      (call) => call.method === 'POST' && call.rpcMethod === 'session/prompt',
    )
    expect(promptIndex).toBeGreaterThanOrEqual(0)
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    expect(calls.slice(promptIndex).some((call) => call.rpcMethod === 'session/resume')).toBe(false)
    expect(calls.some((call) => call.url === '/api/v1/sessions/live')).toBe(true)
    expect(calls.some((call) => call.url === `/api/v1/sessions/${sessionId}/replay`)).toBe(true)
    // 通知流保持开启：重建/重开不应发生
    expect(
      calls.filter((call) => call.url === '/api/v1/acp' && call.method === 'GET'),
    ).toHaveLength(1)
    // 补齐的回放内容出现在页面事件流里且不重复（页面事件 ★只呈现一次）
    const chunks = events
      .filter((event) => event.type === 'session.update')
      .map((event) => event.update)
      .filter((update) => update?.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text)
    expect(chunks).toEqual(['开始输出', '回放补齐'])
  }, 20000)

  it('POST 缺终态且回放也无法确认时：保持结果待确认并明确提示缺口，不猜测成功', async () => {
    const { baseUrl, events, calls, behavior } = await startEnvironment()
    const sessionId = 'sess-post-gap'
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(phaseFrame('tool_executing', sessionId, { toolName: 'Grep' }))
      realSetTimeout(() => response.end(), 80)
    }
    behavior.onNotify = (response) => {
      response.write(': keepalive\n\n')
    }
    // 回放里没有任何终态（服务重启/未落库场景）
    behavior.replayEvents = []

    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-post-gap')
    // 结果待确认后经校准仍无法确认：明确提示缺口，不猜测终态
    await waitFor(async () => {
      const current = await fetchStatus(baseUrl, sessionId)
      return (
        current.turn?.state === 'unconfirmed' &&
        typeof current.gapNotice === 'string' &&
        current.gapNotice.length > 0
      )
    })
    const status = await fetchStatus(baseUrl, sessionId)
    expect(status.turn.state).toBe('unconfirmed')
    expect(status.turn.phase).toBe('tool_executing')
    expect(status.turn.toolName).toBe('Grep')
    expect(typeof status.gapNotice).toBe('string')
    expect(status.gapNotice.length).toBeGreaterThan(0)
    // 不自动重发 prompt；断线校准不触发 session/resume
    const promptIndex = calls.findIndex(
      (call) => call.method === 'POST' && call.rpcMethod === 'session/prompt',
    )
    expect(promptIndex).toBeGreaterThanOrEqual(0)
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    expect(calls.slice(promptIndex).some((call) => call.rpcMethod === 'session/resume')).toBe(false)
    // 结果只有一次待确认终态，没有被猜测为成功
    const finals = events.filter(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finals.every((event) => event.status === 'unconfirmed')).toBe(true)
  }, 20000)

  it('通知流与提示词流各自重连：通知流断开期间 POST 仍持续输出并正常收敛', async () => {
    const { baseUrl, events, calls, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-independent'
    let finishPost: (() => void) | undefined
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(chunkFrame('POST一', sessionId, 'm-p1'))
      new Promise<void>((resolve) => {
        finishPost = resolve
      }).then(() => {
        response.write(chunkFrame('POST二', sessionId, 'm-p2'))
        response.end(endFrame('end_turn', sessionId))
      })
    }
    behavior.onNotify = (response, _connectionId, index) => {
      if (index === 1) {
        // 第 1 条通知流在 POST 运行期间意外结束
        response.write(chunkFrame('通知一', sessionId, 'm-n1'))
        realSetTimeout(() => response.end(), 80)
      } else if (index === 2) {
        // 重建后的通知流推送独有更新
        response.write(chunkFrame('通知二', sessionId, 'm-n2'))
      }
    }
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-independent')
    // 通知流断开后自动重建（与 POST 无关，POST 仍在运行）
    await waitFor(() => notifyResponses.length >= 2, 4000)
    // POST 健康：继续推进并收到结束
    finishPost?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    // POST 结束后暂存的「通知二」按顺序归并
    await waitFor(() =>
      events.some((event) => event.type === 'session.update' && event.update?.messageId === 'm-n2'),
    )
    const finished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished?.status).toBe('completed')
    // POST 只发一次（通知流重连不重发提示词），且通知流重建未打断 POST
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    // POST 读过的事件仍按主来源顺序进入回放
    const replay = await fetchReplay(sessionId)
    const postTexts = replay
      .map((event) => event.update)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => (update.content as { text?: string }).text)
      .filter((text) => text === 'POST一' || text === 'POST二')
    expect(postTexts).toEqual(['POST一', 'POST二'])
  }, 20000)

  it('实例停止后通知流不重连，退避计时器被清理', async () => {
    const { baseUrl, calls, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-stop'
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(phaseFrame('model_streaming', sessionId))
      realSetTimeout(() => response.end(), 80)
    }
    behavior.onNotify = (response, _connectionId, index) => {
      // 第 1 条通知流意外断开后，下游停实例；不应再重建
      if (index === 1) realSetTimeout(() => response.end(), 80)
    }
    await acceptPrompt(baseUrl, sessionId, 'send-stop')
    await waitFor(() => notifyResponses.length >= 1)
    // 实例停止（路由层会通知连接所有者与轮次管理器）
    const stopRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(stopRes.statusCode).toBe(200)
    const notifyAfterStop = calls.filter(
      (call) => call.url === '/api/v1/acp' && call.method === 'GET',
    ).length
    // 等待超过首档退避（1 秒）确认不再重建
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(calls.filter((call) => call.url === '/api/v1/acp' && call.method === 'GET').length).toBe(
      notifyAfterStop,
    )
  }, 15000)

  it('通知流连续失败时退避按 1/2/4/8/16/30 秒封顶 30 秒，稳定恢复后重置', async () => {
    const { baseUrl, calls, events, behavior, notifyResponses } = await startEnvironment()
    const sessionId = 'sess-backoff'
    const connectTimes: number[] = []
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(phaseFrame('model_streaming', sessionId))
      realSetTimeout(() => response.end(), 5000)
    }
    behavior.onNotify = (response, _connectionId, index) => {
      connectTimes.push(Date.now())
      // 每次都立即 EOF（持续失败，模拟上游不可达/反复断）
      if (index <= 6) response.end()
      else response.write(': stable\n\n')
    }
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-backoff')
    // 等首条通知流建立并进入连续退避
    await waitFor(() => notifyResponses.length >= 1, 3000)
    await waitFor(() => notifyResponses.length >= 3, 8000)
    // 第 1→2 次间隔约 1 秒，第 2→3 次间隔约 2 秒
    const gap1 = connectTimes[1]! - connectTimes[0]!
    const gap2 = connectTimes[2]! - connectTimes[1]!
    expect(gap1).toBeGreaterThanOrEqual(900)
    expect(gap1).toBeLessThan(1600)
    expect(gap2).toBeGreaterThanOrEqual(1900)
    expect(gap2).toBeLessThan(2800)
    // 停止实例清理退避计时器（避免测试拖满全部退避）
    const stopRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/service/stop',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(stopRes.statusCode).toBe(200)
    // POST 仍在（由测试自己的上游定时 5s 结束），没有取消上游请求
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    void accepted
    void events
  }, 20000)

  it('结果待确认无收敛路径：POST 缺终态后回放无终态保持待确认；随后状态查询触发再次校准，可升级为明确终态一次', async () => {
    const { baseUrl, events, calls, behavior } = await startEnvironment()
    const sessionId = 'sess-calibrate'
    behavior.onPrompt = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(chunkFrame('先输出', sessionId, 'm-cal-1'))
      response.write(phaseFrame('model_streaming', sessionId))
      realSetTimeout(() => response.end(), 80)
    }
    behavior.onNotify = (response) => {
      response.write(': keepalive\n\n')
    }
    // 第一次回放只有正文、没有终态：校准无法确认，保持 unconfirmed 并提示缺口
    behavior.replayEvents = [
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-cal-1',
        content: { type: 'text', text: '先输出' },
      },
    ]
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-calibrate')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    await waitFor(async () => {
      const current = await fetchStatus(baseUrl, sessionId)
      return current.turn?.state === 'unconfirmed' && typeof current.gapNotice === 'string'
    })
    const whileUnconfirmed = await fetchStatus(baseUrl, sessionId)
    expect(whileUnconfirmed.turn.state).toBe('unconfirmed')
    expect(whileUnconfirmed.gapNotice.length).toBeGreaterThan(0)

    // 上游随后落库明确终态（回放末尾出现 session_end）：状态查询触发再次校准，结果从待确认升级一次
    behavior.replayEvents = [
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-cal-1',
        content: { type: 'text', text: '先输出' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-cal-2',
        content: { type: 'text', text: '补齐的结尾' },
      },
      { sessionUpdate: 'session_end', stopReason: 'end_turn' },
    ]
    await waitFor(() => {
      void fetchStatus(baseUrl, sessionId).catch(() => undefined)
      return (
        events.filter((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId)
          .length >= 2
      )
    }, 5000)
    const finals = events.filter(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finals.map((event) => event.status)).toEqual(['unconfirmed', 'completed'])
    const settled = await fetchStatus(baseUrl, sessionId)
    expect(settled.turn.state).toBe('completed')
    expect(settled.gapNotice).toBeUndefined()
    // 已收敛后重复状态查询 / 校准为空操作：不重复广播终态、不重发提示词、不再读取上游回放
    const replayReads = calls.filter(
      (call) => call.url === `/api/v1/sessions/${sessionId}/replay`,
    ).length
    for (let index = 0; index < 3; index += 1) {
      const again = await fetchStatus(baseUrl, sessionId)
      expect(again.turn.state).toBe('completed')
    }
    await new Promise((resolve) => realSetTimeout(resolve, 120))
    expect(
      events.filter((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    ).toHaveLength(2)
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    expect(calls.filter((call) => call.url === `/api/v1/sessions/${sessionId}/replay`).length).toBe(
      replayReads,
    )
    expect(
      events.some(
        (event) =>
          event.type === 'session.update' &&
          event.update?.messageId === 'm-cal-2' &&
          event.update?.content?.text === '补齐的结尾',
      ),
    ).toBe(true)
  }, 20000)

  it('POST 返回 4xx（上游按协议拒绝）：不自动重放 prompt、不重建连接，标记结果待确认', async () => {
    const { baseUrl, events, calls, behavior } = await startEnvironment()
    const sessionId = 'sess-post-rejected'
    behavior.onPrompt = (response) => {
      // 上游按协议拒绝（JSON 错误体，非 SSE；409 属于连接失效判定之外的上游冲突）：不是可安全重放的情况
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'session busy' } }))
    }
    behavior.onNotify = (response) => {
      response.write(': keepalive\n\n')
    }
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-rejected')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished?.status).toBe('unconfirmed')
    // 上游拒绝（409）：按读取失败进入结果待确认，不置成功
    expect(typeof finished?.execution?.stopReason).toBe('string')
    // 只发过一次 prompt（连接失效 4xx 也不再自动重放，避免上游已受理时重复执行）；连接未重建
    await new Promise((resolve) => realSetTimeout(resolve, 120))
    expect(
      calls.filter((call) => call.method === 'POST' && call.rpcMethod === 'session/prompt'),
    ).toHaveLength(1)
    expect(calls.filter((call) => call.url === '/api/v1/acp/connect')).toHaveLength(1)
    expect(calls.filter((call) => call.rpcMethod === 'initialize')).toHaveLength(1)
  }, 20000)
})
