import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentApprovalDecisionResponseSchema,
  agentSessionAbortResponseSchema,
  agentSessionClearResponseSchema,
  agentSessionDetailSchema,
  agentSessionSchema,
  agentSseEventSchema,
  type AgentSseEvent,
  type StoryContextCard,
} from '@devtask/shared'
import type { AgentSdkQueryHandle, AgentSdkQueryRequest, AgentSdkRuntime } from './agent/runtime.js'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import { resetDatabaseForTests } from './storage/database.js'

const TOKEN = 'test-agent-runtime-token'
const directories: string[] = []
const originalApiKey = process.env.CODEBUDDY_API_KEY
const originalInternetEnv = process.env.CODEBUDDY_INTERNET_ENVIRONMENT

afterEach(async () => {
  if (originalApiKey === undefined) delete process.env.CODEBUDDY_API_KEY
  else process.env.CODEBUDDY_API_KEY = originalApiKey

  if (originalInternetEnv === undefined) delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT
  else process.env.CODEBUDDY_INTERNET_ENVIRONMENT = originalInternetEnv

  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function createTempDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-agent-runtime-'))
  directories.push(directory)
  return directory
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'x-devtask-token': TOKEN, ...extra }
}

async function startLoopback(app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to obtain loopback server address')
  }
  return `http://127.0.0.1:${address.port}`
}

async function readSseEvents(
  response: Response,
  onEvent?: (event: AgentSseEvent) => void | Promise<void>,
): Promise<AgentSseEvent[]> {
  if (!response.body) throw new Error('SSE response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events: AgentSseEvent[] = []

  const processFrame = async (frame: string): Promise<void> => {
    const lines = frame.split(/\r?\n/)
    let eventName = ''
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) return
    const parsed = agentSseEventSchema.parse(JSON.parse(dataLines.join('\n')) as unknown)
    if (eventName) expect(parsed.type).toBe(eventName)
    events.push(parsed)
    await onEvent?.(parsed)
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (;;) {
      const separatorIndex = buffer.indexOf('\n\n')
      if (separatorIndex === -1) break
      const frame = buffer.slice(0, separatorIndex)
      buffer = buffer.slice(separatorIndex + 2)
      await processFrame(frame)
    }
  }
  const trailing = buffer.trim()
  if (trailing) await processFrame(trailing)
  return events
}

function sampleCard(overrides: Partial<StoryContextCard> = {}): StoryContextCard {
  return {
    cardId: 'tapd:1138260062001098412',
    kind: 'full_story',
    tapd: {
      tapdStoryId: '1138260062001098412',
      title: '直播间弱网重连优化',
      status: '开发中',
      iterationName: '2026-W50',
      owner: '张三',
      priority: 'High',
      bugNew: 2,
      bugReopened: 1,
      hierarchy: 'parent',
      childrenSummary: [
        { tapdStoryId: '1138260062001098999', title: '音频重连', status: '实现中' },
      ],
    },
    workspace: {
      name: 'ws-live-reconnect',
      localPath: 'D:/worktrees/ws-live-reconnect',
      repos: [{ name: 'web-live', branch: 'feat/reconnect' }],
      missingProjects: [],
    },
    story: {
      storyId: 'live-reconnect',
      mode: 'run',
      phase: 3,
      harnessActive: false,
    },
    instance: {
      status: 'running',
      port: 4123,
    },
    crons: [
      {
        taskId: 'cron-1',
        name: '缺陷巡检',
        schedule: '15 * * * *',
        enabled: true,
        mode: 'query_only',
      },
    ],
    snapshotAt: '2026-12-10T08:00:00.000Z',
    ...overrides,
  }
}

describe('Bear Agent runtime, SSE streaming, approvals, abort & resume', () => {
  it('returns clear error when API key is missing, and streams text_delta + turn_done with live StoryContextCard snapshot injection and SQLite persistence', async () => {
    delete process.env.CODEBUDDY_API_KEY
    delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT

    const dataDirectory = await createTempDataDirectory()
    const workspacesRoot = join(dataDirectory, 'workspaces')
    const capturedRequests: AgentSdkQueryRequest[] = []
    let cardLoadCount = 0

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        capturedRequests.push(request)
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-1',
              session_id: 'sdk-session-001',
              tools: ['Read', 'Bash'],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-1',
              session_id: 'sdk-session-001',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '工作区已定位，' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-2',
              session_id: 'sdk-session-001',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '分支状态正常。' },
              },
            }
            yield {
              type: 'assistant',
              uuid: 'asst-1',
              session_id: 'sdk-session-001',
              parent_tool_use_id: null,
              message: {
                id: 'msg-1',
                type: 'message',
                role: 'assistant',
                model: request.model ?? 'claude-sonnet-4',
                content: [{ type: 'text', text: '工作区已定位，分支状态正常。' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 12 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-1',
              session_id: 'sdk-session-001',
              duration_ms: 50,
              duration_api_ms: 40,
              is_error: false,
              num_turns: 1,
              result: '工作区已定位，分支状态正常。',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 12 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentRuntime: fakeRuntime,
      storyContextCardsProvider: async () => {
        cardLoadCount += 1
        return {
          cards: [sampleCard({ snapshotAt: '2026-12-10T09:00:00.000Z' })],
          snapshotAt: '2026-12-10T09:00:00.000Z',
        }
      },
    })

    try {
      const baseUrl = await startLoopback(app)

      const createdRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '核对工作区' }),
      })
      expect(createdRes.status).toBe(201)
      const session = agentSessionSchema.parse(await createdRes.json())

      // 即使存在环境变量 CODEBUDDY_API_KEY，未写入配置表时也必须报错拒绝执行
      process.env.CODEBUDDY_API_KEY = 'cb-env-should-be-ignored'
      const missingKeyRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '帮我核对工作区' }),
      })
      expect(missingKeyRes.status).toBe(503)
      const missingKeyBody = (await missingKeyRes.json()) as {
        error: { code: string; message: string }
      }
      expect(missingKeyBody.error.code).toBe('AGENT_API_KEY_MISSING')
      expect(capturedRequests).toHaveLength(0)
      delete process.env.CODEBUDDY_API_KEY

      // 配置 API Key 后正常流式对话
      const appSettings = new AppSettingsStore(dataDirectory)
      await appSettings.set('agentApiKey', 'cb-live-secret-key')
      await appSettings.set('agentInternetEnv', 'internal')
      await appSettings.set('agentMaxTurns', '12')

      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          content: '帮我核对工作区状态',
          cardIds: ['tapd:1138260062001098412'],
        }),
      })
      expect(streamRes.status).toBe(200)
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream')

      const events = await readSseEvents(streamRes)
      const textDeltas = events
        .filter((item) => item.type === 'text_delta')
        .map((item) => item.delta)
      expect(textDeltas).toEqual(['工作区已定位，', '分支状态正常。'])

      const doneEvent = events.find((item) => item.type === 'turn_done')
      expect(doneEvent).toBeDefined()
      expect(doneEvent?.type === 'turn_done' ? doneEvent.assistantMessage.content : '').toBe(
        '工作区已定位，分支状态正常。',
      )
      expect(doneEvent?.type === 'turn_done' ? doneEvent.userMessage.citedCards : []).toHaveLength(
        1,
      )

      // 校验实时拉取卡片并向 SDK 注入工作区绝对路径、配置参数
      expect(cardLoadCount).toBe(1)
      expect(capturedRequests).toHaveLength(1)
      expect(capturedRequests[0]?.apiKey).toBe('cb-live-secret-key')
      expect(capturedRequests[0]?.internetEnv).toBe('internal')
      expect(capturedRequests[0]?.cwd).toBe(workspacesRoot)
      expect(capturedRequests[0]?.maxTurns).toBe(12)
      expect(capturedRequests[0]?.prompt).toContain('D:/worktrees/ws-live-reconnect')
      expect(capturedRequests[0]?.prompt).toContain('直播间弱网重连优化')
      expect(capturedRequests[0]?.prompt).toContain('帮我核对工作区状态')

      // 校验 SQLite 持久化
      const detailRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
        headers: authHeaders(),
      })
      expect(detailRes.status).toBe(200)
      const detail = agentSessionDetailSchema.parse(await detailRes.json())
      expect(detail.status).toBe('idle')
      expect(detail.sdkSessionId).toBe('sdk-session-001')
      expect(detail.pinnedCardIds).toEqual(['tapd:1138260062001098412'])
      expect(detail.messages).toHaveLength(2)
      expect(detail.messages[0]?.role).toBe('user')
      expect(detail.messages[0]?.citedCards[0]?.workspace?.localPath).toBe(
        'D:/worktrees/ws-live-reconnect',
      )
      expect(detail.messages[1]?.role).toBe('assistant')
      expect(detail.messages[1]?.content).toBe('工作区已定位，分支状态正常。')
      expect(detail.messages[1]?.status).toBe('done')
    } finally {
      await app.close()
    }
  })

  it('auto-allows read_auto/local_low tools, suspends native_confirm/confirm_required tools for approval or rejection, and returns 409/404 for resolved/unknown approvals', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-approval-key')

    const permissionResults: Array<{ toolName: string; behavior: string; message?: string }> = []

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-2',
              session_id: 'sdk-sess-appr',
              tools: ['Read', 'Bash', 'Write'],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }

            // 1. 原生只读与业务只读/低风险本地工具自动放行
            for (const [idx, toolName] of [
              'Read',
              'Glob',
              'Grep',
              'LS',
              'mcp__devtask__list_workspaces',
              'mcp__devtask__start_instance',
            ].entries()) {
              const toolUseID = `tc-auto-${idx}`
              const perm = await request.canUseTool(
                toolName,
                { path: 'README.md' },
                { signal: request.abortController.signal, toolUseID },
              )
              permissionResults.push({
                toolName,
                behavior: perm.behavior,
                ...(perm.behavior === 'deny' ? { message: perm.message } : {}),
              })
              yield {
                type: 'user',
                session_id: 'sdk-sess-appr',
                parent_tool_use_id: null,
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: toolUseID,
                      content: `${toolName} ok`,
                    },
                  ],
                },
              }
            }

            // 2. 高风险业务工具：挂起等待批准
            const deployPerm = await request.canUseTool(
              'mcp__devtask__devops_deploy_multiple',
              { env: 'pre', urls: ['https://build.example/1'] },
              { signal: request.abortController.signal, toolUseID: 'tc-deploy-1' },
            )
            permissionResults.push({
              toolName: 'mcp__devtask__devops_deploy_multiple',
              behavior: deployPerm.behavior,
              ...(deployPerm.behavior === 'deny' ? { message: deployPerm.message } : {}),
            })
            yield {
              type: 'user',
              session_id: 'sdk-sess-appr',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-deploy-1',
                    content: '已触发 pre 批量部署',
                  },
                ],
              },
            }

            // 3. 原生写/Shell 工具：挂起等待拒绝
            const bashPerm = await request.canUseTool(
              'Bash',
              { command: 'rm -rf dist' },
              { signal: request.abortController.signal, toolUseID: 'tc-bash-1' },
            )
            permissionResults.push({
              toolName: 'Bash',
              behavior: bashPerm.behavior,
              ...(bashPerm.behavior === 'deny' ? { message: bashPerm.message } : {}),
            })
            yield {
              type: 'user',
              session_id: 'sdk-sess-appr',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-bash-1',
                    content: bashPerm.behavior === 'deny' ? bashPerm.message : 'executed',
                    is_error: bashPerm.behavior === 'deny',
                  },
                ],
              },
            }

            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-2',
              session_id: 'sdk-sess-appr',
              duration_ms: 80,
              duration_api_ms: 20,
              is_error: false,
              num_turns: 2,
              result: '部署已完成，清理命令按要求跳过。',
              total_cost_usd: 0,
              usage: { input_tokens: 20, output_tokens: 15 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)

      // 不存在的 approvalId 返回 404
      const missingAppr = await fetch(`${baseUrl}/api/v1/agent/approvals/no-such-approval`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(missingAppr.status).toBe(404)

      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '审批门控测试' }),
          })
        ).json(),
      )

      const seenApprovalIds: string[] = []
      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '先查状态再发预发并清理 dist' }),
      })
      expect(sseRes.status).toBe(200)

      const events = await readSseEvents(sseRes, async (event) => {
        if (event.type !== 'approval_required') return
        seenApprovalIds.push(event.approval.approvalId)

        if (event.toolCall.id === 'tc-deploy-1') {
          const approveRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
            {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ decision: 'approve' }),
            },
          )
          expect(approveRes.status).toBe(200)
          const decisionBody = agentApprovalDecisionResponseSchema.parse(await approveRes.json())
          expect(decisionBody.status).toBe('approved')

          // 重复提交同一审批返回 409
          const dupRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
            {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ decision: 'approve' }),
            },
          )
          expect(dupRes.status).toBe(409)
        } else if (event.toolCall.id === 'tc-bash-1') {
          const rejectRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
            {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ decision: 'reject', reason: '不要删除 dist' }),
            },
          )
          expect(rejectRes.status).toBe(200)
          const decisionBody = agentApprovalDecisionResponseSchema.parse(await rejectRes.json())
          expect(decisionBody.status).toBe('rejected')
        }
      })

      // 仅对 2 个高风险工具发起审批，6 个只读/低风险工具全部自动放行
      expect(seenApprovalIds).toHaveLength(2)
      expect(permissionResults.slice(0, 6).every((item) => item.behavior === 'allow')).toBe(true)
      expect(permissionResults[6]).toMatchObject({
        toolName: 'mcp__devtask__devops_deploy_multiple',
        behavior: 'allow',
      })
      expect(permissionResults[7]).toMatchObject({
        toolName: 'Bash',
        behavior: 'deny',
      })
      expect(permissionResults[7]?.message).toContain('不要删除 dist')

      expect(events.filter((e) => e.type === 'approval_required')).toHaveLength(2)
      expect(events.filter((e) => e.type === 'approval_resolved')).toHaveLength(2)
      expect(events.some((e) => e.type === 'turn_done')).toBe(true)

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      const assistantMsg = detail.messages[1]
      expect(assistantMsg?.status).toBe('done')
      const deployTool = assistantMsg?.toolCalls.find((item) => item.id === 'tc-deploy-1')
      const bashTool = assistantMsg?.toolCalls.find((item) => item.id === 'tc-bash-1')
      expect(deployTool?.status).toBe('done')
      expect(deployTool?.approval?.status).toBe('approved')
      expect(bashTool?.status).toBe('rejected')
      expect(bashTool?.approval?.status).toBe('rejected')
      expect(bashTool?.approval?.reason).toBe('不要删除 dist')
    } finally {
      await app.close()
    }
  })

  it('auto-rejects pending approval after configured timeout and returns 409 if submitted afterwards', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-timeout-key')

    let bashDecision: { behavior: string; message?: string } | undefined

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const perm = await request.canUseTool(
              'Write',
              { file_path: 'D:/worktrees/ws-a/foo.ts', content: 'export const x = 1' },
              { signal: request.abortController.signal, toolUseID: 'tc-write-timeout' },
            )
            bashDecision = {
              behavior: perm.behavior,
              ...(perm.behavior === 'deny' ? { message: perm.message } : {}),
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-timeout',
              session_id: 'sdk-sess-timeout',
              duration_ms: 90,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: '写文件审批超时，已取消写入。',
              total_cost_usd: 0,
              usage: { input_tokens: 5, output_tokens: 5 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
      agentApprovalTimeoutMs: 60,
    })

    try {
      const baseUrl = await startLoopback(app)
      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '超时审批测试' }),
          })
        ).json(),
      )

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '写入一个文件' }),
      })
      const events = await readSseEvents(sseRes)

      const reqEvent = events.find((e) => e.type === 'approval_required')
      const resEvent = events.find((e) => e.type === 'approval_resolved')
      expect(reqEvent?.type).toBe('approval_required')
      expect(resEvent?.type === 'approval_resolved' ? resEvent.approval.status : '').toBe(
        'timed_out',
      )
      expect(bashDecision?.behavior).toBe('deny')
      expect(bashDecision?.message).toContain('超时')

      // 超时后再提交审批应返回 409
      const approvalId = reqEvent?.type === 'approval_required' ? reqEvent.approval.approvalId : ''
      const lateRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${approvalId}`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(lateRes.status).toBe(409)

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.status).toBe('idle')
      expect(detail.messages[1]?.toolCalls[0]?.approval?.status).toBe('timed_out')
      expect(detail.messages[1]?.toolCalls[0]?.status).toBe('rejected')
    } finally {
      await app.close()
    }
  })

  it('enforces single-session 409 lock while awaiting approval without blocking other sessions, and supports hot model switching via PATCH', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-concurrency-key')

    const setModelCalls: Array<{ prompt: string; model?: string }> = []

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        const isBlocking = request.prompt.includes('需要审批')
        return {
          async interrupt() {},
          async setModel(model?: string) {
            setModelCalls.push({ prompt: request.prompt, model })
          },
          async *[Symbol.asyncIterator]() {
            if (isBlocking) {
              await request.canUseTool(
                'Bash',
                { command: 'git status' },
                { signal: request.abortController.signal, toolUseID: 'tc-lock-1' },
              )
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-lock',
                session_id: 'sdk-sess-lock-1',
                duration_ms: 30,
                duration_api_ms: 10,
                is_error: false,
                num_turns: 1,
                result: '会话一完成',
                total_cost_usd: 0,
                usage: { input_tokens: 5, output_tokens: 5 },
                permission_denials: [],
              }
            } else {
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-other',
                session_id: 'sdk-sess-other-2',
                duration_ms: 10,
                duration_api_ms: 5,
                is_error: false,
                num_turns: 1,
                result: '会话二并发完成',
                total_cost_usd: 0,
                usage: { input_tokens: 5, output_tokens: 5 },
                permission_denials: [],
              }
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)

      const sessionA = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '会话A' }),
          })
        ).json(),
      )
      const sessionB = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '会话B' }),
          })
        ).json(),
      )

      const sseResA = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '这是一个需要审批的操作' }),
      })
      expect(sseResA.status).toBe(200)

      let conflictStatus = 0
      let sessionBText = ''

      const eventsA = await readSseEvents(sseResA, async (event) => {
        if (event.type !== 'approval_required') return

        // 1. 同一会话在等待审批时重入返回 409
        const dupRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}/messages`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '并行重入消息' }),
        })
        conflictStatus = dupRes.status

        // 2. 跨会话不阻塞，会话 B 可并发完成
        const sseResB = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionB.id}/messages`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '会话B独立消息' }),
        })
        expect(sseResB.status).toBe(200)
        const eventsB = await readSseEvents(sseResB)
        const doneB = eventsB.find((item) => item.type === 'turn_done')
        sessionBText = doneB?.type === 'turn_done' ? doneB.assistantMessage.content : ''

        // 3. 运行中 PATCH 模型会同步触发活跃 Query.setModel()
        const patchRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}`, {
          method: 'PATCH',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ model: 'claude-opus-4' }),
        })
        expect(patchRes.status).toBe(200)

        // 4. 放行会话 A 审批使其正常完成
        const approveRes = await fetch(
          `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
          {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ decision: 'approve' }),
          },
        )
        expect(approveRes.status).toBe(200)
      })

      expect(conflictStatus).toBe(409)
      expect(sessionBText).toBe('会话二并发完成')
      expect(setModelCalls).toHaveLength(1)
      expect(setModelCalls[0]?.model).toBe('claude-opus-4')
      expect(eventsA.some((item) => item.type === 'turn_done')).toBe(true)

      const detailA = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detailA.model).toBe('claude-opus-4')
    } finally {
      await app.close()
    }
  })

  it('aborts an active turn via POST /abort (interrupt + cancel pending approval + persist aborted) and interrupts running session before DELETE', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-abort-key')

    let interruptCount = 0

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {
            interruptCount += 1
          },
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-abort-1',
              session_id: 'sdk-sess-abort',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '正在准备执行危险命令…' },
              },
            }
            const perm = await request.canUseTool(
              'Bash',
              { command: 'npm publish' },
              { signal: request.abortController.signal, toolUseID: 'tc-abort-bash' },
            )
            if (perm.behavior === 'deny' && perm.interrupt) {
              return
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-never',
              session_id: 'sdk-sess-abort',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '不应到达这里',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)

      // 场景 A：POST /abort 中断挂起审批中的会话
      const sessionA = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '手动中断测试' }),
          })
        ).json(),
      )

      const sseResA = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '发包吧' }),
      })

      let abortResultStatus = ''
      const eventsA = await readSseEvents(sseResA, async (event) => {
        if (event.type !== 'approval_required') return
        const abortRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}/abort`, {
          method: 'POST',
          headers: authHeaders(),
        })
        expect(abortRes.status).toBe(200)
        const parsedAbort = agentSessionAbortResponseSchema.parse(await abortRes.json())
        expect(parsedAbort.aborted).toBe(true)
        abortResultStatus = parsedAbort.status
      })

      expect(interruptCount).toBe(1)
      expect(abortResultStatus).toBe('aborted')
      expect(
        eventsA.some(
          (item) => item.type === 'approval_resolved' && item.approval.status === 'aborted',
        ),
      ).toBe(true)
      expect(eventsA.some((item) => item.type === 'turn_aborted')).toBe(true)

      const detailA = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detailA.status).toBe('aborted')
      expect(detailA.messages[1]?.status).toBe('aborted')
      expect(detailA.messages[1]?.content).toContain('正在准备执行危险命令…')
      expect(detailA.messages[1]?.toolCalls[0]?.approval?.status).toBe('aborted')

      // 场景 B：DELETE 运行中会话应先 interrupt 再删除
      const sessionB = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '运行中删除测试' }),
          })
        ).json(),
      )

      const sseResB = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionB.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '运行中删除' }),
      })

      let deleteStatus = 0
      await readSseEvents(sseResB, async (event) => {
        if (event.type !== 'approval_required') return
        const deleteRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionB.id}`, {
          method: 'DELETE',
          headers: authHeaders(),
        })
        deleteStatus = deleteRes.status
      })

      expect(interruptCount).toBe(2)
      expect(deleteStatus).toBe(200)

      const afterDelete = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionB.id}`, {
        headers: authHeaders(),
      })
      expect(afterDelete.status).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('degrades cleanly when SDK resume fails: clears stale sdk_session_id, injects recent SQLite summary into a new SDK session, and persists the new sdk_session_id', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-resume-key')

    const calls: Array<{ resumeSessionId?: string; prompt: string }> = []

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        calls.push({
          ...(request.resumeSessionId ? { resumeSessionId: request.resumeSessionId } : {}),
          prompt: request.prompt,
        })
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            if (request.resumeSessionId === 'stale-sdk-session-1') {
              throw new Error('Session not found on SDK side: stale-sdk-session-1')
            }
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-fallback',
              session_id: 'fresh-sdk-session-2',
              tools: ['Read'],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-fallback',
              session_id: 'fresh-sdk-session-2',
              duration_ms: 25,
              duration_api_ms: 15,
              is_error: false,
              num_turns: 1,
              result: '已基于历史摘要续接上下文并完成回答。',
              total_cost_usd: 0,
              usage: { input_tokens: 30, output_tokens: 18 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)

      // 先正常完成第 1 轮，获得 sdk_session_id（我们手动改为 stale 模拟失效）
      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: 'Resume 降级测试' }),
          })
        ).json(),
      )

      const firstRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '第一轮问题：请记住直播间需求号 1138260062001098412' }),
      })
      await readSseEvents(firstRes)

      // 模拟第 1 轮写库后的旧 sdk_session_id 失效：直接通过 store 更新为 stale-sdk-session-1
      const { AgentSessionStore } = await import('./storage/agent-sessions-store.js')
      const store = new AgentSessionStore(dataDirectory)
      await store.updateSession(session.id, { sdkSessionId: 'stale-sdk-session-1' })

      calls.length = 0

      // 第 2 轮续聊：先携带 stale-sdk-session-1 失败，随后自动降级开启新会话并注入历史摘要
      const secondRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '继续刚才的需求排查' }),
      })
      expect(secondRes.status).toBe(200)
      const secondEvents = await readSseEvents(secondRes)

      expect(calls).toHaveLength(2)
      expect(calls[0]?.resumeSessionId).toBe('stale-sdk-session-1')
      expect(calls[1]?.resumeSessionId).toBeUndefined()
      expect(calls[1]?.prompt).toContain('recovered_conversation_summary')
      expect(calls[1]?.prompt).toContain('1138260062001098412')
      expect(calls[1]?.prompt).toContain('继续刚才的需求排查')

      const doneEvent = secondEvents.find((item) => item.type === 'turn_done')
      expect(doneEvent).toBeDefined()
      expect(doneEvent?.type === 'turn_done' ? doneEvent.assistantMessage.content : '').toBe(
        '已基于历史摘要续接上下文并完成回答。',
      )

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.sdkSessionId).toBe('fresh-sdk-session-2')
      expect(detail.status).toBe('idle')
      expect(detail.messages).toHaveLength(4)
    } finally {
      await app.close()
    }
  })

  it('forwards injected agentMcpServers to AgentSdkRuntime and honors agentToolRisks overrides in canUseTool', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-mcp-hook-key')

    let receivedMcpServers: AgentSdkQueryRequest['mcpServers']
    let customReadAllowed = false

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        receivedMcpServers = request.mcpServers
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const perm = await request.canUseTool(
              'mcp__devtask__custom_audit_query',
              { scope: 'all' },
              { signal: request.abortController.signal, toolUseID: 'tc-custom-read' },
            )
            customReadAllowed = perm.behavior === 'allow'
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-mcp',
              session_id: 'sdk-sess-mcp',
              duration_ms: 15,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: 'MCP 工具调用成功',
              total_cost_usd: 0,
              usage: { input_tokens: 5, output_tokens: 5 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const fakeDevtaskMcp = { type: 'sdk' as const, name: 'devtask', instance: { marker: true } }
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
      agentMcpServers: { devtask: fakeDevtaskMcp },
      agentToolRisks: { custom_audit_query: 'read_auto' },
    })

    try {
      const baseUrl = await startLoopback(app)
      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: 'MCP 注入接缝测试' }),
          })
        ).json(),
      )

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '调用自定义只读工具' }),
      })
      const events = await readSseEvents(sseRes)

      expect(receivedMcpServers).toEqual({ devtask: fakeDevtaskMcp })
      expect(customReadAllowed).toBe(true)
      expect(events.some((item) => item.type === 'approval_required')).toBe(false)
      expect(events.some((item) => item.type === 'turn_done')).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('keeps active awaiting-approval turn alive after SSE client disconnects so approval remains resolvable and completes cleanly', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-disconnect-key')

    let interruptCount = 0
    let turnFinished!: () => void
    const turnFinishedPromise = new Promise<void>((resolve) => {
      turnFinished = resolve
    })

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {
            interruptCount += 1
          },
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            try {
              const perm = await request.canUseTool(
                'Bash',
                { command: 'git status' },
                { signal: request.abortController.signal, toolUseID: 'tc-disconnect-1' },
              )
              if (perm.behavior !== 'allow') {
                return
              }
              yield {
                type: 'user',
                session_id: 'sdk-sess-disconnect',
                parent_tool_use_id: null,
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'tc-disconnect-1',
                      content: 'On branch main',
                    },
                  ],
                },
              }
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-disconnect',
                session_id: 'sdk-sess-disconnect',
                duration_ms: 40,
                duration_api_ms: 10,
                is_error: false,
                num_turns: 1,
                result: '断线后审批通过并顺利完成。',
                total_cost_usd: 0,
                usage: { input_tokens: 10, output_tokens: 10 },
                permission_denials: [],
              }
            } finally {
              turnFinished()
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: 'SSE 断线保留审批测试' }),
          })
        ).json(),
      )

      const clientAbort = new AbortController()
      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '检查仓库状态' }),
        signal: clientAbort.signal,
      })
      expect(sseRes.status).toBe(200)

      let capturedApprovalId = ''
      try {
        await readSseEvents(sseRes, async (event) => {
          if (event.type === 'approval_required') {
            capturedApprovalId = event.approval.approvalId
            clientAbort.abort()
          }
        })
      } catch {
        // 客户端主动断开 SSE 连接会触发 AbortError，符合预期
      }

      expect(capturedApprovalId).toBeTruthy()
      // 等待服务端 socket close 事件传播完成
      await new Promise((resolve) => setTimeout(resolve, 80))

      // 断线后不得自动中断会话或取消待审批项
      expect(interruptCount).toBe(0)
      const beforeApproveDetail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(beforeApproveDetail.status).toBe('awaiting_approval')

      // 用户返回页面后提交审批应成功放行并驱动后台轮次正常完结
      const approveRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${capturedApprovalId}`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approveRes.status).toBe(200)
      const decision = agentApprovalDecisionResponseSchema.parse(await approveRes.json())
      expect(decision.status).toBe('approved')

      await turnFinishedPromise
      // 轮询等待最终状态落盘为 idle
      let finalDetail = beforeApproveDetail
      for (let attempt = 0; attempt < 20; attempt += 1) {
        finalDetail = agentSessionDetailSchema.parse(
          await (
            await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
              headers: authHeaders(),
            })
          ).json(),
        )
        if (finalDetail.status === 'idle') break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      expect(finalDetail.status).toBe('idle')
      expect(finalDetail.messages[1]?.status).toBe('done')
      expect(finalDetail.messages[1]?.content).toBe('断线后审批通过并顺利完成。')
      expect(finalDetail.messages[1]?.toolCalls[0]?.status).toBe('done')
      expect(finalDetail.messages[1]?.toolCalls[0]?.approval?.status).toBe('approved')
    } finally {
      await app.close()
    }
  })

  it('omits model option for auto default and deduplicates streamed text followed by repeated assistant messages', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-auto-dedup-key')

    let receivedModel: string | undefined = 'sentinel'
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        receivedModel = request.model
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-start',
              session_id: 'sdk-dedup',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-dup-1',
                  type: 'message',
                  role: 'assistant',
                  content: [],
                  model: 'glm-5.3',
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-delta-1',
              session_id: 'sdk-dedup',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '当前共有 ' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-delta-2',
              session_id: 'sdk-dedup',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '0 张卡片。' },
              },
            }
            const fullAssistantMsg = {
              type: 'assistant' as const,
              uuid: 'asst-dup-1',
              session_id: 'sdk-dedup',
              parent_tool_use_id: null,
              message: {
                id: 'msg-dup-1',
                type: 'message' as const,
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: '当前共有 0 张卡片。' }],
                model: 'glm-5.3',
                stop_reason: 'end_turn' as const,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 5 },
              },
            }
            yield fullAssistantMsg
            yield { ...fullAssistantMsg, uuid: 'asst-dup-2' }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-dedup',
              session_id: 'sdk-dedup',
              duration_ms: 10,
              duration_api_ms: 8,
              is_error: false,
              num_turns: 1,
              result: '当前共有 0 张卡片。',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 5 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const defaultSession = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '默认模型验证' }),
          })
        ).json(),
      )
      expect(defaultSession.model).toBe('hy4flash-free')

      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '自动模型与去重验证', model: 'auto' }),
          })
        ).json(),
      )
      expect(session.model).toBe('auto')

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '测试自动模型与去重' }),
      })
      const events = await readSseEvents(sseRes)
      const streamedText = events
        .filter((e): e is Extract<AgentSseEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join('')

      expect(receivedModel).toBeUndefined()
      expect(streamedText).toBe('当前共有 0 张卡片。')

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.messages[1]?.content).toBe('当前共有 0 张卡片。')
    } finally {
      await app.close()
    }
  })

  it('streams usage_update SSE, persists session usage across resume fallback, and exposes model capabilities in catalog', async () => {
    const dataDirectory = await createTempDataDirectory()
    const settings = new AppSettingsStore(dataDirectory)
    await settings.set('agentApiKey', 'cb-test-usage-key')

    let turnNumber = 0
    const fakeRuntime: AgentSdkRuntime = {
      async listAvailableModels() {
        return [
          {
            id: 'glm-5.3',
            name: 'GLM-5.3',
            maxInputTokens: 200_000,
            maxOutputTokens: 16_384,
            credits: 'x1.00',
          },
        ]
      },
      startQuery(req: AgentSdkQueryRequest): AgentSdkQueryHandle {
        turnNumber += 1
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            if (turnNumber === 1) {
              yield {
                type: 'system',
                subtype: 'init',
                uuid: 'init-1',
                session_id: 'sdk-usage-1',
                tools: [],
                model: 'glm-5.3',
                permissionMode: 'default',
              }
              yield {
                type: 'system',
                subtype: 'usage_update',
                uuid: 'uu-1',
                session_id: 'sdk-usage-1',
                _requestId: 'req-1',
                _meta: {
                  'codebuddy.ai/turnUsage': {
                    version: 1,
                    scope: 'turn',
                    kind: 'stage',
                    requestId: 'req-1',
                    stage: {
                      id: 'model:m1',
                      source: 'model',
                      messageId: 'm1',
                      model: 'glm-5.3',
                      usage: {
                        input_tokens: 5000,
                        output_tokens: 200,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                      },
                      credits: 1.5,
                    },
                    total: {
                      usage: {
                        input_tokens: 5000,
                        output_tokens: 200,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                      },
                      credits: 1.5,
                      creditStatus: 'known',
                    },
                  },
                },
              } as never
              yield {
                type: 'assistant',
                uuid: 'asst-1',
                session_id: 'sdk-usage-1',
                parent_tool_use_id: null,
                message: {
                  id: 'm1',
                  type: 'message',
                  role: 'assistant',
                  model: 'glm-5.3',
                  content: [{ type: 'text', text: '第一轮完成' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: {
                    input_tokens: 5000,
                    output_tokens: 200,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                  },
                },
              }
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-1',
                session_id: 'sdk-usage-1',
                duration_ms: 20,
                duration_api_ms: 15,
                is_error: false,
                num_turns: 1,
                result: '第一轮完成',
                total_cost_usd: 0,
                usage: { input_tokens: 5000, output_tokens: 200 },
                permission_denials: [],
                modelUsage: {
                  'glm-5.3': {
                    inputTokens: 5000,
                    outputTokens: 200,
                    cacheReadInputTokens: 0,
                    cacheCreationInputTokens: 0,
                    contextWindow: 200_000,
                    maxOutputTokens: 16_384,
                  },
                },
                _meta: {
                  'codebuddy.ai/contextUsed': 5200,
                  'codebuddy.ai/contextWindow': 200_000,
                  'codebuddy.ai/usageByCategory': {
                    systemPrompt: 1500,
                    conversation: 2700,
                    tools: 800,
                    mcp: 200,
                    skills: 0,
                  },
                },
              } as never
              return
            }

            // 第二轮：模拟旧 sdkSessionId 失效，先失败一次触发降级重建，再走新 SDK 会话
            if (req.resumeSessionId) {
              yield {
                type: 'error',
                error: 'session expired',
                session_id: req.resumeSessionId,
              }
              return
            }

            yield {
              type: 'system',
              subtype: 'usage_update',
              uuid: 'uu-2',
              session_id: 'sdk-usage-2',
              _requestId: 'req-2',
              _meta: {
                'codebuddy.ai/contextUsed': 2100,
                'codebuddy.ai/turnUsage': {
                  version: 1,
                  scope: 'turn',
                  kind: 'snapshot',
                  requestId: 'req-2',
                  stages: [
                    {
                      id: 'model:m2',
                      source: 'model',
                      messageId: 'm2',
                      model: 'glm-5.3',
                      usage: {
                        input_tokens: 2000,
                        output_tokens: 100,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                      },
                      credits: 0.75,
                    },
                  ],
                  total: {
                    usage: {
                      input_tokens: 2000,
                      output_tokens: 100,
                      cache_read_input_tokens: 0,
                      cache_creation_input_tokens: 0,
                    },
                    credits: 0.75,
                    creditStatus: 'known',
                  },
                },
              },
            } as never
            yield {
              type: 'assistant',
              uuid: 'asst-2',
              session_id: 'sdk-usage-2',
              parent_tool_use_id: null,
              message: {
                id: 'm2',
                type: 'message',
                role: 'assistant',
                model: 'glm-5.3',
                content: [{ type: 'text', text: '续聊完成' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 2000, output_tokens: 100 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-2',
              session_id: 'sdk-usage-2',
              duration_ms: 15,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: '续聊完成',
              total_cost_usd: 0,
              usage: { input_tokens: 2000, output_tokens: 100 },
              permission_denials: [],
              _meta: {
                'codebuddy.ai/contextUsed': 2100,
              },
            } as never
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)

      const catalogRes = await fetch(`${baseUrl}/api/v1/agent/catalog`, {
        headers: authHeaders(),
      })
      const catalogJson = (await catalogRes.json()) as {
        models?: Array<{ id: string; maxInputTokens?: number; credits?: string }>
      }
      expect(catalogJson.models).toEqual([
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          maxInputTokens: 200_000,
          maxOutputTokens: 16_384,
          credits: 'x1.00',
        },
      ])

      const session = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '用量统计验证', model: 'glm-5.3' }),
          })
        ).json(),
      )

      const turn1Res = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '第一轮' }),
      })
      const turn1Events = await readSseEvents(turn1Res)
      const turn1UsageEvents = turn1Events.filter(
        (e): e is Extract<AgentSseEvent, { type: 'usage_update' }> => e.type === 'usage_update',
      )
      expect(turn1UsageEvents.length).toBeGreaterThanOrEqual(2)
      const turn1Done = turn1Events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_done' }> => e.type === 'turn_done',
      )
      expect(turn1Done?.session.usage).toMatchObject({
        contextUsed: 5200,
        contextWindow: 200_000,
        credits: 1.5,
        creditStatus: 'known',
        lastTurnCredits: 1.5,
        modelCalls: 1,
      })

      // 第二轮触发 resume 降级重建，验证累计积分与 token 不会清零，且可用缓存窗口分母
      const turn2Res = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '第二轮' }),
      })
      const turn2Events = await readSseEvents(turn2Res)
      const turn2Done = turn2Events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_done' }> => e.type === 'turn_done',
      )
      expect(turn2Done?.session.usage).toMatchObject({
        contextUsed: 2100,
        contextWindow: 200_000,
        credits: 2.25,
        creditStatus: 'known',
        lastTurnCredits: 0.75,
        modelCalls: 2,
        billedTokens: {
          inputTokens: 7000,
          outputTokens: 300,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      })

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.usage?.credits).toBe(2.25)
      expect(detail.usage?.contextUsed).toBe(2100)
    } finally {
      await app.close()
    }
  })

  it('requires answers when approving AskUserQuestion, injects updatedInput.answers into canUseTool, and persists answers', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-ask-key')
    let capturedPermission: unknown
    const runtime: AgentSdkRuntime = {
      startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const perm = await request.canUseTool(
              'AskUserQuestion',
              {
                questions: [
                  {
                    question: 'agent-group 工作区要构建哪些应用的 dev 制品？',
                    header: '构建应用',
                    multiSelect: true,
                    options: [
                      { label: 'customerservice', description: '客服系统' },
                      { label: 'vzanlivemobile', description: '新微信端h5' },
                    ],
                  },
                ],
              },
              {
                signal: request.abortController.signal,
                toolUseID: 'tc-ask-1',
              },
            )
            capturedPermission = perm
            yield {
              type: 'assistant',
              uuid: 'u-ask-1',
              session_id: 'sdk-ask-1',
              parent_tool_use_id: null,
              message: {
                id: 'm-ask-1',
                type: 'message',
                role: 'assistant',
                model: 'hy4flash-free',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-ask-1',
                    content:
                      ' · agent-group 工作区要构建哪些应用的 dev 制品？ → customerservice, vzanlivemobile',
                  },
                  { type: 'text', text: '已收到选择，正在为你构建两个应用。' },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 100, output_tokens: 20 },
              },
            } as unknown as Parameters<typeof Object>[0]
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              uuid: 'u-ask-res',
              session_id: 'sdk-ask-1',
              duration_ms: 10,
              duration_api_ms: 8,
              num_turns: 1,
              result: '已收到选择，正在为你构建两个应用。',
              total_cost_usd: 0,
              usage: { input_tokens: 100, output_tokens: 20 },
              modelUsage: {},
              permission_denials: [],
            } as unknown as Parameters<typeof Object>[0]
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: runtime,
    })
    const baseUrl = await startLoopback(app)
    try {
      const created = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: 'AskUserQuestion 验证' }),
          })
        ).json(),
      )

      const msgRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '构建一下 dev 制品' }),
      })

      let rejectedEmptyStatus = 0
      const events = await readSseEvents(msgRes, async (event) => {
        if (event.type !== 'approval_required') return
        expect(event.approval.questions).toHaveLength(1)
        expect(event.approval.questions?.[0]?.header).toBe('构建应用')

        // 不带 answers 直接放行应返回 400 且保持审批挂起
        const emptyRes = await fetch(
          `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
          {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ decision: 'approve' }),
          },
        )
        rejectedEmptyStatus = emptyRes.status

        const okRes = await fetch(
          `${baseUrl}/api/v1/agent/approvals/${event.approval.approvalId}`,
          {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({
              decision: 'approve',
              answers: {
                'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
              },
            }),
          },
        )
        expect(okRes.status).toBe(200)
        const parsedDecision = agentApprovalDecisionResponseSchema.parse(await okRes.json())
        expect(parsedDecision.answers).toEqual({
          'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
        })
      })

      expect(rejectedEmptyStatus).toBe(400)
      expect(capturedPermission).toEqual({
        behavior: 'allow',
        toolUseID: 'tc-ask-1',
        updatedInput: {
          questions: [
            {
              question: 'agent-group 工作区要构建哪些应用的 dev 制品？',
              header: '构建应用',
              multiSelect: true,
              options: [
                { label: 'customerservice', description: '客服系统' },
                { label: 'vzanlivemobile', description: '新微信端h5' },
              ],
            },
          ],
          answers: {
            'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
          },
        },
      })

      const resolvedEvent = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'approval_resolved' }> =>
          e.type === 'approval_resolved',
      )
      expect(resolvedEvent?.approval.answers).toEqual({
        'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
      })

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.status).toBe('idle')
      expect(detail.messages[1]?.toolCalls[0]?.approval?.answers).toEqual({
        'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
      })
    } finally {
      await app.close()
    }
  })

  it('supports POST /compact (requires sdkSessionId, emits compacting usage_update, handles compact_boundary, and shrinks contextUsed) and POST /clear (resets messages, sdkSessionId, and usage)', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-cmd-key')

    const seenQueries: Array<{ prompt: string; resumeSessionId?: string }> = []
    let seq = 0

    const runtime: AgentSdkRuntime = {
      startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
        seenQueries.push({
          prompt: request.prompt,
          resumeSessionId: request.resumeSessionId,
        })
        const turnNo = ++seq
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            if (turnNo === 1) {
              yield {
                type: 'system',
                subtype: 'init',
                uuid: 'sys-cmd-1',
                session_id: 'sdk-cmd-sess-1',
                tools: ['Read'],
                model: 'hy4flash-free',
                permissionMode: 'default',
              }
              yield {
                type: 'assistant',
                uuid: 'asst-cmd-1',
                session_id: 'sdk-cmd-sess-1',
                parent_tool_use_id: null,
                message: {
                  id: 'm-cmd-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'hy4flash-free',
                  content: [{ type: 'text', text: '首轮完成' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 120_000, output_tokens: 300 },
                },
              }
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-cmd-1',
                session_id: 'sdk-cmd-sess-1',
                duration_ms: 12,
                duration_api_ms: 10,
                is_error: false,
                num_turns: 1,
                result: '首轮完成',
                total_cost_usd: 0,
                usage: { input_tokens: 120_000, output_tokens: 300 },
                permission_denials: [],
                _meta: {
                  'codebuddy.ai/contextUsed': 120_000,
                },
              } as never
              return
            }

            if (turnNo === 2) {
              yield {
                type: 'system',
                subtype: 'init',
                uuid: 'sys-compact-init',
                session_id: 'sdk-cmd-sess-1',
                tools: [],
                model: 'hy4flash-free',
                permissionMode: 'default',
              }
              yield {
                type: 'system',
                subtype: 'compact_boundary',
                uuid: 'cb-1',
                session_id: 'sdk-cmd-sess-1',
                compact_metadata: { trigger: 'manual', pre_tokens: 120_000 },
              } as never
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-compact',
                session_id: 'sdk-cmd-sess-1',
                duration_ms: 20,
                duration_api_ms: 15,
                is_error: false,
                num_turns: 1,
                result: '',
                total_cost_usd: 0,
                usage: { input_tokens: 0, output_tokens: 0 },
                permission_denials: [],
                _meta: {
                  'codebuddy.ai/contextUsed': 14_500,
                },
              } as never
              return
            }

            // 第 3 次查询（/clear 之后）：不应携带旧 sdkSessionId
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-after-clear',
              session_id: 'sdk-cmd-sess-2',
              tools: ['Read'],
              model: 'hy4flash-free',
              permissionMode: 'default',
            }
            yield {
              type: 'assistant',
              uuid: 'asst-after-clear',
              session_id: 'sdk-cmd-sess-2',
              parent_tool_use_id: null,
              message: {
                id: 'm-after-clear',
                type: 'message',
                role: 'assistant',
                model: 'hy4flash-free',
                content: [{ type: 'text', text: '全新会话已回复' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 800, output_tokens: 50 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-after-clear',
              session_id: 'sdk-cmd-sess-2',
              duration_ms: 8,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '全新会话已回复',
              total_cost_usd: 0,
              usage: { input_tokens: 800, output_tokens: 50 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: runtime,
    })
    const baseUrl = await startLoopback(app)

    try {
      const created = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({
              title: '指令验证会话',
              model: 'hy4flash-free',
              pinnedCardIds: ['tapd:100'],
            }),
          })
        ).json(),
      )

      // 尚无 sdkSessionId 时执行 /compact 应返回 400
      const emptyCompactRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${created.id}/compact`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({}),
        },
      )
      expect(emptyCompactRes.status).toBe(400)

      // 第 1 轮建立上下文
      const turn1Res = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '分析一下现状' }),
      })
      await readSseEvents(turn1Res)

      // 执行 /compact（带聚焦说明）
      const compactRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/compact`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ instructions: '保留关键报错信息' }),
      })
      expect(compactRes.status).toBe(200)
      const compactEvents = await readSseEvents(compactRes)
      expect(seenQueries[1]).toEqual({
        prompt: '/compact 保留关键报错信息',
        resumeSessionId: 'sdk-cmd-sess-1',
      })

      const compactingUsageEvent = compactEvents.find(
        (e): e is Extract<AgentSseEvent, { type: 'usage_update' }> =>
          e.type === 'usage_update' && e.usage.compacting === true,
      )
      expect(compactingUsageEvent).toBeDefined()

      const compactDone = compactEvents.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_done' }> => e.type === 'turn_done',
      )
      expect(compactDone?.session.usage?.contextUsed).toBe(14_500)
      expect(compactDone?.session.usage?.compacting).toBeUndefined()
      expect(compactDone?.assistantMessage.content).toContain('已完成上下文压缩')
      expect(compactDone?.assistantMessage.content).toContain('120,000')
      expect(compactDone?.assistantMessage.content).toContain('14,500')

      // 执行 /clear：删除消息并清空 sdkSessionId 与 usage，保留标题/模型/置顶卡
      const clearRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/clear`, {
        method: 'POST',
        headers: authHeaders(),
      })
      expect(clearRes.status).toBe(200)
      const cleared = agentSessionClearResponseSchema.parse(await clearRes.json())
      expect(cleared.session.title).toBe('指令验证会话')
      expect(cleared.session.model).toBe('hy4flash-free')
      expect(cleared.session.pinnedCardIds).toEqual(['tapd:100'])
      expect(cleared.session.sdkSessionId).toBeUndefined()
      expect(cleared.session.usage).toBeUndefined()

      const afterClearDetail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(afterClearDetail.messages).toHaveLength(0)

      // /clear 后继续发消息，不再携带旧 sdkSessionId
      const turn3Res = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '重新开始' }),
      })
      await readSseEvents(turn3Res)
      expect(seenQueries[2]).toEqual({
        prompt: '重新开始',
        resumeSessionId: undefined,
      })
    } finally {
      await app.close()
    }
  })

  it('automatically triggers /compact when context usage reaches 60% of contextWindow', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-autocompact-key')

    const seenQueries: Array<{ prompt: string; resumeSessionId?: string }> = []
    let callIndex = 0

    const runtime: AgentSdkRuntime = {
      startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
        seenQueries.push({
          prompt: request.prompt,
          resumeSessionId: request.resumeSessionId,
        })
        const idx = ++callIndex
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            if (idx === 1) {
              // 正常对话结束时上下文达到 130,000 / 200,000 (65% >= 60%)
              yield {
                type: 'system',
                subtype: 'init',
                uuid: 'sys-auto-1',
                session_id: 'sdk-auto-1',
                tools: ['Read'],
                model: 'glm-5.3',
                permissionMode: 'default',
              }
              yield {
                type: 'assistant',
                uuid: 'asst-auto-1',
                session_id: 'sdk-auto-1',
                parent_tool_use_id: null,
                message: {
                  id: 'm-auto-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'glm-5.3',
                  content: [{ type: 'text', text: '本轮分析已完成。' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 130_000, output_tokens: 400 },
                },
              }
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-auto-1',
                session_id: 'sdk-auto-1',
                duration_ms: 15,
                duration_api_ms: 12,
                is_error: false,
                num_turns: 1,
                result: '本轮分析已完成。',
                total_cost_usd: 0,
                usage: { input_tokens: 130_000, output_tokens: 400 },
                modelUsage: {
                  'glm-5.3': {
                    inputTokens: 130_000,
                    outputTokens: 400,
                    cacheReadInputTokens: 0,
                    cacheCreationInputTokens: 0,
                    contextWindow: 200_000,
                    maxOutputTokens: 16_384,
                  },
                },
                permission_denials: [],
                _meta: {
                  'codebuddy.ai/contextUsed': 130_000,
                },
              } as never
              return
            }

            // 第 2 次由 60% 阈值自动触发的 /compact
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-auto-cmp',
              session_id: 'sdk-auto-1',
              tools: [],
              model: 'glm-5.3',
              permissionMode: 'default',
            }
            yield {
              type: 'system',
              subtype: 'compact_boundary',
              uuid: 'cb-auto-1',
              session_id: 'sdk-auto-1',
              compact_metadata: { trigger: 'auto', pre_tokens: 130_000 },
            } as never
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-auto-cmp',
              session_id: 'sdk-auto-1',
              duration_ms: 10,
              duration_api_ms: 8,
              is_error: false,
              num_turns: 1,
              result: '',
              total_cost_usd: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
              modelUsage: {
                'glm-5.3': {
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  contextWindow: 200_000,
                  maxOutputTokens: 16_384,
                },
              },
              permission_denials: [],
              _meta: {
                'codebuddy.ai/contextUsed': 18_000,
              },
            } as never
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: runtime,
    })
    const baseUrl = await startLoopback(app)

    try {
      const created = agentSessionSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title: '自动压缩验证', model: 'glm-5.3' }),
          })
        ).json(),
      )

      const res = await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '帮我分析全部模块' }),
      })
      const events = await readSseEvents(res)

      expect(seenQueries).toEqual([
        { prompt: '帮我分析全部模块', resumeSessionId: undefined },
        { prompt: '/compact', resumeSessionId: 'sdk-auto-1' },
      ])
      expect(events.some((e) => e.type === 'usage_update' && e.usage.compacting === true)).toBe(
        true,
      )

      const done = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_done' }> => e.type === 'turn_done',
      )
      expect(done?.session.usage?.contextUsed).toBe(18_000)
      expect(done?.session.usage?.compacting).toBeUndefined()
      expect(done?.assistantMessage.content).toContain('本轮分析已完成。')
      expect(done?.assistantMessage.content).toContain('上下文已达 60%，已自动压缩')
      expect(done?.assistantMessage.content).toContain('130,000 → 18,000 tokens')
    } finally {
      await app.close()
    }
  })

  it('appends the OpenUI whitelist component descriptions into the injected system prompt', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-openui-key')

    let appendedPrompt = ''
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        appendedPrompt =
          typeof request.systemPrompt === 'string'
            ? request.systemPrompt
            : (request.systemPrompt?.append ?? '')
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-openui',
              session_id: 'sdk-openui',
              tools: [],
              model: 'glm-5.3',
              permissionMode: 'default',
            }
            yield {
              type: 'assistant',
              uuid: 'asst-openui',
              session_id: 'sdk-openui',
              parent_tool_use_id: null,
              message: {
                id: 'msg-openui',
                type: 'message',
                role: 'assistant',
                model: 'glm-5.3',
                content: [{ type: 'text', text: '好的' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 5, output_tokens: 3 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-openui',
              session_id: 'sdk-openui',
              duration_ms: 10,
              duration_api_ms: 8,
              is_error: false,
              num_turns: 1,
              result: '好的',
              total_cost_usd: 0,
              usage: { input_tokens: 5, output_tokens: 3 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot: join(dataDirectory, 'workspaces'),
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const createdRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: 'OpenUI 白名单注入验证' }),
      })
      expect(createdRes.status).toBe(201)
      const session = agentSessionSchema.parse(await createdRes.json())

      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '展示一个指标' }),
      })
      expect(streamRes.status).toBe(200)
      await readSseEvents(streamRes)

      // 注入的 system prompt 必须保留内置人格说明，并追加 OpenUI 白名单组件说明
      expect(appendedPrompt).toContain('小熊 Agent')
      for (const component of ['Stack', 'StoryCard', 'ApprovalCard', 'Metric', 'Table', 'Text']) {
        expect(appendedPrompt, `system prompt 应包含白名单组件 ${component}`).toContain(component)
      }
      expect(appendedPrompt).toContain('openui-lang')
    } finally {
      await app.close()
    }
  })
})

describe('Bear Agent SSE content blocks (mixed stream)', () => {
  it('校验 content_block 事件 schema：保留 blockId/kind/text，并拒绝未知 kind', () => {
    const valid = agentSseEventSchema.safeParse({
      type: 'content_block',
      sessionId: 'sess-cb',
      messageId: 'msg-cb',
      blockId: 'block-1',
      kind: 'openui-lang',
      text: 'root = Metric("实例数", 3, "个")',
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(valid.data).toMatchObject({
        type: 'content_block',
        blockId: 'block-1',
        kind: 'openui-lang',
        text: 'root = Metric("实例数", 3, "个")',
      })
    }

    const markdownBlock = agentSseEventSchema.safeParse({
      type: 'content_block',
      sessionId: 'sess-cb',
      blockId: 'block-2',
      kind: 'markdown',
      text: '叙述段落',
    })
    expect(markdownBlock.success).toBe(true)

    const invalid = agentSseEventSchema.safeParse({
      type: 'content_block',
      sessionId: 'sess-cb',
      blockId: 'block-3',
      kind: 'unknown-kind',
      text: 'x',
    })
    expect(invalid.success).toBe(false)
  })

  it('展示类工具产出额外发射 kind=openui-lang 的 content_block，叙述仍走 text_delta', async () => {
    const dataDirectory = await createTempDataDirectory()
    const workspacesRoot = join(dataDirectory, 'workspaces')
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-cb',
              session_id: 'sdk-cb',
              tools: ['mcp__devtask__list_workspaces'],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }
            const toolUseID = 'tc-list-ws'
            await request.canUseTool(
              'mcp__devtask__list_workspaces',
              {},
              { signal: request.abortController.signal, toolUseID },
            )
            yield {
              type: 'user',
              uuid: 'user-cb',
              session_id: 'sdk-cb',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: toolUseID,
                    content: '{"count":2}',
                  },
                ],
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-cb',
              session_id: 'sdk-cb',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '共 2 个工作区。' },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-cb',
              session_id: 'sdk-cb',
              duration_ms: 10,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: '共 2 个工作区。',
              total_cost_usd: 0,
              usage: { input_tokens: 5, output_tokens: 5 },
              permission_denials: [],
            }
          },
        }
      },
    }
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const appSettings = new AppSettingsStore(dataDirectory)
      await appSettings.set('agentApiKey', 'cb-cb-key')
      const createdRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '内容块测试' }),
      })
      const session = agentSessionSchema.parse(await createdRes.json())
      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '列出工作区' }),
      })
      expect(streamRes.status).toBe(200)
      const events = await readSseEvents(streamRes)

      const contentBlocks = events.filter(
        (item): item is Extract<AgentSseEvent, { type: 'content_block' }> =>
          item.type === 'content_block',
      )
      expect(contentBlocks.length).toBeGreaterThan(0)
      const openUiBlock = contentBlocks.find((block) => block.kind === 'openui-lang')
      expect(openUiBlock).toBeDefined()
      expect(openUiBlock?.text).toContain('root =')
      expect(openUiBlock?.blockId).toBeTruthy()

      const textDeltas = events
        .filter((item) => item.type === 'text_delta')
        .map((item) => item.delta)
      expect(textDeltas).toContain('共 2 个工作区。')
    } finally {
      await app.close()
    }
  })
})
