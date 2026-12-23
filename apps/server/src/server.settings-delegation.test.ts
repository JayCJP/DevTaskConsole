import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer } from './server.js'
import { StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { invalidateSessionsCache } from './aggregator/sessions-cache.js'

const accessToken = 's'.repeat(64)
let upstream: Server | undefined
let app: ReturnType<typeof buildServer> | undefined

/** 上游收到的 JSON-RPC 请求体（按序） */
const upstreamBodies: Array<Record<string, unknown>> = []
/** 每次 ACP POST 的响应工厂；测试按方法与参数自定义（成功 / 失败 / 迟到） */
let acpResponder: ((body: Record<string, unknown>, response: ServerResponse) => void) | undefined

afterEach(async () => {
  await app?.close()
  if (upstream) {
    await new Promise<void>((resolve, reject) =>
      upstream?.close((error) => (error ? reject(error) : resolve())),
    )
  }
  app = undefined
  upstream = undefined
  upstreamBodies.length = 0
  acpResponder = undefined
  invalidateSessionsCache()
})

/** 等待条件成立。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timeout')
}

/** 构造可控上游 + 测试服务。 */
function buildTestServer(port: number) {
  const supervisor = new StoryServiceSupervisor({ dataDirectory: 'C:\\devtask-settings-test-data' })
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
  return buildServer({
    token: accessToken,
    logger: false,
    workspacesRoot: 'C:\\workspaces',
    storyServiceSupervisor: supervisor,
    snapshotProvider: async () => ({
      snapshotAt: '2026-01-01T00:00:00.000Z',
      channels: {},
      requirements: [
        {
          storyId: 'STORY-1',
          title: 'Requirement',
          workspacePath: 'story-one\\repo',
        },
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
}

/** 启动可控上游：connect/initialize 正常返回，其余 ACP 请求交给 acpResponder。 */
async function startUpstream(): Promise<number> {
  upstream = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const url = request.url ?? ''
      const text = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(text) as Record<string, unknown>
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
        response.end(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 1 } }),
        )
        return
      }
      if (url === '/api/v1/acp' && acpResponder) {
        acpResponder(body, response)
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
  return (upstream.address() as AddressInfo).port
}

/** 解析 SSE 响应文本中的 data 载荷。 */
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

/** 建立控制台 SSE 订阅并持续收集事件。 */
function subscribeConsoleEvents(baseUrl: number): {
  received: Array<Record<string, any>>
  controller: AbortController
  done: Promise<void>
} {
  const controller = new AbortController()
  const received: Array<Record<string, any>> = []
  const done = fetch(`http://127.0.0.1:${baseUrl}/api/v1/events`, {
    headers: { 'x-devtask-token': accessToken },
    signal: controller.signal,
  }).then(async (res) => {
    const reader = res.body?.getReader()
    if (!reader) return
    const decoder = new TextDecoder()
    let text = ''
    while (true) {
      const { done: finished, value } = await reader.read()
      if (finished) break
      text += decoder.decode(value, { stream: true })
      const boundary = text.lastIndexOf('\n\n')
      if (boundary < 0) continue
      const complete = text.slice(0, boundary)
      text = text.slice(boundary + 2)
      received.push(...parseSseEvents(complete))
    }
  })
  return { received, controller, done }
}

/** 向会话设置接口提交一次设置（测试辅助）。 */
async function postSetting(
  storyId: string,
  sessionId: string,
  payload: Record<string, unknown>,
): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const reply = await app!.inject({
    method: 'POST',
    url: `/api/v1/stories/${storyId}/sessions/${sessionId}/settings`,
    headers: { 'x-devtask-token': accessToken, 'content-type': 'application/json' },
    payload,
  })
  return { statusCode: reply.statusCode, json: reply.json() as Record<string, unknown> }
}

describe('托管会话设置（模型 / 模式 / 配置项）', () => {
  it('set_model / set_mode / set_config_option 由 Node 复用连接调用上游并广播设置事件', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      if (body.method === 'session/set_mode') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { modeId: (body.params as Record<string, unknown>).modeId },
          }),
        )
        return
      }
      if (body.method === 'session/set_config_option') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              configOptions: [
                {
                  type: 'select',
                  id: 'thinking',
                  name: 'Extended Thinking',
                  currentValue: true,
                  options: [],
                },
              ],
            },
          }),
        )
        return
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port
    const subscription = subscribeConsoleEvents(baseUrl)

    const model = await postSetting('STORY-1', 'sess-1', {
      action: 'set_model',
      modelId: 'claude-sonnet-4',
    })
    expect(model.statusCode).toBe(200)
    expect(model.json).toMatchObject({ ok: true, action: 'set_model', modelId: 'claude-sonnet-4' })

    const mode = await postSetting('STORY-1', 'sess-1', {
      action: 'set_mode',
      modeId: 'bypassPermissions',
    })
    expect(mode.statusCode).toBe(200)
    expect(mode.json).toMatchObject({ ok: true, action: 'set_mode', modeId: 'bypassPermissions' })

    const config = await postSetting('STORY-1', 'sess-1', {
      action: 'set_config_option',
      configId: 'thinking',
      value: true,
    })
    expect(config.statusCode).toBe(200)
    expect(config.json.ok).toBe(true)
    // 布尔配置值保留原类型（未被转成字符串）
    const configOptions = config.json.configOptions as Array<Record<string, unknown>>
    expect(configOptions[0]?.currentValue).toBe(true)

    // 上游确实收到了三种 ACP 方法，且参数正确
    const methods = upstreamBodies.filter((b) => typeof b.method === 'string').map((b) => b.method)
    expect(methods).toContain('session/set_model')
    expect(methods).toContain('session/set_mode')
    expect(methods).toContain('session/set_config_option')
    expect(upstreamBodies.find((b) => b.method === 'session/set_model')?.params).toEqual({
      sessionId: 'sess-1',
      modelId: 'claude-sonnet-4',
    })
    expect(upstreamBodies.find((b) => b.method === 'session/set_config_option')?.params).toEqual({
      sessionId: 'sess-1',
      configId: 'thinking',
      value: true,
    })

    // 页面 SSE 收到设置同步事件（按归属携带 storyId / sessionId），值保留类型
    await waitFor(
      () =>
        subscription.received.filter(
          (event) => event.type === 'turn.settings' && event.action === 'set_config_option',
        ).length >= 1,
    )
    const settingEvents = subscription.received.filter((event) => event.type === 'turn.settings')
    expect(
      settingEvents.every((event) => event.storyId === 'STORY-1' && event.sessionId === 'sess-1'),
    ).toBe(true)
    const configEvent = settingEvents.find((event) => event.action === 'set_config_option')
    expect(configEvent?.update?.configOptions?.[0]?.currentValue).toBe(true)

    subscription.controller.abort()
    await subscription.done.catch(() => undefined)
  }, 15000)

  it('配置子选项仅接受字符串值：非法子项跳过并记录配置标识，不丢弃整个配置', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      if (body.method === 'session/set_config_option') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              configOptions: [
                {
                  type: 'select',
                  id: 'thought_level',
                  name: 'Thought',
                  currentValue: 'high',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 123, name: '非法数值' },
                    { value: null, name: '非法空值' },
                    { value: 'high', name: 'High' },
                  ],
                },
              ],
            },
          }),
        )
        return
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)

    const reply = await postSetting('STORY-1', 'sess-1', {
      action: 'set_config_option',
      configId: 'thought_level',
      value: 'high',
    })
    expect(reply.statusCode).toBe(200)
    expect(reply.json.ok).toBe(true)
    // 整个配置仍在（未丢弃）
    const configOptions = reply.json.configOptions as Array<{
      id: string
      options: Array<{ value: string }>
    }>
    expect(configOptions).toHaveLength(1)
    expect(configOptions[0]?.id).toBe('thought_level')
    // 合法字符串子项保留，非法子项被单独跳过
    expect(configOptions[0]?.options.map((o) => o.value)).toEqual(['low', 'high'])
    // 记录被跳过的子项所属配置标识
    expect(reply.json.skippedSubItems).toContain('thought_level')
  }, 15000)

  it('配置提交失败返回 ok=false，不广播设置事件，也不写入其他窗口设置', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      if (body.method === 'session/set_config_option') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32602, message: 'Unknown config option: thinking' },
          }),
        )
        return
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port
    const subscription = subscribeConsoleEvents(baseUrl)

    const reply = await postSetting('STORY-1', 'sess-1', {
      action: 'set_config_option',
      configId: 'thinking',
      value: 'enabled',
    })
    expect(reply.statusCode).toBe(200)
    expect(reply.json.ok).toBe(false)
    expect(String(reply.json.message ?? '')).toContain('Unknown config option')

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(subscription.received.some((event) => event.type === 'turn.settings')).toBe(false)

    subscription.controller.abort()
    await subscription.done.catch(() => undefined)
  }, 15000)

  it('数值配置值原样传递给上游（不被转成字符串）', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)

    const reply = await postSetting('STORY-1', 'sess-1', {
      action: 'set_config_option',
      configId: 'max_turns',
      value: 12,
    })
    expect(reply.statusCode).toBe(200)
    expect(reply.json.ok).toBe(true)
    const body = upstreamBodies.find((b) => b.method === 'session/set_config_option')
    expect(body?.params).toEqual({ sessionId: 'sess-1', configId: 'max_turns', value: 12 })
  }, 15000)

  it('设置同步事件按 sessionId 归属，不同会话互不串话', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = (app.server.address() as AddressInfo).port
    const subscription = subscribeConsoleEvents(baseUrl)

    await postSetting('STORY-1', 'sess-a', { action: 'set_model', modelId: 'model-a' })
    await postSetting('STORY-1', 'sess-b', { action: 'set_model', modelId: 'model-b' })

    await waitFor(
      () => subscription.received.filter((event) => event.type === 'turn.settings').length >= 2,
    )
    const modelEvents = subscription.received.filter(
      (event) => event.type === 'turn.settings' && event.action === 'set_model',
    )
    expect(modelEvents.find((event) => event.sessionId === 'sess-a')?.modelId).toBe('model-a')
    expect(modelEvents.find((event) => event.sessionId === 'sess-b')?.modelId).toBe('model-b')
    // 每个事件只归属一个会话，不会同时写两个会话
    expect(modelEvents.every((event) => typeof event.sessionId === 'string')).toBe(true)

    subscription.controller.abort()
    await subscription.done.catch(() => undefined)
  }, 15000)

  it('非法设置请求（未知 action / 缺参数 / 非法值类型）返回 400', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    expect((await postSetting('STORY-1', 'sess-1', { action: 'unknown' })).statusCode).toBe(400)
    expect((await postSetting('STORY-1', 'sess-1', { action: 'set_model' })).statusCode).toBe(400)
    expect(
      (await postSetting('STORY-1', 'sess-1', { action: 'set_config_option', configId: 'x' }))
        .statusCode,
    ).toBe(400)
  }, 15000)

  it('非法配置值类型（对象）拒绝并返回失败，不上游调用', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    const reply = await postSetting('STORY-1', 'sess-1', {
      action: 'set_config_option',
      configId: 'flag',
      value: { nested: true },
    })
    expect(reply.statusCode).toBe(200)
    expect(reply.json.ok).toBe(false)
    expect(upstreamBodies.some((b) => b.method === 'session/set_config_option')).toBe(false)
  }, 15000)

  it('能力探测暴露 managedSettings，GET 通知流中的设置类更新实时同步到页面 SSE', async () => {
    // 能力探测
    let notifyStream: ServerResponse | undefined
    acpResponder = (body, response) => {
      if (body.method === undefined) {
        // GET /api/v1/acp 通知流（无请求体）：保持打开并推送一条 config_option_update
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.write(': connected\n\n')
        notifyStream = response
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    }
    const port = await startUpstream()
    // 上游 GET /api/v1/acp 无 body 时走 acpResponder？它的 body 为空对象，method 为 undefined
    app = buildTestServer(port)
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/v1/console-capabilities',
      headers: { 'x-devtask-token': accessToken },
    })
    expect(capabilities.statusCode).toBe(200)
    expect(capabilities.json()).toMatchObject({ managedSettings: true, managedPrompts: true })

    const listenAddress = await app.listen({ port: 0, host: '127.0.0.1' })
    const baseUrl = Number(listenAddress.split(':').pop())
    const subscription = subscribeConsoleEvents(baseUrl)

    // 先登记会话归属（一次成功设置会触发 registerSession 与通知流建立）
    await postSetting('STORY-1', 'sess-sync', { action: 'set_model', modelId: 'm1' })
    // 建立通知流：上游 GET /acp 连接保持打开，推送一个设置类更新
    const notifyController = new AbortController()
    const notifyPromise = fetch(`http://127.0.0.1:${baseUrl}/api/v1/stories/STORY-1/acp`, {
      headers: { 'x-devtask-token': accessToken },
      signal: notifyController.signal,
    }).catch(() => undefined)
    await waitFor(() => Boolean(notifyStream))
    notifyStream!.write(
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-sync',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              {
                type: 'select',
                id: 'safe_mode',
                name: 'Safe mode',
                currentValue: false,
                options: [],
              },
            ],
          },
        },
      })}\n\n`,
    )

    await waitFor(() =>
      subscription.received.some(
        (event) => event.type === 'session.update' && event.sessionId === 'sess-sync',
      ),
    )
    const syncEvent = subscription.received.find(
      (event) =>
        event.type === 'session.update' &&
        event.sessionId === 'sess-sync' &&
        event.update?.sessionUpdate === 'config_option_update',
    )
    expect(syncEvent?.storyId).toBe('STORY-1')
    expect(syncEvent?.update?.configOptions?.[0]?.currentValue).toBe(false)

    notifyController.abort()
    notifyStream!.end()
    subscription.controller.abort()
    await Promise.allSettled([subscription.done, notifyPromise])
  }, 15000)

  it('上游以 text/event-stream 返回 JSON-RPC error 时能正确解析并返回 ok=false 供前端回滚', async () => {
    acpResponder = (body, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        `data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32602, message: 'Unknown config option in SSE' },
        })}\n\n`,
      )
    }
    const port = await startUpstream()
    app = buildTestServer(port)
    await app.listen({ port: 0, host: '127.0.0.1' })

    const outcome = await postSetting('STORY-1', 'sess-sse-err', {
      action: 'set_config_option',
      configId: 'invalid_key',
      value: true,
    })
    expect(outcome.statusCode).toBe(200)
    expect(outcome.json).toMatchObject({
      ok: false,
      message: 'Unknown config option in SSE',
    })
  })
})
