import { describe, expect, it } from 'vitest'
import { clearReplyDraft, replyDraftKeyOf, swapReplyDraft } from './job-reply-drafts'

describe('replyDraftKeyOf', () => {
  it('用 storyId 与 id 组成草稿键，缺少归属时返回 null', () => {
    expect(replyDraftKeyOf({ storyId: 'story-a', id: 'job-1' })).toBe('story-a:job-1')
    expect(replyDraftKeyOf({ id: 'job-1' })).toBeNull()
    expect(replyDraftKeyOf(null)).toBeNull()
  })
})

describe('swapReplyDraft', () => {
  it('切到另一个 Job 时保存原草稿并恢复目标草稿', () => {
    const drafts = new Map<string, string>()
    const a = { storyId: 'story-a', id: 'job-1' }
    const b = { storyId: 'story-a', id: 'job-2' }

    expect(swapReplyDraft(drafts, a, b, 'A 的草稿')).toBe('')
    expect(swapReplyDraft(drafts, b, a, 'B 的草稿')).toBe('A 的草稿')
    expect(swapReplyDraft(drafts, a, b, 'A 的草稿')).toBe('B 的草稿')
  })

  it('跨 Story 同 ID 的草稿互相隔离', () => {
    const drafts = new Map<string, string>()
    const a = { storyId: 'story-a', id: 'same-id' }
    const b = { storyId: 'story-b', id: 'same-id' }

    expect(swapReplyDraft(drafts, a, b, '只属于 A')).toBe('')
    expect(swapReplyDraft(drafts, b, a, '只属于 B')).toBe('只属于 A')
  })

  it('切回主会话时清空可见草稿，再次进入可恢复', () => {
    const drafts = new Map<string, string>()
    const job = { storyId: 'story-a', id: 'job-1' }

    expect(swapReplyDraft(drafts, job, null, '未发送草稿')).toBe('')
    expect(swapReplyDraft(drafts, null, job, '')).toBe('未发送草稿')
  })

  it('同一 Job 被刷新替换时草稿不丢失', () => {
    const drafts = new Map<string, string>()
    const before = { storyId: 'story-a', id: 'job-1' }
    const after = { storyId: 'story-a', id: 'job-1', name: '新名称' }

    expect(swapReplyDraft(drafts, before, after, '编辑中的草稿')).toBe('编辑中的草稿')
  })

  it('发送成功后清除当前 Job 的暂存草稿', () => {
    const drafts = new Map<string, string>([['story-a:job-1', '已发送']])
    clearReplyDraft(drafts, { storyId: 'story-a', id: 'job-1' })
    expect(drafts.has('story-a:job-1')).toBe(false)
  })
})
