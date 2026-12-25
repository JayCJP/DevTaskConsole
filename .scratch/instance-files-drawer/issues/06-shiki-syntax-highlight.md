# 06: 使用 Shiki 升级实例文件预览语法高亮

**What to build:** 按 [spec.md](../spec.md) Implementation Decisions 4 与 6，把**实例文件预览**的正则高亮升级为项目已有 Shiki 细粒度浏览器包，覆盖 Markdown、Vue SFC、JavaScript/TypeScript/JSX/TSX 等语言，并为 Markdown 提供「源码 / 渲染」视图切换。

**Blocked by:** 03

**Status:** resolved

- [x] 新增 `apps/web/src/utils/shiki-highlight.ts`：`shiki/core` + `shiki/engine/javascript` + `bundledLanguages`/`bundledThemes` 按需懒加载，无 WASM、无新增依赖；单例高亮器与并发加载去重，主题跟随控制台 `data-theme`。
- [x] 扩展名映射支持 60+ 语言（含 Vue、Markdown、TS/JS/JSX/TSX、JSON、CSS、Shell、Python、SQL、YAML 等）；输出仅含内联颜色样式 span 与转义文本，无 `<pre>` 包裹；未知类型、超过 200KB 或语法加载失败降级纯文本转义。
- [x] `InstanceFilesDrawer.vue` 替换正则高亮：代次校验丢弃过期异步高亮，先同步展示转义纯文本；Markdown 支持「源码 / 渲染」切换，渲染复用 `renderMarkdown()`（禁用原始 HTML）；顶部徽标显示命中的 Shiki 语言。
- [x] 新增高亮工具单测与抽屉组件测试更新；全量回归通过；真实浏览器只读端到端验证通过。

## Comments

- 已于集成分支 `integ/instance-files-drawer` 落地，未新增 npm 依赖（`shiki@3.23.0`、`markdown-it@14.1.0` 已在 `apps/web/package.json`）。
- 端到端证据：`C:/Users/Intel/.web-qa-flow/runs/DevTaskConsole/20261225-0850-shiki-preview/evidence/raw/round-01-shiki.json`（`pass: true`；Vue 60 / JSON 311 / Markdown 335 个着色 span，Markdown 渲染视图 12 个标题，无 JS 异常与失败请求）。
- 全量验证：`pnpm typecheck`、`pnpm lint`（2 项既有 warning，0 error）、`pnpm --filter @devtask/server test`（1014/1014）、`pnpm --filter @devtask/web test`（576/576）全部通过。
