import { describe, expect, it } from 'vitest'
import {
  applySessionUpdate,
  createEmptyConversationState,
  type AcpConversationState,
} from './acp-events'

function buildState(): AcpConversationState {
  return createEmptyConversationState()
}

describe('available_commands_update 解析', () => {
  it('全量覆盖 availableCommands，并保留 input.hint 与含特殊字符的命令名', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'clear', description: 'Clear the terminal' },
        { name: 'code-review', description: 'Review changes', input: { hint: '[--fix] [target]' } },
        { name: 'model:lite', description: 'Lite model', input: { hint: '[list]' } },
        { name: 'skills安全审计', description: '中文技能' },
      ],
    })
    expect(state.availableCommands).toEqual([
      { name: 'clear', description: 'Clear the terminal' },
      { name: 'code-review', description: 'Review changes', inputHint: '[--fix] [target]' },
      { name: 'model:lite', description: 'Lite model', inputHint: '[list]' },
      { name: 'skills安全审计', description: '中文技能' },
    ])
  })

  it('非法条目被丢弃（无 name / 非对象），description 缺失补空串', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [null, { description: '无名字' }, { name: '  ' }, { name: 'ok' }],
    })
    expect(state.availableCommands).toEqual([{ name: 'ok', description: '' }])
  })

  it('两次更新为全量替换而非追加', () => {
    const state = buildState()
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'a' }, { name: 'b' }],
    })
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'c' }],
    })
    expect(state.availableCommands.map((c) => c.name)).toEqual(['c'])
  })

  it('availableCommands 非数组时清空为 []', () => {
    const state = buildState()
    state.availableCommands = [{ name: 'old', description: '' }]
    applySessionUpdate(state, {
      sessionUpdate: 'available_commands_update',
      availableCommands: 'oops',
    })
    expect(state.availableCommands).toEqual([])
  })
})
