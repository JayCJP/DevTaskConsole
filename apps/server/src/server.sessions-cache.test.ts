import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const token = 'e'.repeat(64)
const workspace = 'C:\\workspaces\\story-one\\repo'
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined
let sessionListHits = 0

afterEach(async () => {
  await app?.close()
  if (upstream) await new Promise<void>((resolve) => upstream?.close(() => resolve()))
  app = undefined
  upstream = undefined
  sessionListHits = 0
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

function startUpstream(): Promise<number> {
  upstream = createServer((request, response) => {
    const url = request.url ?? ''
    if (url.startsWith('/api/v1/sessions?')) {
      sessionListHits += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { sessions: [] } }))
      return
    }
    if (url.startsWith('/api/v1/sessions/pins')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { pinned: [] } }))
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

describe('会话列表缓存链路（HTTP 层）', () => {
  it('连续两次 GET 命中缓存，仅请求上游一次；rename 等写操作不清缓存', async () => {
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
    expect(sessionListHits).toBe(1)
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
})
