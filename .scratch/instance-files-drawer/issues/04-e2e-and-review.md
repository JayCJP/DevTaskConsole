# 04: 只读端到端验证与最终回归

**What to build:** 在运行中的本地**实例**上做只读端到端验证，完成代码审查与全量回归，并按 issue tracker 约定关闭全部 ticket。

**Blocked by:** 03

**Status:** resolved

- [x] 在运行中的本地**实例**（只读请求）验证根目录列举、子目录懒加载、文本预览与图片预览，确认实测 `EntryInfo` 字段、路径格式与预览响应一致，不改动任何实例文件。
- [x] 执行 `pnpm typecheck`、`pnpm lint`、`pnpm --filter @devtask/server test`、`pnpm --filter @devtask/web test` 全量回归。
- [x] 对集成分支做代码审查并修复问题；将 01–04 的 `Status:` 置为 `resolved`，附上集成分支与验证结果摘要。

## Comments

- 集成分支：`integ/instance-files-drawer`（相对 `main` 尚未提交）。双轴代码审查（Standards / Spec）发现的 6 项问题已集中修复并回归。
- 真实实例只读端到端（storyId `conversations`，port 60204）：`fs-list` 根层 36 条（目录优先、实测 9 字段）、`.agents` 子目录懒加载 2 条、`.eslintrc-auto-import.json` 文本 200/`application/json; charset=utf-8`、`src/assets/img/empty.png` 200/`image/png`（PNG magic 正确）、`graphify-out/graph.json`（9.7MB）413 `FILE_TOO_LARGE`、不存在文件 404 `CODEBUDDY_NOT_FOUND`、`../..` 400 `INVALID_PARAMETERS`。未改动任何实例文件。
- 全量验证：`pnpm typecheck`、`pnpm lint`（2 项既有 warning，0 error）、`pnpm --filter @devtask/server test`（100 文件 1014/1014）、`pnpm --filter @devtask/web test`（61 文件 563/563）全部通过。
