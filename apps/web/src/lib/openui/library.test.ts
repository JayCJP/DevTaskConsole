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

  it('解析 Stack + 多张 StoryCard 组合（需求卡列表）', () => {
    const parser = createParser(openuiLibrary.toJSONSchema())
    const program = parser.parse(
      'root = Stack("vertical", 8, [card0, card1, note])\n' +
        'card0 = StoryCard("tapd:1", "需求一", "已发布", "1138", "supply-cs", "run · Phase 0")\n' +
        'card1 = StoryCard("ws:agent-group", "agent-group", "", "", "agent-group", "fixbugs · Phase 2")\n' +
        'note = Text("共 2 张需求上下文卡")',
    )
    const serialized = JSON.stringify(program)
    expect(serialized).toContain('"typeName":"Stack"')
    expect(serialized).toContain('"typeName":"StoryCard"')
    expect(serialized).toContain('"workspaceName":"supply-cs"')
    expect((program as { meta?: { incomplete?: boolean } }).meta?.incomplete).toBe(false)
  })

  it('解析含 Markdown 换行的 Text 字符串', () => {
    const parser = createParser(openuiLibrary.toJSONSchema())
    const program = parser.parse('root = Text("# 标题\\n\\n- 项目 **加粗**")')
    const serialized = JSON.stringify(program)
    expect(serialized).toContain('"typeName":"Text"')
    expect(serialized).toContain('# 标题')
  })
})
