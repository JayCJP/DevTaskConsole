import { describe, expect, it } from 'vitest'
import type { Job, JobDetail } from '@devtask/shared'
import {
  buildJobThinkingLabel,
  isJobOutputActive,
  isJobOutputTerminal,
  mapJobOutputToBubbleItems,
} from './job-output-elx'

function buildJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'Dev Job',
    cwd: '/repo',
    state: 'working',
    status: 'busy',
    ...overrides,
  }
}

describe('job-output-elx mappers', () => {
  it('maps user and assistant JobOutputMessage entries into dual-sided BubbleList items', () => {
    const items = mapJobOutputToBubbleItems([
      { role: 'user', text: '分析构建失败原因', timestamp: 1795154963000 },
      {
        role: 'assistant',
        text: '正在定位依赖冲突',
        summary: '进度同步',
        timestamp: 1795154965000,
      },
    ])

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      key: 'job-msg-0-user',
      placement: 'end',
      variant: 'filled',
      shape: 'corner',
      maxWidth: '82%',
      loading: false,
    })
    expect(items[1]).toMatchObject({
      key: 'job-msg-1-assistant',
      placement: 'start',
      variant: 'borderless',
      shape: 'corner',
      maxWidth: '90%',
      loading: false,
    })
    expect(items[1]?.message?.summary).toBe('进度同步')
  })

  it('appends a trailing Thinking loading placeholder only when job is active and messages exist', () => {
    const messages = [{ role: 'user' as const, text: '开始执行', timestamp: null }]
    const activeItems = mapJobOutputToBubbleItems(messages, { isActive: true })
    expect(activeItems).toHaveLength(2)
    expect(activeItems[1]).toMatchObject({
      key: 'job-output-pending',
      placement: 'start',
      loading: true,
      noStyle: true,
      isPendingPlaceholder: true,
      message: null,
    })

    const emptyActiveItems = mapJobOutputToBubbleItems([], { isActive: true })
    expect(emptyActiveItems).toEqual([])
  })

  it('detects active and terminal job states accurately', () => {
    expect(isJobOutputActive(buildJob({ state: 'working', status: 'busy' }))).toBe(true)
    expect(isJobOutputActive(buildJob({ state: 'queued', status: 'idle' }))).toBe(true)
    expect(isJobOutputActive(buildJob({ state: 'working', status: 'stopped' }))).toBe(false)
    expect(isJobOutputActive(buildJob({ state: 'done', status: 'idle' }))).toBe(false)

    expect(isJobOutputTerminal(buildJob({ state: 'done', status: 'idle' }))).toBe(true)
    expect(isJobOutputTerminal(buildJob({ state: 'failed', status: 'idle' }))).toBe(true)
    expect(isJobOutputTerminal(buildJob({ state: 'working', status: 'stopped' }))).toBe(true)
    expect(isJobOutputTerminal(buildJob({ state: 'working', status: 'busy' }))).toBe(false)
  })

  it('builds informative Thinking labels from job detail or state fallback', () => {
    const detail = {
      ...buildJob(),
      detail: '运行 pnpm test',
    } as JobDetail
    expect(buildJobThinkingLabel(buildJob(), detail, true)).toBe('实例执行中 · 运行 pnpm test')
    expect(buildJobThinkingLabel(buildJob({ state: 'queued', status: 'idle' }), null, false)).toBe(
      '实例排队等待中…',
    )
    expect(buildJobThinkingLabel(buildJob(), null, false)).toBe('等待实时输出…')
    expect(buildJobThinkingLabel(buildJob(), null, true)).toBe('实例正在执行中…')
  })
})
