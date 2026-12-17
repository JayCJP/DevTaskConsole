/**
 * `@` 文件引用（file mention）输入解析与补全纯函数。
 *
 * 与斜杠命令（slash-command.ts）同构：负责识别光标前的 `@文件路径` token、
 * 提取查询关键词、并把选中的文件以「纯路径」形式补全回输入框。
 * 不依赖 vue 与具体业务，便于单测与跨页面复用。
 */

/** 文件搜索命中项（服务端 fs-search 代理归一化后的结果） */
export interface FileSearchHit {
  /** 展示路径（相对 cwd，供插入输入框） */
  displayPath: string
  /** 绝对路径（供定位/校验） */
  path?: string
  /** 类型：文件或目录 */
  type: 'file' | 'directory'
}

/** 输入框中当前 `@` 文件引用 token 的定位结果 */
export interface FileMentionContext {
  /** `@` 之前的文本（补全替换时保留） */
  before: string
  /** `@` 之后到光标的查询文本（空串表示刚输入 `@`） */
  query: string
  /** `@` 的起始下标（含） */
  start: number
  /** 光标下标（`@` 之后 token 的结束位置） */
  end: number
}

/**
 * 根据输入文本与光标位置，解析光标前是否处于一个 `@` 文件引用 token 中。
 *
 * 规则：从光标向左回溯，若遇到空白或换行则说明不在文件 token 内；遇到最近的 `@`
 * 则检查其前一个字符是否为行首或空白（避免 `user@example.com`、`a@b`、`##@` 误触发）。
 * 只对光标所在的单个 token 生效，路径不允许包含空白（中文文件名允许，空格不支持）。
 *
 * @param text 输入框完整文本
 * @param cursor 光标位置（字符下标，0..text.length）
 * @returns 命中时返回上下文，否则返回 null
 */
export function resolveFileMentionContext(text: string, cursor: number): FileMentionContext | null {
  const end = Math.max(0, Math.min(cursor, text.length))
  let start = end
  while (start > 0) {
    const ch = text[start - 1]!
    if (ch === '@' || /\s/.test(ch)) break
    start -= 1
  }
  if (start <= 0 || text[start - 1] !== '@') return null
  const atIndex = start - 1
  const prev = atIndex > 0 ? text[atIndex - 1]! : ''
  if (prev && !/\s/.test(prev)) return null
  return {
    before: text.slice(0, atIndex),
    query: text.slice(start, end),
    start: atIndex,
    end,
  }
}

/**
 * 计算将当前 `@token` 补全为 `@文件路径 ` 后的新文本与目标光标位置。
 *
 * 选中后尾随一个空格，方便用户直接继续输入；若路径后原本已有空白则不重复添加。
 * 插入的是相对 cwd 的展示路径（displayPath），与 fs/search / fs/locate 返回一致。
 *
 * @param text 输入框完整文本
 * @param context 当前 `@token` 上下文（来自 resolveFileMentionContext）
 * @param displayPath 选中的文件展示路径（相对工作目录）
 * @returns 新文本与插入后的光标位置
 */
export function applyFileMentionCompletion(
  text: string,
  context: FileMentionContext,
  displayPath: string,
): { text: string; cursor: number } {
  const after = text.slice(context.end)
  const needsSpace = after.length === 0 || !/^\s/.test(after)
  const normalized = displayPath.replace(/\s+/g, '')
  const inserted = `@${normalized}${needsSpace ? ' ' : ''}`
  const nextText = `${context.before}${inserted}${after}`
  return { text: nextText, cursor: context.before.length + inserted.length }
}
