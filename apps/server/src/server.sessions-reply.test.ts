import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Writable } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer, startConsoleServer } from './server.js'
import type { CronFacts } from './aggregator/snapshot.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { CodeBuddyApi } from './services/codebuddy-api.js'
import { CronMappingStore } from './aggregator/cron-data.js'
import { resetDatabaseForTests } from './storage/database.js'
import {
  getReplayCacheStats,
  invalidateSessionsCache,
  loadLiveSession,
  loadSessionCost,
  loadSessionReplay,
  loadSessionsPage,
  resetReplayCacheStats,
  setReplayLogSink,
  type ReplayLogCode,
  type ReplayLogPayload,
} from './aggregator/sessions-cache.js'
import {
  REPLY_CONFIRM_GRACE_MS,
  ReplyConfirmTracker,
  buildLightReplyUserEvent,
  clearReplyConfirmations,
  clearReplyConfirmation,
  clearStoryReplyConfirmations,
  confirmFromUpdate,
  getReplyConfirmTracker,
  recordLightReply,
  setReplyConfirmTracker,
  type ReplyConfirmOutcome,
} from './aggregator/reply-confirm.js'

const token = 'f'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'
const headers = { 'x-devtask-token': token, 'acp-connection-id': 'conn-1' }

let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
/** 用例创建的临时数据目录（afterEach 统一删除） */
const tempDirs: string[] = []

/** 捕获到的 JSON 日志行（只断言用到的字段，其余透传） */
interface CapturedLogLine {
  level?: number
  code?: string
  [key: string]: unknown
}

/**
 * 收集写入的 pino 日志文本并按行解析为 JSON（忽略空行 / 非 JSON）。
 * @returns 日志流与读取累计日志行/原文的函数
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

/** 轻量回复上游行为：ok 正常返回 delivered；fail 返回 502 */
type ReplyMode = 'ok' | 'fail'
let replyMode: ReplyMode = 'ok'

/** 上游 GET /api/v1/acp 通知流响应体（SSE/NDJSON 文本）；null 时返回 204 */
let getAcpBody: string | null = null
/** 上游 POST /api/v1/acp 响应体（SSE/NDJSON 文本） */
let postAcpBody: string | null = null
/** 记录上游各路径命中次数：`replay:sess-1` / `cost:sess-1` / `live` / `sessions` / `reply:sess-1` 等 */
const hits = new Map<string, number>()

/** 记录上游请求 URL 与 body 文本（便于断言 reply 请求体） */
const recorded: Array<{ method: string; url: string; body: string }> = []

/**
 * 读取请求体文本。
 * @param request 上游收到的请求
 * @returns UTF-8 文本
 */
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/**
 * 写 JSON 响应。
 * @param response 上游响应
 * @param payload 响应体对象
 * @param status 状态码
 * @returns 无返回值
 */
function sendJson(response: ServerResponse, payload: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

/**
 * 写 SSE/NDJSON 响应。
 * @param response 上游响应
 * @param body SSE 文本
 * @returns 无返回值
 */
function sendSse(response: ServerResponse, body: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(body)
}

/**
 * 统计某路径前缀命中次数（未命中返回 0）。
 * @param key 路径键
 * @returns 命中次数
 */
function hitCount(key: string): number {
  return hits.get(key) ?? 0
}

/**
 * 构造一条 SSE `session/update` 消息。
 * @param sessionId 会话 ID
 * @param update 更新体
 * @returns JSON-RPC 通知
 */
function updateMessage(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }
}

/**
 * 构造 `agent_message_chunk` 更新体。
 * @param messageId 消息 ID
 * @param text 文本
 * @returns 更新体
 */
function chunkUpdate(messageId: string, text: string): Record<string, unknown> {
  return {
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
    _meta: { 'codebuddy.ai/messageId': messageId },
  }
}

/**
 * 把 JSON-RPC 消息数组编码为 NDJSON/SSE 文本。
 * @param messages 消息数组
 * @returns SSE 文本
 */
function sseBody(messages: Array<Record<string, unknown>>): string {
  return messages.map((msg) => `data: ${JSON.stringify(msg)}\n\n`).join('')
}

/**
 * 启动可编程上游：会话列表/置顶/回放/用量/实时/重命名/回复/删除/ACP 通知流。
 * @returns 上游端口
 */
async function startUpstream(): Promise<number> {
  upstream = createServer((request, response) => {
    void readBody(request).then((body) => {
      const method = request.method ?? ''
      const url = request.url ?? ''
      recorded.push({ method, url, body })
      if (url.startsWith('/api/v1/sessions?')) {
        hits.set('sessions', hitCount('sessions') + 1)
        sendJson(response, {
          data: {
            sessions: [
              {
                id: 'sess-1',
                name: 'session-1',
                createdAt: 1,
                updatedAt: 200,
                messageCount: 1,
                cwd: workspace,
                isCurrent: false,
              },
              {
                id: 'sess-2',
                name: 'session-2',
                createdAt: 1,
                updatedAt: 100,
                messageCount: 1,
                cwd: workspace,
                isCurrent: false,
              },
            ],
          },
        })
        return
      }
      if (url.startsWith('/api/v1/sessions/pins')) {
        sendJson(response, { data: { pinned: [] } })
        return
      }
      if (url.startsWith('/api/v1/sessions/live')) {
        hits.set('live', hitCount('live') + 1)
        sendJson(response, { data: { sessionId: 'sess-1', writerOccupied: false } })
        return
      }
      const replayMatch = /^\/api\/v1\/sessions\/([^/]+)\/replay/.exec(url)
      if (replayMatch) {
        const key = `replay:${decodeURIComponent(replayMatch[1] ?? '')}`
        hits.set(key, hitCount(key) + 1)
        sendJson(response, {
          data: {
            sessionId: decodeURIComponent(replayMatch[1] ?? ''),
            cwd: workspace,
            events: [
              {
                type: 'sessionUpdate',
                sessionId: decodeURIComponent(replayMatch[1] ?? ''),
                update: chunkUpdate('seed-m-1', '已有回复'),
              },
            ],
          },
        })
        return
      }
      const costMatch = /^\/api\/v1\/sessions\/([^/]+)\/cost/.exec(url)
      if (costMatch) {
        const key = `cost:${decodeURIComponent(costMatch[1] ?? '')}`
        hits.set(key, hitCount(key) + 1)
        sendJson(response, {
          data: {
            version: 1,
            scope: 'session',
            sessionId: decodeURIComponent(costMatch[1] ?? ''),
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
        })
        return
      }
      const replyMatch = /^\/api\/v1\/sessions\/([^/]+)\/reply/.exec(url)
      if (method === 'POST' && replyMatch) {
        const key = `reply:${decodeURIComponent(replyMatch[1] ?? '')}`
        hits.set(key, hitCount(key) + 1)
        if (replyMode === 'fail') {
          sendJson(response, { error: { message: 'upstream reply failed' } }, 502)
          return
        }
        sendJson(response, { data: { delivered: true } })
        return
      }
      if (method === 'POST' && url.includes('/rename')) {
        sendJson(response, { data: { ok: true } })
        return
      }
      if (method === 'DELETE' && /^\/api\/v1\/sessions\/[^/?]+/.test(url)) {
        response.writeHead(204).end()
        return
      }
      if (url === '/api/v1/acp/connect' && method === 'POST') {
        sendJson(response, { connectionId: 'conn-1', sessionToken: 'tok-1' })
        return
      }
      if (url === '/api/v1/acp' && method === 'GET') {
        if (getAcpBody === null) {
          response.writeHead(204).end()
          return
        }
        sendSse(response, getAcpBody)
        return
      }
      // 上游 POST /api/v1/acp 的 session/prompt 响应体（SSE/NDJSON 文本）
      if (url === '/api/v1/acp' && method === 'POST') {
        if (body.includes('"session/new"')) {
          sendSse(
            response,
            sseBody([
              {
                jsonrpc: '2.0',
                id: (JSON.parse(body) as { id?: unknown }).id,
                result: { sessionId: 'sess-rebuilt' },
              },
            ]),
          )
          return
        }
        if (body.includes('"initialize"')) {
          sendSse(
            response,
            sseBody([
              {
                jsonrpc: '2.0',
                id: (JSON.parse(body) as { id?: unknown }).id,
                result: { protocolVersion: 1 },
              },
            ]),
          )
          return
        }
        if (postAcpBody === null) {
          response.writeHead(204).end()
          return
        }
        sendSse(response, postAcpBody)
        return
      }
      if (url === '/api/v1/acp' && method === 'DELETE') {
        response.writeHead(204).end()
        return
      }
      sendJson(response, { data: {} })
    })
  })
  await new Promise<void>((resolve, reject) => {
    upstream?.once('error', reject)
    upstream?.listen(0, '127.0.0.1', resolve)
  })
  return (upstream?.address() as AddressInfo).port
}

/**
 * 构造测试用控制台服务（buildServer + 假上游端口）。
 * @param port 上游端口
 * @param options 可覆盖数据目录、cron 映射存储与 cron 事实来源
 * @returns Fastify 应用
 */
function buildTestServer(
  port: number,
  options: {
    dataDirectory?: string
    cronMappingStore?: CronMappingStore
    cronFactsProvider?: () => Promise<CronFacts>
    /** 注入内存日志流以捕获应用日志器 JSON 行（验证装配层回放日志 sink） */
    logStream?: NodeJS.WritableStream
  } = {},
) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-reply' })
  supervisor.inspect = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const requirement = {
    storyId: 'STORY-1',
    title: 'Requirement',
    workspacePath: 'story-one\\repo',
  }
  return buildServer({
    token,
    ...(options.logStream ? { logStream: options.logStream } : { logger: false }),
    workspacesRoot: 'C:\\workspaces',
    storyServiceSupervisor: supervisor,
    ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}),
    ...(options.cronMappingStore ? { cronMappingStore: options.cronMappingStore } : {}),
    ...(options.cronFactsProvider ? { cronFactsProvider: options.cronFactsProvider } : {}),
    snapshotProvider: async () => ({
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [requirement],
      bugs: [],
      harnessBugs: [],
      openQuestions: [],
      harnessActive: [],
      inbox: [],
      crons: [],
      workspacePipelines: [],
    }),
  })
}

/**
 * 通过 HTTP 发起轻量回复。
 * @param sessionId 会话 ID
 * @param text 回复文本
 * @returns 注入响应
 */
function postReply(sessionId: string, text: string) {
  return app!.inject({
    method: 'POST',
    url: `/api/v1/stories/STORY-1/sessions/${sessionId}/reply`,
    headers: { 'x-devtask-token': token },
    payload: { text },
  })
}

/**
 * 发起 GET /acp 通知流请求（等待流收尾落地）。
 * @returns 注入响应
 */
async function getAcpNotification() {
  const res = await app!.inject({
    method: 'GET',
    url: '/api/v1/stories/STORY-1/acp',
    headers,
  })
  // 等待服务端采集与 onAcpExchange 收尾完成
  await new Promise((resolve) => setTimeout(resolve, 50))
  return res
}

/**
 * 发起 POST /acp JSON-RPC 请求（等待流收尾落地）。
 * @param method JSON-RPC 方法
 * @param params 参数
 * @returns 注入响应
 */
async function postAcp(method: string, params: Record<string, unknown>) {
  const res = await app!.inject({
    method: 'POST',
    url: '/api/v1/stories/STORY-1/acp',
    headers,
    payload: { jsonrpc: '2.0', id: 1, method, params },
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  return res
}

/**
 * 预置会话列表、回放、用量、实时缓存并返回各 loader 计数读取器。
 * @returns 读取器：replay/cost/live 计数与重新读取函数
 */
async function seedCaches() {
  let listLoads = 0
  let replayLoads = 0
  let costLoads = 0
  let liveLoads = 0
  await loadSessionsPage('STORY-1', async () => {
    listLoads += 1
    return { sessions: [], pinned: [] }
  })
  const loadReplay = () =>
    loadSessionReplay<{ events: Record<string, unknown>[] }>('STORY-1', 'sess-1', async () => {
      replayLoads += 1
      return {
        events: [
          {
            type: 'sessionUpdate',
            sessionId: 'sess-1',
            update: chunkUpdate('seed-m-1', '已有回复'),
          },
        ],
      }
    })
  const loadCost = () =>
    loadSessionCost('STORY-1', 'sess-1', async () => {
      costLoads += 1
      return { total: { credits: 1 } }
    })
  const loadLive = () =>
    loadLiveSession('STORY-1', async () => {
      liveLoads += 1
      return { sessionId: 'sess-1' }
    })
  await loadReplay()
  await loadCost()
  await loadLive()
  return {
    loadReplay,
    loadCost,
    loadLive,
    loadList: () =>
      loadSessionsPage('STORY-1', async () => {
        listLoads += 1
        return { sessions: [], pinned: [] }
      }),
    counts: () => ({ listLoads, replayLoads, costLoads, liveLoads }),
  }
}

/** 记录确认结果的观察器 */
function createOutcomeRecorder(): {
  tracker: ReplyConfirmTracker
  outcomes: Array<{ storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }>
} {
  const outcomes: Array<{ storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }> = []
  const tracker = new ReplyConfirmTracker({ onOutcome: (info) => outcomes.push(info) })
  return { tracker, outcomes }
}

/**
 * 创建使用手动定时器的确认跟踪器：`pendingCallbacks` 收集每次 arm 安排的回调（由测试显式触发），
 * `cancelled` 记录被取消的句柄（用于断言重置/清理时旧定时器被取消）。
 * 测试中即使“取消后旧回调仍被触发”，`ReplyConfirmTracker` 也会按句柄比对忽略旧回调。
 * @returns 跟踪器、待触发回调数组、已取消句柄数组与结果记录
 */
function createManualTimerTracker(): {
  tracker: ReplyConfirmTracker
  pendingCallbacks: Array<() => void>
  cancelled: unknown[]
  outcomes: Array<{ storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }>
} {
  const pendingCallbacks: Array<() => void> = []
  const cancelled: unknown[] = []
  const outcomes: Array<{ storyId: string; sessionId: string; outcome: ReplyConfirmOutcome }> = []
  let nextId = 0
  const tracker = new ReplyConfirmTracker({
    timers: {
      setTimeout: (callback) => {
        nextId += 1
        pendingCallbacks.push(callback)
        return nextId
      },
      clearTimeout: (handle) => cancelled.push(handle),
    },
    onOutcome: (info) => outcomes.push(info),
  })
  return { tracker, pendingCallbacks, cancelled, outcomes }
}

/**
 * 清理全部测试状态：关闭 app 与上游、恢复真实定时器、清理确认跟踪器/缓存/统计/日志回调。
 * @returns Promise
 */
async function resetAll(): Promise<void> {
  clearReplyConfirmations()
  setReplyConfirmTracker(undefined)
  await app?.close()
  if (upstream) {
    await new Promise<void>((resolve) => upstream?.close(() => resolve()))
  }
  app = undefined
  upstream = undefined
  replyMode = 'ok'
  getAcpBody = null
  postAcpBody = null
  hits.clear()
  recorded.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
  setReplayLogSink(undefined)
  clearReplyConfirmations()
  invalidateSessionsCache()
  resetReplayCacheStats()
  resetDatabaseForTests()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
}

afterEach(async () => {
  await resetAll()
})

describe('轻量 reply 合成用户事件与助手确认（服务集成）', () => {
  it('回复成功：回放追加合成用户事件（messageId 前缀 light:、来源 light-reply），用量与实时缓存仍失效，列表不重拉', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const before = Date.now()

    const res = await postReply('sess-1', '请继续处理')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ delivered: true })
    const after = Date.now()

    // 回放保留原内容并追加合成的用户消息事件：命中缓存，不重拉上游
    const replay = await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(1)
    expect(replay.events).toHaveLength(2)
    const appended = replay.events[1] as {
      type: string
      sessionId: string
      update: {
        sessionUpdate: string
        content: { type: string; text: string }
        _meta: { 'codebuddy.ai/messageId': string; source: string }
      }
      _meta: { 'codebuddy.ai/messageId': string; source: string }
    }
    expect(appended.type).toBe('sessionUpdate')
    expect(appended.sessionId).toBe('sess-1')
    expect(appended.update.sessionUpdate).toBe('user_message_chunk')
    expect(appended.update.content).toEqual({ type: 'text', text: '请继续处理' })
    const messageId = appended.update._meta['codebuddy.ai/messageId']
    const match = /^light:STORY-1:sess-1:(\d+)$/.exec(messageId)
    expect(match, messageId).not.toBeNull()
    const timestamp = Number(match?.[1])
    expect(timestamp).toBeGreaterThanOrEqual(before)
    expect(timestamp).toBeLessThanOrEqual(after)
    expect(appended._meta['codebuddy.ai/messageId']).toBe(messageId)
    expect(appended.update._meta.source).toBe('light-reply')
    expect(appended._meta.source).toBe('light-reply')
    expect(getReplayCacheStats().appendedEvents).toBe(1)

    // 用量与实时缓存仍按原逻辑失效：需要重新加载
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
    // 列表不重拉
    await seeded.loadList()
    expect(seeded.counts().listLoads).toBe(1)
    // 回复请求原样转发上游
    const forwarded = recorded.find((item) => item.url.endsWith('/sess-1/reply'))
    expect(forwarded?.method).toBe('POST')
    expect(JSON.parse(forwarded?.body ?? '{}')).toEqual({ text: '请继续处理' })
    // 宽限标记已设置
    expect(getReplyConfirmTracker().isPending('STORY-1', 'sess-1')).toBe(true)
  })

  it('回复上游失败：不追加合成事件、不设置确认标记，回放/用量/实时缓存保持不变，保持原有错误返回', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    replyMode = 'fail'

    const res = await postReply('sess-1', '失败的回复')
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ error: { code: 'CODEBUDDY_UPSTREAM_ERROR' } })
    expect(hitCount('reply:sess-1')).toBe(1)

    // 没有合成事件，原回放缓存未被动过
    const replay = await seeded.loadReplay()
    expect(replay.events).toHaveLength(1)
    expect(seeded.counts().replayLoads).toBe(1)
    expect(getReplayCacheStats().appendedEvents).toBe(0)
    expect(getReplyConfirmTracker().isPending('STORY-1', 'sess-1')).toBe(false)
    expect(getReplyConfirmTracker().size).toBe(0)
    // 用量缓存仍命中（未失效）；live 已取消 3 小时长期缓存，每次探测实时拉取
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().costLoads).toBe(1)
    expect(seeded.counts().liveLoads).toBe(2)

    // 之后即使超过宽限窗口也不会有超时回退日志
    vi.useFakeTimers()
    vi.advanceTimersByTime(REPLY_CONFIRM_GRACE_MS * 2)
    vi.useRealTimers()
  })

  it('回放缓存不存在（未命中）：合成事件进入待合并队列，下次全量读取时并入', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)

    const res = await postReply('sess-1', '未缓存的会话')
    expect(res.statusCode).toBe(200)
    expect(getReplayCacheStats().pendingSessions).toBe(1)
    expect(getReplayCacheStats().entries).toBe(0)

    const replay = await loadSessionReplay<{
      events: Array<{ update?: { sessionUpdate?: string; content?: { text?: string } } }>
    }>('STORY-1', 'sess-1', async () => ({ events: [] }))
    expect(replay.events.map((item) => item.update?.content?.text)).toEqual(['未缓存的会话'])
    expect(replay.events[0]?.update?.sessionUpdate).toBe('user_message_chunk')
  })
})

describe('助手确认宽限窗口：确认、非确认事件与超时回退', () => {
  it('宽限内 GET 通知流收到该会话的 agent_message_chunk：确认并清除标记，不失效回放', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    getAcpBody = sseBody([updateMessage('sess-1', chunkUpdate('assist-1', '助手回复'))])
    const notify = await getAcpNotification()
    expect(notify.statusCode).toBe(200)
    expect(notify.body).toContain('助手回复')

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes).toEqual([{ storyId: 'STORY-1', sessionId: 'sess-1', outcome: 'confirmed' }])

    // 回放仍保留增量（不失效）：命中缓存且包含合成用户事件与助手分片
    const replay = await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(1)
    expect(
      replay.events.map(
        (item) => (item as { update?: { content?: { text?: string } } }).update?.content?.text,
      ),
    ).toEqual(['已有回复', '轻量提问', '助手回复'])
  })

  it('宽限内收到 session_end 同样确认，不失效回放', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    getAcpBody = sseBody([
      updateMessage('sess-1', { sessionUpdate: 'session_end', stopReason: 'end_turn' }),
    ])
    await getAcpNotification()

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['confirmed'])
    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(1)
  })

  it('非助手事件（用户分片 / 工具调用 / 会话信息）不确认，也不影响该会话的宽限标记', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    getAcpBody = sseBody([
      updateMessage('sess-1', {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '用户回显' },
      }),
      updateMessage('sess-1', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'in_progress',
      }),
      updateMessage('sess-1', { sessionUpdate: 'session_info_update', title: '新标题' }),
    ])
    await getAcpNotification()

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    expect(outcomes).toEqual([])
  })

  it('其它会话的助手事件不确认本会话（按 storyId|sessionId 隔离）', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    getAcpBody = sseBody([updateMessage('sess-2', chunkUpdate('assist-other', '别的会话'))])
    await getAcpNotification()

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    expect(outcomes).toEqual([])
  })

  it('宽限超时仍无助手事件：回退清空该会话回放（含待合并），发出 REPLAY_REPLY_CONFIRM_TIMEOUT 日志且不含消息正文', async () => {
    const secretText = '这是一条不应出现在日志里的私密正文'
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const logs: Array<{ code: ReplayLogCode; payload: ReplayLogPayload }> = []
    setReplayLogSink((code, payload) => logs.push({ code, payload: { ...payload } }))
    // 测试可控定时器（不真实等待 30 秒）：记录 arm 安排的回调并由测试显式触发
    const manual = createManualTimerTracker()
    setReplyConfirmTracker(manual.tracker)

    const res = await postReply('sess-1', secretText)
    expect(res.statusCode).toBe(200)
    // 宽限到期前：回放仍在缓存中，尚未回退
    expect(getReplayCacheStats().entries).toBe(1)
    expect(manual.tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    expect(manual.pendingCallbacks).toHaveLength(1)
    expect(manual.outcomes).toEqual([])
    // 模拟宽限到期：触发定时器回调
    manual.pendingCallbacks[0]?.()
    expect(manual.cancelled).toEqual([])

    // 超时回退：该会话回放被清空（含去重集合与待合并），下次读取需重新拉取上游
    expect(getReplayCacheStats().entries).toBe(0)
    expect(getReplayCacheStats().pendingSessions).toBe(0)
    expect(manual.tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(manual.outcomes).toEqual([
      { storyId: 'STORY-1', sessionId: 'sess-1', outcome: 'timeout' },
    ])

    const timeoutLogs = logs.filter((entry) => entry.code === 'REPLAY_REPLY_CONFIRM_TIMEOUT')
    expect(timeoutLogs).toHaveLength(1)
    expect(timeoutLogs[0]?.payload).toEqual({
      storyId: 'STORY-1',
      sessionId: 'sess-1',
      source: 'light-reply',
      fallback: 'reply_confirm_timeout',
    })
    // 日志载荷只含元信息：不含消息正文
    expect(JSON.stringify(logs)).not.toContain(secretText)

    // 回退后下次读取回放：真实 HTTP replay 路由再次打开，缓存已空 → 全量重拉上游（补齐助手回复）
    const reopen = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/replay',
      headers: { 'x-devtask-token': token },
    })
    expect(reopen.statusCode).toBe(200)
    expect(hitCount('replay:sess-1')).toBe(1)
    // 上游 mock 回放只有一条种子消息（全量补齐后不会残留被回退的合成用户事件）
    expect(
      (reopen.json().events as Array<{ update?: { content?: { text?: string } } }>).map(
        (event) => event.update?.content?.text,
      ),
    ).toEqual(['已有回复'])
    expect(getReplayCacheStats().entries).toBe(1)
  })

  it('装配层默认日志 sink：宽限超时日志 REPLAY_REPLY_CONFIRM_TIMEOUT 落入应用日志器 JSON 行且不含正文', async () => {
    const secretText = 'SECRET_REPLY_BODY_不写入日志'
    const port = await startUpstream()
    const log = createLogCollector()
    app = buildTestServer(port, { logStream: log.stream })
    await seedCaches()
    const manual = createManualTimerTracker()
    setReplyConfirmTracker(manual.tracker)

    expect((await postReply('sess-1', secretText)).statusCode).toBe(200)
    expect(manual.pendingCallbacks).toHaveLength(1)
    // 宽限到期：触发超时回退
    manual.pendingCallbacks[0]?.()

    const parsed = log.lines()
    const timeoutLines = parsed.filter((line) => line.code === 'REPLAY_REPLY_CONFIRM_TIMEOUT')
    expect(timeoutLines).toHaveLength(1)
    expect(timeoutLines[0]).toMatchObject({
      code: 'REPLAY_REPLY_CONFIRM_TIMEOUT',
      storyId: 'STORY-1',
      sessionId: 'sess-1',
      source: 'light-reply',
      fallback: 'reply_confirm_timeout',
    })
    // 同一次回复的追加成功日志也经默认 sink 输出
    expect(
      parsed.some((line) => line.code === 'REPLAY_APPEND_OK' && line.source === 'light-reply'),
    ).toBe(true)
    expect(log.text()).not.toContain(secretText)
  })

  it('宽限超时回退同时清空待合并队列：缓存未命中期间追加的合成事件不会残留', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const manual = createManualTimerTracker()
    setReplyConfirmTracker(manual.tracker)

    // 不预置回放缓存：合成事件写入待合并队列
    expect((await postReply('sess-1', '未缓存的轻量回复')).statusCode).toBe(200)
    expect(getReplayCacheStats().pendingSessions).toBe(1)
    expect(manual.pendingCallbacks).toHaveLength(1)

    // 宽限到期：回退清空待合并队列（不残留到下次全量读取）
    manual.pendingCallbacks[0]?.()
    expect(getReplayCacheStats().pendingSessions).toBe(0)
    const replay = await loadSessionReplay<{ events: Record<string, unknown>[] }>(
      'STORY-1',
      'sess-1',
      async () => ({ events: [] }),
    )
    expect(replay.events).toEqual([])
  })

  it('重复回复重置宽限定时器：旧定时器被取消，从最后一次回复起算 30 秒，只回退一次', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const manual = createManualTimerTracker()
    setReplyConfirmTracker(manual.tracker)

    expect((await postReply('sess-1', '第一次')).statusCode).toBe(200)
    expect(manual.pendingCallbacks).toHaveLength(1)
    expect(manual.cancelled).toEqual([])
    // 第一次回复的 30 秒窗口内再次回复：重置宽限（用真实时间稍作错开，保证两条合成事件的消息 ID 不同）
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect((await postReply('sess-1', '第二次')).statusCode).toBe(200)
    // 第一次的定时器被取消，第二次重新安排了定时器
    expect(manual.pendingCallbacks).toHaveLength(2)
    expect(manual.cancelled).toHaveLength(1)
    // 回放包含原内容 + 两条合成用户事件
    const replay = await loadSessionReplay<{
      events: Array<{ update?: { content?: { text?: string } } }>
    }>('STORY-1', 'sess-1', async () => ({ events: [] }))
    expect(replay.events.map((item) => item.update?.content?.text)).toEqual([
      '已有回复',
      '第一次',
      '第二次',
    ])
    // 模拟第一次回复的旧回调晚到（不可取消的边界）：不得清除重置后的标记
    manual.pendingCallbacks[0]?.()
    expect(getReplayCacheStats().entries).toBe(1)
    expect(manual.tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    expect(manual.outcomes).toEqual([])
    // 第二次回复的定时器到期：回退一次
    manual.pendingCallbacks[1]?.()
    expect(getReplayCacheStats().entries).toBe(0)
    expect(manual.outcomes.map((item) => item.outcome)).toEqual(['timeout'])
    // 再次触发不重复回退
    manual.pendingCallbacks[1]?.()
    expect(manual.outcomes.map((item) => item.outcome)).toEqual(['timeout'])
  })

  it('删除会话时清理确认标记与定时器：超时后不再回退、不产生超时日志', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const logs: string[] = []
    setReplayLogSink((code) => logs.push(code))
    const manual = createManualTimerTracker()
    setReplyConfirmTracker(manual.tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(manual.tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    expect(manual.pendingCallbacks).toHaveLength(1)

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/sess-1',
      headers: { 'x-devtask-token': token },
    })
    expect(del.statusCode, del.body).toBe(200)
    expect(manual.tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(manual.tracker.size).toBe(0)
    // 定时器已被取消（删除后即使旧回调晚到也不回退、不记超时日志）
    expect(manual.cancelled).toHaveLength(1)
    // 删除后该需求会话列表缓存被清（下次重新请求上游）
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/stories/STORY-1/sessions',
      headers: { 'x-devtask-token': token },
    })
    expect(listRes.statusCode).toBe(200)
    expect(hitCount('sessions')).toBe(1)

    manual.pendingCallbacks[0]?.()
    expect(manual.outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
    expect(logs).not.toContain('REPLAY_REPLY_CONFIRM_TIMEOUT')
  })

  it('重命名会话清空回放并推进版本，同时清理残留的确认标记', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    const rename = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/rename',
      headers: { 'x-devtask-token': token },
      payload: { name: 'Renamed' },
    })
    expect(rename.statusCode, rename.body).toBe(200)
    // 回放被清空：再次读取需要重新加载
    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(2)
    // 确认标记被清理（不会在宽限到期后再回退）
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
  })

  it('POST /acp 的 session/new 全量清空该需求缓存并清理确认标记', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    postAcpBody = sseBody([{ jsonrpc: '2.0', id: 1, result: { sessionId: 'sess-new' } }])
    const res = await postAcp('session/new', { cwd: workspace, mcpServers: [] })
    expect(res.statusCode).toBe(200)

    // 列表、回放、用量、实时缓存全部清空：需要重新加载
    await seeded.loadList()
    await seeded.loadReplay()
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts()).toEqual({ listLoads: 2, replayLoads: 2, costLoads: 2, liveLoads: 2 })
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
  })

  it('POST /acp 的 session/prompt 采集不到事件回退清空回放时，同时清理该会话残留的确认标记', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    // 仅返回 result，未采集到任何 session/update：回退清空该会话回放
    postAcpBody = sseBody([{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }])
    const res = await postAcp('session/prompt', {
      sessionId: 'sess-1',
      prompt: [{ type: 'text', text: 'hello' }],
    })
    expect(res.statusCode).toBe(200)

    await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(2)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
  })

  it('POST /acp 的 session/prompt 采集到助手分片：确认并保留回放增量', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    postAcpBody = sseBody([
      updateMessage('sess-1', chunkUpdate('assist-post', '响应流助手')),
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
    ])
    const res = await postAcp('session/prompt', {
      sessionId: 'sess-1',
      prompt: [{ type: 'text', text: 'hello' }],
    })
    expect(res.statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    // 助手分片在默认 append 后先触发确认（confirmed）；随后 onAcpExchange 的幂等失效清理不存在的标记，不再产生结果
    expect(outcomes.map((item) => item.outcome)).toEqual(['confirmed'])
    const replay = await seeded.loadReplay()
    expect(seeded.counts().replayLoads).toBe(1)
    expect(
      replay.events.map(
        (item) => (item as { update?: { content?: { text?: string } } }).update?.content?.text,
      ),
    ).toEqual(['已有回复', '轻量提问', '响应流助手'])
  })
})

describe('失效矩阵回归（定时巡检 / 启动恢复 / 清空）', () => {
  it('定时巡检派发（后台 ACP 直发）保持退化路径：清该会话回放/用量/实时并清理确认标记', async () => {
    const dataDirectory = await mkdtempDirectory()
    const port = await startUpstream()
    const cronMappingStore = new CronMappingStore(dataDirectory)
    // 派发定位依赖 cron 事实：预置一个归属 sess-1 的任务（快照不含 crons，只由事实层提供）
    app = buildTestServer(port, {
      dataDirectory,
      cronMappingStore,
      cronFactsProvider: async () => ({
        fetchedAt: '2026-01-01T00:00:00.000Z',
        channel: { fetchedAt: '2026-01-01T00:00:00.000Z', ok: true, stale: false },
        crons: [
          {
            id: 'task-1',
            storyId: 'STORY-1',
            storyTitle: 'Requirement',
            cron: '5,25,45 * * * *',
            enabled: true,
            workspacePath: 'story-one/repo',
            ownerSessionId: 'sess-1',
          },
        ],
        requirements: [
          { storyId: 'STORY-1', title: 'Requirement', workspacePath: 'story-one/repo' },
        ],
        workspaces: [],
      }),
    })
    const seeded = await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)
    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    const dispatched = await app.inject({
      method: 'POST',
      url: '/api/v1/crons/task-1/dispatch',
      headers: { 'x-devtask-token': token },
      payload: {},
    })
    expect(dispatched.statusCode, dispatched.body).toBe(202)
    // 等待后台 ACP 直发（connect → initialize → resume → prompt → disconnect）与 onSessionMutated 收尾
    await waitForCondition(
      () => recorded.some((item) => item.url === '/api/v1/acp' && item.method === 'DELETE'),
      2000,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
    await seeded.loadReplay()
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().replayLoads).toBe(2)
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
  })

  it('启动恢复重建专属会话（created）保持退化路径：全量清空该需求回放/用量/实时并清理确认标记', async () => {
    const dataDirectory = await mkdtempDirectory()
    const port = await startUpstream()
    // 映射存储使用内存替身：避免 startConsoleServer 初始化存储时与本用例预置的 SQLite 文件句柄冲突
    const savedMappings: Array<{
      taskId: string
      storyId: string
      ownerSessionId: string
      mode: 'query_only'
      ownerOrigin?: string
      pausedByServiceStop?: boolean
      ownerSessionName?: string
    }> = [
      {
        taskId: 'task-1',
        storyId: 'STORY-1',
        ownerSessionId: 'sess-missing',
        mode: 'query_only',
        ownerOrigin: 'console',
        pausedByServiceStop: true,
      },
    ]
    const cronMappingStore = {
      list: async () => savedMappings.map((item) => ({ ...item })),
      find: async (taskId: string) => {
        const hit = savedMappings.find((item) => item.taskId === taskId)
        return hit ? { ...hit } : undefined
      },
      save: async (mapping: (typeof savedMappings)[number]) => {
        const index = savedMappings.findIndex((item) => item.taskId === mapping.taskId)
        if (index >= 0) savedMappings[index] = { ...mapping }
        else savedMappings.push({ ...mapping })
      },
      update: async (taskId: string, patch: Partial<(typeof savedMappings)[number]>) => {
        const index = savedMappings.findIndex((item) => item.taskId === taskId)
        if (index < 0) return undefined
        savedMappings[index] = { ...savedMappings[index]!, ...patch }
        return { ...savedMappings[index]! }
      },
      remove: async (taskId: string) => {
        const index = savedMappings.findIndex((item) => item.taskId === taskId)
        if (index >= 0) savedMappings.splice(index, 1)
      },
    } as unknown as CronMappingStore
    // 上游会话列表只有 sess-1/sess-2（不含 sess-missing）：触发 owner 重建
    const server = await startConsoleServer({
      token,
      logger: false,
      dataDirectory,
      workspacesRoot: 'C:\\workspaces',
      backgroundTasks: true,
      port: 0,
      host: '127.0.0.1',
      storyServiceSupervisor: createRunningSupervisor(port),
      cronMappingStore,
      codeBuddyApi: new CodeBuddyApi(),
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
        crons: [],
        workspacePipelines: [],
      }),
    })
    app = server.app
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)
    const seeded = await seedCaches()
    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)

    // 等待启动恢复流程完成（owner 缺失 → ACP session/new 重建 → onSessionMutated created）
    const restored = await waitForCondition(
      () =>
        recorded.some((item) => item.url === '/api/v1/acp' && item.body.includes('"session/new"')),
      4000,
    )
    expect(restored).toBe(true)
    await waitForCondition(() => !tracker.isPending('STORY-1', 'sess-1'), 2000)

    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
    await seeded.loadReplay()
    await seeded.loadCost()
    await seeded.loadLive()
    expect(seeded.counts().replayLoads).toBe(2)
    expect(seeded.counts().costLoads).toBe(2)
    expect(seeded.counts().liveLoads).toBe(2)
  })

  it('清空全部缓存（服务关闭等场景）释放全部确认定时器；clearStoryReplyConfirmations 按需求清理', async () => {
    // 真实定时器：unref 的 30 秒定时器不影响 app.close 与测试退出
    const port = await startUpstream()
    app = buildTestServer(port)
    await seedCaches()
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)

    expect((await postReply('sess-1', '轻量提问')).statusCode).toBe(200)
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(true)
    // 另一需求的待确认标记不受本需求清理影响
    recordLightReply({ storyId: 'STORY-2', sessionId: 'sess-x', text: '另一需求', timestamp: 1 })
    expect(tracker.size).toBe(2)

    clearStoryReplyConfirmations('STORY-1')
    expect(tracker.isPending('STORY-1', 'sess-1')).toBe(false)
    expect(tracker.isPending('STORY-2', 'sess-x')).toBe(true)

    // app.close 触发 onClose：释放全部确认定时器并清空缓存
    await app.close()
    app = undefined
    expect(tracker.size).toBe(0)
    expect(outcomes.map((item) => item.outcome)).toEqual(['invalidated'])
  })
})

describe('应用级确认辅助函数', () => {
  it('confirmFromUpdate / clearReplyConfirmation / recordLightReply 与应用级跟踪器联动', async () => {
    const { tracker, outcomes } = createOutcomeRecorder()
    setReplyConfirmTracker(tracker)
    const result = recordLightReply({
      storyId: 'STORY-1',
      sessionId: 'sess-9',
      text: '辅助函数',
      timestamp: 42,
    })
    // 回放缓存不存在：合成事件进入待合并队列
    expect(result.status).toBe('pending')
    expect(tracker.isPending('STORY-1', 'sess-9')).toBe(true)
    expect(getReplayCacheStats().pendingEvents).toBe(1)
    expect(confirmFromUpdate('STORY-1', 'sess-9', { sessionUpdate: 'tool_call_update' })).toBe(
      false,
    )
    expect(confirmFromUpdate('STORY-1', 'sess-9', { sessionUpdate: 'agent_message_chunk' })).toBe(
      true,
    )
    expect(outcomes.map((item) => item.outcome)).toEqual(['confirmed'])
    // 再次设置后 clear 清理
    recordLightReply({ storyId: 'STORY-1', sessionId: 'sess-9', text: '再发一次', timestamp: 43 })
    expect(tracker.isPending('STORY-1', 'sess-9')).toBe(true)
    clearReplyConfirmation('STORY-1', 'sess-9')
    expect(tracker.isPending('STORY-1', 'sess-9')).toBe(false)
    // 合成事件构造与 recordLightReply 写入的事件一致
    expect(
      buildLightReplyUserEvent({
        storyId: 'STORY-1',
        sessionId: 'sess-9',
        text: 'x',
        timestamp: 1,
      }),
    ).toMatchObject({ type: 'sessionUpdate', sessionId: 'sess-9' })
  })
})

/**
 * 创建临时数据目录（cron 映射存储用），afterEach 统一清理。
 * @returns 目录路径
 */
async function mkdtempDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'devtask-reply-confirm-'))
  tempDirs.push(dir)
  return dir
}

/**
 * 构造始终返回运行中状态的服务监督器（启动恢复用例）。
 * @param port 上游端口
 * @returns 监督器
 */
function createRunningSupervisor(port: number): StoryServiceSupervisor {
  const supervisor = new StoryServiceSupervisor({
    dataDirectory: 'C:\\devtask-test-reply-recovery',
  })
  supervisor.inspect = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async (storyId) => ({
    storyId,
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.list = async () => [
    {
      storyId: 'STORY-1',
      port,
      cwd: workspace,
      status: 'running' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ]
  return supervisor
}

/**
 * 轮询等待条件成立（上限 timeoutMs）。
 * @param predicate 条件
 * @param timeoutMs 最长等待毫秒数
 * @returns 条件成立返回 true
 */
async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}
