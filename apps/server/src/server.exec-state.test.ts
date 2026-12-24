import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 'f'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
let sseController: AbortController | undefined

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
  invalidateSessionsCache()
})

/** 等待条件成立。 */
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

/** 构造一条 session/update SSE 帧。 */
function sessionUpdateFrame(update: Record<string, unknown>, sessionId: string): string {
  return `data: ${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })}\n\n`
}

/** 构造一条 agentPhase 阶段更新帧。 */
function phaseFrame(phase: string, sessionId: string, extra: Record<string, unknown> = {}): string {
  return sessionUpdateFrame(
    {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/agentPhase': { phase, startedAt: 1000, ...extra } },
    },
    sessionId,
  )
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

/**
 * 启动可控上游与测试服务。
 * @param onPrompt 收到 session/prompt 后负责写响应（可异步控制结束时机）
 */
async function startEnvironment(onPrompt: (response: import('node:http').ServerResponse) => void) {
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
      if (url.startsWith('/api/v1/sessions/')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { sessionId: 'sess-1', events: [] } }))
        return
      }
      if (body.method === 'session/prompt') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        onPrompt(response)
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
    dataDirectory: 'C:\\devtask-exec-state-test-data',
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
  return { baseUrl, events }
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

/** 读取会话状态接口。 */
async function fetchStatus(baseUrl: string, sessionId: string) {
  const response = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/${sessionId}/status`, {
    headers: { 'x-devtask-token': accessToken },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as Record<string, any>
}

describe('Session 执行状态外部行为', () => {
  it('受理后即准备中，九种阶段依次推送并更新 status 契约', async () => {
    let finish: (() => void) | undefined
    const { baseUrl, events } = await startEnvironment((response) => {
      const sessionId = 'sess-phases'
      const frames = [
        phaseFrame('preparing', sessionId),
        phaseFrame('model_requesting', sessionId),
        phaseFrame('model_streaming', sessionId),
        phaseFrame('model_done', sessionId),
        phaseFrame('tool_executing', sessionId, { toolName: 'Bash', toolCallId: 'call-1' }),
        phaseFrame('waiting_for_permission', sessionId, { toolName: 'Bash' }),
        phaseFrame('waiting_for_user', sessionId),
        phaseFrame('retrying', sessionId),
        phaseFrame('idle', sessionId),
      ]
      response.write(frames.join(''))
      new Promise<void>((resolve) => {
        finish = resolve
      }).then(() =>
        // 明确终态：end_turn 才收敛轮次（idle 阶段本身不是成功证据）
        response.end(
          sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
        ),
      )
    })
    const accepted = await acceptPrompt(baseUrl, 'sess-phases', 'send-phases')
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'session.update' &&
          event.turnId === accepted.turnId &&
          event.update?._meta?.['codebuddy.ai/agentPhase']?.phase === 'idle',
      ),
    )
    // model_done 不是整轮结束；idle 也不单独证明成功，必须等待明确终态
    const status = await fetchStatus(baseUrl, 'sess-phases')
    expect(status.turn.turnId).toBe(accepted.turnId)
    expect(status.turn.state).toBe('running')
    expect(status.turn.phase).toBe('idle')
    const phaseEvents = events.filter(
      (event) => event.type === 'turn.status' && event.turnId === accepted.turnId,
    )
    // turn.status 的 status 表示执行状态机（running / waiting_*），phase 携带上游阶段
    // （首次 preparing 来自受理登记，同阶段重复推送按顺序保留）
    const phases = phaseEvents.map((event) => event.phase).filter(Boolean)
    const firstSeen: string[] = []
    for (const phase of phases) {
      if (!firstSeen.includes(phase)) firstSeen.push(phase)
    }
    expect(firstSeen).toEqual([
      'preparing',
      'model_requesting',
      'model_streaming',
      'model_done',
      'tool_executing',
      'waiting_for_permission',
      'waiting_for_user',
      'retrying',
      'idle',
    ])
    const toolStatus = phaseEvents.find((event) => event.phase === 'tool_executing')
    expect(toolStatus?.toolName).toBe('Bash')
    expect(toolStatus?.phaseStartedAt).toBe(1000)
    expect(phaseEvents.find((event) => event.phase === 'waiting_for_permission')?.status).toBe(
      'waiting_permission',
    )
    finish?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const done = await fetchStatus(baseUrl, 'sess-phases')
    expect(done.turn.state).toBe('completed')
  }, 15000)

  it('上游停滞未回显时 /status 返回在途提示词原文供刷新恢复，终态后不再暴露', async () => {
    let finish: (() => void) | undefined
    let promptReceived = false
    const { baseUrl, events } = await startEnvironment((response) => {
      promptReceived = true
      new Promise<void>((resolve) => {
        finish = resolve
      }).then(() =>
        response.end(
          sessionUpdateFrame(
            { sessionUpdate: 'session_end', stopReason: 'end_turn' },
            'sess-stalled',
          ),
        ),
      )
    })
    const accepted = await acceptPrompt(baseUrl, 'sess-stalled', 'send-stalled')
    await waitFor(() => promptReceived)
    const status = await fetchStatus(baseUrl, 'sess-stalled')
    expect(status.tracked).toBe(true)
    expect(status.turn.turnId).toBe(accepted.turnId)
    expect(status.prompt).toBe('执行任务')
    const unknown = await fetchStatus(baseUrl, 'sess-unknown')
    expect(unknown.tracked).toBe(false)
    expect(unknown.prompt).toBeUndefined()
    finish?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const done = await fetchStatus(baseUrl, 'sess-stalled')
    expect(done.turn.state).toBe('completed')
    expect(done.prompt).toBeUndefined()
  }, 15000)

  it('无正文长时间执行工具时保持工具阶段与已用时间，不因无正文判失败或成功', async () => {
    let finish: (() => void) | undefined
    const { baseUrl, events } = await startEnvironment((response) => {
      const sessionId = 'sess-tool'
      response.write(
        phaseFrame('model_requesting', sessionId) +
          phaseFrame('tool_executing', sessionId, { toolName: 'Bash', toolCallId: 'call-9' }),
      )
      new Promise<void>((resolve) => {
        finish = resolve
      }).then(() =>
        response.end(
          sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
        ),
      )
    })
    const accepted = await acceptPrompt(baseUrl, 'sess-tool', 'send-tool')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.status' && event.phase === 'tool_executing'),
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    const status = await fetchStatus(baseUrl, 'sess-tool')
    expect(status.turn.state).toBe('running')
    expect(status.turn.phase).toBe('tool_executing')
    expect(status.turn.toolName).toBe('Bash')
    expect(status.turn.phaseStartedAt).toBe(1000)
    expect(status.turn.lastEventAt).toBeGreaterThan(0)
    expect(status.turn.finishedAt).toBeUndefined()
    finish?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.status === 'completed'),
    )
    const settled = await fetchStatus(baseUrl, 'sess-tool')
    expect(settled.turn.state).toBe('completed')
    expect(settled.turn.finishedAt).toBeGreaterThan(0)
    expect(settled.turn.turnId).toBe(accepted.turnId)
  }, 15000)

  it('缺少终态的 EOF 进入结果待确认，保留最后阶段与时间；活会话与写入占用不作为完成证据', async () => {
    let liveMode = true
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
        if (url === '/api/v1/sessions/live') {
          // 上游 sessions/live 仅提供活会话与写入占用（辅助信息），不携带执行结果
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              data: liveMode
                ? { sessionId: 'sess-eof', writerOccupied: true }
                : { sessionId: 'sess-eof', writerOccupied: false },
            }),
          )
          return
        }
        if (url.startsWith('/api/v1/sessions/')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: 'sess-eof', events: [] } }))
          return
        }
        if (body.method === 'session/prompt') {
          // 模拟无 SSE 包装但不带终态的上游流，便于稳定验证「EOF 缺少终态」
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          response.write(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'session/update',
              params: {
                sessionId: 'sess-eof',
                update: {
                  sessionUpdate: 'session_info_update',
                  _meta: {
                    'codebuddy.ai/agentPhase': {
                      phase: 'tool_executing',
                      startedAt: 1000,
                      toolName: 'Grep',
                      toolCallId: 'call-2',
                    },
                  },
                },
              },
            })}\n\n`,
          )
          // 缺少 session_end 终态直接 EOF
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
    const port = (upstream.address() as AddressInfo).port
    const supervisor = new StoryServiceSupervisor({
      dataDirectory: 'C:////devtask-exec-state-test-data',
    })
    supervisor.inspect = async (storyId) => ({
      storyId,
      port,
      cwd: 'C:////workspaces////story-one////repo',
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    supervisor.ensureRunning = async (storyId) => ({
      storyId,
      port,
      cwd: 'C:////workspaces////story-one////repo',
      status: 'running',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    app = buildServer({
      token: accessToken,
      logger: false,
      workspacesRoot: 'C:////workspaces',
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

    const accepted = await acceptPrompt(baseUrl, 'sess-eof', 'send-eof')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finished = events.find(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finished?.status).toBe('unconfirmed')
    expect(finished?.execution?.state).toBe('unconfirmed')
    expect(finished?.execution?.phase).toBe('tool_executing')
    expect(finished?.execution?.toolName).toBe('Grep')
    expect(finished?.execution?.lastEventAt).toBeGreaterThan(0)

    // 1) 上游仍报告活会话且写入占用：只是辅助信息，待确认结果不得被推断为完成
    const liveRes = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/live`, {
      headers: { 'x-devtask-token': accessToken },
    })
    expect(liveRes.status).toBe(200)
    expect((await liveRes.json()).writerOccupied).toBe(true)
    const whileLive = await fetchStatus(baseUrl, 'sess-eof')
    expect(whileLive.turn.state).toBe('unconfirmed')
    expect(whileLive.turn.phase).toBe('tool_executing')
    expect(whileLive.turn.toolName).toBe('Grep')
    expect(whileLive.turn.lastEventAt).toBeGreaterThan(0)
    expect(whileLive.turn.finishedAt).toBeGreaterThan(0)

    // 2) 注入一个 writerOccupied=false 的活会话结论（辅助信息为空）同样不能作为完成证据
    liveMode = false
    const afterIdle = await fetchStatus(baseUrl, 'sess-eof')
    expect(afterIdle.turn.state).toBe('unconfirmed')
    expect(afterIdle.turn.phase).toBe('tool_executing')
    expect(afterIdle.turn.toolName).toBe('Grep')
    expect(afterIdle.turn.finishedAt).toBe(whileLive.turn.finishedAt)
  }, 15000)

  it('等待审批/回答时标记待处理交互，并在权限解决后清除', async () => {
    let finish: (() => void) | undefined
    const { baseUrl, events } = await startEnvironment((response) => {
      const sessionId = 'sess-approval'
      response.write(
        sessionUpdateFrame(
          {
            sessionUpdate: 'interruption_request',
            interruptionId: 'intr-1',
            toolCallId: 'call-3',
            toolName: 'Write',
            reason: '需要写入文件',
            options: ['allow', 'deny'],
          },
          sessionId,
        ) + phaseFrame('waiting_for_permission', sessionId, { toolName: 'Write' }),
      )
      new Promise<void>((resolve) => {
        finish = resolve
      }).then(() =>
        response.end(
          sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'end_turn' }, sessionId),
        ),
      )
    })
    const accepted = await acceptPrompt(baseUrl, 'sess-approval', 'send-approval')
    await waitFor(() =>
      events.some(
        (event) => event.type === 'turn.status' && event.phase === 'waiting_for_permission',
      ),
    )
    const waiting = await fetchStatus(baseUrl, 'sess-approval')
    expect(waiting.turn.state).toBe('waiting_permission')
    expect(waiting.pendingInteractions).toHaveLength(1)
    expect(waiting.pendingInteractions[0]).toMatchObject({
      kind: 'permission',
      toolName: 'Write',
      toolCallId: 'call-3',
    })
    finish?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const settled = await fetchStatus(baseUrl, 'sess-approval')
    expect(settled.turn.state).toBe('completed')
    expect(settled.pendingInteractions).toHaveLength(0)
  }, 15000)

  it('明确终态只收敛一次：取消与拒绝分别落为 cancelled / refusal，迟到事件不改写终态', async () => {
    let finish: (() => void) | undefined
    const { baseUrl, events } = await startEnvironment((response) => {
      const sessionId = 'sess-cancel'
      response.write(phaseFrame('model_streaming', sessionId))
      new Promise<void>((resolve) => {
        finish = resolve
      }).then(() =>
        response.end(
          sessionUpdateFrame({ sessionUpdate: 'session_end', stopReason: 'cancelled' }, sessionId),
        ),
      )
    })
    const accepted = await acceptPrompt(baseUrl, 'sess-cancel', 'send-cancel')
    await waitFor(() =>
      events.some((event) => event.type === 'turn.status' && event.phase === 'model_streaming'),
    )
    finish?.()
    await waitFor(() =>
      events.some((event) => event.type === 'turn.finished' && event.turnId === accepted.turnId),
    )
    const finishEvents = events.filter(
      (event) => event.type === 'turn.finished' && event.turnId === accepted.turnId,
    )
    expect(finishEvents).toHaveLength(1)
    expect(finishEvents[0]?.status).toBe('cancelled')
    const status = await fetchStatus(baseUrl, 'sess-cancel')
    expect(status.turn.state).toBe('cancelled')
  }, 15000)

  it('回放空闲快照校准：snapshot.busy=false 且本轮用户消息后存在非空助手输出或已完结工具调用时收敛为 completed 并标注来源', async () => {
    let replayPayload: Record<string, unknown> = {
      sessionId: 'sess-snap-done',
      events: [
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-done',
          update: {
            sessionUpdate: 'user_message_chunk',
            messageId: 'u-snap-1',
            content: { type: 'text', text: '执行任务' },
          },
        },
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-done',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-snap-1',
            content: { type: 'text', text: '已完成任务输出' },
          },
        },
      ],
      snapshot: { busy: false, activeGoal: null },
    }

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
        if (url === '/api/v1/sessions/live') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: null, writerOccupied: false } }))
          return
        }
        if (url.startsWith('/api/v1/sessions/') && url.endsWith('/replay')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: replayPayload }))
          return
        }
        if (body.method === 'session/prompt') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            phaseFrame(
              'model_streaming',
              String((body.params as any)?.sessionId ?? 'sess-snap-done'),
            ),
          )
          setTimeout(() => response.end(), 30)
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
      dataDirectory: 'C:\\devtask-exec-state-test-data',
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
      acpIdleCalibrationGraceMs: 5000,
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

    // 1) 非空助手输出：即使未过宽限期，回放尾部已见本轮用户消息且存在助手输出 -> 立即收敛为 completed
    const accepted1 = await acceptPrompt(baseUrl, 'sess-snap-done', 'send-snap-text')
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'turn.finished' &&
          event.turnId === accepted1.turnId &&
          event.status === 'completed',
      ),
    )
    const finished1 = events.find(
      (event) =>
        event.type === 'turn.finished' &&
        event.turnId === accepted1.turnId &&
        event.status === 'completed',
    )
    expect(finished1?.execution?.terminalSource).toBe('replay_idle_snapshot')
    const status1 = await fetchStatus(baseUrl, 'sess-snap-done')
    expect(status1.turn.state).toBe('completed')
    expect(status1.turn.terminalSource).toBe('replay_idle_snapshot')

    // 2) 无文本但存在已完结工具调用（tool_call_update status=completed）：同样收敛为 completed
    replayPayload = {
      sessionId: 'sess-snap-tool',
      events: [
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-tool',
          update: {
            sessionUpdate: 'user_message_chunk',
            messageId: 'u-snap-2',
            content: { type: 'text', text: '执行任务' },
          },
        },
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-tool',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-done-1',
            toolName: 'Bash',
            status: 'in_progress',
          },
        },
        {
          type: 'sessionUpdate',
          sessionId: 'sess-snap-tool',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-done-1',
            status: 'completed',
          },
        },
      ],
      snapshot: { busy: false },
    }
    const accepted2 = await acceptPrompt(baseUrl, 'sess-snap-tool', 'send-snap-tool')
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'turn.finished' &&
          event.turnId === accepted2.turnId &&
          event.status === 'completed',
      ),
    )
    const status2 = await fetchStatus(baseUrl, 'sess-snap-tool')
    expect(status2.turn.state).toBe('completed')
    expect(status2.turn.terminalSource).toBe('replay_idle_snapshot')
  }, 15000)

  it('回放空闲快照安全边界：未过宽限期不误收、过宽限期无回复收敛为 error 且不自动重发、同文旧轮次不串台、非当前活动槽不误收', async () => {
    let promptHits = 0
    let delayFirstReplay: (() => void) | undefined
    let holdFirstReplay = false
    const replayBySession: Record<string, Record<string, unknown>> = {
      'sess-grace': {
        sessionId: 'sess-grace',
        events: [
          // 模拟基线里已有上一轮相同文本「执行任务」与助手回复（未带 session_end）
          {
            type: 'sessionUpdate',
            sessionId: 'sess-grace',
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'u-old-same',
              content: { type: 'text', text: '执行任务' },
            },
          },
          {
            type: 'sessionUpdate',
            sessionId: 'sess-grace',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-old-same',
              content: { type: 'text', text: '上一轮旧回复' },
            },
          },
        ],
        snapshot: { busy: false },
      },
      'sess-retired': {
        sessionId: 'sess-retired',
        events: [
          {
            type: 'sessionUpdate',
            sessionId: 'sess-retired',
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'u-ret-1',
              content: { type: 'text', text: '执行任务' },
            },
          },
          {
            type: 'sessionUpdate',
            sessionId: 'sess-retired',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-ret-1',
              content: { type: 'text', text: '旧轮迟到输出' },
            },
          },
        ],
        snapshot: { busy: false },
      },
    }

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
        if (url === '/api/v1/sessions/live') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { sessionId: null, writerOccupied: false } }))
          return
        }
        const replayMatch = /^\/api\/v1\/sessions\/([^/]+)\/replay$/.exec(url)
        if (replayMatch) {
          const sid = decodeURIComponent(replayMatch[1]!)
          const respond = () => {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({ data: replayBySession[sid] ?? { sessionId: sid, events: [] } }),
            )
          }
          if (sid === 'sess-retired' && holdFirstReplay) {
            holdFirstReplay = false
            delayFirstReplay = respond
            return
          }
          respond()
          return
        }
        if (body.method === 'session/prompt') {
          promptHits += 1
          const sid = String((body.params as any)?.sessionId ?? 'sess-grace')
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          if (sid === 'sess-retired' && promptHits >= 3) {
            // 第二轮在 sess-retired 保持进行中
            response.write(phaseFrame('model_streaming', sid))
            return
          }
          response.write(phaseFrame('model_requesting', sid))
          setTimeout(() => response.end(), 20)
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
      dataDirectory: 'C:\\devtask-exec-state-test-data',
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
      acpIdleCalibrationGraceMs: 180,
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

    // 先通过 /replay 预热 sess-grace 的基线缓存（含上一轮同文本旧回复）
    const warmRes = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-grace/replay`, {
      headers: { 'x-devtask-token': accessToken },
    })
    expect(warmRes.status).toBe(200)

    // 1) 发送同文本新轮次 -> EOF -> 未过 180ms 宽限期且无新回复：绝不误收，也不复用基线旧回复
    const accepted1 = await acceptPrompt(baseUrl, 'sess-grace', 'send-grace-1')
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'turn.finished' &&
          event.turnId === accepted1.turnId &&
          event.status === 'unconfirmed',
      ),
    )
    const beforeGrace = await fetchStatus(baseUrl, 'sess-grace')
    expect(beforeGrace.turn.state).toBe('unconfirmed')
    expect(promptHits).toBe(1)

    // 2) 超过宽限期且仍无助手输出 -> 通过校准收敛为明确 error 终态，绝不自动重发
    await new Promise((resolve) => setTimeout(resolve, 220))
    await fetchStatus(baseUrl, 'sess-grace')
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === 'turn.finished' &&
          event.turnId === accepted1.turnId &&
          event.status === 'error',
      ),
    )
    const afterGrace = await fetchStatus(baseUrl, 'sess-grace')
    expect(afterGrace.turn.state).toBe('error')
    expect(afterGrace.turn.terminalSource).toBe('replay_idle_snapshot')
    expect(afterGrace.turn.errorMessage).toContain('上游已空闲')
    expect(promptHits).toBe(1)

    // 3) 非当前活动槽（已退役轮次）不得借整会话级 snapshot.busy=false 收敛
    holdFirstReplay = true
    const retiredAccepted = await acceptPrompt(baseUrl, 'sess-retired', 'send-retired-1')
    await waitFor(() => delayFirstReplay !== undefined)
    // 启动同会话新轮次（把 retiredAccepted 推入 slot.retired，slot.active 为新轮次）
    const activeAccepted = await acceptPrompt(baseUrl, 'sess-retired', 'send-active-2')
    expect(activeAccepted.turnId).not.toBe(retiredAccepted.turnId)
    // 放行旧轮次在途的 /replay（返回 snapshot: { busy: false } + 助手输出）
    delayFirstReplay?.()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const retiredCompleted = events.filter(
      (event) =>
        event.type === 'turn.finished' &&
        event.turnId === retiredAccepted.turnId &&
        event.status === 'completed',
    )
    expect(retiredCompleted).toHaveLength(0)
    const currentStatus = await fetchStatus(baseUrl, 'sess-retired')
    expect(currentStatus.turn.turnId).toBe(activeAccepted.turnId)
    expect(currentStatus.turn.state).toBe('running')
  }, 15000)

  it('实例单连接忙锁：sess-1 轮次在途时拦截同实例 sess-2 的 prompt/settings/activate 并返回 409 STORY_TURN_BUSY，结束后恢复并懒切回', async () => {
    let finishSess1: (() => void) | undefined
    const recordedAcp: Array<{ method: string; sessionId?: string }> = []
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (url === '/api/v1/acp/connect') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ data: { connectionId: 'conn-mutex-1' } }))
          return
        }
        if (request.method === 'POST' && url === '/api/v1/acp') {
          const method = String(body.method ?? '')
          const params = (body.params ?? {}) as Record<string, unknown>
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
          recordedAcp.push({ method, ...(sessionId ? { sessionId } : {}) })
          if (method === 'session/prompt' && sessionId === 'sess-1') {
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.write(phaseFrame('model_streaming', 'sess-1'))
            finishSess1 = () => {
              response.end(
                sessionUpdateFrame(
                  { sessionUpdate: 'session_end', stopReason: 'end_turn' },
                  'sess-1',
                ),
              )
            }
            return
          }
          if (method === 'session/prompt' && sessionId === 'sess-2') {
            response.writeHead(200, { 'content-type': 'text/event-stream' })
            response.end(
              sessionUpdateFrame(
                { sessionUpdate: 'session_end', stopReason: 'end_turn' },
                'sess-2',
              ),
            )
            return
          }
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
      dataDirectory: 'C:\\devtask-exec-mutex-test-data',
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

    // 1) sess-1 启动轮次并进入流式在途
    const p1 = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-1/prompt`, {
      method: 'POST',
      headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ sendId: 'send-s1', prompt: [{ type: 'text', text: 'run s1' }] }),
    })
    expect(p1.status).toBe(202)
    const { turnId: turn1 } = (await p1.json()) as { turnId: string }
    await waitFor(() => finishSess1 !== undefined)

    // 2) 在途期间：同实例 sess-2 的发送、改设置、显式激活一律返回 409 STORY_TURN_BUSY，不抢占连接
    const headers = { 'x-devtask-token': accessToken, 'content-type': 'application/json' }
    const [p2, set2, act2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-2/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sendId: 'send-s2', prompt: [{ type: 'text', text: 'run s2' }] }),
      }),
      fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-2/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'set_model', modelId: 'model-x' }),
      }),
      fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-2/activate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      }),
    ])
    for (const res of [p2, set2, act2]) {
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({
        error: {
          code: 'STORY_TURN_BUSY',
          busyKind: 'turn',
          busySessionId: 'sess-1',
          busyTurnId: turn1,
        },
      })
    }
    expect(recordedAcp.some((item) => item.sessionId === 'sess-2')).toBe(false)

    // 3) sess-1 收敛后：sess-2 发送恢复正常，并自动懒切活 session/resume(sess-2)
    finishSess1?.()
    await waitFor(async () => {
      const s = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-1/status`, {
        headers: { 'x-devtask-token': accessToken },
      })
      const body = (await s.json()) as { turn?: { state?: string } }
      return body.turn?.state === 'completed'
    })

    const p2After = await fetch(`${baseUrl}/api/v1/stories/STORY-1/sessions/sess-2/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sendId: 'send-s2-after', prompt: [{ type: 'text', text: 'run s2' }] }),
    })
    expect(p2After.status).toBe(202)
    await waitFor(() =>
      recordedAcp.some((item) => item.method === 'session/prompt' && item.sessionId === 'sess-2'),
    )
    expect(
      recordedAcp.some((item) => item.method === 'session/resume' && item.sessionId === 'sess-2'),
    ).toBe(true)
  }, 15000)
})
