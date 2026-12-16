import { describe, expect, it } from 'vitest'
import { createParser } from '@openuidev/lang-core'
import { openuiLibrary } from './library'

/**
 * 验证前端 Renderer 使用的白名单库能解析展示类工具产出的 OpenUI Lang。
 * 这是「content_block(openui-lang) → Renderer」链路的输入契约测试。
 */
describe('OpenUI 白名单库解析展示类内容块', () => {
  it('解析 root = Text(...) 形式的 OpenUI Lang 片段', () => {
    const parser = createParser(openuiLibrary.toJSONSchema())
    const program = parser.parse('root = Text("list_workspaces：2 个工作区")')

    expect(program).toBeDefined()
    expect(JSON.stringify(program)).toContain('list_workspaces')
  })
})
