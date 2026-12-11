import { describe, expect, it } from 'vitest'
import type { Message } from '@tencent-ai/agent-sdk'
import { TurnUsageTracker } from './usage-tracker.js'
import { createDefaultAgentSdkRuntime } from './runtime.js'

const FIXED_NOW = '2026-12-11T08:00:00.000Z'

function makeUsageUpdateMsg(
  kind: 'stage' | 'snapshot',
  overrides: {
    requestId?: string
    stageId?: string
    stageCredits?: number
    totalCredits?: number
    creditStatus?: 'known' | 'partial' | 'unknown'
    inputTokens?: number
    outputTokens?: number
    cacheRead?: number
    cacheCreation?: number
    model?: string
    contextUsed?: number
    contextWindow?: number
    usageByCategory?: Record<string, number>
  } = {},
): Message {
  const requestId = overrides.requestId ?? 'req-1'
  const stageId = overrides.stageId ?? 'model:msg-1'
  const totalUsage = {
    input_tokens: overrides.inputTokens ?? 1000,
    output_tokens: overrides.outputTokens ?? 200,
    cache_read_input_tokens: overrides.cacheRead ?? 300,
    cache_creation_input_tokens: overrides.cacheCreation ?? 50,
  }
  const creditStatus = overrides.creditStatus ?? 'known'
  const total: Record<string, unknown> = {
    usage: totalUsage,
    creditStatus,
    ...(creditStatus !== 'unknown' && overrides.totalCredits !== undefined
      ? { credits: overrides.totalCredits }
      : {}),
  }

  return {
    type: 'system',
    subtype: 'usage_update',
    uuid: `uuid-${kind}-${stageId}`,
    session_id: 'sdk-sess-1',
    _requestId: requestId,
    _meta: {
      'codebuddy.ai/requestId': requestId,
      'codebuddy.ai/turnUsage': {
        version: 1,
        scope: 'turn',
        kind,
        requestId,
        ...(kind === 'stage'
          ? {
              stage: {
                id: stageId,
                source: 'model',
                messageId: 'msg-1',
                model: overrides.model ?? 'glm-5.3',
                usage: totalUsage,
                ...(overrides.stageCredits !== undefined
                  ? { credits: overrides.stageCredits }
                  : {}),
              },
            }
          : {
              stages: [
                {
                  id: stageId,
                  source: 'model',
                  messageId: 'msg-1',
                  model: overrides.model ?? 'glm-5.3',
                  usage: totalUsage,
                  ...(overrides.stageCredits !== undefined
                    ? { credits: overrides.stageCredits }
                    : {}),
                },
              ],
            }),
        total,
      },
      ...(overrides.contextUsed !== undefined
        ? { 'codebuddy.ai/contextUsed': overrides.contextUsed }
        : {}),
      ...(overrides.contextWindow !== undefined
        ? { 'codebuddy.ai/contextWindow': overrides.contextWindow }
        : {}),
      ...(overrides.usageByCategory
        ? { 'codebuddy.ai/usageByCategory': overrides.usageByCategory }
        : {}),
    },
  } as unknown as Message
}

describe('TurnUsageTracker', () => {
  it('tracks live assistant contextUsed without sub-agent pollution and settles authoritative result snapshot', () => {
    const tracker = new TurnUsageTracker(undefined, {
      defaultModelId: 'glm-5.3',
      lookupContextWindow: (id) => (id === 'glm-5.3' ? 200_000 : undefined),
      now: () => FIXED_NOW,
    })

    // 1. 主代理首次调用完成 -> 实时上下文占 4200
    expect(
      tracker.observe({
        type: 'assistant',
        uuid: 'u-1',
        session_id: 'sdk-1',
        parent_tool_use_id: null,
        message: {
          id: 'm-1',
          type: 'message',
          role: 'assistant',
          model: 'glm-5.3',
          content: [],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: {
            input_tokens: 4200,
            output_tokens: 120,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ).toBe(true)
    expect(tracker.buildSnapshot()).toMatchObject({
      contextUsed: 4200,
      contextWindow: 200_000,
      lastModelId: 'glm-5.3',
    })

    // 2. 子代理中间调用 -> 不得覆盖主会话 contextUsed
    tracker.observe({
      type: 'assistant',
      uuid: 'u-sub',
      session_id: 'sdk-1',
      parent_tool_use_id: 'tool-agent-1',
      message: {
        id: 'm-sub',
        type: 'message',
        role: 'assistant',
        model: 'hy4flash-free',
        content: [],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 99_999,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })
    expect(tracker.buildSnapshot().contextUsed).toBe(4200)
    expect(tracker.buildSnapshot().lastModelId).toBe('glm-5.3')

    // 3. usage_update 阶段事件（重复阶段覆盖不叠加）与终态 result
    expect(
      tracker.observe(
        makeUsageUpdateMsg('stage', {
          stageId: 'model:m-1',
          totalCredits: 1.25,
          inputTokens: 4200,
          outputTokens: 120,
          cacheRead: 500,
          cacheCreation: 0,
        }),
      ),
    ).toBe(true)

    expect(
      tracker.observe(
        makeUsageUpdateMsg('snapshot', {
          stageId: 'model:m-1',
          totalCredits: 1.25,
          inputTokens: 4200,
          outputTokens: 120,
          cacheRead: 500,
          cacheCreation: 0,
          contextUsed: 4320,
          contextWindow: 200_000,
          usageByCategory: {
            systemPrompt: 1200,
            conversation: 2100,
            tools: 600,
            mcp: 320,
            skills: 100,
          },
        }),
      ),
    ).toBe(true)

    const snap = tracker.buildSnapshot()
    expect(snap).toEqual({
      contextUsed: 4320,
      contextWindow: 200_000,
      usageByCategory: {
        systemPrompt: 1200,
        conversation: 2100,
        tools: 600,
        mcp: 320,
        skills: 100,
      },
      credits: 1.25,
      creditStatus: 'known',
      lastTurnCredits: 1.25,
      billedTokens: {
        inputTokens: 4200,
        outputTokens: 120,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 0,
      },
      modelCalls: 1,
      lastModelId: 'glm-5.3',
      updatedAt: FIXED_NOW,
    })
  })

  it('preserves prior usage across SDK session reset and merges creditStatus accurately', () => {
    const prior = {
      contextUsed: 15_000,
      contextWindow: 128_000,
      credits: 2.5,
      creditStatus: 'known' as const,
      lastTurnCredits: 2.5,
      billedTokens: {
        inputTokens: 15_000,
        outputTokens: 800,
        cacheReadInputTokens: 2_000,
        cacheCreationInputTokens: 100,
      },
      modelCalls: 2,
      lastModelId: 'hy4std',
      updatedAt: FIXED_NOW,
    }

    const tracker = new TurnUsageTracker(prior, {
      defaultModelId: 'glm-5.3',
      sdkSessionReset: true,
      now: () => FIXED_NOW,
    })

    tracker.observe(
      makeUsageUpdateMsg('snapshot', {
        requestId: 'req-2',
        stageId: 'model:m-2',
        model: 'glm-5.3',
        totalCredits: 0.75,
        creditStatus: 'known',
        inputTokens: 3000,
        outputTokens: 300,
        cacheRead: 0,
        cacheCreation: 50,
        contextUsed: 3300,
        contextWindow: 200_000,
      }),
    )

    const merged = tracker.buildSnapshot()
    expect(merged.credits).toBe(3.25)
    expect(merged.lastTurnCredits).toBe(0.75)
    expect(merged.creditStatus).toBe('known')
    expect(merged.modelCalls).toBe(3)
    expect(merged.contextUsed).toBe(3300)
    expect(merged.contextWindow).toBe(200_000)
    expect(merged.billedTokens).toEqual({
      inputTokens: 18_000,
      outputTokens: 1_100,
      cacheReadInputTokens: 2_000,
      cacheCreationInputTokens: 150,
    })
  })

  it('tracks compacting status lifecycle and keeps unknown credits undefined', () => {
    const tracker = new TurnUsageTracker(undefined, { now: () => FIXED_NOW })

    expect(
      tracker.observe({
        type: 'system',
        subtype: 'status',
        status: 'compacting',
        uuid: 's-1',
        session_id: 'sdk-1',
      }),
    ).toBe(true)
    expect(tracker.buildSnapshot().compacting).toBe(true)

    expect(
      tracker.observe({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 's-2',
        session_id: 'sdk-1',
        compact_metadata: { trigger: 'auto', pre_tokens: 180_000 },
      }),
    ).toBe(true)
    expect(tracker.buildSnapshot().compacting).toBeUndefined()

    tracker.observe(
      makeUsageUpdateMsg('snapshot', {
        creditStatus: 'unknown',
        inputTokens: 1000,
        outputTokens: 100,
        cacheRead: 0,
        cacheCreation: 0,
        contextUsed: 1000,
      }),
    )
    const snap = tracker.buildSnapshot()
    expect(snap.creditStatus).toBe('unknown')
    expect(snap.credits).toBeUndefined()
  })
})

describe('createDefaultAgentSdkRuntime.listAvailableModels', () => {
  it('maps RawLanguageModel maxInputTokens, contextWindow.defaultLength, and credits and closes session', async () => {
    let closed = false
    const runtime = createDefaultAgentSdkRuntime(
      () => {
        throw new Error('not used')
      },
      () => ({
        async getAvailableModelsRaw() {
          return [
            {
              id: 'glm-5.3',
              name: 'GLM-5.3',
              maxInputTokens: 200_000,
              maxOutputTokens: 16_384,
              credits: 'x1.00',
            },
            {
              id: 'hy4flash-free',
              name: 'Hy4 Flash Free',
              contextWindow: { defaultLength: 128_000, supportedLengths: [128_000] },
              credits: 'x0.00',
            },
          ]
        },
        close() {
          closed = true
        },
      }),
    )

    const models = await runtime.listAvailableModels!({
      cwd: 'D:/worktrees',
      apiKey: 'test-key',
      internetEnv: 'internal',
    })

    expect(closed).toBe(true)
    expect(models).toEqual([
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        maxInputTokens: 200_000,
        maxOutputTokens: 16_384,
        credits: 'x1.00',
      },
      {
        id: 'hy4flash-free',
        name: 'Hy4 Flash Free',
        maxInputTokens: 128_000,
        credits: 'x0.00',
      },
    ])
  })
})
