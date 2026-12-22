import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerAcpRoutes, type AcpRouteDeps } from './acp.js'
import {
  getReplayCacheStats,
  invalidateSessionsCache,
  loadSessionReplay,
  resetReplayCacheStats,
  setReplayLogSink,
} from '../aggregator/sessions-cache.js'
import type { CodeBuddyApi } from '../services/codebuddy-api.js'

/** 测试用 Story ID */
const STORY_ID = 'STORY-1'

/**
 * 构造一条 SSE/NDJSON 响应文本：每条 JSON-RPC 消息一行 `data: ...`（与上游实测的 NDJSON 形态一致）。
 * @param messages JSON-RPC 消息数组
 * @returns 可直接作为 Response body 的文本
 */
function sseText(messages: Array<Record<string, unknown>>): string {
  return `${messages.map((msg) => `data: ${JSON.stringify(msg)}\n\n`).join('')}`
}

/**
 * 构造 `session/update` JSON-RPC 通知消息。
 * @param sessionId 会话 ID
 * @param update 更新体（SessionUpdate）
 * @returns JSON-RPC 通知消息
 */
function sessionUpdateMessage(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }
}

/**
 * 构造 `agent_message_chunk` 更新体。
 * @param messageId 消息聚合 ID（稳定身份）
 * @param text 文本分片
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
 * 构造带 `codebuddy.ai/historyReplay` 边界标记的 `session_info_update` 更新体。
 * @param boundary `start` 或 `end`
 * @returns 更新体
 */
function replayBoundaryUpdate(boundary: 'start' | 'end'): Record<string, unknown> {
  return {
    sessionUpdate: 'session_info_update',
    _meta: { 'codebuddy.ai/historyReplay': boundary },
  }
}

/**
 * 构造一条规范回放事件（供预置回放缓存使用）。
 * @param text 文本
 * @param messageId 消息 ID，默认由文本派生
 * @returns 规范回放事件
 */
function replayEvent(text: string, messageId = `seed-${text}`): Record<string, unknown> {
  return {
    type: 'sessionUpdate',
    sessionId: 'sess-1',
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
      _meta: { 'codebuddy.ai/messageId': messageId },
    },
  }
}

/**
 * 从回放事件数组提取文本分片内容（按序），便于断言。
 * @param events 回放事件数组
 * @returns 文本数组
 */
function textsOf(events: readonly unknown[]): string[] {
  return events.map((event) => {
    const update = (event as { update?: { content?: { text?: string } } }).update
    return update?.content?.text ?? ''
  })
}

/** 上游流处理器：按请求返回 Response，可控制 SSE/JSON/204/异常/挂起 */
type StreamHandler = (request: {
  method: string
  body: Record<string, unknown> | undefined
  signal: AbortSignal
}) => Response | Promise<Response>

let app: Fastify.FastifyInstance | undefined
const exchanges: Array<Parameters<NonNullable<AcpRouteDeps['onAcpExchange']>>[0]> = []
let streamHandler: StreamHandler | undefined
let streamCalls: Array<{ method: string; body: Record<string, unknown> | undefined }> = []

afterEach(async () => {
  await app?.close()
  app = undefined
  streamHandler = undefined
  streamCalls = []
  exchanges.length = 0
  setReplayLogSink(undefined)
  invalidateSessionsCache()
  resetReplayCacheStats()
})

/**
 * 构建挂载 ACP 路由的测试 Fastify 应用；上游流由 `streamHandler` 控制。
 * @param options 可覆盖 onAcpExchange（观察采集结果）与 onReplayUpdateApplied（观察默认 append 结果）
 * @returns Fastify 应用实例
 */
async function buildAcpApp(
  options: {
    onAcpExchange?: NonNullable<AcpRouteDeps['onAcpExchange']>
    onReplayUpdateApplied?: NonNullable<AcpRouteDeps['onReplayUpdateApplied']>
    logReplayError?: NonNullable<AcpRouteDeps['logReplayError']>
    replaySource?: NonNullable<AcpRouteDeps['replaySource']>
  } = {},
): Promise<Fastify.FastifyInstance> {
  // forceCloseConnections：abort 用例中客户端已断开的长连接否则会让 close 等到 keep-alive 超时（约 4s）
  const instance = Fastify({ logger: false, forceCloseConnections: true })
  const api = {
    openStream: async (
      _port: number,
      _path: string,
      signal: AbortSignal,
      opts?: { method?: string; body?: unknown },
    ): Promise<Response> => {
      const method = opts?.method ?? 'GET'
      const body =
        opts?.body && typeof opts.body === 'object'
          ? (opts.body as Record<string, unknown>)
          : undefined
      streamCalls.push({ method, body })
      if (!streamHandler) throw new Error('streamHandler not configured')
      return streamHandler({ method, body, signal })
    },
  } as unknown as CodeBuddyApi
  registerAcpRoutes(instance, {
    ensureStoryService: async (storyId) =>
      ({
        storyId,
        port: 1,
        cwd: 'C:\\workspaces\\story-one\\repo',
        status: 'running',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }) as never,
    api,
    onAcpExchange: options.onAcpExchange ?? ((input) => exchanges.push(input)),
    ...(options.onReplayUpdateApplied
      ? { onReplayUpdateApplied: options.onReplayUpdateApplied }
      : {}),
    ...(options.logReplayError ? { logReplayError: options.logReplayError } : {}),
    ...(options.replaySource ? { replaySource: options.replaySource } : {}),
  })
  await instance.ready()
  app = instance
  return instance
}

/**
 * 等待条件成立（轮询）。
 * Fastify `inject` 对 hijack 的 SSE 响应会在流写出时立即 resolve，而路由内的 `await pipeline` 与
 * `finally` 中的 onAcpExchange 会在之后完成；测试在断言采集结果/回调入参前等待收尾。
 * @param predicate 条件
 * @param timeoutMs 最长等待毫秒数
 * @returns 条件成立返回 true
 */
async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

/**
 * 发起 POST `/acp` JSON-RPC 请求，并等待服务端流收尾（采集处理已在 inject 返回后完成）。
 * @param instance Fastify 应用
 * @param method JSON-RPC method
 * @param params 请求 params
 * @param id 请求 id，默认 1
 * @returns 注入响应
 */
async function postAcp(
  instance: Fastify.FastifyInstance,
  method: string,
  params: Record<string, unknown>,
  id = 1,
  options: { waitFor?: () => boolean } = {},
) {
  const res = await instance.inject({
    method: 'POST',
    url: `/api/v1/stories/${STORY_ID}/acp`,
    headers: { 'acp-connection-id': 'conn-1' },
    payload: { jsonrpc: '2.0', id, method, params },
  })
  if (options.waitFor) {
    await waitForCondition(options.waitFor)
  } else {
    await flushServerSettle()
  }
  return res
}

/**
 * 发起 GET `/acp` 通知流请求，等待服务端流收尾。
 * @param instance Fastify 应用
 * @returns 注入响应
 */
async function getAcp(instance: Fastify.FastifyInstance) {
  const res = await instance.inject({
    method: 'GET',
    url: `/api/v1/stories/${STORY_ID}/acp`,
    headers: { 'acp-connection-id': 'conn-1' },
  })
  await flushServerSettle()
  return res
}

/**
 * 等待一小段时间让 hijack 流的异步收尾落地（用于无需等待 onAcpExchange 的用例）。
 * @param ms 毫秒
 * @returns Promise
 */
async function flushServerSettle(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('ACP HTTP 层回放事件采集（POST/GET 双流）', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    resetReplayCacheStats()
  })

  it('POST /acp 的 session/update 被归一化并追加到回放缓存（透传内容不变）', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const body = sseText([
      sessionUpdateMessage('sess-1', chunkUpdate('msg-1', '你好')),
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(res.statusCode).toBe(200)
    // 响应字节原样透传
    expect(res.body).toBe(body)

    const replay = await loadSessionReplay<{ events: Record<string, unknown>[] }>(
      STORY_ID,
      'sess-1',
      async () => {
        throw new Error('should hit cache')
      },
    )
    expect(textsOf(replay.events)).toEqual(['你好'])
    const event = replay.events[0] as Record<string, unknown>
    expect(event).toMatchObject({
      type: 'sessionUpdate',
      sessionId: 'sess-1',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'msg-1' },
      _meta: { 'codebuddy.ai/messageId': 'msg-1' },
    })
    expect(exchanges).toHaveLength(1)
    expect(exchanges[0]).toMatchObject({
      storyId: STORY_ID,
      method: 'session/prompt',
      sessionId: 'sess-1',
      collected: true,
    })
    expect(exchanges[0]?.appendedCount).toBeGreaterThan(0)
  })

  it('GET /acp 通知流的 session/update 同样触发采集（无需 sessionIdOut）', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    streamHandler = () =>
      new Response(sseText([sessionUpdateMessage('sess-1', chunkUpdate('msg-get', '通知流'))]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    const instance = await buildAcpApp()

    const res = await getAcp(instance)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('通知流')

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(textsOf(replay.events)).toEqual(['通知流'])
  })

  it('同一事件在 POST 响应流与 GET 通知流重复出现时只追加一次', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const shared = sessionUpdateMessage('sess-1', chunkUpdate('msg-shared', '同一分片'))
    streamHandler = () =>
      new Response(sseText([shared]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    const instance = await buildAcpApp()

    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    await getAcp(instance)

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(textsOf(replay.events)).toEqual(['同一分片'])
    // 第二次命中去重
    const stats = getReplayCacheStats()
    expect(stats.appendedEvents).toBe(1)
    expect(stats.dropped).toBe(1)
  })

  it('session/load 响应流整段过滤（含边界事件与 end 后事件），不追加也不回退已缓存回放', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [replayEvent('已有')] }))
    const body = sseText([
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('start')),
      sessionUpdateMessage('sess-1', chunkUpdate('load-1', '历史1')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('end')),
      sessionUpdateMessage('sess-1', chunkUpdate('load-2', '结束后的实时')),
      { jsonrpc: '2.0', id: 1, result: { models: {}, modes: {} } },
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/load', { sessionId: 'sess-1' })
    expect(res.body).toBe(body)

    const replay = await loadSessionReplay<{ events: Record<string, unknown>[] }>(
      STORY_ID,
      'sess-1',
      async () => {
        throw new Error('should keep cache')
      },
    )
    expect(textsOf(replay.events)).toEqual(['已有'])
    const stats = getReplayCacheStats()
    expect(stats.appendedEvents).toBe(0)
    expect(stats.fallback).toBe(0)
  })

  it('session/resume 丢弃 historyReplay 区间与初始化配置通知，但放行其它实时更新', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const body = sseText([
      sessionUpdateMessage('sess-1', {
        sessionUpdate: 'config_option_update',
        configOptions: [],
      }),
      sessionUpdateMessage('sess-1', {
        sessionUpdate: 'session_info_update',
        title: '初始化标题',
      }),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('start')),
      sessionUpdateMessage('sess-1', chunkUpdate('resume-history', '历史段')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('end')),
      sessionUpdateMessage('sess-1', chunkUpdate('resume-live', '实时段')),
      { jsonrpc: '2.0', id: 1, result: { models: {}, modes: {} } },
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/resume', { sessionId: 'sess-1' })
    expect(res.body).toBe(body)

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(textsOf(replay.events)).toEqual(['实时段'])
  })

  it('其它 method 只按 historyReplay 区间过滤：区间外实时事件正常采集', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const body = sseText([
      sessionUpdateMessage('sess-1', chunkUpdate('p-0', '区间前')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('start')),
      sessionUpdateMessage('sess-1', chunkUpdate('p-1', '区间内')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('end')),
      sessionUpdateMessage('sess-1', {
        sessionUpdate: 'config_option_update',
        configOptions: [],
      }),
      sessionUpdateMessage('sess-1', chunkUpdate('p-2', '区间后')),
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    // 其它 method 只按区间过滤：区间内事件被丢弃，区间外的实时事件与配置更新均保留
    const kinds = replay.events.map(
      (event) => (event as { update?: { sessionUpdate?: string } }).update?.sessionUpdate,
    )
    expect(kinds).toEqual(['agent_message_chunk', 'config_option_update', 'agent_message_chunk'])
    expect(textsOf(replay.events).filter(Boolean)).toEqual(['区间前', '区间后'])
  })

  it('非 session/update、缺 params.update、非对象 update 不追加且原样透传', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const body = sseText([
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
      { jsonrpc: '2.0', method: 'other/notification', params: { sessionId: 'sess-1' } },
      { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1' } },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'sess-1', update: 'not-an-object' },
      },
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(res.body).toBe(body)

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(replay.events).toEqual([])
    expect(exchanges[0]).toMatchObject({ collected: false, appendedCount: 0 })
    expect(getReplayCacheStats().appended).toBe(0)
    expect(getReplayCacheStats().fallback).toBe(0)
  })

  it('非 SSE 响应（JSON / 204 / 空响应）不触发追加，响应透传保持原样', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    streamHandler = () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    const instance = await buildAcpApp()

    const jsonRes = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(jsonRes.statusCode).toBe(200)
    expect(jsonRes.json()).toEqual({ ok: true })
    expect(jsonRes.headers['content-type']).toContain('application/json')

    streamHandler = () => new Response(null, { status: 204 })
    const emptyRes = await postAcp(instance, 'session/cancel', { sessionId: 'sess-1' })
    expect(emptyRes.statusCode).toBe(204)

    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(replay.events).toEqual([])
    expect(getReplayCacheStats().appended).toBe(0)
  })

  it('坏帧 JSON 与非法 UTF-8 字节不中断透传，后续合法帧仍能采集', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const goodLine = `data: ${JSON.stringify(sessionUpdateMessage('sess-1', chunkUpdate('msg-ok', '完好')))}`
    const raw = `${goodLine}\n\ndata: {bad json\n\ndata: ${JSON.stringify(
      sessionUpdateMessage('sess-1', chunkUpdate('msg-2', '第二')),
    )}\n\n`
    const encoder = new TextEncoder()
    // 模拟上游异常分片：合法帧后混入非法 UTF-8 字节与坏 JSON 行
    const broken = new Uint8Array([...encoder.encode(raw), 0xff, 0xfe, ...encoder.encode(goodLine)])
    streamHandler = () =>
      new Response(broken, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(res.statusCode).toBe(200)
    expect(Buffer.from(res.rawPayload).includes(Buffer.from(goodLine))).toBe(true)

    // 坏帧没有破坏解析状态：合法事件仍被采集，重复出现的 good 分片被去重
    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(textsOf(replay.events)).toEqual(['完好', '第二'])
  })

  it('回调内部异常被吞掉：append 触发 failure 仍不中断透传且 onAcpExchange 被调用', async () => {
    const onAcpExchange = vi.fn()
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    // 监听日志回调抛错时缓存层吞掉异常；路由层的采集回调也须在 try/catch 内
    setReplayLogSink(() => {
      throw new Error('sink exploded')
    })
    const body = sseText([sessionUpdateMessage('sess-1', chunkUpdate('msg-sink', '照常透传'))])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp({ onAcpExchange })

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' }, 1, {
      waitFor: () => onAcpExchange.mock.calls.length > 0,
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(body)
    expect(onAcpExchange).toHaveBeenCalledTimes(1)
    expect(onAcpExchange.mock.calls[0]?.[0]).toMatchObject({ method: 'session/prompt' })
  })

  it('追加 fallback 时 onAcpExchange 拿到 fallback 标记（供回调回退清空）', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    // 没有 sessionUpdate 字段的更新体：归一化失败 → 缓存层回退
    const body = sseText([
      sessionUpdateMessage('sess-1', {
        messageId: 'no-type',
        content: { type: 'text', text: 'x' },
      }),
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp()

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' }, 1, {
      waitFor: () => exchanges.length > 0,
    })
    expect(res.statusCode).toBe(200)
    expect(exchanges[0]).toMatchObject({ fallback: 'missing_session_update' })
    expect(exchanges[0]?.collected).toBe(true)
  })

  it('客户端中断（abort）后流以异常结束，onAcpExchange 仍被调用且带异常标记', async () => {
    const onAcpExchange = vi.fn()
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    // 上游先推一条实时事件，然后持续挂起；客户端断开触发 abort，pipeline 抛错
    streamHandler = ({ signal }) => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              sseText([sessionUpdateMessage('sess-1', chunkUpdate('abort-1', '中断前'))]),
            ),
          )
          signal.addEventListener('abort', () => {
            controller.error(new Error('aborted'))
          })
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const instance = await buildAcpApp({ onAcpExchange })
    await instance.listen({ port: 0, host: '127.0.0.1' })
    const address = instance.server.address()
    const port = typeof address === 'object' && address ? address.port : 0

    const controller = new AbortController()
    const responsePromise = fetch(`http://127.0.0.1:${port}/api/v1/stories/${STORY_ID}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': 'conn-1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'sess-1' },
      }),
      signal: controller.signal,
    })
    const response = await responsePromise
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    controller.abort()
    await reader.cancel().catch(() => undefined)
    // 等待服务端收尾（onAcpExchange 在 finally 中回调）；不要用 vi.waitFor 轮询，短轮询窗口会拖慢用例
    await waitForCondition(() => onAcpExchange.mock.calls.length > 0, 1500)
    const exchange = onAcpExchange.mock.calls[0]?.[0] as {
      aborted?: boolean
      failed?: boolean
      collected?: boolean
      fallback?: string
    }
    expect(onAcpExchange).toHaveBeenCalledTimes(1)
    expect(exchange.collected).toBe(true)
    // 客户端主动中断：必须让回调知道流异常，才能回退清空该会话回放
    expect(Boolean(exchange.aborted || exchange.failed)).toBe(true)
  })
})

describe('ACP 默认 append 路径的只读观察回调（onReplayUpdateApplied）', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    resetReplayCacheStats()
  })

  it('默认追加后回调：POST 与 GET 采集到的更新都带 storyId/update/outcome，去重重复项标记 deduplicated', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const applied: Array<Parameters<NonNullable<AcpRouteDeps['onReplayUpdateApplied']>>[0]> = []
    const shared = sessionUpdateMessage('sess-1', chunkUpdate('msg-apply', '观察'))
    streamHandler = () =>
      new Response(sseText([shared]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    const instance = await buildAcpApp({ onReplayUpdateApplied: (input) => applied.push(input) })

    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    await getAcp(instance)

    expect(applied).toHaveLength(2)
    expect(applied[0]).toMatchObject({
      storyId: STORY_ID,
      sessionId: 'sess-1',
      source: 'post',
      method: 'session/prompt',
      outcome: 'appended',
      appendedCount: 1,
      droppedCount: 0,
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'msg-apply' },
    })
    expect(applied[1]).toMatchObject({
      storyId: STORY_ID,
      sessionId: 'sess-1',
      source: 'get',
      method: 'notification',
      outcome: 'deduplicated',
      appendedCount: 0,
      droppedCount: 1,
    })
  })

  it('缓存未命中时事件进入待合并队列，观察回调 outcome 为 pending；追加回退时为 fallback 并带原因', async () => {
    const applied: Array<Parameters<NonNullable<AcpRouteDeps['onReplayUpdateApplied']>>[0]> = []
    // 缓存未命中（不预置回放）
    streamHandler = () =>
      new Response(
        sseText([sessionUpdateMessage('sess-1', chunkUpdate('msg-pending', '待合并'))]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    const instance = await buildAcpApp({ onReplayUpdateApplied: (input) => applied.push(input) })
    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(applied).toHaveLength(1)
    expect(applied[0]).toMatchObject({ outcome: 'pending', appendedCount: 1, droppedCount: 0 })

    // 归一化失败（缺 sessionUpdate）触发回退
    streamHandler = () =>
      new Response(sseText([sessionUpdateMessage('sess-1', { messageId: 'no-type' })]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(applied).toHaveLength(2)
    expect(applied[1]).toMatchObject({
      outcome: 'fallback',
      fallback: 'missing_session_update',
      appendedCount: 0,
    })
  })

  it('观察回调抛错不影响追加结果与透传；被过滤的更新不触发观察回调', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const onAcpExchange = vi.fn()
    const body = sseText([
      sessionUpdateMessage('sess-1', chunkUpdate('msg-ok', '照常追加')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('start')),
      sessionUpdateMessage('sess-1', chunkUpdate('msg-history', '历史段丢弃')),
      sessionUpdateMessage('sess-1', replayBoundaryUpdate('end')),
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const observed: string[] = []
    const instance = await buildAcpApp({
      onAcpExchange,
      onReplayUpdateApplied: (input) => {
        observed.push(String(input.update.sessionUpdate))
        throw new Error('observer exploded')
      },
    })

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' }, 1, {
      waitFor: () => onAcpExchange.mock.calls.length > 0,
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(body)
    // 只有区间外实时事件进入追加与观察；边界事件与历史区间事件被过滤
    expect(observed).toEqual(['agent_message_chunk'])
    const replay = await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    expect(textsOf(replay.events)).toEqual(['照常追加'])
    expect(onAcpExchange.mock.calls[0]?.[0]).toMatchObject({
      collected: true,
      appendedCount: 1,
      failed: false,
    })
  })

  it('装配层自定义 onSessionUpdate 时不走默认追加路径，但成功处理后同样触发观察回调（outcome=appended）', async () => {
    const instance = Fastify({ logger: false, forceCloseConnections: true })
    const onReplayUpdateApplied = vi.fn()
    const custom = vi.fn()
    const api = {
      openStream: async (): Promise<Response> =>
        new Response(
          sseText([sessionUpdateMessage('sess-1', chunkUpdate('msg-custom', '自定义'))]),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        ),
    } as unknown as CodeBuddyApi
    registerAcpRoutes(instance, {
      ensureStoryService: async (storyId) =>
        ({
          storyId,
          port: 1,
          cwd: 'C:\\workspaces\\story-one\\repo',
          status: 'running',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }) as never,
      api,
      onSessionUpdate: custom,
      onReplayUpdateApplied,
      onAcpExchange: (input) => exchanges.push(input),
    })
    await instance.ready()
    app = instance
    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })

    expect(custom).toHaveBeenCalledTimes(1)
    // 自定义 handler 不写入默认回放缓存（缓存未命中仍为空），但观察回调必须触发，供轻量回复确认
    expect(getReplayCacheStats().pendingSessions).toBe(0)
    expect(onReplayUpdateApplied).toHaveBeenCalledTimes(1)
    expect(onReplayUpdateApplied).toHaveBeenCalledWith(
      expect.objectContaining({
        storyId: STORY_ID,
        sessionId: 'sess-1',
        source: 'post',
        method: 'session/prompt',
        outcome: 'appended',
        appendedCount: 1,
        droppedCount: 0,
        update: expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-custom',
        }),
      }),
    )
  })

  it('自定义 onSessionUpdate 的观察回调抛错不影响透传与自定义 handler；handler 自身抛错则不计入观察', async () => {
    const instance = Fastify({ logger: false, forceCloseConnections: true })
    const onReplayUpdateApplied = vi.fn(() => {
      throw new Error('observer exploded')
    })
    const customOk = vi.fn()
    let shouldThrow = false
    const custom = vi.fn((input: Parameters<NonNullable<AcpRouteDeps['onSessionUpdate']>>[0]) => {
      if (shouldThrow) throw new Error('custom handler exploded')
      customOk(input)
    })
    const body = sseText([
      sessionUpdateMessage('sess-1', chunkUpdate('msg-1', '第一条')),
      sessionUpdateMessage('sess-1', chunkUpdate('msg-2', '第二条')),
    ])
    const api = {
      openStream: async (): Promise<Response> =>
        new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    } as unknown as CodeBuddyApi
    registerAcpRoutes(instance, {
      ensureStoryService: async (storyId) =>
        ({
          storyId,
          port: 1,
          cwd: 'C:\\workspaces\\story-one\\repo',
          status: 'running',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }) as never,
      api,
      onSessionUpdate: custom,
      onReplayUpdateApplied,
      onAcpExchange: (input) => exchanges.push(input),
    })
    await instance.ready()
    app = instance

    await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(customOk).toHaveBeenCalledTimes(2)
    expect(onReplayUpdateApplied).toHaveBeenCalledTimes(2)

    // 第二条事件时自定义 handler 抛错：该条不触发观察回调（异常由流代理吞掉并记录）
    customOk.mockClear()
    onReplayUpdateApplied.mockClear()
    shouldThrow = true
    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(body)
    expect(onReplayUpdateApplied).not.toHaveBeenCalled()
  })
})

describe('回放采集错误日志（logReplayError）', () => {
  beforeEach(() => {
    invalidateSessionsCache()
    resetReplayCacheStats()
  })

  it('采集回调异常经 logReplayError 记录 ACP_REPLAY_CALLBACK_ERROR（含 storyId/method/source），不中断透传', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const errors: Array<Parameters<NonNullable<AcpRouteDeps['logReplayError']>>[0]> = []
    const body = sseText([
      sessionUpdateMessage('sess-1', chunkUpdate('msg-cb', '回调异常前')),
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
    ])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp({
      logReplayError: (info) => errors.push(info),
      replaySource: () => {
        throw new Error('source label failed')
      },
    })

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    // 回调异常不中断透传
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(body)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      code: 'ACP_REPLAY_CALLBACK_ERROR',
      storyId: STORY_ID,
      method: 'session/prompt',
      source: 'post',
    })
    expect(errors[0]?.error).toBeInstanceOf(Error)
  })

  it('未注入 logReplayError 时回调异常静默忽略，不影响透传与采集', async () => {
    await loadSessionReplay(STORY_ID, 'sess-1', async () => ({ events: [] }))
    const body = sseText([sessionUpdateMessage('sess-1', chunkUpdate('msg-quiet', '静默异常'))])
    streamHandler = () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const instance = await buildAcpApp({
      replaySource: () => {
        throw new Error('source label failed')
      },
    })

    const res = await postAcp(instance, 'session/prompt', { sessionId: 'sess-1' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(body)
  })
})
