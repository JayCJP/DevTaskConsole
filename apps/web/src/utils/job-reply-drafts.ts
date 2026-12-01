/** 回复草稿归属所需的最小 Job 结构；storyId 在上游旧版本里可能缺省 */
export interface ReplyDraftJobRef {
  id: string
  storyId?: string | null
}

/** 用 Story + Job 双键定位草稿，避免不同 Story 下同名 Job 互相串扰 */
export function replyDraftKeyOf(job: ReplyDraftJobRef | null | undefined): string | null {
  if (!job?.storyId || !job.id) return null
  return `${job.storyId}:${job.id}`
}

/**
 * 切换 Job 时：先把当前可见草稿存回上一个 Job，再取出下一个 Job 的草稿。
 * 同一个 Job 被刷新替换时，先存后取会得到原文本，不会闪空。
 */
export function swapReplyDraft(
  drafts: Map<string, string>,
  previous: ReplyDraftJobRef | null | undefined,
  next: ReplyDraftJobRef | null | undefined,
  currentText: string,
): string {
  const previousKey = replyDraftKeyOf(previous)
  if (previousKey) drafts.set(previousKey, currentText)
  const nextKey = replyDraftKeyOf(next)
  return nextKey ? (drafts.get(nextKey) ?? '') : ''
}

/** 发送成功后只清除当前 Job 的暂存草稿 */
export function clearReplyDraft(
  drafts: Map<string, string>,
  job: ReplyDraftJobRef | null | undefined,
): void {
  const key = replyDraftKeyOf(job)
  if (key) drafts.delete(key)
}
