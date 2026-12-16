import { describe, expect, it } from 'vitest'
import { isToolResultDump, parseToolResultDump } from './tool-result-dump'

/** 切片：工具结果原文回显的识别与拆分口径 */
describe('tool-result-dump', () => {
  const dump =
    'list_story_context_cards：[{"type":"text","text":"{\\"cards\\":[]}"}]\n' +
    'list_crons：[{"type":"text","text":"{\\"total\\":0}"}]'

  it('识别工具名 + JSON 的回显正文', () => {
    expect(isToolResultDump(dump)).toBe(true)
  })

  it('普通叙述文本不识别为回显', () => {
    expect(isToolResultDump('这是普通段落\n另一段文字')).toBe(false)
  })

  it('空文本不识别为回显', () => {
    expect(isToolResultDump('')).toBe(false)
  })

  it('按行拆分为工具名与 JSON 条目', () => {
    const entries = parseToolResultDump(dump)
    expect(entries).toHaveLength(2)
    expect(entries[0].toolName).toBe('list_story_context_cards')
    expect(entries[1].toolName).toBe('list_crons')
    expect(entries[1].raw).toContain('total')
  })
})
