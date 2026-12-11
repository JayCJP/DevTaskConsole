import { describe, expect, it } from 'vitest'
import type { AgentModelCapability, AgentSessionUsage } from '@devtask/shared'
import {
  buildUsageCategorySegments,
  computeContextLevel,
  formatCompactTokenCount,
  formatCreditsValue,
  resolveEffectiveContextWindow,
  sumBilledTokens,
} from './agent-usage'

describe('agent-usage utils', () => {
  it('formats token counts compactly across scales', () => {
    expect(formatCompactTokenCount(0)).toBe('0')
    expect(formatCompactTokenCount(850)).toBe('850')
    expect(formatCompactTokenCount(12_400)).toBe('12.4k')
    expect(formatCompactTokenCount(64_000)).toBe('64k')
    expect(formatCompactTokenCount(200_000)).toBe('200k')
    expect(formatCompactTokenCount(1_250_000)).toBe('1.25M')
  })

  it('formats credits without floating point artifacts', () => {
    expect(formatCreditsValue(0)).toBe('0')
    expect(formatCreditsValue(1.25)).toBe('1.25')
    expect(formatCreditsValue(2.5)).toBe('2.5')
    expect(formatCreditsValue(3)).toBe('3')
    expect(formatCreditsValue(0.0025)).toBe('0.0025')
  })

  it('resolves context window from active model capability when model switched', () => {
    const capabilities: AgentModelCapability[] = [
      { id: 'hy4flash-free', maxInputTokens: 128_000, credits: 'x0.00' },
      { id: 'glm-5.3', maxInputTokens: 200_000, credits: 'x1.00' },
    ]
    const usage: AgentSessionUsage = {
      contextUsed: 10_000,
      contextWindow: 128_000,
      creditStatus: 'known',
      credits: 0,
      billedTokens: {
        inputTokens: 10_000,
        outputTokens: 500,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      modelCalls: 1,
      lastModelId: 'hy4flash-free',
      updatedAt: '2026-12-11T08:00:00.000Z',
    }

    expect(resolveEffectiveContextWindow(usage, 'hy4flash-free', capabilities)).toBe(128_000)
    expect(resolveEffectiveContextWindow(usage, 'glm-5.3', capabilities)).toBe(200_000)
    expect(resolveEffectiveContextWindow(undefined, 'glm-5.3', capabilities)).toBe(200_000)
    expect(resolveEffectiveContextWindow(undefined, 'auto', capabilities)).toBeUndefined()
  })

  it('computes warning and danger thresholds and category breakdown', () => {
    expect(computeContextLevel(0.5)).toBe('normal')
    expect(computeContextLevel(0.75)).toBe('warn')
    expect(computeContextLevel(0.9)).toBe('danger')

    const usage: AgentSessionUsage = {
      contextUsed: 10_000,
      contextWindow: 100_000,
      usageByCategory: {
        systemPrompt: 2000,
        conversation: 5000,
        tools: 2000,
        mcp: 1000,
        skills: 0,
      },
      creditStatus: 'known',
      credits: 1.5,
      billedTokens: {
        inputTokens: 10_000,
        outputTokens: 1_000,
        cacheReadInputTokens: 2_000,
        cacheCreationInputTokens: 500,
      },
      modelCalls: 2,
      updatedAt: '2026-12-11T08:00:00.000Z',
    }

    expect(sumBilledTokens(usage)).toBe(13_500)
    const segments = buildUsageCategorySegments(usage)
    expect(segments.map((s) => s.key)).toEqual(['conversation', 'systemPrompt', 'tools', 'mcp'])
    expect(segments[0]?.percent).toBe(50)
  })
})
