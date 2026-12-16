# 01: 定时巡检用例层抽取（结构整理）

**What to build:** 定时巡检的创建、更新、启停、删除、续期、派发、列表、执行记录查询与清理、归属映射保存收进一个领域用例层；HTTP 路由与 MCP 工具（list_crons、list_cron_executions、create_cron、update_cron、delete_cron、renew_cron、dispatch_cron）只做参数校验与错误映射。行为**保持现状**（包括现有 owner 解析兜底、现有错误码与文案），现有 cron / agent-mcp 测试全部通过。停服暂停与恢复启用合并成唯一实现（现路由层与 MCP 助手各一份）。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 用例层承载全部 cron 读写，路由与 MCP 工具不再各自实现业务逻辑
- [x] 停服暂停 / 恢复启用逻辑单一实现，HTTP 与 MCP 行为一致
- [x] MCP 既有错误码与 McpToolDomainError 语义保留
- [x] 现有 `server.crons.test.ts`、`server.agent-mcp.test.ts` 不改断言通过；新增对应用例层单测（如有必要用现有 HTTP 接缝）
- [x] `pnpm typecheck`、`pnpm lint` 通过

## Comments

- 新增 `services/cron/cron-service.ts`（CronService 用例层 + CronError）与 `cron-service.test.ts`；`routes/crons.ts` 改为薄适配只做参数校验与错误映射；MCP 定时工具全部改走 `deps.cronService`；停服暂停/恢复启用统一走 `services/cron/cron-lifecycle.ts`（HTTP 与 MCP 同一实现，各自保留文案）。合并 ticket 02 后对齐了生命周期接口（集成分支签名带 unreachableWarning，映射使用 list/update 最小面）。关键测试：cron/crons/agent-mcp/agent-cards 共 8 文件 81 用例通过，typecheck + lint 通过。
