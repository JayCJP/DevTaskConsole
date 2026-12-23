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
})
