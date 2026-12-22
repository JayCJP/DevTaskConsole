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
  collectMessageText,
  collectMessageToolCalls,
  type AgentMessage,
  type AgentSseEvent,
  type AgentToolCall,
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

/** 从 SSE 事件序列里按 partId 拼接 text 片段的所有 part_delta 增量 */
function collectPartDeltaText(events: readonly AgentSseEvent[], partId?: string): string {
  return events
    .filter(
      (event): event is Extract<AgentSseEvent, { type: 'part_delta' }> =>
        event.type === 'part_delta' && (partId === undefined || event.partId === partId),
    )
    .map((event) => event.delta)
    .join('')
}

/** 从 SSE 事件序列里筛出指定 part 类型的所有 part 快照 */
function toolPartsOf(
  events: readonly AgentSseEvent[],
): Array<Extract<AgentSseEvent, { type: 'part' }>> {
  return events.filter(
    (event): event is Extract<AgentSseEvent, { type: 'part' }> =>
      event.type === 'part' && event.part.type === 'tool',
  )
}

/** 在某条 assistant 消息中按 toolCall id 找到对应工具调用记录 */
function findToolCall(
  message: AgentMessage | undefined,
  toolCallId: string,
): AgentToolCall | undefined {
  if (!message) return undefined
  return collectMessageToolCalls(message).find((item) => item.id === toolCallId)
}

/** 判断 SSE 事件里是否出现过审批挂起（tool part 处于 awaiting_approval 且审批 pending） */
function hasPendingApprovalPart(events: readonly AgentSseEvent[]): boolean {
  return toolPartsOf(events).some(
    (event) =>
      event.part.type === 'tool' &&
      event.part.toolCall.status === 'awaiting_approval' &&
      event.part.toolCall.approval?.status === 'pending',
  )
}

/** 判断 SSE 事件里是否出现过审批结算（tool part 带非 pending 审批状态） */
function hasResolvedApprovalPart(events: readonly AgentSseEvent[], status?: string): boolean {
  return toolPartsOf(events).some((event) => {
    if (event.part.type !== 'tool') return false
    const approval = event.part.toolCall.approval
    if (!approval || approval.status === 'pending') return false
    return status === undefined ? true : approval.status === status
  })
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
  it('returns clear error when API key is missing, and streams part + part_delta + turn_done with live StoryContextCard snapshot injection and SQLite persistence', async () => {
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
        .filter(
          (item): item is Extract<AgentSseEvent, { type: 'part_delta' }> =>
            item.type === 'part_delta',
        )
        .map((item) => item.delta)
      expect(textDeltas).toEqual(['工作区已定位，', '分支状态正常。'])

      // 单个 text part：`part` 创建先于 `part_delta`
      const textParts = events.filter(
        (item): item is Extract<AgentSseEvent, { type: 'part' }> =>
          item.type === 'part' && item.part.type === 'text',
      )
      expect(textParts).toHaveLength(1)
      // 未收到 message_start 时退化为 `step-0` 的稳定文本 part id
      expect(textParts[0]?.part.id).toBe('t:step-0:0')
      const firstPartEventIndex = events.findIndex((item) => item.type === 'part')
      const firstDeltaEventIndex = events.findIndex((item) => item.type === 'part_delta')
      expect(firstPartEventIndex).toBeGreaterThanOrEqual(0)
      expect(firstPartEventIndex).toBeLessThan(firstDeltaEventIndex)

      const doneEvent = events.find(
        (item): item is Extract<AgentSseEvent, { type: 'turn_done' }> => item.type === 'turn_done',
      )
      expect(doneEvent).toBeDefined()
      expect(collectMessageText(doneEvent!.assistantMessage)).toBe('工作区已定位，分支状态正常。')
      expect(doneEvent!.userMessage.citedCards).toHaveLength(1)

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
      expect(collectMessageText(detail.messages[1]!)).toBe('工作区已定位，分支状态正常。')
      expect(detail.messages[1]?.status).toBe('done')
    } finally {
      await app.close()
    }
  })

  it('新建会话默认标题为「新会话」，SDK 首次 ai-title 落库并即时推送，重复或已改名会话不覆盖', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-title-key')

    let turnIndex = 0
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        turnIndex += 1
        const currentTurn = turnIndex
        const generatedTitle =
          currentTurn === 1 ? '弱网重连排查方案' : `不应覆盖的标题-${currentTurn}`
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              uuid: `asst-title-${currentTurn}`,
              session_id: `sdk-title-${currentTurn}`,
              parent_tool_use_id: null,
              message: {
                id: `msg-title-${currentTurn}`,
                type: 'message',
                role: 'assistant',
                model: request.model ?? 'hy4flash-free',
                content: [{ type: 'text', text: '收到' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            }
            yield {
              type: 'ai-title',
              uuid: `title-${currentTurn}`,
              session_id: `sdk-title-${currentTurn}`,
              aiTitle: generatedTitle,
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: `res-title-${currentTurn}`,
              session_id: `sdk-title-${currentTurn}`,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              result: '收到',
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

    const send = async (baseUrl: string, sessionId: string, content: string): Promise<void> => {
      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content }),
      })
      expect(streamRes.status).toBe(200)
      await readSseEvents(streamRes)
    }

    try {
      const baseUrl = await startLoopback(app)

      const createdRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({}),
      })
      expect(createdRes.status).toBe(201)
      const session = agentSessionSchema.parse(await createdRes.json())
      expect(session.title).toBe('新会话')

      // 首轮：SDK 自动标题落库并即时推送 session_title 事件
      const firstStreamRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${session.id}/messages`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '排查弱网重连' }),
        },
      )
      expect(firstStreamRes.status).toBe(200)
      const firstEvents = await readSseEvents(firstStreamRes)
      const titleEvents = firstEvents.filter(
        (event): event is Extract<AgentSseEvent, { type: 'session_title' }> =>
          event.type === 'session_title',
      )
      expect(titleEvents).toHaveLength(1)
      expect(titleEvents[0]?.sessionId).toBe(session.id)
      expect(titleEvents[0]?.title).toBe('弱网重连排查方案')
      const doneEvent = firstEvents.find(
        (event): event is Extract<AgentSseEvent, { type: 'turn_done' }> =>
          event.type === 'turn_done',
      )
      expect(doneEvent?.session.title).toBe('弱网重连排查方案')

      // 第二轮：会话已命名，SDK 再次上报标题不得覆盖
      await send(baseUrl, session.id, '继续追问')
      const afterSecondRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
        headers: authHeaders(),
      })
      const afterSecond = agentSessionSchema.parse(await afterSecondRes.json())
      expect(afterSecond.title).toBe('弱网重连排查方案')

      // 用户手动改名后，SDK 标题也不得覆盖
      const renamedRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
        method: 'PATCH',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '我手动改的标题' }),
      })
      expect(renamedRes.status).toBe(200)
      await send(baseUrl, session.id, '再次追问')
      const finalDetailRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
        headers: authHeaders(),
      })
      const finalDetail = agentSessionSchema.parse(await finalDetailRes.json())
      expect(finalDetail.title).toBe('我手动改的标题')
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
              tools: [
                'Read',
                'Bash',
                'Write',
                'WebFetch',
                'MultiEdit',
                'NotebookEdit',
                'UnknownTool',
              ],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }

            // 1. 原生只读、本地写/执行与业务只读/低风险工具自动放行
            for (const [idx, toolName] of [
              'Read',
              'Glob',
              'Grep',
              'LS',
              'WebFetch',
              'Bash',
              'Write',
              'Edit',
              'MultiEdit',
              'NotebookEdit',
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

            // 3. 原生工具（未列入自动放行白名单）：挂起等待拒绝
            const bashPerm = await request.canUseTool(
              'UnknownTool',
              { action: 'dangerous' },
              { signal: request.abortController.signal, toolUseID: 'tc-bash-1' },
            )
            permissionResults.push({
              toolName: 'UnknownTool',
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
        if (event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        // 审批挂起通过 tool part 快照表达：仅处理首条 pending 挂起快照
        if (toolCall.status !== 'awaiting_approval' || toolCall.approval?.status !== 'pending') {
          return
        }
        if (seenApprovalIds.includes(toolCall.approval.approvalId)) return
        seenApprovalIds.push(toolCall.approval.approvalId)

        if (toolCall.id === 'tc-deploy-1') {
          const approveRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${toolCall.approval.approvalId}`,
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
            `${baseUrl}/api/v1/agent/approvals/${toolCall.approval.approvalId}`,
            {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ decision: 'approve' }),
            },
          )
          expect(dupRes.status).toBe(409)
        } else if (toolCall.id === 'tc-bash-1') {
          const rejectRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${toolCall.approval.approvalId}`,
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

      // 仅对 2 个高风险工具发起审批；12 个只读/低风险原生工具全部自动放行
      expect(seenApprovalIds).toHaveLength(2)
      expect(permissionResults.slice(0, 12).every((item) => item.behavior === 'allow')).toBe(true)
      expect(permissionResults[12]).toMatchObject({
        toolName: 'mcp__devtask__devops_deploy_multiple',
        behavior: 'allow',
      })
      expect(permissionResults[13]).toMatchObject({
        toolName: 'UnknownTool',
        behavior: 'deny',
      })
      expect(permissionResults[13]?.message).toContain('不要删除 dist')
      // 拒绝原因可能只是参数修改意见：必须引导模型按意见修正后重新调用，而不是直接结束本轮
      expect(permissionResults[13]?.message).toContain('修正参数')
      expect(permissionResults[13]?.message).toContain('重新调用同一工具')

      // 审批挂起/结算均通过 tool part 快照表达，不再发 approval_required / approval_resolved
      expect(hasPendingApprovalPart(events)).toBe(true)
      expect(hasResolvedApprovalPart(events, 'approved')).toBe(true)
      expect(hasResolvedApprovalPart(events, 'rejected')).toBe(true)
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
      const deployTool = findToolCall(assistantMsg, 'tc-deploy-1')
      const bashTool = findToolCall(assistantMsg, 'tc-bash-1')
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
              'UnknownTool',
              { action: 'dangerous' },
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

      // 审批挂起：tool part 首次出现 awaiting_approval / pending 快照
      const pendingPart = toolPartsOf(events).find(
        (event) =>
          event.part.type === 'tool' &&
          event.part.toolCall.status === 'awaiting_approval' &&
          event.part.toolCall.approval?.status === 'pending',
      )
      expect(pendingPart).toBeDefined()
      const approvalId =
        pendingPart?.part.type === 'tool'
          ? (pendingPart.part.toolCall.approval?.approvalId ?? '')
          : ''
      expect(approvalId).toBeTruthy()
      // 审批结算：后续 tool part 快照带 timed_out 状态
      expect(hasResolvedApprovalPart(events, 'timed_out')).toBe(true)
      expect(bashDecision?.behavior).toBe('deny')
      expect(bashDecision?.message).toContain('超时')

      // 超时后再提交审批应返回 409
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
      const timeoutTool = findToolCall(detail.messages[1], 'tc-write-timeout')
      expect(timeoutTool?.approval?.status).toBe('timed_out')
      expect(timeoutTool?.status).toBe('rejected')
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
                'UnknownTool',
                { action: 'dangerous' },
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
      const handledApprovalIds = new Set<string>()

      const eventsA = await readSseEvents(sseResA, async (event) => {
        if (event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        // 仅处理首次审批挂起快照：awaiting_approval + 审批 pending
        if (toolCall.status !== 'awaiting_approval' || toolCall.approval?.status !== 'pending') {
          return
        }
        const approvalId = toolCall.approval.approvalId
        if (!approvalId || handledApprovalIds.has(approvalId)) return
        handledApprovalIds.add(approvalId)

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
        sessionBText = doneB?.type === 'turn_done' ? collectMessageText(doneB.assistantMessage) : ''

        // 3. 运行中 PATCH 模型会同步触发活跃 Query.setModel()
        const patchRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionA.id}`, {
          method: 'PATCH',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ model: 'claude-opus-4' }),
        })
        expect(patchRes.status).toBe(200)

        // 4. 放行会话 A 审批使其正常完成
        const approveRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${approvalId}`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ decision: 'approve' }),
        })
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
              'UnknownTool',
              { action: 'dangerous' },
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
      let abortedOnce = false
      const eventsA = await readSseEvents(sseResA, async (event) => {
        if (event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        if (
          abortedOnce ||
          toolCall.status !== 'awaiting_approval' ||
          toolCall.approval?.status !== 'pending'
        ) {
          return
        }
        abortedOnce = true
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
      // 审批取消通过 tool part 快照表达（approval.status=aborted），不再发 approval_resolved
      expect(hasResolvedApprovalPart(eventsA, 'aborted')).toBe(true)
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
      expect(collectMessageText(detailA.messages[1]!)).toContain('正在准备执行危险命令…')
      const abortTool = findToolCall(detailA.messages[1], 'tc-abort-bash')
      expect(abortTool?.approval?.status).toBe('aborted')
      expect(abortTool?.status).toBe('aborted')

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
      let deleteTriggered = false
      await readSseEvents(sseResB, async (event) => {
        if (deleteTriggered || event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        if (toolCall.status !== 'awaiting_approval' || toolCall.approval?.status !== 'pending') {
          return
        }
        deleteTriggered = true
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
      expect(
        doneEvent?.type === 'turn_done' ? collectMessageText(doneEvent.assistantMessage) : '',
      ).toBe('已基于历史摘要续接上下文并完成回答。')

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
      // 自定义只读工具自动放行：不应产生待审批挂起 part
      expect(hasPendingApprovalPart(events)).toBe(false)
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
                'UnknownTool',
                { action: 'dangerous' },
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
      let abortTriggered = false
      try {
        await readSseEvents(sseRes, async (event) => {
          if (abortTriggered || event.type !== 'part' || event.part.type !== 'tool') return
          const toolCall = event.part.toolCall
          if (toolCall.status !== 'awaiting_approval' || toolCall.approval?.status !== 'pending') {
            return
          }
          abortTriggered = true
          capturedApprovalId = toolCall.approval.approvalId
          clientAbort.abort()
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
      // 挂起审批必须已随消息落盘：刷新详情可见审批面板，服务重启恢复才能把 pending 审批收敛为 aborted
      const persistedPendingTool = beforeApproveDetail.messages
        .flatMap((message) => collectMessageToolCalls(message))
        .find((toolCall) => toolCall.approvalId === capturedApprovalId)
      expect(persistedPendingTool?.status).toBe('awaiting_approval')
      expect(persistedPendingTool?.approval?.status).toBe('pending')
      expect(persistedPendingTool?.approval?.approvalId).toBe(capturedApprovalId)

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
      expect(collectMessageText(finalDetail.messages[1]!)).toBe('断线后审批通过并顺利完成。')
      const disconnectTool = findToolCall(finalDetail.messages[1], 'tc-disconnect-1')
      expect(disconnectTool?.status).toBe('done')
      expect(disconnectTool?.approval?.status).toBe('approved')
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
      // 新协议：文本增量走 part_delta（按 partId 聚合）
      const streamedText = collectPartDeltaText(events)
      const textPartIds = new Set(
        events
          .filter((e) => e.type === 'part' && e.part.type === 'text')
          .map((e) => (e.type === 'part' ? e.part.id : '')),
      )
      expect(textPartIds.size).toBe(1)

      expect(receivedModel).toBeUndefined()
      expect(streamedText).toBe('当前共有 0 张卡片。')

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(collectMessageText(detail.messages[1]!)).toBe('当前共有 0 张卡片。')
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
      const handledApprovalIds = new Set<string>()
      const events = await readSseEvents(msgRes, async (event) => {
        if (event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        const approval = toolCall.approval
        if (toolCall.status !== 'awaiting_approval' || !approval || approval.status !== 'pending') {
          return
        }
        if (handledApprovalIds.has(approval.approvalId)) return
        handledApprovalIds.add(approval.approvalId)

        // 审批挂起快照携带 AskUserQuestion 结构化问题
        expect(approval.questions).toHaveLength(1)
        expect(approval.questions?.[0]?.header).toBe('构建应用')

        // 不带 answers 直接放行应返回 400 且保持审批挂起
        const emptyRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${approval.approvalId}`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ decision: 'approve' }),
        })
        rejectedEmptyStatus = emptyRes.status

        const okRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${approval.approvalId}`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({
            decision: 'approve',
            answers: {
              'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
            },
          }),
        })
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

      // SDK 返回序列里带有 `tool_result` 块（非标准 assistant.content）：处理不报错、不必阻塞
      // 审批结算通过 tool part 快照表达：带 answers 的 approved 快照
      const approvedPart = toolPartsOf(events).find(
        (event) =>
          event.part.type === 'tool' &&
          event.part.toolCall.approval?.status === 'approved' &&
          event.part.toolCall.approval.answers !== undefined,
      )
      expect(approvedPart).toBeDefined()
      if (approvedPart?.part.type === 'tool') {
        expect(approvedPart.part.toolCall.approval?.answers).toEqual({
          'agent-group 工作区要构建哪些应用的 dev 制品？': 'customerservice, vzanlivemobile',
        })
      }

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${created.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.status).toBe('idle')
      const askTool = findToolCall(detail.messages[1], 'tc-ask-1')
      expect(askTool?.approval?.answers).toEqual({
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
      const compactText = compactDone ? collectMessageText(compactDone.assistantMessage) : ''
      expect(compactText).toContain('已完成上下文压缩')
      expect(compactText).toContain('120,000')
      expect(compactText).toContain('14,500')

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
      const doneText = done ? collectMessageText(done.assistantMessage) : ''
      expect(doneText).toContain('本轮分析已完成。')
      expect(doneText).toContain('上下文已达 60%，已自动压缩')
      expect(doneText).toContain('130,000 → 18,000 tokens')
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

describe('Bear Agent SSE parts (mixed stream)', () => {
  it('校验 part 事件 schema：openui part 合法，未知 part 类型被拒绝', () => {
    const valid = agentSseEventSchema.safeParse({
      type: 'part',
      sessionId: 'sess-cb',
      messageId: 'msg-cb',
      index: 0,
      part: {
        type: 'openui',
        id: 'tool:tc-list-ws',
        text: 'root = Metric("实例数", 3, "个")',
        status: 'done',
      },
    })
    expect(valid.success).toBe(true)
    if (valid.success && valid.data.type === 'part') {
      expect(valid.data.part).toMatchObject({
        type: 'openui',
        id: 'tool:tc-list-ws',
        status: 'done',
        text: 'root = Metric("实例数", 3, "个")',
      })
    }

    const textPart = agentSseEventSchema.safeParse({
      type: 'part',
      sessionId: 'sess-cb',
      messageId: 'msg-cb',
      index: 1,
      part: { type: 'text', id: 't:1', text: '叙述段落' },
    })
    expect(textPart.success).toBe(true)

    const invalid = agentSseEventSchema.safeParse({
      type: 'part',
      sessionId: 'sess-cb',
      messageId: 'msg-cb',
      index: 2,
      part: { type: 'unknown-kind', id: 'x:1', text: 'x' },
    })
    expect(invalid.success).toBe(false)
  })

  it('展示类工具产出追加 openui part，叙述仍走 text part + part_delta', async () => {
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

      const openUiParts = events.filter(
        (item): item is Extract<AgentSseEvent, { type: 'part' }> =>
          item.type === 'part' && item.part.type === 'openui',
      )
      expect(openUiParts.length).toBeGreaterThan(0)
      const openUiPart = openUiParts[0]?.part
      expect(openUiPart?.type).toBe('openui')
      if (openUiPart?.type === 'openui') {
        expect(openUiPart.id).toBe('tool:tc-list-ws')
        expect(openUiPart.text).toContain('root =')
        expect(openUiPart.status).toBe('done')
      }

      const textDeltas = events
        .filter(
          (item): item is Extract<AgentSseEvent, { type: 'part_delta' }> =>
            item.type === 'part_delta',
        )
        .map((item) => item.delta)
      expect(textDeltas).toContain('共 2 个工作区。')
      // 每个 part id 对应唯一且创建后不变的 index（同一 id 的更新快照复用同一 index）
      const partEvents = events.filter(
        (item): item is Extract<AgentSseEvent, { type: 'part' }> =>
          item.type === 'part' && item.part.type !== 'notice',
      )
      const indexByPartId = new Map<string, number>()
      for (const item of partEvents) {
        const existingIndex = indexByPartId.get(item.part.id)
        if (existingIndex !== undefined) {
          expect(item.index).toBe(existingIndex)
        } else {
          indexByPartId.set(item.part.id, item.index)
        }
      }
      // 不同 part id 的 index 互不相同
      expect(new Set(indexByPartId.values()).size).toBe(indexByPartId.size)
      // tool 片段先创建，openui 片段追加在 tool 之后
      const toolPartEvent = partEvents.find(
        (item) => item.part.type === 'tool' && item.part.id === 'tc-list-ws',
      )
      expect(toolPartEvent).toBeDefined()
      expect(openUiParts[0]?.index).toBeGreaterThan(toolPartEvent?.index ?? -1)
    } finally {
      await app.close()
    }
  })

  it('需求上下文卡展示工具产出 StoryCard 结构化 openui part（兼容 MCP content-block 外壳）', async () => {
    const dataDirectory = await createTempDataDirectory()
    const workspacesRoot = join(dataDirectory, 'workspaces')
    const payload = {
      cards: [
        {
          cardId: 'tapd:1138260062001029062',
          kind: 'full_story',
          tapd: {
            tapdStoryId: '1138260062001029062',
            title: '【客服】1v1客服支持分组和接待指定门店用户',
            status: 'status_9',
          },
          story: { storyId: '1v1客服分组接待门店', mode: 'run', phase: 0, harnessActive: false },
          workspace: {
            name: 'supply-cs',
            localPath: 'D:\\test-blanch\\supply-cs',
            repos: [],
            missingProjects: [],
          },
          crons: [],
          snapshotAt: '2026-12-19T13:20:59.750Z',
        },
      ],
      total: 107,
      snapshotAt: '2026-12-19T13:20:59.750Z',
    }
    // 复刻 SDK 真实形态：tool_result.content 为 MCP content-block 数组的 JSON 字符串
    const toolResultContent = JSON.stringify([{ type: 'text', text: JSON.stringify(payload) }])
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-cards',
              session_id: 'sdk-cards',
              tools: ['mcp__devtask__list_story_context_cards'],
              model: request.model ?? 'claude-sonnet-4',
              permissionMode: 'default',
            }
            const toolUseID = 'tc-story-cards'
            await request.canUseTool(
              'mcp__devtask__list_story_context_cards',
              {},
              { signal: request.abortController.signal, toolUseID },
            )
            yield {
              type: 'user',
              uuid: 'user-cards',
              session_id: 'sdk-cards',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  { type: 'tool_result', tool_use_id: toolUseID, content: toolResultContent },
                ],
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-cards',
              session_id: 'sdk-cards',
              duration_ms: 10,
              duration_api_ms: 8,
              is_error: false,
              num_turns: 1,
              result: '已完成',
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
      workspacesRoot,
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const appSettings = new AppSettingsStore(dataDirectory)
      await appSettings.set('agentApiKey', 'cb-cards-key')
      const createdRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '需求卡渲染测试' }),
      })
      const session = agentSessionSchema.parse(await createdRes.json())
      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '列一下需求卡' }),
      })
      expect(streamRes.status).toBe(200)
      const events = await readSseEvents(streamRes)

      const openUiPart = events
        .filter(
          (item): item is Extract<AgentSseEvent, { type: 'part' }> =>
            item.type === 'part' && item.part.type === 'openui',
        )
        .map((item) => item.part)
        .find((part) => part.type === 'openui')
      expect(openUiPart).toBeDefined()
      if (openUiPart && openUiPart.type === 'openui') {
        expect(openUiPart.text).toContain('root = Stack(')
        expect(openUiPart.text).toContain('= StoryCard("tapd:1138260062001029062"')
        expect(openUiPart.text).toContain('已发布')
        expect(openUiPart.text).toContain('共 107 张需求上下文卡')
        expect(openUiPart.text).not.toContain('[{"type":"text"')
      }

      // 结构化 openui 文本随消息明细读回（持久化在 parts_json）
      const detailRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
        headers: authHeaders(),
      })
      const detail = agentSessionDetailSchema.parse(await detailRes.json())
      const persisted = detail.messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === 'openui')
      expect(persisted?.type).toBe('openui')
      if (persisted?.type === 'openui') {
        expect(persisted.text).toContain('StoryCard(')
      }
    } finally {
      await app.close()
    }
  })
})

describe('Bear Agent SDK 全类型输出与新 part 协议', () => {
  /** 启动带 fake runtime 的 app，并在监听后返回 { app, baseUrl, createSession } */
  async function bootApp(
    dataDirectory: string,
    fakeRuntime: AgentSdkRuntime,
    extra: Record<string, unknown> = {},
  ): Promise<{
    app: ReturnType<typeof buildServer>
    baseUrl: string
    createSession: (title?: string) => Promise<{ id: string }>
  }> {
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
      ...extra,
    })
    const baseUrl = await startLoopback(app)
    const createSession = async (title = '协议覆盖测试'): Promise<{ id: string }> => {
      const res = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title }),
      })
      expect(res.status).toBe(201)
      return (await res.json()) as { id: string }
    }
    return { app, baseUrl, createSession }
  }

  /** 通过本地路由发消息并收集全部 SSE 事件 */
  async function sendMessage(
    baseUrl: string,
    sessionId: string,
    content: string,
  ): Promise<AgentSseEvent[]> {
    const res = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ content }),
    })
    expect(res.status).toBe(200)
    return readSseEvents(res)
  }

  it('thinking 透传：runtime 收到 ThinkingConfig（默认 adaptive），并输出 thinking_delta → reasoning part → durationMs 闭合', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-thinking-key')

    const capturedThinking: unknown[] = []
    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        capturedThinking.push(request.thinking)
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-ms',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-think-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-tb',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-td-1',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '先分析需求... ' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-td-2',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '再确认工作区。' },
              },
            }
            // signature_delta 必须忽略、不落盘
            yield {
              type: 'stream_event',
              uuid: 'ev-sig',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'signature_delta', signature: 'sig-abc' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-tstop',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-ts',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-tx',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '结论：可以发布。' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-ms-stop',
              session_id: 'sdk-think',
              parent_tool_use_id: null,
              event: { type: 'message_stop' },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-think',
              session_id: 'sdk-think',
              duration_ms: 20,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: '结论：可以发布。',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 10 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('思考输出测试')
      const events = await sendMessage(baseUrl, session.id, '分析下能不能发布')

      // 默认 thinking = adaptive
      expect(capturedThinking).toEqual([{ type: 'adaptive' }])

      const reasoningParts = events.filter(
        (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
          e.type === 'part' && e.part.type === 'reasoning',
      )
      expect(reasoningParts.length).toBeGreaterThanOrEqual(2)
      const firstReasoning = reasoningParts[0]?.part
      expect(firstReasoning?.type).toBe('reasoning')
      expect(firstReasoning?.id).toBe('r:msg-think-1:0')
      if (firstReasoning?.type === 'reasoning') {
        expect(firstReasoning.status).toBe('streaming')
        expect(firstReasoning.startedAt).toBeTruthy()
      }

      // thinking_delta → part_delta（同 partId）
      const reasoningDeltas = events.filter(
        (e): e is Extract<AgentSseEvent, { type: 'part_delta' }> =>
          e.type === 'part_delta' && e.partId === 'r:msg-think-1:0',
      )
      expect(reasoningDeltas.map((e) => e.delta)).toEqual(['先分析需求... ', '再确认工作区。'])

      // content_block_stop 后 reasoning 闭合为 done + durationMs
      const closed = reasoningParts[reasoningParts.length - 1]?.part
      if (closed?.type === 'reasoning') {
        expect(closed.status).toBe('done')
        expect(closed.finishedAt).toBeTruthy()
        expect(typeof closed.durationMs).toBe('number')
        expect(closed.text).toBe('先分析需求... 再确认工作区。')
      }

      // 落盘：assistantMessage 含 reasoning done 片段与 text 片段；signature 不入库
      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      const assistant = detail.messages[1]!
      const persistedReasoning = assistant.parts.find(
        (part): part is Extract<typeof part, { type: 'reasoning' }> => part.type === 'reasoning',
      )
      expect(persistedReasoning?.text).toBe('先分析需求... 再确认工作区。')
      expect(persistedReasoning?.status).toBe('done')
      expect(JSON.stringify(assistant.parts)).not.toContain('sig-abc')
      expect(collectMessageText(assistant)).toBe('结论：可以发布。')
    } finally {
      await app.close()
    }
  })

  it('redacted_thinking 与 assistant 非流式 thinking 块补发为 reasoning 片段；image(base64/url) 输出为 image 片段', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-redacted-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-rs',
              session_id: 'sdk-redacted',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'redacted_thinking', data: 'encrypted-data-blob' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-rstop',
              session_id: 'sdk-redacted',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            yield {
              type: 'assistant',
              uuid: 'asst-redacted',
              session_id: 'sdk-redacted',
              parent_tool_use_id: null,
              message: {
                id: 'msg-redacted-1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4',
                content: [
                  { type: 'thinking', thinking: '非流式思考内容', signature: 'sig-x' },
                  { type: 'text', text: '结论输出' },
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
                  },
                  {
                    type: 'image',
                    source: { type: 'url', media_type: 'image/webp', url: 'https://a/b.webp' },
                  },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 20 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-redacted',
              session_id: 'sdk-redacted',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '结论输出',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 20 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('redacted & image 测试')
      const events = await sendMessage(baseUrl, session.id, '输出图片')

      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      const assistant = detail.messages[1]!
      const reasoningParts = assistant.parts.filter(
        (part): part is Extract<typeof part, { type: 'reasoning' }> => part.type === 'reasoning',
      )
      expect(reasoningParts).toHaveLength(2)
      expect(reasoningParts[0]?.redacted).toBe(true)
      expect(reasoningParts[0]?.status).toBe('done')
      expect(reasoningParts[1]?.text).toBe('非流式思考内容')
      expect(reasoningParts[1]?.status).toBe('done')

      const imageParts = assistant.parts.filter(
        (part): part is Extract<typeof part, { type: 'image' }> => part.type === 'image',
      )
      expect(imageParts).toHaveLength(2)
      expect(imageParts[0]?.mediaType).toBe('image/png')
      expect(imageParts[0]?.source.type).toBe('base64')
      expect(imageParts[1]?.mediaType).toBe('image/webp')
      expect(imageParts[1]?.source).toEqual({ type: 'url', url: 'https://a/b.webp' })
      expect(collectMessageText(assistant)).toBe('结论输出')

      // 对应事件：redacted reasoning 的 part 快照与 image part 快照均通过校验
      const redactedPartEvent = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
          e.type === 'part' && e.part.type === 'reasoning' && Boolean(e.part.redacted),
      )
      expect(redactedPartEvent).toBeDefined()
      const imagePartEvent = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
          e.type === 'part' && e.part.type === 'image',
      )
      expect(imagePartEvent).toBeDefined()
    } finally {
      await app.close()
    }
  })

  it('input_json_delta 累积到 content_block_stop 解析更新 tool part 的 paramsPreview', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-json-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-ms',
              session_id: 'sdk-json',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-json-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-tu',
              session_id: 'sdk-json',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'tc-json-1',
                  name: 'Read',
                  input: {},
                },
              },
            }
            for (const chunk of ['{"file_', 'path":"RE', 'ADME.md"}']) {
              yield {
                type: 'stream_event',
                uuid: `ev-json-${chunk}`,
                session_id: 'sdk-json',
                parent_tool_use_id: null,
                event: {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'input_json_delta', partial_json: chunk },
                },
              }
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-tool-stop',
              session_id: 'sdk-json',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            yield {
              type: 'user',
              uuid: 'user-json',
              session_id: 'sdk-json',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-json-1',
                    // ContentBlock[] 形态：文本 + 图片混合
                    content: [
                      { type: 'text', text: '文件内容第一行' },
                      {
                        type: 'image',
                        source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
                      },
                    ],
                  },
                ],
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-json',
              session_id: 'sdk-json',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '读取完成',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('input_json_delta 测试')
      const events = await sendMessage(baseUrl, session.id, '读 README')

      // tool part 的最终快照（含解析后的 paramsPreview 与结果预览）
      const toolSnapshots = events
        .filter(
          (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
            e.type === 'part' && e.part.type === 'tool' && e.part.id === 'tc-json-1',
        )
        .map((e) => (e.part.type === 'tool' ? e.part.toolCall : undefined))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
      expect(toolSnapshots.length).toBeGreaterThanOrEqual(1)
      // 流式期间部分 tool 快照尚未完成解析；最终落盘值为解析后的 paramsPreview
      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      const assistant = detail.messages[1]!
      const toolCall = findToolCall(assistant, 'tc-json-1')
      expect(toolCall).toBeDefined()
      expect(toolCall?.paramsPreview).toContain('README.md')
      expect(toolCall?.resultPreview).toContain('文件内容第一行')
      // tool_result ContentBlock[] 里的图片 → image part
      const imagePart = assistant.parts.find(
        (part): part is Extract<typeof part, { type: 'image' }> => part.type === 'image',
      )
      expect(imagePart).toBeDefined()
      expect(imagePart?.source).toEqual({ type: 'base64', data: 'AAAA' })
      expect(toolCall?.status).toBe('done')
    } finally {
      await app.close()
    }
  })

  it('system status/task_*、tool_progress 与 error/result 全类型处理：notice、task part、elapsedSeconds、文本兜底', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-system-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: 'sys-init',
              session_id: 'sdk-sys',
              tools: [],
              model: 'claude-sonnet-4',
              permissionMode: 'default',
            }
            yield {
              type: 'system',
              subtype: 'status',
              status: 'compacting',
              uuid: 'sys-status-1',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'status',
              status: null,
              uuid: 'sys-status-2',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'task-1',
              description: '后台执行全量测试',
              uuid: 'sys-task-1',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_progress',
              task_id: 'task-1',
              description: '后台执行全量测试',
              last_tool_name: 'Bash',
              usage: { tool_uses: 2, total_tokens: 1500, duration_ms: 100 },
              uuid: 'sys-task-2',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_updated',
              task_id: 'task-1',
              patch: { status: 'running' },
              uuid: 'sys-task-3',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_notification',
              task_id: 'task-1',
              status: 'completed',
              summary: '测试全部通过',
              uuid: 'sys-task-4',
              session_id: 'sdk-sys',
            } as never
            // 非法 task status 兜底 failed（不使整帧校验失败）
            yield {
              type: 'system',
              subtype: 'task_updated',
              task_id: 'task-2',
              patch: { status: 'weird-state' },
              uuid: 'sys-task-5',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'task-2',
              description: '非法状态任务',
              uuid: 'sys-task-2b',
              session_id: 'sdk-sys',
            } as never
            yield {
              type: 'system',
              subtype: 'task_updated',
              task_id: 'task-2',
              patch: { status: 'weird-state' },
              uuid: 'sys-task-2c',
              session_id: 'sdk-sys',
            } as never
            // tool_use + tool_progress → elapsedSeconds
            yield {
              type: 'assistant',
              uuid: 'asst-progress',
              session_id: 'sdk-sys',
              parent_tool_use_id: null,
              message: {
                id: 'msg-sys-1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4',
                content: [
                  {
                    type: 'tool_use',
                    id: 'tc-progress-1',
                    name: 'Bash',
                    input: { command: 'npm test' },
                  },
                ],
                stop_reason: 'tool_use',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 10 },
              },
            }
            yield {
              type: 'tool_progress',
              tool_use_id: 'tc-progress-1',
              tool_name: 'Bash',
              parent_tool_use_id: null,
              elapsed_time_seconds: 12.5,
              uuid: 'tp-1',
              session_id: 'sdk-sys',
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-sys',
              session_id: 'sdk-sys',
              duration_ms: 30,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: '兜底文本：本轮无 text 流事件时由 result 补发',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 10 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('系统事件全类型测试')
      const events = await sendMessage(baseUrl, session.id, '跑一遍测试')

      // status compacting → notice（running），随后 null → done
      const noticeParts = events
        .filter(
          (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
            e.type === 'part' && e.part.type === 'notice' && e.part.id === 'notice:compacting',
        )
        .map((e) => (e.part.type === 'notice' ? e.part : undefined))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
      expect(noticeParts.length).toBeGreaterThanOrEqual(2)
      expect(noticeParts[0]?.status).toBe('running')
      expect(noticeParts[noticeParts.length - 1]?.status).toBe('done')

      // task part：task-1 completed（summary 写入 detail）；task-2 非法 status 兜底 failed
      const taskParts = events
        .filter(
          (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
            e.type === 'part' && e.part.type === 'task',
        )
        .map((e) => (e.part.type === 'task' ? e.part : undefined))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
      const task1Latest = [...taskParts].reverse().find((part) => part.taskId === 'task-1')
      expect(task1Latest?.status).toBe('completed')
      expect(task1Latest?.title).toBe('后台执行全量测试')
      expect(task1Latest?.detail).toBe('测试全部通过')
      const task2Latest = [...taskParts].reverse().find((part) => part.taskId === 'task-2')
      expect(task2Latest?.status).toBe('failed')

      // tool_progress → toolCall.elapsedSeconds
      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      const assistant = detail.messages[1]!
      const progressTool = findToolCall(assistant, 'tc-progress-1')
      expect(progressTool?.elapsedSeconds).toBe(12.5)

      // result 成功但无任何 text → 兜底 text part 并落盘
      expect(collectMessageText(assistant)).toBe('兜底文本：本轮无 text 流事件时由 result 补发')

      // 终态 turn_done 后不再有任何 part / part_delta
      const doneIndex = events.findIndex((e) => e.type === 'turn_done')
      expect(doneIndex).toBeGreaterThan(-1)
      const trailing = events.slice(doneIndex + 1)
      expect(trailing.some((e) => e.type === 'part' || e.type === 'part_delta')).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('终态先闭合片段并落盘再发事件：turn_error 闭合 streaming 片段、turn_done 后无 part/part_delta 且 messageId 全部为本次 assistantMessage.id', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-terminal-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-ms-err',
              session_id: 'sdk-terminal',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-terminal-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-ms-err-2',
              session_id: 'sdk-terminal',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-thinking-err',
              session_id: 'sdk-terminal',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '中途失败的思考' },
              },
            }
            // 未闭合 reasoning 就发生错误结果
            yield {
              type: 'result',
              subtype: 'error_max_turns',
              uuid: 'res-err',
              session_id: 'sdk-terminal',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: true,
              num_turns: 20,
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('终态闭合测试')
      const events = await sendMessage(baseUrl, session.id, '触发错误')

      const terminal = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_error' }> => e.type === 'turn_error',
      )
      expect(terminal).toBeDefined()
      expect(terminal?.code).toBe('AGENT_RESULT_ERROR_MAX_TURNS')

      // 终态事件中 assistantMessage 的未完成 reasoning 已被闭合为 error
      const terminalReasoning = terminal?.assistantMessage.parts.find(
        (part): part is Extract<typeof part, { type: 'reasoning' }> => part.type === 'reasoning',
      )
      expect(terminalReasoning?.status).toBe('error')
      expect(terminalReasoning?.text).toBe('中途失败的思考')
      expect(terminalReasoning?.finishedAt).toBeTruthy()

      // 落盘一致
      const detail = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(detail.messages[1]?.status).toBe('aborted')
      const persisted = detail.messages[1]?.parts.find(
        (part): part is Extract<typeof part, { type: 'reasoning' }> => part.type === 'reasoning',
      )
      expect(persisted?.status).toBe('error')

      // 终态后不再出现 part / part_delta
      const terminalIndex = events.findIndex((e) => e.type === 'turn_error')
      const trailing = events.slice(terminalIndex + 1)
      expect(trailing.some((e) => e.type === 'part' || e.type === 'part_delta')).toBe(false)

      // 所有 part / part_delta / turn_error / usage_update 的 messageId 均为本次 assistantMessage.id
      // （不是 SDK 的 message_start.message.id = `msg-terminal-1`）
      const assistantMessageId = detail.messages[1]!.id
      expect(terminal?.messageId).toBe(assistantMessageId)
      for (const event of events) {
        if (
          event.type === 'part' ||
          event.type === 'part_delta' ||
          event.type === 'turn_error' ||
          event.type === 'usage_update'
        ) {
          expect(event.messageId).toBe(assistantMessageId)
        }
      }
    } finally {
      await app.close()
    }
  })
})

describe('QA 缺陷修复回归：BUG-02 / BUG-03 / BUG-04', () => {
  /** 启动带 fake runtime 的 app，并返回创建会话/发消息/读 SSE 的便捷函数 */
  async function bootApp(
    dataDirectory: string,
    fakeRuntime: AgentSdkRuntime,
  ): Promise<{
    app: ReturnType<typeof buildServer>
    baseUrl: string
    createSession: (title?: string) => Promise<{ id: string }>
  }> {
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentRuntime: fakeRuntime,
    })
    const baseUrl = await startLoopback(app)
    const createSession = async (title = '缺陷回归测试'): Promise<{ id: string }> => {
      const res = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title }),
      })
      expect(res.status).toBe(201)
      return (await res.json()) as { id: string }
    }
    return { app, baseUrl, createSession }
  }

  /** 通过本地路由发消息并收集全部 SSE 事件 */
  async function sendMessage(
    baseUrl: string,
    sessionId: string,
    content: string,
  ): Promise<AgentSseEvent[]> {
    const res = await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ content }),
    })
    expect(res.status).toBe(200)
    return readSseEvents(res)
  }

  /** 读取会话详情（用于校验持久化） */
  async function fetchDetail(
    baseUrl: string,
    sessionId: string,
  ): Promise<import('@devtask/shared').AgentSessionDetail> {
    return agentSessionDetailSchema.parse(
      await (
        await fetch(`${baseUrl}/api/v1/agent/sessions/${sessionId}`, {
          headers: authHeaders(),
        })
      ).json(),
    )
  }

  it('BUG-02：流式 thinking_delta 后再收到同文 assistant.thinking 回放，只保留 1 个 reasoning 片段', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-bug02-key')
    const thinkingText = '先检查工作区状态，再决定是否调用工具。'

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-b02-ms',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-b02-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b02-tb',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              },
            }
            // 文本分两段流式到达
            yield {
              type: 'stream_event',
              uuid: 'ev-b02-td1',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '先检查工作区状态，' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b02-td2',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '再决定是否调用工具。' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b02-tstop',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            // SDK 将同一 thinking 以 assistant 完整消息回放
            yield {
              type: 'assistant',
              uuid: 'asst-b02-1',
              session_id: 'sdk-b02',
              parent_tool_use_id: null,
              message: {
                id: 'msg-b02-1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4',
                content: [
                  { type: 'thinking', thinking: thinkingText, signature: 'sig-b02' },
                  { type: 'text', text: '工作区状态正常。' },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 20 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-b02',
              session_id: 'sdk-b02',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '工作区状态正常。',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 20 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('BUG-02 流式思考去重')
      const events = await sendMessage(baseUrl, session.id, '检查工作区')

      // SSE part 快照：reasoning 仅出现 1 个（无 `r:assistant:` 补发副本）
      const reasoningPartEvents = events.filter(
        (e): e is Extract<AgentSseEvent, { type: 'part' }> =>
          e.type === 'part' && e.part.type === 'reasoning',
      )
      expect(reasoningPartEvents.length).toBeGreaterThanOrEqual(1)
      expect(reasoningPartEvents.some((e) => e.part.id.startsWith('r:assistant:'))).toBe(false)
      const reasoningIds = new Set(reasoningPartEvents.map((e) => e.part.id))
      expect(reasoningIds.size).toBe(1)

      // 持久化：仅 1 个 reasoning 片段，文本/status/durationMs 正确
      const detail = await fetchDetail(baseUrl, session.id)
      const assistant = detail.messages[1]!
      const reasonings = assistant.parts.filter(
        (part): part is Extract<typeof part, { type: 'reasoning' }> => part.type === 'reasoning',
      )
      expect(reasonings).toHaveLength(1)
      expect(reasonings[0]?.text).toBe(thinkingText)
      expect(reasonings[0]?.status).toBe('done')
      expect(typeof reasonings[0]?.durationMs).toBe('number')
      expect(collectMessageText(assistant)).toBe('工作区状态正常。')

      // 终态 turn_done 的 assistantMessage 同样仅 1 个 reasoning
      const done = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_done' }> => e.type === 'turn_done',
      )
      const doneReasonings = done?.assistantMessage.parts.filter(
        (part) => part.type === 'reasoning',
      )
      expect(doneReasonings).toHaveLength(1)
    } finally {
      await app.close()
    }
  })

  it('BUG-02：message_start 缺失（SDK 只回 content_block_start+delta 与 assistant 回放）仍去重为 1 个 reasoning', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-bug02-noms-key')
    const thinkingText = '没有 message_start 的思考片段'

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-b02n-tb',
              session_id: 'sdk-b02n',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b02n-td',
              session_id: 'sdk-b02n',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: thinkingText },
              },
            }
            // assistant 回放没有 message.id（contentId 缺失场景）
            yield {
              type: 'assistant',
              uuid: 'asst-b02n',
              session_id: 'sdk-b02n',
              parent_tool_use_id: null,
              message: {
                id: '',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4',
                content: [
                  { type: 'thinking', thinking: thinkingText, signature: 'sig' },
                  { type: 'text', text: '完成。' },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 2 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-b02n',
              session_id: 'sdk-b02n',
              duration_ms: 5,
              duration_api_ms: 2,
              is_error: false,
              num_turns: 1,
              result: '完成。',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 2 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('BUG-02 无 message_start 去重')
      await sendMessage(baseUrl, session.id, '测试')
      const detail = await fetchDetail(baseUrl, session.id)
      const reasonings = detail.messages[1]!.parts.filter((part) => part.type === 'reasoning')
      expect(reasonings).toHaveLength(1)
      expect(reasonings[0]?.type === 'reasoning' ? reasonings[0].text : '').toBe(thinkingText)
    } finally {
      await app.close()
    }
  })

  it('BUG-02：流式 redacted_thinking 后 assistant 回放 redacted_thinking 只保留 1 个 redacted reasoning', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-bug02-red-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-red-ms',
              session_id: 'sdk-red',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-red-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-red-start',
              session_id: 'sdk-red',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'redacted_thinking', data: 'encrypted' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-red-stop',
              session_id: 'sdk-red',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            yield {
              type: 'assistant',
              uuid: 'asst-red-1',
              session_id: 'sdk-red',
              parent_tool_use_id: null,
              message: {
                id: 'msg-red-1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4',
                content: [
                  { type: 'redacted_thinking', data: 'encrypted' },
                  { type: 'text', text: '已处理。' },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 2 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-red',
              session_id: 'sdk-red',
              duration_ms: 5,
              duration_api_ms: 2,
              is_error: false,
              num_turns: 1,
              result: '已处理。',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 2 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('BUG-02 redacted 流式去重')
      const events = await sendMessage(baseUrl, session.id, '输出')
      const detail = await fetchDetail(baseUrl, session.id)
      const reasonings = detail.messages[1]!.parts.filter((part) => part.type === 'reasoning')
      expect(reasonings).toHaveLength(1)
      expect(reasonings[0]?.type === 'reasoning' ? reasonings[0].redacted : undefined).toBe(true)
      expect(reasonings[0]?.type === 'reasoning' ? reasonings[0].status : '').toBe('done')
      // 无 r:assistant: 补发副本
      expect(
        events.some(
          (e) =>
            e.type === 'part' &&
            e.part.type === 'reasoning' &&
            e.part.id.startsWith('r:assistant:'),
        ),
      ).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('BUG-03：reasoning 已 done 闭合后、工具执行中停止 → turn_aborted 时 reasoning 置 aborted 且持久化一致', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-bug03-key')

    let releaseTool!: () => void
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve
    })

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {
            releaseTool()
          },
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              uuid: 'ev-b03-ms',
              session_id: 'sdk-b03',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  id: 'msg-b03-1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b03-tb',
              session_id: 'sdk-b03',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              },
            }
            yield {
              type: 'stream_event',
              uuid: 'ev-b03-td',
              session_id: 'sdk-b03',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: '我已经完成思考，准备调用只读工具。' },
              },
            }
            // reasoning 在工具执行前就已经通过 content_block_stop 闭合为 done
            yield {
              type: 'stream_event',
              uuid: 'ev-b03-tstop',
              session_id: 'sdk-b03',
              parent_tool_use_id: null,
              event: { type: 'content_block_stop', index: 0 },
            }
            // 工具调用挂起（canUseTool 自动放行只读工具），随后等待停止信号
            const perm = await request.canUseTool(
              'mcp__devtask__list_workspaces',
              {},
              { signal: request.abortController.signal, toolUseID: 'tc-b03-1' },
            )
            if (perm.behavior !== 'allow') return
            // 模拟工具执行中：一直等到被中断释放
            await toolGate
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('BUG-03 停止态 reasoning')
      // 启动流式请求（不等待结束），等待 reasoning 闭合后再调用 /abort
      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '思考后调用工具' }),
      })
      expect(streamRes.status).toBe(200)

      // 轮询直到 reasoning 片段变为 done（流式闭合）且工具已登记 running
      let detail = await fetchDetail(baseUrl, session.id)
      for (let attempt = 0; attempt < 80; attempt += 1) {
        detail = await fetchDetail(baseUrl, session.id)
        const assistant = detail.messages[1]
        const reasoningStatus = assistant?.parts.find((part) => part.type === 'reasoning')
        const hasRunningTool =
          assistant?.parts.some(
            (part) => part.type === 'tool' && part.toolCall.status === 'running',
          ) ?? false
        if (
          reasoningStatus?.type === 'reasoning' &&
          reasoningStatus.status === 'done' &&
          hasRunningTool
        ) {
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      const beforeAbort = detail.messages[1]!
      const reasoningBefore = beforeAbort.parts.find((part) => part.type === 'reasoning')
      expect(reasoningBefore?.type === 'reasoning' ? reasoningBefore.status : '').toBe('done')

      // 此时停止生成：已闭合的 reasoning 也应被标记为 aborted（思考中断）
      const abortRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/abort`, {
        method: 'POST',
        headers: authHeaders(),
      })
      expect(abortRes.status).toBe(200)

      // 读取 SSE 事件流直到结束，校验 turn_aborted 的 assistantMessage
      const events = await readSseEvents(streamRes)
      const aborted = events.find(
        (e): e is Extract<AgentSseEvent, { type: 'turn_aborted' }> => e.type === 'turn_aborted',
      )
      expect(aborted).toBeDefined()
      const abortedReasoning = aborted?.assistantMessage.parts.find(
        (part) => part.type === 'reasoning',
      )
      expect(abortedReasoning?.type === 'reasoning' ? abortedReasoning.status : '').toBe('aborted')
      if (abortedReasoning?.type === 'reasoning') {
        expect(abortedReasoning.finishedAt).toBeTruthy()
        expect(typeof abortedReasoning.durationMs).toBe('number')
      }
      const abortedTool = aborted?.assistantMessage.parts.find(
        (part) => part.type === 'tool' && part.id === 'tc-b03-1',
      )
      expect(abortedTool?.type === 'tool' ? abortedTool.toolCall.status : '').toBe('aborted')

      // 持久化一致
      const persisted = agentSessionDetailSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(persisted.status).toBe('aborted')
      expect(persisted.messages[1]?.status).toBe('aborted')
      const persistedReasoning = persisted.messages[1]?.parts.find(
        (part) => part.type === 'reasoning',
      )
      expect(persistedReasoning?.type === 'reasoning' ? persistedReasoning.status : '').toBe(
        'aborted',
      )
      expect(
        persisted.messages[1]?.parts.some(
          (part) => part.type === 'reasoning' && part.status === 'done',
        ),
      ).toBe(false)
    } finally {
      releaseTool()
      await app.close()
    }
  })

  it('BUG-04：用户拒绝审批后 toolCall.error 保留拒绝原因，resultPreview 不含拒绝文案；正常错误结果仍写 resultPreview+error', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-bug04-key')

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const rejectPerm = await request.canUseTool(
              'UnknownTool',
              { action: 'dangerous' },
              { signal: request.abortController.signal, toolUseID: 'tc-b04-reject' },
            )
            // 模拟 SDK 在用户拒绝后回送 is_error 的 tool_result（含拒绝文案）
            yield {
              type: 'user',
              session_id: 'sdk-b04',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-b04-reject',
                    content:
                      rejectPerm.behavior === 'deny' && 'message' in rejectPerm
                        ? rejectPerm.message
                        : 'rejected',
                    is_error: true,
                  },
                ],
              },
            }

            // 正常只读工具返回错误结果（非审批拒绝）：应保留 resultPreview + error
            await request.canUseTool(
              'mcp__devtask__get_story_context_card',
              { cardId: 'tapd:404' },
              { signal: request.abortController.signal, toolUseID: 'tc-b04-normal-error' },
            )
            yield {
              type: 'user',
              session_id: 'sdk-b04',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tc-b04-normal-error',
                    content: 'card not found: tapd:404',
                    is_error: true,
                  },
                ],
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: 'res-b04',
              session_id: 'sdk-b04',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: '已处理审批结果。',
              total_cost_usd: 0,
              usage: { input_tokens: 5, output_tokens: 5 },
              permission_denials: [],
            }
          },
        }
      },
    }

    const { app, baseUrl, createSession } = await bootApp(dataDirectory, fakeRuntime)
    try {
      const session = await createSession('BUG-04 拒绝结果字段')
      let rejectApprovalId = ''
      let handledReject = false
      const streamRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '执行危险操作' }),
      })
      expect(streamRes.status).toBe(200)

      await readSseEvents(streamRes, async (event) => {
        if (handledReject || event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        if (
          toolCall.id !== 'tc-b04-reject' ||
          toolCall.status !== 'awaiting_approval' ||
          toolCall.approval?.status !== 'pending'
        ) {
          return
        }
        handledReject = true
        rejectApprovalId = toolCall.approval.approvalId
        const rejectRes = await fetch(`${baseUrl}/api/v1/agent/approvals/${rejectApprovalId}`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ decision: 'reject', reason: '不要执行危险操作' }),
        })
        expect(rejectRes.status).toBe(200)
      })

      expect(rejectApprovalId).toBeTruthy()
      const detail = await fetchDetail(baseUrl, session.id)
      const assistant = detail.messages[1]!
      const rejectedTool = findToolCall(assistant, 'tc-b04-reject')
      expect(rejectedTool).toBeDefined()
      expect(rejectedTool?.status).toBe('rejected')
      // 拒绝原因保留在 approval.reason 与 error，不作为 resultPreview
      expect(rejectedTool?.approval?.status).toBe('rejected')
      expect(rejectedTool?.approval?.reason).toBe('不要执行危险操作')
      expect(rejectedTool?.error).toContain('不要执行危险操作')
      expect(rejectedTool?.error).toContain('用户拒绝执行该操作')
      expect(rejectedTool?.resultPreview ?? '').not.toContain('用户拒绝执行该操作')
      expect(rejectedTool?.resultPreview ?? '').not.toContain('不要执行危险操作')
      expect(rejectedTool?.resultPreview).toBeUndefined()
      // 工具卡只展示简洁拒绝摘要，不把回传给模型的“修正后重试”指引暴露给用户
      expect(rejectedTool?.error).toBe('用户拒绝执行该操作：不要执行危险操作')

      // 正常工具错误结果：仍同时写入 resultPreview 与 error
      const normalErrorTool = findToolCall(assistant, 'tc-b04-normal-error')
      expect(normalErrorTool).toBeDefined()
      expect(normalErrorTool?.status).toBe('rejected')
      expect(normalErrorTool?.resultPreview).toContain('card not found')
      expect(normalErrorTool?.error).toContain('card not found')
    } finally {
      await app.close()
    }
  })
})

describe('编辑用户消息后重新发送', () => {
  it('截断目标消息及其之后历史、重置 SDK 上下文并注入剩余历史摘要，同时校验非法编辑', async () => {
    const dataDirectory = await createTempDataDirectory()
    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('agentApiKey', 'cb-edit-key')

    const seenRequests: Array<{ prompt: string; resumeSessionId?: string }> = []
    let seq = 0
    const runtime: AgentSdkRuntime = {
      startQuery(request: AgentSdkQueryRequest): AgentSdkQueryHandle {
        seenRequests.push({ prompt: request.prompt, resumeSessionId: request.resumeSessionId })
        const turn = ++seq
        // 第 4 次查询来自编辑重发：应拿到全新的 SDK 会话 ID
        const sdkSessionId = turn === 4 ? 'sdk-edit-2' : 'sdk-edit-1'
        const reply =
          turn === 1
            ? '第一轮回答'
            : turn === 2
              ? '第二轮回答'
              : turn === 3
                ? '第三轮回答'
                : '编辑后回答'
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'system',
              subtype: 'init',
              uuid: `sys-edit-${turn}`,
              session_id: sdkSessionId,
              tools: [],
              model: request.model ?? 'hy4flash-free',
              permissionMode: 'default',
            }
            yield {
              type: 'assistant',
              uuid: `asst-edit-${turn}`,
              session_id: sdkSessionId,
              parent_tool_use_id: null,
              message: {
                id: `m-edit-${turn}`,
                type: 'message',
                role: 'assistant',
                model: request.model ?? 'hy4flash-free',
                content: [{ type: 'text', text: reply }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            }
            yield {
              type: 'result',
              subtype: 'success',
              uuid: `res-edit-${turn}`,
              session_id: sdkSessionId,
              duration_ms: 5,
              duration_api_ms: 4,
              is_error: false,
              num_turns: 1,
              result: reply,
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 5 },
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
      const createRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '编辑重发测试' }),
      })
      expect(createRes.status).toBe(201)
      const session = agentSessionSchema.parse(await createRes.json())

      const send = async (content: string): Promise<AgentSseEvent[]> => {
        const res = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content }),
        })
        expect(res.status).toBe(200)
        return readSseEvents(res)
      }
      const fetchDetail = async (): Promise<import('@devtask/shared').AgentSessionDetail> =>
        agentSessionDetailSchema.parse(
          await (
            await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}`, {
              headers: authHeaders(),
            })
          ).json(),
        )

      await send('第一轮问题')
      await send('第二轮问题')
      await send('第三轮问题')

      let detail = await fetchDetail()
      expect(detail.messages).toHaveLength(6)
      expect(detail.sdkSessionId).toBe('sdk-edit-1')
      const secondUser = detail.messages[2]!
      expect(secondUser.role).toBe('user')
      expect(collectMessageText(secondUser)).toBe('第二轮问题')

      const editRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${session.id}/messages/${secondUser.id}/edit`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '第二轮问题（已编辑）' }),
        },
      )
      expect(editRes.status).toBe(200)
      const editEvents = await readSseEvents(editRes)
      expect(
        editEvents.some((event) => event.type === 'turn_done' && event.assistantMessage.id),
      ).toBe(true)

      detail = await fetchDetail()
      // 第一轮保留；第二轮及之后的第三轮被替换为新的编辑轮次
      expect(detail.messages).toHaveLength(4)
      expect(collectMessageText(detail.messages[0]!)).toBe('第一轮问题')
      expect(collectMessageText(detail.messages[1]!)).toBe('第一轮回答')
      expect(collectMessageText(detail.messages[2]!)).toBe('第二轮问题（已编辑）')
      expect(collectMessageText(detail.messages[3]!)).toBe('编辑后回答')
      expect(detail.messages.some((msg) => collectMessageText(msg).includes('第三轮'))).toBe(false)
      expect(detail.sdkSessionId).toBe('sdk-edit-2')

      // 编辑重发不复用旧 SDK 会话，并把剩余历史摘要注入提示词
      expect(seenRequests).toHaveLength(4)
      expect(seenRequests[3]!.resumeSessionId).toBeUndefined()
      expect(seenRequests[3]!.prompt).toContain('recovered_conversation_summary')
      expect(seenRequests[3]!.prompt).toContain('第一轮问题')
      expect(seenRequests[3]!.prompt).toContain('第一轮回答')
      expect(seenRequests[3]!.prompt).toContain('第二轮问题（已编辑）')
      expect(seenRequests[3]!.prompt).not.toContain('第三轮问题')
      expect(seenRequests[3]!.prompt).not.toContain('第二轮回答')

      // 校验：助手消息不可编辑
      const assistantId = detail.messages[3]!.id
      const notEditableRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${session.id}/messages/${assistantId}/edit`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '不应允许' }),
        },
      )
      expect(notEditableRes.status).toBe(400)
      const notEditableBody = (await notEditableRes.json()) as { error: { code: string } }
      expect(notEditableBody.error.code).toBe('AGENT_MESSAGE_NOT_EDITABLE')

      // 校验：消息不存在
      const missingRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${session.id}/messages/not-a-real-message/edit`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '重发' }),
        },
      )
      expect(missingRes.status).toBe(404)
      const missingBody = (await missingRes.json()) as { error: { code: string } }
      expect(missingBody.error.code).toBe('AGENT_MESSAGE_NOT_FOUND')

      // 校验：空内容被拒绝
      const blankRes = await fetch(
        `${baseUrl}/api/v1/agent/sessions/${session.id}/messages/${detail.messages[2]!.id}/edit`,
        {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ content: '   ' }),
        },
      )
      expect(blankRes.status).toBe(400)
      const blankBody = (await blankRes.json()) as { error: { code: string } }
      expect(blankBody.error.code).toBe('INVALID_PARAMETERS')
    } finally {
      await app.close()
    }
  })
})
