import { describe, expect, it } from 'vitest'
import { formatDuration } from './format-time'

describe('formatDuration', () => {
  it('不足 1 秒显示「不足 1 秒」', () => {
    expect(formatDuration(0)).toBe('不足 1 秒')
    expect(formatDuration(1)).toBe('不足 1 秒')
    expect(formatDuration(999)).toBe('不足 1 秒')
    expect(formatDuration(-5)).toBe('不足 1 秒')
    expect(formatDuration(Number.NaN)).toBe('不足 1 秒')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('不足 1 秒')
  })

  it('小于 60 秒显示「N 秒」', () => {
    expect(formatDuration(1_000)).toBe('1 秒')
    expect(formatDuration(12_000)).toBe('12 秒')
    expect(formatDuration(59_400)).toBe('59 秒')
  })

  it('大于等于 60 秒显示「M 分 N 秒」', () => {
    expect(formatDuration(60_000)).toBe('1 分 0 秒')
    expect(formatDuration(65_000)).toBe('1 分 5 秒')
    expect(formatDuration(125_200)).toBe('2 分 5 秒')
    expect(formatDuration(59_600)).toBe('1 分 0 秒')
  })
})
