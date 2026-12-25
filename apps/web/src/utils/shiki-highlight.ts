/**
 * 实例文件预览的 Shiki 语法高亮工具。
 * 使用细粒度浏览器包（shiki/core + shiki/engine/javascript + 按需语言/主题），
 * 无需 WASM，也不新增依赖；高亮器为单例，语言与主题按需懒加载。
 */
import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages, type BundledLanguage } from 'shiki/langs'
import { bundledThemes } from 'shiki/themes'

/** 跟随控制台明暗主题使用的 Shiki 主题 */
export type ShikiThemeName = 'github-dark' | 'github-light'

/** 高亮结果：html 已完整转义，可直接用于 v-html */
export interface HighlightResult {
  /** 可安全注入的高亮 HTML（仅 <span> 与转义文本） */
  html: string
  /** 命中的 Shiki 语言 ID，未识别时为 text */
  lang: string
  /** 实际渲染方式：shiki 或纯文本降级 */
  engine: 'shiki' | 'plain'
}

/** 超过该字符数时降级为纯文本转义，避免大文件高亮阻塞主线程 */
export const MAX_HIGHLIGHT_LENGTH = 200 * 1024

/** 文件名扩展名到 Shiki 语言 ID 的映射（未命中则纯文本展示） */
const LANGUAGE_BY_EXTENSION: Record<string, BundledLanguage> = {
  vue: 'vue',
  md: 'markdown',
  markdown: 'markdown',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'jsx',
  tsx: 'tsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  xml: 'xml',
  svg: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  env: 'dotenv',
  gitignore: 'shellscript',
  gitattributes: 'shellscript',
  editorconfig: 'ini',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  ps1: 'powershell',
  bat: 'bat',
  cmd: 'bat',
  dockerfile: 'docker',
  makefile: 'make',
  cmake: 'cmake',
  gradle: 'groovy',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  swift: 'swift',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'proto',
  r: 'r',
  pl: 'perl',
  jl: 'julia',
}

/** 全局单例高亮器 Promise，避免重复创建与重复加载语法 */
let highlighterPromise: Promise<HighlighterCore> | null = null

/** 进行中的语言/主题加载任务，避免并发请求重复 load */
const pendingLoads = new Map<string, Promise<unknown>>()

/**
 * 转义 HTML 特殊字符，防止文件内容作为 HTML 执行。
 * @param text 原始文本
 * @returns 转义后的纯文本
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 按文件名推断 Shiki 语言 ID。
 * @param fileName 文件名或相对路径
 * @returns Shiki 语言 ID；无对应语法时返回 undefined
 */
export function languageOf(fileName: string): BundledLanguage | undefined {
  const name = fileName.toLowerCase()
  const base = name.slice(name.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot < 0) {
    // 无扩展名的常见配置文件按文件名精确匹配
    if (base === 'dockerfile') return 'docker'
    if (base === 'makefile' || base === 'gnumakefile') return 'make'
    if (base === '.gitignore' || base === '.gitattributes') return 'shellscript'
    if (base === '.editorconfig') return 'ini'
    return undefined
  }
  return LANGUAGE_BY_EXTENSION[base.slice(dot + 1)]
}

/**
 * 读取当前文档主题，返回与之匹配的 Shiki 主题。
 * @returns 暗色或亮色主题名
 */
export function currentShikiTheme(): ShikiThemeName {
  if (typeof document === 'undefined') return 'github-dark'
  return document.documentElement.dataset.theme === 'light' ? 'github-light' : 'github-dark'
}

/**
 * 加载并缓存指定语言与主题（加载失败时清理缓存便于后续重试）。
 * @param lang Shiki 语言 ID
 * @param theme Shiki 主题名
 * @returns 可用的高亮器实例
 */
async function ensureHighlighter(
  lang: BundledLanguage,
  theme: ShikiThemeName,
): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [themeModule, langModule] = await Promise.all([
        bundledThemes[theme](),
        bundledLanguages[lang](),
      ])
      return createHighlighterCore({
        themes: [themeModule],
        langs: [langModule],
        engine: createJavaScriptRegexEngine(),
      })
    })().catch((cause) => {
      highlighterPromise = null
      throw cause
    })
  }
  const highlighter = await highlighterPromise

  const themeKey = `theme:${theme}`
  if (!pendingLoads.has(themeKey)) {
    pendingLoads.set(
      themeKey,
      bundledThemes[theme]()
        .then((loaded) => highlighter.loadTheme(loaded))
        .catch(() => undefined)
        .finally(() => pendingLoads.delete(themeKey)),
    )
  }
  await pendingLoads.get(themeKey)

  const langKey = `lang:${lang}`
  if (!pendingLoads.has(langKey)) {
    pendingLoads.set(
      langKey,
      bundledLanguages[lang]()
        .then((loaded) => highlighter.loadLanguage(loaded))
        .catch(() => undefined)
        .finally(() => pendingLoads.delete(langKey)),
    )
  }
  await pendingLoads.get(langKey)
  return highlighter
}

/**
 * 从 Shiki 输出的 <pre><code> 中提取内部 HTML，复用抽屉自身的代码容器样式。
 * @param html Shiki codeToHtml 的完整输出
 * @returns 仅包含 <span class="line"> 的高亮片段
 */
function extractCodeInner(html: string): string {
  const open = '><code>'
  const start = html.indexOf(open)
  const end = html.lastIndexOf('</code></pre>')
  if (start < 0 || end < start) return ''
  return html.slice(start + open.length, end)
}

/**
 * 对文件内容进行 Shiki 高亮；未知类型、超大内容或上游语法异常时降级为纯文本转义。
 * @param source 文件正文
 * @param fileName 文件名或相对路径，用于推断语言
 * @param theme 可选主题，默认跟随控制台主题
 * @returns 高亮结果，html 可安全用于 v-html
 */
export async function highlightCode(
  source: string,
  fileName: string,
  theme: ShikiThemeName = currentShikiTheme(),
): Promise<HighlightResult> {
  const lang = languageOf(fileName)
  if (!lang || source.length > MAX_HIGHLIGHT_LENGTH) {
    return { html: escapeHtml(source), lang: 'text', engine: 'plain' }
  }
  try {
    const highlighter = await ensureHighlighter(lang, theme)
    const html = extractCodeInner(highlighter.codeToHtml(source, { lang, theme }))
    if (!html) return { html: escapeHtml(source), lang: 'text', engine: 'plain' }
    return { html, lang, engine: 'shiki' }
  } catch {
    return { html: escapeHtml(source), lang: 'text', engine: 'plain' }
  }
}
