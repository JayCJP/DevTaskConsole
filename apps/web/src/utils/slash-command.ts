/**
 * 斜杠命令（`/`）输入解析与过滤纯函数：服务实例页与后续其他页面共用。
 *
 * 命令清单来自 ACP `available_commands_update`（含内置命令与 Skill），
 * 本模块不依赖 vue 与具体对话业务，便于单测与复用。
 */
import type { AcpAvailableCommand } from './acp-events'

/** 输入框中当前 `/` 命令 token 的定位结果 */
export interface SlashCommandContext {
  /** `/` 之前的文本（补全替换时保留） */
  before: string
  /** `/` 之后到光标的查询文本（空串表示刚输入 `/`） */
  query: string
  /** `/` 的起始下标（含） */
  start: number
  /** 光标下标（`/` 之后 token 的结束位置） */
  end: number
}

/** 匹配排序结果 */
export interface SlashCommandMatch {
  command: AcpAvailableCommand
  /** 匹配等级：0=前缀、1=名称包含、2=描述包含；越小越靠前 */
  rank: 0 | 1 | 2
}

/** 一次最多展示的候选命令数，避免 139 条 Skill 撑爆弹层 */
const MAX_VISIBLE_COMMANDS = 50

/**
 * 根据输入文本与光标位置，解析光标前是否处于一个 `/` 命令 token 中。
 *
 * 规则：从光标向左回溯，若遇到空白/换行则说明不在命令 token 内；遇到最近的 `/`
 * 则检查其前一个字符是否为行首或空白（避免 `http://`、`a/b`、`##/` 误触发）。
 * 只对光标所在的单个 token 生效，命令名不允许包含空白（含 `-`、`:`、中文等均可）。
 *
 * @param text 输入框完整文本
 * @param cursor 光标位置（字符下标，0..text.length）
 * @returns 命中时返回上下文，否则返回 null
 */
export function resolveSlashCommandContext(
  text: string,
  cursor: number,
): SlashCommandContext | null {
  const end = Math.max(0, Math.min(cursor, text.length))
  let start = end
  while (start > 0) {
    const ch = text[start - 1]!
    if (ch === '/' || /\s/.test(ch)) break
    start -= 1
  }
  if (start <= 0 || text[start - 1] !== '/') return null
  const slashIndex = start - 1
  const prev = slashIndex > 0 ? text[slashIndex - 1]! : ''
  if (prev && !/\s/.test(prev)) return null
  return {
    before: text.slice(0, slashIndex),
    query: text.slice(start, end),
    start: slashIndex,
    end,
  }
}

/**
 * 按查询文本过滤可用命令：前缀匹配优先，其次名称包含，最后描述包含；同等级保持服务端原顺序。
 *
 * @param commands 可用命令全量清单
 * @param query `/` 之后的查询文本（空串返回前 MAX_VISIBLE_COMMANDS 条，保持服务端顺序）
 * @returns 过滤并排序后的候选列表
 */
export function filterAvailableCommands(
  commands: readonly AcpAvailableCommand[],
  query: string,
): SlashCommandMatch[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return commands.slice(0, MAX_VISIBLE_COMMANDS).map((command) => ({ command, rank: 0 }))
  }
  const matched: SlashCommandMatch[] = []
  for (const command of commands) {
    const name = command.name.toLowerCase()
    if (name.startsWith(normalized)) {
      matched.push({ command, rank: 0 })
    } else if (name.includes(normalized)) {
      matched.push({ command, rank: 1 })
    } else if (command.description.toLowerCase().includes(normalized)) {
      matched.push({ command, rank: 2 })
    }
  }
  // Array.prototype.sort 在现代 JS 中稳定，同 rank 保持服务端顺序
  return matched.sort((a, b) => a.rank - b.rank).slice(0, MAX_VISIBLE_COMMANDS)
}

/**
 * 计算将当前 `/token` 补全为 `/命令名 ` 后的新文本与目标光标位置。
 *
 * 选中后尾随一个空格，方便用户直接继续输入参数；若命令名后原本已有空格则不重复添加。
 *
 * @param text 输入框完整文本
 * @param context 当前 `/token` 上下文（来自 resolveSlashCommandContext）
 * @param command 选中的命令
 * @returns 新文本与插入后的光标位置
 */
export function applySlashCommandCompletion(
  text: string,
  context: SlashCommandContext,
  command: AcpAvailableCommand,
): { text: string; cursor: number } {
  const after = text.slice(context.end)
  const needsSpace = after.length === 0 || !/^\s/.test(after)
  const inserted = `/${command.name}${needsSpace ? ' ' : ''}`
  const nextText = `${context.before}${inserted}${after}`
  return { text: nextText, cursor: context.before.length + inserted.length }
}

/** 将命令名称切成「已匹配前缀 + 剩余部分」，供弹层高亮展示 */
export function splitCommandHighlight(
  name: string,
  query: string,
): { prefix: string; rest: string; matched: boolean } {
  const q = query.trim().toLowerCase()
  if (q && name.toLowerCase().startsWith(q)) {
    return { prefix: name.slice(0, q.length), rest: name.slice(q.length), matched: true }
  }
  return { prefix: '', rest: name, matched: false }
}
