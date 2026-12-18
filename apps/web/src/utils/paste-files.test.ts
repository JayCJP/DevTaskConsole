import { describe, expect, it, vi } from 'vitest'
import { extractPastedFiles } from './paste-files'

/**
 * 构造剪贴板 DataTransfer 桩。
 * @param items 剪贴板 items（含 kind/getAsFile）
 * @param files files 类数组
 * @returns 数据桩
 */
function clipboard(
  items: Array<{ kind: string; getAsFile: () => File | null }>,
  files: File[] = [],
): DataTransfer {
  return { items, files } as unknown as DataTransfer
}

/** 构造测试用 File */
function file(name: string, type = 'application/octet-stream'): File {
  return new File(['x'], name, { type })
}

describe('extractPastedFiles', () => {
  it('空剪贴板返回空数组', () => {
    expect(extractPastedFiles(null)).toEqual([])
    expect(extractPastedFiles(undefined)).toEqual([])
    expect(extractPastedFiles(clipboard([]))).toEqual([])
  })

  it('从 items 提取 kind=file 的文件', () => {
    const png = file('shot.png', 'image/png')
    const data = clipboard([
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => png },
    ])
    expect(extractPastedFiles(data)).toEqual([png])
  })

  it('多文件按剪贴板顺序返回', () => {
    const a = file('a.pdf')
    const b = file('b.png', 'image/png')
    const data = clipboard([
      { kind: 'file', getAsFile: () => a },
      { kind: 'file', getAsFile: () => b },
    ])
    expect(extractPastedFiles(data)).toEqual([a, b])
  })

  it('items 为空时回退到 files', () => {
    const doc = file('doc.docx')
    expect(extractPastedFiles(clipboard([], [doc]))).toEqual([doc])
  })

  it('items 里的文件优先于 files（不重复）', () => {
    const fromItem = file('item.png', 'image/png')
    const fromFiles = file('files.txt')
    expect(
      extractPastedFiles(clipboard([{ kind: 'file', getAsFile: () => fromItem }], [fromFiles])),
    ).toEqual([fromItem])
  })

  it('getAsFile 返回 null 的 item 被忽略', () => {
    const spy = vi.fn(() => null)
    expect(extractPastedFiles(clipboard([{ kind: 'file', getAsFile: spy }]))).toEqual([])
    expect(spy).toHaveBeenCalledOnce()
  })
})
