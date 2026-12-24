import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'h'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

/**
 * 等待条件成立。
 * @param predicate 条件
 * @param timeoutMs 超时毫秒
 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 构造 session/update SSE 帧。 */
function sessionUpdateFrame(update: Record<string, unknown>, sessionId = 'sess-history'): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条正文分片 update。 */
function textUpdate(text: string, messageId = 'hist-msg'): Record<string, unknown> {
  return {
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
    _meta: { 'codebuddy.ai/messageId': messageId },
  }
}

/** 解析 SSE 文本为 JSON 对象数组。 */
function parseSse(text: string): Array<Record<string, any>> {
  return text.split(/\r?\n\r?\n/).flatMap((block) => {
    const line = block.split(/\r?\n/).find((part) => part.startsWith('data:'))
    if (!line) return []
    try {
      return [JSON.parse(line.slice(5).trim()) as Record<string, any>]
    } catch {
      return []
    }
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

/**
 * 启动可控上游与测试服务。
 * 上游记录所有 ACP 方法并允许按需切换 session/resume 的错误响应。
 * @param options.historyEvents 初始历史回放事件
 * @returns 测试服务地址、已打开的通知流与上游方法日志
 */
async function startHistoryEnv(
  options: {
    historyEvents?: Array<Record<string, unknown>>
    snapshot?: { busy?: boolean; activeGoal?: unknown }
  } = {},
) {
  const methods: string[] = []
  let notifyResponse: import('node:http').ServerResponse | undefined
  let promptResponse: import('node:http').ServerResponse | undefined
  let resumeError: { code: number; message: string } | undefined
  let replayHits = 0
  let snapshot = options.snapshot
  let historyEvents = options.historyEvents ?? [
    {
      type: 'sessionUpdate',
      sessionId: 'sess-history',
      update: textUpdate('历史正文', 'hist-a'),
    },
  ]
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
      if (typeof body.method === 'string') methods.push(body.method)
      if (url === '/api/v1/acp/connect') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
        return
      }
      if (request.method === 'GET' && url === '/api/v1/acp') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('event: message\n\n')
        notifyResponse = response
        return
      }
      if (url.startsWith('/api/v1/sessions/') && url.endsWith('/replay')) {
        replayHits += 1
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            data: {
              sessionId: 'sess-history',
              events: historyEvents,
              ...(snapshot !== undefined ? { snapshot } : {}),
            },
          }),
        )
        return
      }
      if (url.startsWith('/api/v1/sessions/') && url.endsWith('/cost')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { totalCost: 0 } }))
        return
      }
      if (request.method === 'POST' && url === '/api/v1/acp') {
        if (body.method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          return
        }
        if (body.method === 'session/resume') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          if (resumeError) {
            response.write(
              `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, error: resumeError })}\n\n`,
            )
          } else {
            response.write(
              `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { models: {}, modes: {} } })}\n\n`,
            )
          }
          response.end()
          return
        }
        if (body.method === 'session/load') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { models: {}, modes: {} } })}\n\n`,
          )
          response.end()
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(sessionUpdateFrame(textUpdate('POST 实时', 'post-live')))
          promptResponse = response
          setTimeout(() => {
            try {
              response.end()
            } catch {
              // 已关闭忽略
            }
          }, 80)
          return
        }
      }
      if (request.method === 'POST' && url === '/api/v1/acp') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: {} }))
        return
      }
      if (url.startsWith('/api/v1/sessions/')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 'sess-history', events: [] } }))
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
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-history-test-data' })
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
  return {
    baseUrl,
    methods,
    getNotify: () => notifyResponse,
    setPrompt: (value: import('node:http').ServerResponse | undefined) => {
      promptResponse = value
    },
    getPrompt: () => promptResponse,
    setResumeError: (value: { code: number; message: string } | undefined) => {
      resumeError = value
    },
    setHistory: (value: Array<Record<string, unknown>>) => {
      historyEvents = value
    },
    setSnapshot: (value: { busy?: boolean; activeGoal?: unknown } | undefined) => {
      snapshot = value
    },
    getReplayHits: () => replayHits,
  }
}

describe('历史会话恢复与回放一致性服务端契约', () => {
  it('打开历史会话先通过 /replay 与 /status 返回历史与活动轮次，不触发 resume/load', async () => {
    const env = await startHistoryEnv()
    await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/acp/connect`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken },
    })
    const replay = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(replay.status).toBe(200)
    const replayBody = (await replay.json()) as { events?: unknown[] }
    expect(replayBody.events).toHaveLength(1)
    const status = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/status`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(status.status).toBe(200)
    const statusBody = (await status.json()) as { storyId?: string; sessionId?: string }
    expect(statusBody.storyId).toBe('STORY-1')
    expect(statusBody.sessionId).toBe('sess-history')
    expect(env.methods).not.toContain('session/resume')
    expect(env.methods).not.toContain('session/load')
  })

  it('活动轮次直接复用 Node 跟踪状态；仅 -32601 触发一次 session/load，其他错误不切换', async () => {
    const env = await startHistoryEnv()
    await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/acp/connect`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken },
    })
    const accepted = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          sendId: 'send-history-1',
          prompt: [{ type: 'text', text: '继续执行' }],
        }),
      },
    )
    expect(accepted.status).toBe(202)
    const acceptance = (await accepted.json()) as { turnId: string }
    await waitFor(() => env.getPrompt() !== undefined)
    const resumesBeforeStatus = env.methods.filter((method) => method === 'session/resume').length
    const status = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/status`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    const statusBody = (await status.json()) as {
      tracked?: boolean
      turn?: { turnId?: string; state?: string }
    }
    expect(statusBody.tracked).toBe(true)
    expect(statusBody.turn?.turnId).toBe(acceptance.turnId)
    expect(statusBody.turn?.state).toBe('running')
    // /status 查询自身不触发 session/resume 或 session/load
    expect(env.methods.filter((method) => method === 'session/resume')).toHaveLength(
      resumesBeforeStatus,
    )
    expect(env.methods.filter((method) => method === 'session/load')).toHaveLength(0)

    // 等待在途轮次结束后，验证空闲态 POST /acp 错误码透传（在途期间会被忙锁拦截为 409）
    await waitFor(async () => {
      const s = await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/status`, {
        headers: { 'x-devtask-token': accessToken },
      })
      const body = (await s.json()) as { turn?: { state?: string } }
      return body.turn?.state !== 'running'
    })

    // 上游流水线错误码透传：-32601 由前端/调用方判定单次回退
    env.setResumeError({ code: -32601, message: 'Method not found' })
    const resumeResponse = await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/acp`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'session/resume',
        params: { sessionId: 'sess-history' },
      }),
    })
    expect(resumeResponse.status).toBe(200)
    const resumeText = await resumeResponse.text()
    expect(resumeText).toContain('-32601')

    env.setResumeError({ code: -32000, message: 'other error' })
    const otherResponse = await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/acp`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'session/resume',
        params: { sessionId: 'sess-history' },
      }),
    })
    expect(otherResponse.status).toBe(200)
    expect(await otherResponse.text()).toContain('-32000')
  })

  it('回放与实时增量在 SSE 同一边界合并，不出现重复', async () => {
    const env = await startHistoryEnv({
      historyEvents: [
        {
          type: 'sessionUpdate',
          sessionId: 'sess-history',
          update: textUpdate('历史一', 'hist-a'),
        },
      ],
    })
    const controller = new AbortController()
    const received: Array<Record<string, any>> = []
    const ssePromise = fetch(`${env.baseUrl}/api/v1/events`, {
      headers: { 'x-devtask-token': accessToken },
      signal: controller.signal,
    }).then(async (res) => {
      const reader = res.body?.getReader()
      if (!reader) return
      const decoder = new TextDecoder()
      let text = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          text += decoder.decode(value, { stream: true })
          const boundary = text.lastIndexOf('\n\n')
          if (boundary < 0) continue
          received.push(...parseSse(text.slice(0, boundary)))
          text = text.slice(boundary + 2)
        }
      } catch {
        // 测试主动 abort 读取流
      }
    })
    try {
      await waitFor(() => received.some((event) => event.stream === 'snapshot'))
      // 先通过托管 prompt 让 Node 建立活动轮次与上游通知流
      const accepted = await fetch(
        `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/prompt`,
        {
          method: 'POST',
          headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            sendId: 'send-sse-merge',
            prompt: [{ type: 'text', text: '开始' }],
          }),
        },
      )
      expect(accepted.status).toBe(202)
      await waitFor(
        () =>
          env.getNotify() !== undefined &&
          received.some((event) => event.update?.content?.text === 'POST 实时'),
      )
      // 上游通知流与 POST 双推历史重复事件与 GET 独有实时增量：重复只显示一次，实时仅一次
      // 先确保 /replay 已建立权威历史缓存，再推送与历史相同的事件进行跨来源去重
      await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay`, {
        headers: { 'x-devtask-token': accessToken },
      })
      env.getNotify()!.write(sessionUpdateFrame(textUpdate('历史一', 'hist-a')))
      env.getNotify()!.write(sessionUpdateFrame(textUpdate('实时二', 'live-b')))
      env.getNotify()!.write(sessionUpdateFrame(textUpdate('实时二', 'live-b')))
      await waitFor(
        () => received.filter((event) => event.update?.content?.text === '实时二').length >= 1,
      )
      const updates = received.filter((event) => event.type === 'session.update')
      expect(updates.every((event) => event.storyId === 'STORY-1')).toBe(true)
      // 历史回放与实时增量同事件只出现一次，重复增量只出现一次，POST 流事件仅一次
      expect(updates.filter((event) => event.update?.content?.text === '历史一')).toHaveLength(0)
      expect(updates.filter((event) => event.update?.content?.text === '实时二')).toHaveLength(1)
      expect(updates.filter((event) => event.update?.content?.text === 'POST 实时')).toHaveLength(1)
    } finally {
      controller.abort()
      await ssePromise.catch(() => undefined)
    }
  })

  it('透传回放顶层 snapshot 字段，?fresh=1 绕过 3 小时缓存，且追加实时事件或活动轮次会清除陈旧 snapshot', async () => {
    const env = await startHistoryEnv({
      snapshot: { busy: false, activeGoal: null },
    })

    // 1. 首次拉取保留顶层 snapshot；普通二次请求命中 3h 缓存
    const first = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as {
      snapshot?: { busy?: boolean; activeGoal?: unknown }
    }
    expect(firstBody.snapshot).toEqual({ busy: false, activeGoal: null })
    expect(env.getReplayHits()).toBe(1)

    const cached = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(cached.status).toBe(200)
    expect(env.getReplayHits()).toBe(1)

    // 2. ?fresh=1 穿透 3h 缓存拉取新鲜上游数据并更新缓存
    env.setSnapshot({ busy: true, activeGoal: { goalId: 'g-1' } })
    env.setHistory([
      {
        type: 'sessionUpdate',
        sessionId: 'sess-history',
        update: textUpdate('历史正文', 'hist-a'),
      },
      {
        type: 'sessionUpdate',
        sessionId: 'sess-history',
        update: textUpdate('新鲜输出', 'hist-b'),
      },
    ])
    const fresh = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay?fresh=1`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(fresh.status).toBe(200)
    const freshBody = (await fresh.json()) as {
      events: unknown[]
      snapshot?: { busy?: boolean; activeGoal?: unknown }
    }
    expect(env.getReplayHits()).toBe(2)
    expect(freshBody.events).toHaveLength(2)
    expect(freshBody.snapshot).toEqual({ busy: true, activeGoal: { goalId: 'g-1' } })

    // 3. 当存在未终结活动轮次或追加实时事件时，缓存中的陈旧 snapshot 必须被清除
    env.setSnapshot({ busy: false, activeGoal: null })
    await fetch(`${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay?fresh=1`, {
      headers: { 'x-devtask-token': accessToken },
    })
    const accepted = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          sendId: 'send-clear-snap',
          prompt: [{ type: 'text', text: '新问题' }],
        }),
      },
    )
    expect(accepted.status).toBe(202)
    await waitFor(() => env.getPrompt() !== undefined)

    const duringTurn = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/replay`,
      { headers: { 'x-devtask-token': accessToken } },
    )
    expect(duringTurn.status).toBe(200)
    const duringTurnBody = (await duringTurn.json()) as {
      snapshot?: { busy?: boolean; activeGoal?: unknown }
    }
    expect(duringTurnBody.snapshot).toBeUndefined()
  })

  it('在途轮次期间对另一会话发起只读 /replay 与 /status：返回 activeSessionId 与 instanceBusy 且不触发 session/resume', async () => {
    const env = await startHistoryEnv()
    const accepted = await fetch(
      `${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-history/prompt`,
      {
        method: 'POST',
        headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          sendId: 'send-busy-preview',
          prompt: [{ type: 'text', text: '长任务执行中' }],
        }),
      },
    )
    expect(accepted.status).toBe(202)
    const { turnId } = (await accepted.json()) as { turnId: string }
    await waitFor(() => env.getPrompt() !== undefined)
    const resumesBeforePreview = env.methods.filter((m) => m === 'session/resume').length

    const [previewReplay, previewStatus] = await Promise.all([
      fetch(`${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-other/replay`, {
        headers: { 'x-devtask-token': accessToken },
      }),
      fetch(`${env.baseUrl}/api/v1/stories/STORY-1/sessions/sess-other/status`, {
        headers: { 'x-devtask-token': accessToken },
      }),
    ])
    expect(previewReplay.status).toBe(200)
    expect(previewStatus.status).toBe(200)
    expect(await previewStatus.json()).toMatchObject({
      storyId: 'STORY-1',
      sessionId: 'sess-other',
      tracked: false,
      activeSessionId: 'sess-history',
      instanceBusy: {
        kind: 'turn',
        storyId: 'STORY-1',
        sessionId: 'sess-history',
        turnId,
      },
    })
    expect(env.methods.filter((m) => m === 'session/resume')).toHaveLength(resumesBeforePreview)
  })
})
