# 03: 定时巡检专属会话创建与归属看门

**What to build:** 创建定时巡检时（HTTP 与 MCP 两条入口），由控制台通过 Story 服务的 ACP 连接（initialize → session/new 带 cwd 与 mcpServers: [] → 断开临时连接）新建一个专属会话，先用临时名 `_creating-{uuid}`，任务与归属映射写入成功后重命名为 `cron-{taskId}`；调用方传入的 owner 一律忽略并返回 warning；创建失败时回滚删除刚建的会话并保持任务/映射一致；映射保存失败时补偿删除任务与会话（补偿也失败则返回明确错误码并记日志）。归属映射新增 `owner_origin`（`console` | `legacy`，存量迁移默认 `legacy`，控制台创建写 `console`）与可选 `owner_session_name`（DDL 幂等补列）。

**Blocked by:** 01, 02

**Status:** resolved

- [x] 创建任务不再读取或兜底当前活会话/最近会话，而是新建专属会话
- [x] HTTP 与 MCP 创建都走同一创建路径；传入 ownerSessionId 被忽略并带 warning
- [x] 任务创建失败与会话保留/删除行为符合补偿规则；映射保存失败有补偿
- [x] `owner_origin` 列存在、存量行默认 `legacy`、新建行为 `console`
- [x] 在服务端 HTTP 接缝用假 ACP/会话客户端测试上述路径（沿用现有 crons 测试写法）

## Comments

- 专属会话创建：新增 `services/cron/cron-owner.ts`（`ensureCronOwnerSession` / `createSessionViaAcp` / `renameCronOwnerSession` / `deleteCronOwnerSession` / `creatingOwnerSessionName` / `cronOwnerSessionName`）。按 ACP 协议顺序执行 `POST /api/v1/acp/connect` → `initialize` → `session/new`（params `{ cwd, mcpServers: [] }`）→ 断开临时连接（`DELETE /api/v1/acp`，成功与失败都会断开）；JSON-RPC 走 `CodeBuddyApi.request`，响应解析兼容已解析 JSON-RPC、NDJSON 与 `data:` 前缀 SSE，并跳过无关 notification 帧。`ScheduledTaskClient` 新增 `renameSession`（`POST /api/v1/sessions/{id}/rename`）与 `deleteSession`（`DELETE /api/v1/sessions/{id}?cwd=`）。
- 创建流程（`CronService.createTask`，HTTP 与 MCP 共用）：忽略并警告调用方传入的 `ownerSessionId`（warning 含「已忽略」）；不再调用 `resolveSessionId`（不读活会话/最近会话）；新建专属会话后先设临时名 `_creating-{uuid}`，`client.create` 失败或被调用方传入 owner 时回滚 `deleteSession`；映射保存失败补偿 `client.remove` + `deleteSession`，补偿失败返回 `CRON_CREATE_ROLLBACK_FAILED`（HTTP 500）并经 `cronLog` 记日志；任务与映射写入成功后重命名为 `cron-{taskId}`，重命名失败仅回 warning、不视为创建失败；新建映射写 `ownerOrigin: 'console'`。
- 数据模型：`cron_mappings` DDL 新增 `owner_origin TEXT NOT NULL DEFAULT 'legacy' CHECK (...)` 与 `owner_session_name TEXT`；`database.ts` 新增幂等补列 `ensureCronMappingsOwnerOriginColumn` / `ensureCronMappingsOwnerSessionNameColumn` 并在 `getDatabase` 中调用（存量行默认 `legacy`）；`CronTaskMapping` 增加 `ownerOrigin?` / `ownerSessionName?`，`CronMappingStore` 读写与 `update` 白名单同步。
- 装配：`server.ts` 的 `buildServer` 增加 `cronLog` 选项并注入 `CronService`；MCP `create_cron` 适配层把 owner 忽略 warning 统一为同一口径。
- 测试：`server.crons.test.ts` 新增假 `CodeBuddyApi`（按路径/方法回放 ACP 响应）+ 假 `ScheduledTaskClient` 的 HTTP 接缝用例（专属会话创建与传入 owner 忽略、ACP 失败不建任务、任务创建失败回滚删会话、映射保存失败补偿、补偿失败 `CRON_CREATE_ROLLBACK_FAILED` 与日志、重命名失败不视为创建失败）；`cron-owner.test.ts`（ACP 顺序/断连/错误/SSE 解析/临时名与最终名/回滚删除）；`server.agent-mcp.test.ts` 新增 MCP `create_cron` 专属会话与忽略 owner 用例；`cron-data.test.ts` 新增旧库缺列幂等补列与存量行默认 `legacy` 用例；`cron-service.test.ts`、`scheduled-tasks.test.ts` 同步更新并补会话重命名/删除客户端用例。
- 验证：`pnpm --filter @devtask/server typecheck`、`pnpm lint`、`pnpm --filter @devtask/server build` 通过；服务端全量 `vitest run` 72 文件 / 554 通过 1 skipped。
