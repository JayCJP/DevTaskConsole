# 05: 多任务各自 owner 查询与执行记录按任务查询

**What to build:** 定时列表（HTTP GET /crons、快照实时 cron、MCP list_crons）不再取「第一个任务的 owner」做过滤，而是按每个任务各自的归属会话分别查询后合并；只读路径不再调用兜底式的 resolveSessionId；无映射/会话缺失的任务返回空结果并标 `ownerState: 'owner_missing'`。执行记录接口按任务 ID 查询，不再使用会话过滤；若上游必须带会话 ID，只用映射里的 owner（只读不重建）。

**Blocked by:** 03

**Status:** resolved

- [x] 同一 Story 多个定时任务各自返回自身任务与执行记录，不串号
- [x] 只读路径无 resolveSessionId 兜底调用
- [x] 执行记录查询不带会话过滤参数（或仅带映射 owner）
- [x] 新增 HTTP 接缝测试覆盖多任务与缺失 owner

## Comments

- 2026-12-16 impl-t05：完成多任务各自 owner 查询与执行记录按任务 ID 查询。
  - 共享契约 `Cron` 新增可选 `ownerState: 'owner_missing'`（packages/shared/src/index.ts）。
  - `CronService.listTasks` 改为按每个任务映射的 `ownerSessionId` 分别 `client.list(port, { sessionId })` 后合并；映射 owner 不在会话列表的任务标 `ownerState: 'owner_missing'`，不查、不重建；无映射任务不带会话过滤查询（不落到主会话）；全程不调用 `resolveSessionId`。
  - `CronService.listExecutions` / `deleteExecutions` 改为按任务 ID 查询/删除，忽略调用方 `sessionId`，仅取映射里的 owner 作为上游可选的会话限定，不兜底解析、不重建。
  - `aggregator/snapshot.ts` 的 `loadRealtimeCrons` 与 `aggregator/story-context-cards.ts` 的 `probeRuntimeFacts` 同步按任务 owner 分别查询后合并，去掉「取第一个任务」的 `find` 与 `resolveSessionId` 调用；聚合层依赖从 `resolveSessionId` 收敛为 `listSessionIds`（只读存在性判断）。
  - 测试：新增 `cron-service.test.ts` 多任务/无映射/缺失 owner/执行记录不串号用例；`server.crons.test.ts` 新增 HTTP 接缝用例（同一 Story 多任务列表与执行记录不串号、缺失 owner 读路径返回 `owner_missing` 且不重建/不 ACP 建会话、不调用 resolveSessionId）；`snapshot.test.ts` 新增多任务按 owner 查询用例；`server.agent-cards.test.ts` 断言注入聚合不再调用 `resolveSessionId`。
  - 验证：`pnpm --filter @devtask/server typecheck`、`pnpm lint` 通过；服务端全量 `vitest run` 通过（564 passed, 1 skipped）。
