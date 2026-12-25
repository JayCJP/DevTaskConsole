# 01: 实例文件系统后端只读白名单代理

**What to build:** 按 [ADR-0017](../../../docs/adr/0017-readonly-instance-filesystem-proxy.md) 与 [spec.md](../spec.md) 实现两个只读代理端点 `GET /api/v1/stories/:storyId/fs-list` 与 `GET /api/v1/stories/:storyId/fs-file`，沿用 `apps/server/src/routes/fs-search.ts` 的 `ensureStoryService` + `CodeBuddyApi` 模式，服务端统一做根内路径校验与流式透传，禁止任何写端点与通用 `/fs/*` 透传。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] `fs-list` 以相对 `service.cwd` 的 `path` 参数调用上游 `POST /api/v1/fs/list`，解包 `{ data: { entries } }`，归一化 `{ name, type, path, size, modifiedTime }`，目录排在文件前、同级按名称稳定排序，返回 `{ entries }`。
- [x] `fs-file` 以相对根的文件路径调用上游 `GET /api/v1/files/download?path=...&intent=preview`，流式透传正文与上游状态码，按扩展名补齐 `Content-Type` 以支持图片内联；正文上限 2MB，超出返回 413；404/403/上游故障映射为对应错误响应，保留上游错误信息。
- [x] 路径安全：拒绝 `..` 越界、绝对路径跳出根目录、空字节与控制字符；统一分隔符并做大小写不敏感的根内校验；上游返回项的 `path` 同样做归一化校验。
- [x] 在 `apps/server/src/server.ts` 注册新路由，不改既有认证钩子；仅以 `X-CodeBuddy-Request: 1` 访问上游。
- [x] 最高服务端接缝自动化测试覆盖路径越界、归一化、目录排序、2MB 上限、上游错误透传、流式正文与 `Content-Type` 补齐；`pnpm --filter @devtask/server typecheck` 与相关测试通过。

## Comments

- 已于集成分支 `integ/instance-files-drawer` 落地：`apps/server/src/routes/instance-files.ts`（53 项路由接缝测试）与 `apps/server/src/server.ts` 注册；真实实例只读验证通过（根目录列举、子目录懒加载、JSON 文本与 PNG 预览、2MB→413、404、`..`→400）。全量回归：`pnpm typecheck`、`pnpm lint`、`pnpm --filter @devtask/server test`（100 文件 1014/1014）、`pnpm --filter @devtask/web test`（61 文件 563/563）全部通过。
