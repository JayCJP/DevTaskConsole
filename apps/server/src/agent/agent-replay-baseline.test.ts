import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSseEvent } from '@devtask/shared'
import { AgentOrchestrator } from './orchestrator.js'
import type { AgentSdkQueryHandle, AgentSdkQueryRequest, AgentSdkRuntime } from './runtime.js'
import { AppSettingsStore } from '../settings/app-settings-store.js'
import { AgentSessionStore } from '../storage/agent-sessions-store.js'
import { resetDatabaseForTests } from '../storage/database.js'

const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 把 SSE 事件序列归一化为可跨重构比较的稳定形态（忽略随机 id 与绝对时间）。
 * @param events 原始事件序列
 * @returns 归一化后的序列
 */
function normalizeEvents(events: readonly AgentSseEvent[]): Array<Record<string, unknown>> {
  return events.map((event) => {
    if (event.type === 'part') {
      const part = event.part as { type: string; status?: string; text?: string }
      return {
        type: 'part',
        partType: part.type,
        ...(part.status ? { status: part.status } : {}),
        ...(typeof part.text === 'string' ? { text: part.text } : {}),
      }
    }
    if (event.type === 'part_delta') return { type: 'part_delta', delta: event.delta }
    return { type: event.type }
  })
}

/**
 * 运行一次固定 SDK 事件重放并返回 SSE 归一化序列与持久化消息。
 * @param events 固定 SDK 事件序列
 * @returns 归一化事件与助手消息状态
 */
async function replay(events: unknown[]): Promise<{
  normalized: Array<Record<string, unknown>>
  rawEvents: AgentSseEvent[]
  messageStatus: string | undefined
  messageText: string
}> {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-replay-'))
  directories.push(dataDirectory)
  const sessions = new AgentSessionStore(dataDirectory)
  const appSettings = new AppSettingsStore(dataDirectory)
  await appSettings.set('agentApiKey', 'replay-api-key')
  const session = await sessions.createSession({ title: '重放基线', model: 'claude-sonnet-4' })
  const runtime: AgentSdkRuntime = {
    startQuery(_request: AgentSdkQueryRequest): AgentSdkQueryHandle {
      return {
        async interrupt() {},
        async setModel() {},
        async *[Symbol.asyncIterator]() {
          for (const event of events) {
            yield event as never
          }
        },
      }
    },
  }
  const orchestrator = new AgentOrchestrator({
    sessions,
    appSettings,
    workspacesRoot: dataDirectory,
    loadStoryContextCardsByIds: async () => [],
    runtime,
    lookupContextWindow: () => 100_000,
    env: { CODEBUDDY_API_KEY: 'replay-api-key' },
  })
  const prepared = await orchestrator.prepareTurn(session.id, { content: '重放', cardIds: [] })
  const rawEvents: AgentSseEvent[] = []
  await orchestrator.runTurn(prepared, (event) => {
    rawEvents.push(event)
  })
  const detail = await sessions.getSessionDetail(session.id)
  const assistant = detail?.messages.find((message) => message.role === 'assistant')
  const text =
    assistant?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
  await orchestrator.shutdown()
  return {
    normalized: normalizeEvents(rawEvents),
    rawEvents,
    messageStatus: assistant?.status,
    messageText: text,
  }
}

describe('agent SDK event replay baseline', () => {
  it('normal turn emits a stable part/delta/turn_done sequence with a single terminal event', async () => {
    const result = await replay([
      {
        type: 'system',
        subtype: 'init',
        uuid: 'sys-1',
        session_id: 'sdk-replay-1',
        tools: [],
        model: 'claude-sonnet-4',
        permission_mode: 'default',
      },
      {
        type: 'stream_event',
        uuid: 'ev-1',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '你好，' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'ev-2',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '世界' },
        },
      },
      {
        type: 'assistant',
        uuid: 'asst-1',
        session_id: 'sdk-replay-1',
        parent_tool_use_id: null,
        message: {
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: '你好，世界' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 4 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'res-1',
        session_id: 'sdk-replay-1',
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: false,
        num_turns: 1,
        result: '你好，世界',
        total_cost_usd: 0,
        usage: { input_tokens: 3, output_tokens: 4 },
        permission_denials: [],
      },
    ])

    expect(result.messageStatus).toBe('done')
    expect(result.messageText).toBe('你好，世界')
    const terminalEvents = result.rawEvents.filter(
      (event) =>
        event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted',
    )
    expect(terminalEvents).toHaveLength(1)
    expect(terminalEvents[0]?.type).toBe('turn_done')
    expect(result.rawEvents.at(-1)?.type).toBe('turn_done')
    expect(result.normalized).toEqual([
      { type: 'usage_update' },
      { type: 'part', partType: 'text', text: '' },
      { type: 'part_delta', delta: '你好，' },
      { type: 'part_delta', delta: '世界' },
      { type: 'usage_update' },
      { type: 'turn_done' },
    ])
  })

  it('error result emits exactly one turn_error and appends nothing after the terminal event', async () => {
    const result = await replay([
      {
        type: 'result',
        subtype: 'error_during_execution',
        uuid: 'res-err',
        session_id: 'sdk-replay-err',
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: true,
        num_turns: 1,
        result: 'upstream failed',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 0 },
        permission_denials: [],
      },
    ])

    const terminalEvents = result.rawEvents.filter(
      (event) =>
        event.type === 'turn_done' || event.type === 'turn_error' || event.type === 'turn_aborted',
    )
    expect(terminalEvents).toHaveLength(1)
    expect(terminalEvents[0]?.type).toBe('turn_error')
    expect(result.rawEvents.at(-1)?.type).toBe('turn_error')
    expect(result.messageStatus).toBe('aborted')
  })
})
