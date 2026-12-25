import { beforeEach, describe, expect, it } from 'vitest'
import { escapeHtml, highlightCode, languageOf, MAX_HIGHLIGHT_LENGTH } from './shiki-highlight'

beforeEach(() => {
  document.documentElement.dataset.theme = 'dark'
})

describe('shiki-highlight', () => {
  it('按扩展名与常见文件名推断 Shiki 语言 ID', () => {
    expect(languageOf('App.vue')).toBe('vue')
    expect(languageOf('docs/README.md')).toBe('markdown')
    expect(languageOf('src/main.ts')).toBe('typescript')
    expect(languageOf('src/index.jsx')).toBe('jsx')
    expect(languageOf('theme.css')).toBe('css')
    expect(languageOf('Dockerfile')).toBe('docker')
    expect(languageOf('Makefile')).toBe('make')
    expect(languageOf('.gitignore')).toBe('shellscript')
    expect(languageOf('archive.unknownext')).toBeUndefined()
  })

  it('转义 HTML 特殊字符，防止预览脚本被执行', () => {
    expect(escapeHtml('<script>alert("x")</script> & \'y\'')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;',
    )
  })

  it('Vue SFC 与 Markdown、TypeScript 均按 Shiki 语法高亮且仅输出 span', async () => {
    const vue = await highlightCode(
      '<template><div class="a">{{ msg }}</div></template>\n<script setup lang="ts">const msg: string = "hi"</script>',
      'App.vue',
    )
    expect(vue.engine).toBe('shiki')
    expect(vue.lang).toBe('vue')
    expect(vue.html).toContain('style="color:')
    expect(vue.html).not.toContain('<pre')
    expect(vue.html).not.toContain('<script>')

    const md = await highlightCode('# 标题\n\n```ts\nconst a = 1\n```', 'README.md')
    expect(md.engine).toBe('shiki')
    expect(md.lang).toBe('markdown')
    expect(md.html).toContain('style="color:')

    const ts = await highlightCode('export const answer: number = 42', 'main.ts')
    expect(ts.engine).toBe('shiki')
    expect(ts.lang).toBe('typescript')
    expect(ts.html).toContain('style="color:')
  })

  it('按语言 grammar 区分注释：CSS #id 非注释，Python # comment 为注释', async () => {
    const css = await highlightCode('#id { color: red; }', 'theme.css')
    expect(css.engine).toBe('shiki')
    // github-dark 中 CSS 选择器为紫色，Python 注释为灰色
    expect(css.html).toContain('color:#B392F0">#id')

    const py = await highlightCode('# comment\nprint(1)', 'script.py')
    expect(py.engine).toBe('shiki')
    expect(py.html).toContain('color:#6A737D"># comment')
  })

  it('未知扩展名与超大内容降级为纯文本转义', async () => {
    const unknown = await highlightCode('<script>alert(1)</script>', 'notes.unknownext')
    expect(unknown.engine).toBe('plain')
    expect(unknown.lang).toBe('text')
    expect(unknown.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')

    const huge = await highlightCode('a'.repeat(MAX_HIGHLIGHT_LENGTH + 1), 'App.vue')
    expect(huge.engine).toBe('plain')
    expect(huge.html).toBe('a'.repeat(MAX_HIGHLIGHT_LENGTH + 1))
  })

  it('主题跟随控制台明暗模式切换', async () => {
    document.documentElement.dataset.theme = 'dark'
    const dark = await highlightCode('const a = 1', 'main.ts', 'github-dark')
    document.documentElement.dataset.theme = 'light'
    const light = await highlightCode('const a = 1', 'main.ts', 'github-light')
    expect(dark.engine).toBe('shiki')
    expect(light.engine).toBe('shiki')
    expect(dark.html).not.toBe(light.html)
  })
})
