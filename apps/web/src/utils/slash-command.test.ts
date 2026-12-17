import { describe, expect, it } from 'vitest'
import {
  applySlashCommandCompletion,
  filterAvailableCommands,
  resolveSlashCommandContext,
  splitCommandHighlight,
} from './slash-command'
import type { AcpAvailableCommand } from './acp-events'

const COMMANDS: AcpAvailableCommand[] = [
  { name: 'clear', description: 'Clear the terminal' },
  { name: 'compact', description: 'Clear conversation history but keep a summary in context.' },
  { name: 'code-review', description: 'Review the changes', inputHint: '[--fix] [target]' },
  { name: 'model:lite', description: 'Set or list the lite model', inputHint: '[list | model-id]' },
  { name: 'graphify', description: 'Use for any question about a codebase' },
  { name: 'create-workspace', description: '为新需求一键创建多仓库开发工作区' },
]

describe('resolveSlashCommandContext', () => {
  it('光标在行首 `/` 后命中，query 为空', () => {
    expect(resolveSlashCommandContext('/', 1)).toEqual({
      before: '',
      query: '',
      start: 0,
      end: 1,
    })
  })

  it('识别行内空白后的 `/` 并在继续输入时给出 query', () => {
    expect(resolveSlashCommandContext('hello /co', 9)).toEqual({
      before: 'hello ',
      query: 'co',
      start: 6,
      end: 9,
    })
  })

  it('非行首空白后的 `/` 不触发（避免路径/URL 误报）', () => {
    expect(resolveSlashCommandContext('http://a', 8)).toBeNull()
    expect(resolveSlashCommandContext('a/b', 3)).toBeNull()
  })

  it('命令 token 内出现空白后不再命中（进入参数输入）', () => {
    expect(resolveSlashCommandContext('/code-review --fix', 17)).toBeNull()
  })

  it('支持连字符、冒号与中文命令名', () => {
    expect(resolveSlashCommandContext('/model:lite', 11)?.query).toBe('model:lite')
    expect(resolveSlashCommandContext('/创建', 3)?.query).toBe('创建')
  })

  it('光标在中间时只解析光标所在的 token', () => {
    expect(resolveSlashCommandContext('/cl tail', 3)).toEqual({
      before: '',
      query: 'cl',
      start: 0,
      end: 3,
    })
  })
})

describe('filterAvailableCommands', () => {
  it('空前缀返回全部（未超上限）并保持服务端顺序', () => {
    const result = filterAvailableCommands(COMMANDS, '')
    expect(result.map((m) => m.command.name)).toEqual(COMMANDS.map((c) => c.name))
    expect(result.every((m) => m.rank === 0)).toBe(true)
  })

  it('前缀匹配排在包含匹配之前', () => {
    const result = filterAvailableCommands(COMMANDS, 'co')
    expect(result.map((m) => m.command.name)).toEqual(['compact', 'code-review', 'graphify'])
    expect(result[0]!.rank).toBe(0)
    expect(result[1]!.rank).toBe(0)
    expect(result[2]!.rank).toBe(2)
  })

  it('名称包含命中 rank=1', () => {
    const result = filterAvailableCommands(COMMANDS, 'lite')
    expect(result).toHaveLength(1)
    expect(result[0]!.command.name).toBe('model:lite')
    expect(result[0]!.rank).toBe(1)
  })

  it('描述命中 rank=2，且大小写不敏感', () => {
    const result = filterAvailableCommands(COMMANDS, 'REVIEW')
    expect(result.map((m) => m.command.name)).toEqual(['code-review'])
    expect(result[0]!.rank).toBe(1)
    const desc = filterAvailableCommands(COMMANDS, '多仓库')
    expect(desc.map((m) => m.command.name)).toEqual(['create-workspace'])
    expect(desc[0]!.rank).toBe(2)
  })

  it('无匹配返回空数组', () => {
    expect(filterAvailableCommands(COMMANDS, 'zzz')).toEqual([])
  })
})

describe('applySlashCommandCompletion', () => {
  it('选中命令后补成 /name 并带尾随空格', () => {
    const context = resolveSlashCommandContext('/co', 3)!
    const result = applySlashCommandCompletion('/co', context, COMMANDS[2]!)
    expect(result).toEqual({ text: '/code-review ', cursor: 13 })
  })

  it('保留原有前缀文本与命令后文本', () => {
    const text = '开头 /co 后续'
    const context = resolveSlashCommandContext(text, 6)!
    const result = applySlashCommandCompletion(text, context, COMMANDS[0]!)
    expect(result.text).toBe('开头 /clear 后续')
    // 原文命令后已有空格，不重复追加；光标落在 '/clear' 之后（3 + 6）
    expect(result.cursor).toBe(9)
  })

  it('命令后原本已有空白时不重复添加空格', () => {
    const text = '/co tail'
    const context = resolveSlashCommandContext(text, 3)!
    const result = applySlashCommandCompletion(text, context, COMMANDS[2]!)
    expect(result.text).toBe('/code-review tail')
  })
})

describe('splitCommandHighlight', () => {
  it('前缀匹配时拆分高亮段', () => {
    expect(splitCommandHighlight('code-review', 'co')).toEqual({
      prefix: 'co',
      rest: 'de-review',
      matched: true,
    })
  })

  it('非前缀匹配时不拆分', () => {
    expect(splitCommandHighlight('code-review', 'review')).toEqual({
      prefix: '',
      rest: 'code-review',
      matched: false,
    })
  })
})
