import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const token = 'e'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
let sessionListHits = 0
/** 上游是否已把新会话 sess-new 纳入列表（模拟：首条消息后才出现在上游列表） */
let upstreamHasNewSession = false

afterEach(async () => {
  await app?.close()
  if (upstream) await new Promise<void>((resolve) => upstream?.close(() => resolve()))
  app = undefined
  upstream = undefined
  sessionListHits = 0
  upstreamHasNewSession = false
  invalidateSessionsCache()
})

async function listen(target: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    target.once('error', () => resolve())
    target.listen(0, '127.0.0.1', resolve)
  })
}

function buildTestServer(port: number) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-test-cache' })
  supervisor.inspect = async () => ({
    storyId: 'STORY-1',
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  supervisor.ensureRunning = async () => ({
    storyId: 'STORY-1',
    port,
    cwd: workspace,
    status: 'running' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  return buildServer({
    token,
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
      crons: [],
      workspacePipelines: [],
    }),
  })
}

/**
 * 启动假上游。
 * @param onPrompt 可选：收到 ACP `session/prompt` 时的 SSE 响应钩子（返回结束响应的函数），缺省直接结束
 * @returns 上游监听端口
 */
function startUpstream(onPrompt?: (response: ServerResponse) => () => void): Promise<number> {
  upstream = createServer((request, response) => {
    const url = request.url ?? ''
    if (url === '/api/v1/acp/connect') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { connectionId: 'conn-1' } }))
      return
    }
    if (url === '/api/v1/acp') {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        } catch {
          body = {}
        }
        if (body.method === 'session/prompt' && onPrompt) {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          onPrompt(response)()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
      })
      return
    }
    if (url.startsWith('/api/v1/sessions?')) {
      sessionListHits += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      // 两个同 cwd 的会话：sess-1 较新、sess-2 较旧；供 rename/pins 就地更新的断言使用
      response.end(
        JSON.stringify({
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
              // 新会话：上游仅在首条消息后才把它纳入列表（空会话被上游过滤）
              ...(upstreamHasNewSession
                ? [
                    {
                      id: 'sess-new',
                      name: 'session-new',
                      createdAt: 2,
                      updatedAt: 300,
                      messageCount: 1,
                      cwd: workspace,
                      isCurrent: false,
                    },
                  ]
                : []),
            ],
          },
        }),
      )
      return
    }
    if (url.startsWith('/api/v1/sessions/pins')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { pinned: ['sess-2'] } }))
      return
    }
    if (url.includes('/rename')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { ok: true } }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: {} }))
  })
  return listen(upstream).then(() => (upstream?.address() as AddressInfo).port)
}

async function getSessions(): Promise<number> {
  const res = await app!.inject({
    method: 'GET',
    url: '/api/v1/stories/STORY-1/sessions',
    headers: { 'x-devtask-token': token },
  })
  return res.statusCode
}

/** 轮询等待条件成立。 */
async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 读取会话列表响应体（供就地更新断言使用） */
async function getSessionsBody(): Promise<{
  sessions: Array<{ id: string; name: string; pinned: boolean }>
  pinned: string[]
}> {
  const res = await app!.inject({
    method: 'GET',
    url: '/api/v1/stories/STORY-1/sessions',
    headers: { 'x-devtask-token': token },
  })
  return res.json()
}

describe('会话列表缓存链路（HTTP 层）', () => {
  it('连续两次 GET 命中缓存仅请求上游一次；rename 就地更新缓存里的会话名（不重拉上游）', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)

    expect(await getSessions()).toBe(200)
    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(1)

    const rename = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-1/rename',
      headers: { 'x-devtask-token': token },
      payload: { name: 'new name' },
    })
    expect(rename.statusCode, rename.body).toBe(200)

    expect(await getSessions()).toBe(200)
    // rename 不重拉上游：仍命中缓存，但内容已更新为新名
    expect(sessionListHits).toBe(1)
    const body = await getSessionsBody()
    expect(body.sessions.find((session) => session.id === 'sess-1')?.name).toBe('new name')
  }, 20_000)

  it('pins 就地更新缓存里的置顶列表并重排（不重拉上游）', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)

    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(1)

    const pins = await app.inject({
      method: 'PUT',
      url: '/api/v1/stories/STORY-1/sessions/pins',
      headers: { 'x-devtask-token': token },
      payload: { sessionId: 'sess-2', pinned: true },
    })
    expect(pins.statusCode, pins.body).toBe(200)

    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(1)
    const body = await getSessionsBody()
    expect(body.pinned).toContain('sess-2')
    // 置顶优先：sess-2 排到第一且 pinned=true
    expect(body.sessions[0]?.id).toBe('sess-2')
    expect(body.sessions[0]?.pinned).toBe(true)
  }, 20_000)

  it('删除会话后清空对应 Story 的缓存，下次 GET 重新请求上游', async () => {
    const port = await startUpstream()
    app = buildTestServer(port)

    expect(await getSessions()).toBe(200)
    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(1)

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/stories/STORY-1/sessions/sess-1',
      headers: { 'x-devtask-token': token },
    })
    expect(del.statusCode, del.body).toBe(200)

    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(2)
  }, 20_000)

  it('托管 /prompt 受理新轮次并落定后清空该 Story 的列表缓存，新会话随下次 GET 出现（BUG-02）', async () => {
    let releasePrompt: (() => void) | undefined
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const port = await startUpstream((response) => {
      response.write(
        'data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-new","update":{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"hi"}}}}\n\n',
      )
      // 提示词流保持打开，直到测试显式放行（模拟长轮次）
      return () => void promptGate.then(() => response.end())
    }).then(() => (upstream?.address() as AddressInfo).port)
    app = buildTestServer(port)

    // 1. 预热缓存：此时上游列表还没有新会话
    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBe(1)
    expect((await getSessionsBody()).sessions.map((session) => session.id)).not.toContain(
      'sess-new',
    )

    // 2. 经托管 /prompt 发送首条消息；上游随后把新会话纳入列表
    const prompt = await app.inject({
      method: 'POST',
      url: '/api/v1/stories/STORY-1/sessions/sess-new/prompt',
      headers: { 'x-devtask-token': token, 'content-type': 'application/json' },
      payload: { sendId: 'send-1', prompt: [{ type: 'text', text: '你好' }] },
    })
    expect(prompt.statusCode, prompt.body).toBe(202)
    upstreamHasNewSession = true
    // 受理后页面再次读取列表（或刷新）：缓存已失效，应重新拉取上游并看到新会话
    const afterAccept = await getSessionsBody()
    expect(sessionListHits).toBe(2)
    expect(afterAccept.sessions.map((session) => session.id)).toContain('sess-new')

    // 3. 轮次落定：再次失效，使名称/消息数/更新时间等随下次读取刷新
    let settled = 'running'
    releasePrompt?.()
    await waitFor(async () => {
      const status = await app!.inject({
        method: 'GET',
        url: '/api/v1/stories/STORY-1/sessions/sess-new/status',
        headers: { 'x-devtask-token': token },
      })
      settled = status.json<{ turn?: { state?: string } }>().turn?.state ?? 'none'
      return settled !== 'running'
    })
    expect(['completed', 'unconfirmed']).toContain(settled)
    // 轮次落定已同步触发失效；此时再读列表应重新请求上游
    const hitsBeforeSettleRead = sessionListHits
    expect(await getSessions()).toBe(200)
    expect(sessionListHits).toBeGreaterThan(hitsBeforeSettleRead)
  }, 20000)
})
