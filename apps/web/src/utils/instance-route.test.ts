import { describe, expect, it } from 'vitest'
import { nextSelectionQuery } from './instance-route'

describe('实例页选中态同步到路由查询参数（刷新后回到原会话）', () => {
  it('选中会话后写入 storyId 与 sessionId，并保留其他无关参数', () => {
    expect(nextSelectionQuery({ tab: 'all' }, 'story-1', 'session-1')).toEqual({
      tab: 'all',
      storyId: 'story-1',
      sessionId: 'session-1',
    })
  })

  it('仅选中 Story 时移除 sessionId', () => {
    expect(nextSelectionQuery({ storyId: 'story-0', sessionId: 'session-0' }, 'story-1')).toEqual(
      { storyId: 'story-1' },
    )
  })

  it('参数已一致时不产生变更（不触发重复打开）', () => {
    expect(nextSelectionQuery({ storyId: 'story-1', sessionId: 'session-1' }, 'story-1', 'session-1')).toBeNull()
    expect(nextSelectionQuery({ storyId: 'story-1' }, 'story-1')).toBeNull()
  })
})
