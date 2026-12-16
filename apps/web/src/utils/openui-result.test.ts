import { describe, expect, it } from 'vitest'
import { looksLikeOpenUiLangProgram } from './openui-result'

/**
 * 切片：助手正文兜底分流判定。
 * 通过公开函数 looksLikeOpenUiLangProgram 判定一段正文是否为「完整 OpenUI Lang 程序」，
 * 避免模型把语法原文经 text_delta 泄漏到 Markdown 气泡。只测公开接口，不触碰 parser 内部实现。
 */
describe('looksLikeOpenUiLangProgram', () => {
  it('完整 root = Text(...) 程序返回 true', () => {
    expect(looksLikeOpenUiLangProgram('root = Text("你好")')).toBe(true)
  })

  it('普通 Markdown 正文返回 false', () => {
    expect(looksLikeOpenUiLangProgram('# 标题\n这是正文段落')).toBe(false)
  })

  it('半截流式文本（缺少右括号）返回 false', () => {
    expect(looksLikeOpenUiLangProgram('root = Text("未闭合')).toBe(false)
  })

  it('含中文、引号与换行的完整程序返回 true', () => {
    const program = [
      'root = Text("你好! 我是 DevTask Console 内置的「小熊 Agent」。',
      '我可以协助你管理 TAPD 需求与缺陷。请问需要帮你做些什么？")',
    ].join('\n')
    expect(looksLikeOpenUiLangProgram(program)).toBe(true)
  })

  it('空字符串与非字符串内容返回 false', () => {
    expect(looksLikeOpenUiLangProgram('')).toBe(false)
    expect(looksLikeOpenUiLangProgram('   ')).toBe(false)
  })
})
