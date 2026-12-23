import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'b'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
const controllers: AbortController[] = []
const upstreamWrites: ServerResponse[] = []
const upstreamBodies: Array<Record<string, unknown>> = []
/** 上游是否让 resolveInterruption 延迟返回（模拟在途提交，便于验证多窗口并发只提交一次） */
let holdResolve: { started: () => void; release: (respond: () => void) => void } | undefined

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
  upstreamBodies.length = 0
  holdResolve = undefined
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

/** 构造一条 interruption_request 审批帧。 */
function interruptionFrame(sessionId: string, overrides: Record<string, unknown> = {}): string {
  return sessionUpdateFrame(
    {
      sessionUpdate: 'interruption_request',
      interruptionId: 'intr-1',
      toolCallId: 'call-1',
      toolName: 'Write',
      reason: '需要写入文件',
      options: ['allow', 'allowAll', 'deny'],
      ...overrides,
    },
    sessionId,
  )
}

/** 解析 SSE 文本为事件数组。 */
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
 * @returns 事件数组、游标与结束句柄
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
 * 启动可控上游与测试服务。
 * 上游对 session/prompt 返回可继续写入的 SSE 响应；对 resolveInterruption 记录请求并返回 JSON-RPC result。
 */
async function startEnvironment() {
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
      if (body.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
        return
      }
      if (url.startsWith('/api/v1/sessions/')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 'sess-1', events: [] } }))
        return
      }
      if (body.method === 'session/prompt') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        upstreamWrites.push(response)
        return
      }
      if (body.method === '_codebuddy.ai/resolveInterruption') {
        if (holdResolve) {
          const hold = holdResolve
          holdResolve = undefined
          hold.started()
          hold.release(() => {
            if (response.writableEnded) return
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          })
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
        return
      }
      if (url === '/api/v1/acp' && typeof body.method === 'string' && body.id !== undefined) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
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
    dataDirectory: 'C:\\devtask-approval-recovery-test-data',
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
  return { baseUrl }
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

/** 读取会话状态文件。 */
async function fetchStatus(baseUrl: string, sessionId: string) {
  const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/status`, {
    headers: { 'x-devtask-token': accessToken },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as Record<string, any>
}

/** 提交决策路由。 */
async function submitDecision(
  baseUrl: string,
  sessionId: string,
  interruptionId: string,
  body: Record<string, unknown>,
) {
  const response = await fetch(
    `${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/interactions/${interruptionId}/resolve`,
    {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  return {
    status: response.status,
    body: (await response.json().catch(() => ({}))) as Record<string, any>,
  }
}

describe('审批与用户提问：保存、恢复、单次提交与同步收起', () => {
  it('离开页面期间待处理审批由 Node 保存；重新订阅后通过快照与 /status 恢复有效项，空或失效项不恢复', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-away'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-away')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(interruptionFrame(sessionId))
    await waitFor(() => upstreamRes.writableLength === 0)
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 没有任何 SSE 订阅者时仍在 /status 中可见（用户离开页面）
    const beforeLeave = await fetchStatus(baseUrl, sessionId)
    expect(beforeLeave.pendingInteractions).toHaveLength(1)
    expect(beforeLeave.pendingInteractions[0]).toMatchObject({
      kind: 'permission',
      interruptionId: 'intr-1',
      toolCallId: 'call-1',
      toolName: 'Write',
      reason: '需要写入文件',
      options: ['allow', 'allowAll', 'deny'],
      turnId: accepted.turnId,
    })

    // 重新进入页面：新的订阅者通过 same-boundary 快照（与缓冲增量）恢复同一待审批项
    const stream = openEventStream(baseUrl)
    await waitFor(() =>
      stream.events.some(
        (event) =>
          event.type === 'turn.interaction' &&
          Array.isArray(event.pendingInteractions) &&
          event.pendingInteractions.some((item: any) => item.interruptionId === 'intr-1'),
      ),
    )
    const snapshot = stream.events.find((event) => event.stream === 'snapshot')
    expect(snapshot?.cursor?.sequence).toBeGreaterThan(0)
    const restored = stream.events.find(
      (event) =>
        event.type === 'turn.interaction' &&
        event.pendingInteractions.some((item: any) => item.interruptionId === 'intr-1'),
    )
    expect(restored?.pendingInteractions[0]).toMatchObject({
      kind: 'permission',
      interruptionId: 'intr-1',
      toolCallId: 'call-1',
      toolName: 'Write',
    })

    // 上游终态：待处理项失效并从 /status 清除（不恢复失效项）
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
    await waitFor(() =>
      stream.events.some(
        (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
      ),
    )
    const settled = await fetchStatus(baseUrl, sessionId)
    expect(settled.pendingInteractions).toHaveLength(0)
    // 终态之后重新订阅（新的观察者只取当下状态）：快照里最近一条待处理交互列表为空，不再恢复失效项
    const reopened = openEventStream(baseUrl)
    await waitFor(() => reopened.events.some((event) => event.stream === 'snapshot'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const interactionEvents = reopened.events.filter((event) => event.type === 'turn.interaction')
    expect(interactionEvents.length).toBeGreaterThan(0)
    const latest = interactionEvents[interactionEvents.length - 1]!
    expect(latest.pendingInteractions).toEqual([])
  }, 15000)

  it('用户提问（interruptionRequest 扩展）同样保存，恢复后可按同一决策链路提交；提交后从 /status 移除', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-question'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-question')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(
      sessionUpdateFrame(
        {
          sessionUpdate: 'session_info_update',
          _meta: {
            'codebuddy.ai/agentPhase': { phase: 'waiting_for_user', startedAt: 1000 },
            'codebuddy.ai/interruptionRequest': {
              id: 'ask-1',
              reason: '请选择要执行的分支',
            },
          },
        },
        sessionId,
      ),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    const waiting = await fetchStatus(baseUrl, sessionId)
    expect(waiting.pendingInteractions).toHaveLength(1)
    expect(waiting.pendingInteractions[0]).toMatchObject({
      kind: 'user',
      interruptionId: 'ask-1',
      reason: '请选择要执行的分支',
      turnId: accepted.turnId,
    })
    const submitted = await submitDecision(baseUrl, sessionId, 'ask-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(submitted.status).toBe(200)
    expect(submitted.body).toMatchObject({ interruptionId: 'ask-1', duplicate: false })
    const after = await fetchStatus(baseUrl, sessionId)
    expect(after.pendingInteractions).toHaveLength(0)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('多窗口同时提交同一审批只向上游提交一次；所有观察者立刻收到已处理并同步收起', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-multi'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-multi')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(interruptionFrame(sessionId))
    await waitFor(
      () => (upstreamBodies.filter((body) => body.method === 'session/prompt') ?? []).length === 1,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    // 两个独立窗口的观察者都在等待同一审批
    const windowA = openEventStream(baseUrl)
    const windowB = openEventStream(baseUrl)
    await waitFor(
      () =>
        windowA.events.some((event) => event.stream === 'snapshot') &&
        windowB.events.some((event) => event.stream === 'snapshot'),
    )
    expect((await fetchStatus(baseUrl, sessionId)).pendingInteractions).toHaveLength(1)

    // 上游延迟返回：两个窗口的提交几乎同时到达 Node
    let releaseRespond: (() => void) | undefined
    let releaseUpstream: (() => void) | undefined
    const respond = new Promise<void>((resolve) => {
      releaseRespond = resolve
    })
    let startedResolve: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    holdResolve = {
      started: () => startedResolve?.(),
      release: (respondNow) => {
        releaseUpstream = respondNow
        void respond.then(() => releaseUpstream?.())
      },
    }
    const first = submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    await started
    const second = submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'deny',
    })
    // 让第二个请求先到达 Node 并返回 duplicate，再放行上游响应
    await new Promise((resolve) => setTimeout(resolve, 50))
    releaseRespond?.()
    const [a, b] = await Promise.all([first, second])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    const resolveCalls = upstreamBodies.filter(
      (body) => body.method === '_codebuddy.ai/resolveInterruption',
    )
    expect(resolveCalls).toHaveLength(1)
    expect(resolveCalls[0]).toMatchObject({
      params: { sessionId, toolCallId: 'call-1', decision: 'allow' },
    })
    const duplicates = [a.body.duplicate, b.body.duplicate].sort()
    expect(duplicates).toEqual([false, true])
    // 两个观察者都收到同步收起（interaction.resolved + 全量为空的 turn.interaction）
    for (const stream of [windowA, windowB]) {
      await waitFor(() =>
        stream.events.some(
          (event) =>
            event.type === 'interaction.resolved' &&
            event.interactionId === 'intr-1' &&
            event.decision === 'allow',
        ),
      )
      expect(
        stream.events.some(
          (event) =>
            event.type === 'turn.interaction' &&
            Array.isArray(event.pendingInteractions) &&
            event.pendingInteractions.length === 0,
        ),
      ).toBe(true)
    }
    // 已处理：状态接口不再返回该项；原轮次继续执行直至结束
    expect((await fetchStatus(baseUrl, sessionId)).pendingInteractions).toHaveLength(0)
    upstreamRes.write(
      sessionUpdateFrame(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-after',
          content: { type: 'text', text: '审批后继续输出' },
        },
        sessionId,
      ),
    )
    await waitFor(() =>
      windowA.events.some(
        (event) =>
          event.type === 'session.update' && event.update?.content?.text === '审批后继续输出',
      ),
    )
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
    await waitFor(() =>
      windowA.events.some(
        (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
      ),
    )
  }, 15000)

  it('提交时校验所属会话、轮次与待处理项：不匹配或已失效拒绝且不访问上游', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-check'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-check')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(
      interruptionFrame(sessionId) +
        interruptionFrame(sessionId, {
          interruptionId: 'intr-second',
          toolCallId: 'call-2',
          toolName: 'Bash',
        }),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    const before = upstreamBodies.filter(
      (body) => body.method === '_codebuddy.ai/resolveInterruption',
    ).length

    // 1) 所属会话不匹配（该会话没有这个待处理项）
    const wrongSession = await submitDecision(baseUrl, 'other-session', 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(wrongSession.status).toBe(409)
    expect(wrongSession.body.error?.code).toBe('INTERACTION_NOT_PENDING')

    // 2) 轮次不匹配
    const wrongTurn = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: 'turn-stale',
      decision: 'allow',
    })
    expect(wrongTurn.status).toBe(409)
    expect(wrongTurn.body.error?.code).toBe('INTERACTION_TURN_MISMATCH')

    // 3) 待处理项不存在
    const missingItem = await submitDecision(baseUrl, sessionId, 'intr-missing', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(missingItem.status).toBe(409)
    expect(missingItem.body.error?.code).toBe('INTERACTION_NOT_PENDING')

    // 4) 非法决策枚举（沿用既有枚举，不新增取值）
    const invalidDecision = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'maybe',
    })
    expect(invalidDecision.status).toBe(400)

    // 5) 缺少所属轮次：参数非法
    const missingTurn = await submitDecision(baseUrl, sessionId, 'intr-1', { decision: 'allow' })
    expect(missingTurn.status).toBe(400)

    // 以上拒绝都没有访问上游，也未收起任何待处理项
    expect(
      upstreamBodies.filter((body) => body.method === '_codebuddy.ai/resolveInterruption').length,
    ).toBe(before)
    const state = await fetchStatus(baseUrl, sessionId)
    expect(state.pendingInteractions).toHaveLength(2)
    expect(state.turn.turnId).toBe(accepted.turnId)

    // 正确提交第一项：只处理该项，第二项仍待处理
    const ok = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'deny',
    })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({
      interruptionId: 'intr-1',
      decision: 'deny',
      duplicate: false,
    })
    const after = await fetchStatus(baseUrl, sessionId)
    expect(after.pendingInteractions).toHaveLength(1)
    expect(after.pendingInteractions[0].interruptionId).toBe('intr-second')

    // 已处理项再次提交：幂等返回，不再向上游提交
    const again = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(again.status).toBe(200)
    expect(again.body.duplicate).toBe(true)
    expect(
      upstreamBodies.filter((body) => body.method === '_codebuddy.ai/resolveInterruption').length,
    ).toBe(before + 1)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('重连（带游标恢复与过期/代次不符自动重同步）不重发审批决策；已提交项不重新出现在快照中', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-reconnect'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-reconnect')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!
    upstreamRes.write(
      interruptionFrame(sessionId) +
        interruptionFrame(sessionId, { interruptionId: 'intr-2', toolCallId: 'call-2' }),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))

    const first = openEventStream(baseUrl)
    await waitFor(() => first.events.some((event) => event.stream === 'snapshot'))
    const snapshot = first.events.find((event) => event.stream === 'snapshot')!
    // 在会话订阅中断前提交第一项审批
    const submitted = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(submitted.status).toBe(200)
    await waitFor(() => first.events.some((event) => event.type === 'interaction.resolved'))
    const cursorSequence = Math.max(
      ...first.events
        .filter((event) => typeof event.sequence === 'number' && event.storyId === 'STORY-1')
        .map((event) => event.sequence),
    )
    // 浏览器断开
    first.controller.abort()
    await first.done
    const promptCountAfterSubmit = upstreamBodies.filter(
      (body) => body.method === 'session/prompt',
    ).length
    const resolveCountAfterSubmit = upstreamBodies.filter(
      (body) => body.method === '_codebuddy.ai/resolveInterruption',
    ).length
    expect(promptCountAfterSubmit).toBe(1)
    expect(resolveCountAfterSubmit).toBe(1)

    // 带本地游标重连：只补增量（已处理事件不重放），审批决策不重发
    const resumed = openEventStream(
      baseUrl,
      `?afterSequence=${cursorSequence}&generation=${snapshot.cursor.generation}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(resumed.events.some((event) => event.stream === 'snapshot')).toBe(false)
    // 重连后提交第二项（一次），随后再次以过期游标重连触发自动重同步
    const second = await submitDecision(baseUrl, sessionId, 'intr-2', {
      turnId: accepted.turnId,
      decision: 'deny',
    })
    expect(second.status).toBe(200)
    await waitFor(() =>
      resumed.events.some(
        (event) => event.type === 'interaction.resolved' && event.interactionId === 'intr-2',
      ),
    )
    // 过期游标 / 代次不符：触发重新同步快照，快照中不再包含已处理的两个审批
    const resynced = openEventStream(baseUrl, '?afterSequence=999999&generation=1')
    await waitFor(() => resynced.events.some((event) => event.stream === 'snapshot'))
    expect(resynced.events.some((event) => event.stream === 'resync.required')).toBe(true)
    const pendingInSnapshot = resynced.events.filter(
      (event) =>
        event.stream === undefined &&
        event.type === 'turn.interaction' &&
        event.pendingInteractions?.length === 0,
    )
    expect(pendingInSnapshot.length).toBeGreaterThan(0)
    // 整个重连过程：prompt 仍只发过一次，审批决策仍只有两次（每项一次），无自动重发
    expect(upstreamBodies.filter((body) => body.method === 'session/prompt')).toHaveLength(1)
    expect(
      upstreamBodies.filter((body) => body.method === '_codebuddy.ai/resolveInterruption'),
    ).toHaveLength(2)
    expect(upstreamBodies.filter((body) => body.method === 'session/cancel')).toHaveLength(0)
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('上游提交失败（HTTP 5xx）时项恢复为待处理，不谎报已处理，可重试', async () => {
    let failResolve = true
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
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          upstreamWrites.push(response)
          return
        }
        if (body.method === '_codebuddy.ai/resolveInterruption') {
          if (failResolve) {
            response.writeHead(500, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'upstream unavailable' } }))
          } else {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
          }
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream?.once('error', reject)
      upstream?.listen(0, '127.0.0.1', resolve)
    })
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:\\devtask-approval-retry-test-data',
    })
    for (const fn of ['inspect', 'ensureRunning'] as const) {
      supervisor[fn] = async (storyId: string) => ({
        storyId,
        port,
        cwd: 'C:\\workspaces\\story-one\\repo',
        status: 'running' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
    }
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
    const sessionId = 'sess-retry'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-retry')
    await waitFor(() => upstreamWrites.length === 1)
    upstreamWrites[0]!.write(interruptionFrame(sessionId))
    await new Promise((resolve) => setTimeout(resolve, 30))

    const failed = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(failed.status).toBe(502)
    expect(failed.body.error?.code).toBe('INTERACTION_UPSTREAM_ERROR')
    const afterFail = await fetchStatus(baseUrl, sessionId)
    // 失败不谎报已处理：项恢复为待处理
    expect(afterFail.pendingInteractions).toHaveLength(1)
    expect(afterFail.pendingInteractions[0].interruptionId).toBe('intr-1')

    // 重试成功：随后项被移除
    failResolve = false
    const retried = await submitDecision(baseUrl, sessionId, 'intr-1', {
      turnId: accepted.turnId,
      decision: 'allow',
    })
    expect(retried.status).toBe(200)
    expect(retried.body.duplicate).toBe(false)
    expect((await fetchStatus(baseUrl, sessionId)).pendingInteractions).toHaveLength(0)
    upstreamWrites[0]!.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)

  it('AskUserQuestion 关联 tool_call 入参补全 toolInput/toolName，并在 resolve 时透传 answers 到返回值与 interaction.resolved', async () => {
    const { baseUrl } = await startEnvironment()
    const sessionId = 'sess-ask-enrich'
    const accepted = await acceptPrompt(baseUrl, sessionId, 'send-ask-enrich')
    await waitFor(() => upstreamWrites.length === 1)
    const upstreamRes = upstreamWrites[0]!

    const stream = openEventStream(baseUrl)
    await waitFor(() => stream.events.some((event) => event.stream === 'snapshot'))

    // 1) interruption_request 缺省 toolName 与 toolInput：按 toolCallId 关联前面 tool_call 的 rawInput
    upstreamRes.write(
      sessionUpdateFrame(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-ask-1',
          toolName: 'AskUserQuestion',
          rawInput: {
            questions: [
              { question: '请选择目标环境', header: '环境', options: [{ label: 'staging' }] },
            ],
          },
        },
        sessionId,
      ) +
        interruptionFrame(sessionId, {
          interruptionId: 'intr-ask-1',
          toolCallId: 'call-ask-1',
          toolName: undefined,
          reason: '需要用户选择',
          options: ['allow', 'deny'],
        }),
    )
    await waitFor(() =>
      stream.events.some(
        (event) =>
          event.type === 'turn.interaction' &&
          Array.isArray(event.pendingInteractions) &&
          event.pendingInteractions.some((item: any) => item.interruptionId === 'intr-ask-1'),
      ),
    )
    const status1 = await fetchStatus(baseUrl, sessionId)
    expect(status1.pendingInteractions[0]).toMatchObject({
      kind: 'permission',
      interruptionId: 'intr-ask-1',
      toolCallId: 'call-ask-1',
      toolName: 'AskUserQuestion',
      toolInput: {
        questions: [
          { question: '请选择目标环境', header: '环境', options: [{ label: 'staging' }] },
        ],
      },
    })
    // permission 类型仍要求 decision（缺省返回 400）
    const missingDecision = await submitDecision(baseUrl, sessionId, 'intr-ask-1', {
      turnId: accepted.turnId,
      answers: { 请选择目标环境: 'staging' },
    })
    expect(missingDecision.status).toBe(400)
    expect(missingDecision.body.error?.code).toBe('INTERACTION_DECISION_INVALID')

    const permResolved = await submitDecision(baseUrl, sessionId, 'intr-ask-1', {
      turnId: accepted.turnId,
      decision: 'allow',
      answers: { 请选择目标环境: 'staging' },
    })
    expect(permResolved.status).toBe(200)
    expect(permResolved.body).toMatchObject({
      interruptionId: 'intr-ask-1',
      decision: 'allow',
      answers: { 请选择目标环境: 'staging' },
      duplicate: false,
    })

    // 2) session_info_update 缺省 toolCallId 且 interruptionRequest 无 questions：兜底关联最近 AskUserQuestion tool_call（兼容 input 字段）
    upstreamRes.write(
      sessionUpdateFrame(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-ask-2',
          toolName: 'AskUserQuestion',
          input: {
            questions: [
              { question: '请选择发布分支', header: '分支', options: [{ label: 'main' }] },
            ],
          },
        },
        sessionId,
      ) +
        sessionUpdateFrame(
          {
            sessionUpdate: 'session_info_update',
            _meta: {
              'codebuddy.ai/agentPhase': { phase: 'waiting_for_user', startedAt: 2000 },
              'codebuddy.ai/interruptionRequest': {
                id: 'ask-2',
                reason: '请选择分支',
              },
            },
          },
          sessionId,
        ),
    )
    await waitFor(() =>
      stream.events.some(
        (event) =>
          event.type === 'turn.interaction' &&
          Array.isArray(event.pendingInteractions) &&
          event.pendingInteractions.some((item: any) => item.interruptionId === 'ask-2'),
      ),
    )
    const status2 = await fetchStatus(baseUrl, sessionId)
    expect(status2.pendingInteractions[0]).toMatchObject({
      kind: 'user',
      interruptionId: 'ask-2',
      toolName: 'AskUserQuestion',
      toolInput: {
        id: 'ask-2',
        reason: '请选择分支',
        questions: [{ question: '请选择发布分支', header: '分支', options: [{ label: 'main' }] }],
      },
    })

    // user 类型允许缺省 decision，仅提交 answers；透传至返回值、重复调用与 interaction.resolved 事件
    const userAnswers = { 请选择发布分支: 'main' }
    const userResolved = await submitDecision(baseUrl, sessionId, 'ask-2', {
      turnId: accepted.turnId,
      answers: userAnswers,
    })
    expect(userResolved.status).toBe(200)
    expect(userResolved.body).toMatchObject({
      interruptionId: 'ask-2',
      answers: userAnswers,
      duplicate: false,
    })
    const duplicateUserResolved = await submitDecision(baseUrl, sessionId, 'ask-2', {
      turnId: accepted.turnId,
      answers: userAnswers,
    })
    expect(duplicateUserResolved.status).toBe(200)
    expect(duplicateUserResolved.body).toMatchObject({
      interruptionId: 'ask-2',
      answers: userAnswers,
      duplicate: true,
    })
    await waitFor(() =>
      stream.events.some(
        (event) =>
          event.type === 'interaction.resolved' &&
          event.interactionId === 'ask-2' &&
          event.answers?.['请选择发布分支'] === 'main',
      ),
    )
    upstreamRes.end(
      sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
    )
  }, 15000)
})
