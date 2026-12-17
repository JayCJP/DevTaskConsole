import { describe, expect, it } from 'vitest'
import { applyFileMentionCompletion, resolveFileMentionContext } from './file-mention'

describe('resolveFileMentionContext', () => {
  it('光标在行首 `@` 后命中，query 为空', () => {
    expect(resolveFileMentionContext('@', 1)).toEqual({
      before: '',
      query: '',
      start: 0,
      end: 1,
    })
  })

  it('识别行内空白后的 `@` 并在继续输入时给出 query', () => {
    // 字符串长度为 11，cursor 14 会被钳制到末尾；query 为 `src/au`
    expect(resolveFileMentionContext('看这个 @src/au', 14)).toEqual({
      before: '看这个 ',
      query: 'src/au',
      start: 4,
      end: 11,
    })
  })

  it('非空白后的 `@` 不触发（避免邮箱/路径误报）', () => {
    expect(resolveFileMentionContext('user@example.com', 16)).toBeNull()
    expect(resolveFileMentionContext('a@b', 3)).toBeNull()
    expect(resolveFileMentionContext('##@foo', 6)).toBeNull()
  })

  it('token 内含空白时以最近的空白为界，不在文件引用内', () => {
    expect(resolveFileMentionContext('@src/foo bar', 12)).toBeNull()
    expect(resolveFileMentionContext('hello @src/foo bar', 18)).toBeNull()
  })

  it('光标不在末尾时只解析光标前的 token', () => {
    expect(resolveFileMentionContext('@src/foo 后续文字', 8)).toEqual({
      before: '',
      query: 'src/foo',
      start: 0,
      end: 8,
    })
  })

  it('越界光标被钳制到文本末尾', () => {
    expect(resolveFileMentionContext('@abc', 999)).toEqual({
      before: '',
      query: 'abc',
      start: 0,
      end: 4,
    })
  })

  it('中文文件名（无空白）可命中', () => {
    expect(resolveFileMentionContext('@需求', 3)).toEqual({
      before: '',
      query: '需求',
      start: 0,
      end: 3,
    })
  })
})

describe('applyFileMentionCompletion', () => {
  const context = (text: string, cursor: number) => resolveFileMentionContext(text, cursor)!

  it('插入纯路径并尾随空格，光标落在空格后', () => {
    expect(applyFileMentionCompletion('@src/au', context('@src/au', 7), 'src/auth.ts')).toEqual({
      text: '@src/auth.ts ',
      cursor: 13,
    })
  })

  it('保留 `@` 之前的上下文文本', () => {
    expect(applyFileMentionCompletion('看下 @fo', context('看下 @fo', 8), 'src/foo.ts')).toEqual({
      text: '看下 @src/foo.ts ',
      cursor: 15,
    })
  })

  it('路径后已有空白时不重复添加空格', () => {
    expect(applyFileMentionCompletion('@fo 继续', context('@fo 继续', 3), 'src/foo.ts')).toEqual({
      text: '@src/foo.ts 继续',
      cursor: 11,
    })
  })

  it('路径中的空白被剔除，避免打断 token', () => {
    expect(applyFileMentionCompletion('@fo', context('@fo', 3), 'src/my file.ts')).toEqual({
      text: '@src/myfile.ts ',
      cursor: 15,
    })
  })

  it('保留光标之后的文本', () => {
    expect(
      applyFileMentionCompletion('@fo 和 @bar', context('@fo 和 @bar', 3), 'src/foo.ts'),
    ).toEqual({
      text: '@src/foo.ts 和 @bar',
      cursor: 11,
    })
  })
})
