import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'c'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
let sseController: AbortController | undefined

/** 上游收到的全部 JSON-RPC 请求体（按序）；GET 请求附 __path */
const upstreamBodies: Array<Record<string, unknown>> = []

afterEach(async () => {
  sseController?.abort()
  sseController = undefined
  await app?.close()
  app = undefined
  upstream?.closeAllConnections?.()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  upstream = undefined
  upstreamBodies.length = 0
  onCancel = undefined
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

/** 解析 SSE 响应文本为事件数组。 */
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

/** 构造一条 session/update SSE 帧。 */
function sessionUpdateFrame(update: Record<string, unknown>, sessionId: string): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条带 agentPhase 的更新帧。 */
function phaseFrame(phase: string, sessionId: string): string {
  return sessionUpdateFrame(
    { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase } } },
    sessionId,
  )
}

/** 上游对 session/cancel 通知的行为配置（默认 204 并记录请求） */
let onCancel: ((response: import('node:http').ServerResponse) => void) | undefined

/**
 * 启动可控上游与测试服务。
 * 每个 sessionId 的 prompt 流先推阶段事件，再由测试通过 `finish` 结束整轮（补 session_end 与匹配 RPC 结果）。
 * @param sessions 需要模拟的会话 ID 列表（prompt 流保持开启直到测试 finish）
 */
async function startEnvironment(sessions: string[]) {
  const finishes = new Map<string, (reason?: string) => void>()
  const finished = new Set<string>()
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
      upstreamBodies.push({ ...body, __path: url })
      if (url === '/api/v1/acp/connect') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
        return
      }
      if (body.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
        )
        return
      }
      if (body.method === 'session/cancel') {
        if (onCancel) {
          onCancel(response)
          return
        }
        response.writeHead(204)
        response.end()
        return
      }
      if (body.method === 'session/prompt') {
        const params = body.params as { sessionId?: string } | undefined
        const sessionId = params?.sessionId ?? ''
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        if (!sessions.includes(sessionId)) {
          response.end()
          return
        }
        response.write(phaseFrame('model_streaming', sessionId))
        finishes.set(sessionId, (reason = 'cancelled') => {
          if (finished.has(sessionId)) return
          finished.add(sessionId)
          response.end(
            sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: reason }, sessionId) +
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { stopReason: reason },
              })}\n\n`,
          )
        })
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
    dataDirectory: 'C:\\devtask-turn-cancel-test-data',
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
  sseController = controller
  void fetch(`${baseUrl}/api/v1/events`, {
    headers: { 'x-devtask-token': accessToken },
    signal: controller.signal,
  })
    .then(async (res) => {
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
  return {
    baseUrl,
    events,
    /** 让某会话的上游 prompt 流以给定 stopReason 结束 */
    finish: (sessionId: string, reason?: string) => finishes.get(sessionId)?.(reason),
  }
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

/** POST /cancel（控制台会话接口）。 */
async function postCancel(baseUrl: string, sessionId: string, payload: unknown) {
  const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/cancel`, {
    method: 'POST',
    headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = (await response.json().catch(() => ({}))) as Record<string, any>
  return { status: response.status, body }
}

/** 读取会话状态接口。 */
async function fetchStatus(baseUrl: string, sessionId: string) {
  const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/status`, {
    headers: { 'x-devtask-token': accessToken },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as Record<string, any>
}

/** 上游实际收到的 session/cancel 通知列表 */
function cancelRequests(): Array<Record<string, unknown>> {
  return upstreamBodies.filter((body) => body.method === 'session/cancel')
}

describe('轮次精确取消与停止生成', () => {
  it('只按目标 turnId 发送无 id 的 session/cancel 通知；不匹配拒绝且不作用于新一轮', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-exact', 'sess-next'])
    const first = await acceptPrompt(baseUrl, 'sess-exact', 'send-exact-1')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    const firstCancel = await postCancel(baseUrl, 'sess-exact', { turnId: first.turnId })
    expect(firstCancel.status).toBe(200)
    expect(firstCancel.body).toMatchObject({ turnId: first.turnId, status: 'requested' })
    await waitFor(() => cancelRequests().length === 1)
    const cancel = cancelRequests()[0]!
    expect(cancel).not.toHaveProperty('id')
    expect(cancel.params).toMatchObject({ sessionId: 'sess-exact', turnId: first.turnId })
    // 通知已发送不等于远端已停止：未收到远端终态前状态仍为 running
    expect((await fetchStatus(baseUrl, 'sess-exact')).turn.state).toBe('running')
    finish('sess-exact', 'cancelled')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === first.turnId),
    )
    const firstFinished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === first.turnId,
    )
    expect(firstFinished?.status).toBe('cancelled')
    expect((await fetchStatus(baseUrl, 'sess-exact')).turn.state).toBe('cancelled')

    // 新一轮开始后，旧 turnId 的取消必须被拒绝，不得作用于新一轮
    const second = await acceptPrompt(baseUrl, 'sess-next', 'send-exact-2')
    await waitFor(
      () => upstreamBodies.filter((body) => body.method === 'session/prompt').length === 2,
    )
    const staleCancel = await postCancel(baseUrl, 'sess-next', { turnId: first.turnId })
    expect(staleCancel.status).toBe(409)
    expect(staleCancel.body.error?.code).toBe('TURN_MISMATCH')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(cancelRequests()).toHaveLength(1)
    expect((await fetchStatus(baseUrl, 'sess-next')).turn.state).toBe('running')
    // 新一轮自身的 turnId 才可取消
    const secondCancel = await postCancel(baseUrl, 'sess-next', { turnId: second.turnId })
    expect(secondCancel.status).toBe(200)
    await waitFor(() => cancelRequests().length === 2)
    expect(cancelRequests()[1]?.params).toMatchObject({
      sessionId: 'sess-next',
      turnId: second.turnId,
    })
  }, 15000)

  it('重复取消与新窗口对同一轮次的取消幂等：只向启动该轮次的上游连接发送一次通知', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-idem'])
    const accepted = await acceptPrompt(baseUrl, 'sess-idem', 'send-idem')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    const first = await postCancel(baseUrl, 'sess-idem', { turnId: accepted.turnId })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ turnId: accepted.turnId, status: 'requested' })
    // 重复点击（同一窗口 / 第二窗口）不重复发送，仍返回已请求但非重复
    const repeatSameWindow = await postCancel(baseUrl, 'sess-idem', { turnId: accepted.turnId })
    expect(repeatSameWindow.status).toBe(200)
    expect(repeatSameWindow.body).toMatchObject({ turnId: accepted.turnId, status: 'requested' })
    const otherWindow = await postCancel(baseUrl, 'sess-idem', { turnId: accepted.turnId })
    expect(otherWindow.status).toBe(200)
    expect(otherWindow.body).toMatchObject({ turnId: accepted.turnId, status: 'requested' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(cancelRequests()).toHaveLength(1)
    // 页面 SSE 广播一次 turn.cancel_requested（多窗口共享同一事件事实）
    const requestedEvents = events.filter(
      (event) => event.type === 'turn.cancel_requested' && event.turnId === accepted.turnId,
    )
    expect(requestedEvents).toHaveLength(1)
    finish('sess-idem', 'cancelled')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    expect(
      events.filter((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    ).toHaveLength(1)
  }, 15000)

  it('多个窗口并发对同一轮次取消幂等：并发请求也只向上游发送一次通知', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-race'])
    const accepted = await acceptPrompt(baseUrl, 'sess-race', 'send-race')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    // 多个窗口同时点击停止
    const results = await Promise.all([
      postCancel(baseUrl, 'sess-race', { turnId: accepted.turnId }),
      postCancel(baseUrl, 'sess-race', { turnId: accepted.turnId }),
      postCancel(baseUrl, 'sess-race', { turnId: accepted.turnId }),
    ])
    for (const result of results) {
      expect(result.status).toBe(200)
      expect(result.body).toMatchObject({ turnId: accepted.turnId, status: 'requested' })
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(cancelRequests()).toHaveLength(1)
    // 只广播一次取消请求事件（多窗口共享同一事实）
    expect(
      events.filter(
        (event) => event.type === 'turn.cancel_requested' && event.turnId === accepted.turnId,
      ),
    ).toHaveLength(1)
    finish('sess-race', 'cancelled')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
  }, 15000)

  it('取消失败 (上游 500) 时明确返回未确认，不谎报远端已停止；迟到结果仍可更新远端事实', async () => {
    onCancel = (response) => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'cancel exploded' } }))
    }
    const { baseUrl, events, finish } = await startEnvironment(['sess-fail'])
    const accepted = await acceptPrompt(baseUrl, 'sess-fail', 'send-fail')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    const failed = await postCancel(baseUrl, 'sess-fail', { turnId: accepted.turnId })
    expect(failed.status).toBe(200)
    expect(failed.body).toMatchObject({ turnId: accepted.turnId, status: 'unconfirmed' })
    expect(failed.body.errorMessage).toContain('cancel exploded')
    // 未收到远端终态前，执行事实仍是执行中（本地中断 ≠ 远端已停止）
    const statusAfterFail = await fetchStatus(baseUrl, 'sess-fail')
    expect(statusAfterFail.turn.state).toBe('running')
    // 远端迟到结果（实际已完成）可更新远端事实，不污染取消事实
    finish('sess-fail', 'end_turn')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished?.status).toBe('completed')
    expect((await fetchStatus(baseUrl, 'sess-fail')).turn.state).toBe('completed')
  }, 15000)

  it('目标轮次已结束/不存在时拒绝取消；参数缺失返回 400', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-done'])
    const accepted = await acceptPrompt(baseUrl, 'sess-done', 'send-done')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    finish('sess-done', 'end_turn')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    // 轮次已结束：取消被拒绝（不会发到上游）
    const stale = await postCancel(baseUrl, 'sess-done', { turnId: accepted.turnId })
    expect(stale.status).toBe(409)
    const unknown = await postCancel(baseUrl, 'sess-nonexistent', { turnId: accepted.turnId })
    expect(unknown.status).toBe(409)
    expect(cancelRequests()).toHaveLength(0)
    // 缺失 turnId 或格式非法：400
    const missing = await postCancel(baseUrl, 'sess-done', {})
    expect(missing.status).toBe(400)
    expect(missing.body.error?.code).toBe('INVALID_PARAMETERS')
    const wrongType = await postCancel(baseUrl, 'sess-done', { turnId: 123 })
    expect(wrongType.status).toBe(400)
  }, 15000)

  it('取消失败（未确认）后可用同一 turnId 重试：重试成功后重复取消幂等不再重发上游', async () => {
    let fail = true
    onCancel = (response) => {
      if (fail) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'cancel exploded' } }))
        return
      }
      response.writeHead(204)
      response.end()
    }
    const { baseUrl } = await startEnvironment(['sess-retry'])
    const accepted = await acceptPrompt(baseUrl, 'sess-retry', 'send-retry')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    const first = await postCancel(baseUrl, 'sess-retry', { turnId: accepted.turnId })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ status: 'unconfirmed', duplicate: false })
    expect(cancelRequests()).toHaveLength(1)
    // 普通重复点击（未显式 retry）：即使上次未确认也幂等返回 duplicate，不重发上游
    const plainRepeat = await postCancel(baseUrl, 'sess-retry', { turnId: accepted.turnId })
    expect(plainRepeat.status).toBe(200)
    expect(plainRepeat.body).toMatchObject({ status: 'unconfirmed', duplicate: true })
    expect(cancelRequests()).toHaveLength(1)
    // 显式重试（retry: true 且同一 turnId）才重新发往上游
    fail = false
    const retried = await postCancel(baseUrl, 'sess-retry', {
      turnId: accepted.turnId,
      retry: true,
    })
    expect(retried.status).toBe(200)
    expect(retried.body).toMatchObject({ status: 'requested', duplicate: false })
    expect(cancelRequests()).toHaveLength(2)
    // 确认请求成功后再取消幂等（duplicate），不再向上游重发
    const again = await postCancel(baseUrl, 'sess-retry', { turnId: accepted.turnId })
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ status: 'requested', duplicate: true })
    expect(cancelRequests()).toHaveLength(2)
    // 取消状态以重试后的确认结果为准
    const status = await fetchStatus(baseUrl, 'sess-retry')
    expect(status.cancel?.status).toBe('requested')
  }, 15000)

  it('取消已确认（requested）后旧轮次稍后落定：等待其收敛再受理新消息，不并发发出第二次 POST', async () => {
    const { baseUrl, finish } = await startEnvironment(['sess-settle'])
    const first = await acceptPrompt(baseUrl, 'sess-settle', 'send-settle-1')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    const cancel = await postCancel(baseUrl, 'sess-settle', { turnId: first.turnId })
    expect(cancel.status).toBe(200)
    expect(cancel.body).toMatchObject({ status: 'requested', duplicate: false })
    // 新消息到达时旧轮次仍在取消收尾：服务端短暂等待其落定后再受理（不立刻 409）
    const secondPromise = acceptPrompt(baseUrl, 'sess-settle', 'send-settle-2')
    setTimeout(() => finish('sess-settle', 'cancelled'), 120)
    const second = await secondPromise
    expect(second.turnId).not.toBe(first.turnId)
    await waitFor(
      () => upstreamBodies.filter((body) => body.method === 'session/prompt').length === 2,
    )
  }, 15000)

  it('轮次已结束后再取消返回 409 TURN_MISMATCH（过期目标不作用于新一轮）', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-done-cancel'])
    const accepted = await acceptPrompt(baseUrl, 'sess-done-cancel', 'send-done-1')
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    finish('sess-done-cancel', 'end_turn')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const res = await postCancel(baseUrl, 'sess-done-cancel', { turnId: accepted.turnId })
    expect(res.status).toBe(409)
    expect(res.body.error?.code).toBe('TURN_MISMATCH')
    expect(cancelRequests()).toHaveLength(0)
  }, 15000)

  it('同一会话有未落定活动轮次时拒绝不同 sendId 的重叠写入（409），不退休在途轮次、不发第二次 POST', async () => {
    const { baseUrl, events, finish } = await startEnvironment(['sess-overlap'])
    const payload = (sendId: string, text: string) => ({
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ sendId, prompt: [{ type: 'text', text }] }),
    })
    const firstRes = await fetch(
      `${baseUrl}/api/v1/stories/STORY-1/sessions/sess-overlap/prompt`,
      payload('send-a', '第一轮'),
    )
    expect(firstRes.status).toBe(202)
    const first = (await firstRes.json()) as { turnId: string }
    await waitFor(() => upstreamBodies.some((body) => body.method === 'session/prompt'))
    // 同 sendId 重复提交：幂等返回原受理
    const duplicateRes = await fetch(
      `${baseUrl}/api/v1/stories/STORY-1/sessions/sess-overlap/prompt`,
      payload('send-a', '第一轮'),
    )
    expect(duplicateRes.status).toBe(202)
    expect(((await duplicateRes.json()) as { turnId: string; duplicate: boolean }).turnId).toBe(
      first.turnId,
    )
    // 不同 sendId 的第二次写入：拒绝（409），不发出第二次上游 POST
    const overlapRes = await fetch(
      `${baseUrl}/api/v1/stories/STORY-1/sessions/sess-overlap/prompt`,
      payload('send-b', '第二轮'),
    )
    expect(overlapRes.status).toBe(409)
    const overlapBody = (await overlapRes.json()) as {
      error?: { code?: string; message?: string }
    }
    expect(overlapBody.error?.code).toBe('PROMPT_TURN_OVERLAP')
    expect(overlapBody.error?.message).toContain('active turn')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(upstreamBodies.filter((body) => body.method === 'session/prompt')).toHaveLength(1)
    // 在途轮次仍是原轮次（未被退休 / 替换）
    const status = await fetchStatus(baseUrl, 'sess-overlap')
    expect(status.turn?.turnId).toBe(first.turnId)
    expect(status.turn?.state).toBe('running')
    // 上一轮落定终态后才接受新一轮
    finish('sess-overlap')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === first.turnId),
    )
    const nextRes = await fetch(
      `${baseUrl}/api/v1/stories/STORY-1/sessions/sess-overlap/prompt`,
      payload('send-b', '第二轮'),
    )
    expect(nextRes.status).toBe(202)
    const next = (await nextRes.json()) as { turnId: string; duplicate: boolean }
    expect(next.turnId).not.toBe(first.turnId)
    expect(next.duplicate).toBe(false)
    await waitFor(
      () => upstreamBodies.filter((body) => body.method === 'session/prompt').length === 2,
    )
  }, 15000)
})
