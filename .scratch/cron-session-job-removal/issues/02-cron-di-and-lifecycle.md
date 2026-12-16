# 02: 定时巡检依赖注入收口与生命周期整理

**What to build:** 快照与需求上下文卡聚合中的定时巡检数据不再使用模块级隐藏客户端或函数内新建的映射存储，统一由服务构造处注入同一份「定时任务客户端 + 归属映射存储 + 定时任务用例服务」；HTTP 与 MCP 的定时生命周期（暂停/恢复）都走同一注入实例。行为不变，测试可注入替身隔离。

**Blocked by:** 01

**Status:** resolved

- [x] 快照聚合与上下文卡聚合的 cron 依赖全部从注入处获取，无模块级实例
- [x] 现有 snapshot / 上下文卡 / agent-cards 测试通过
- [x] 新增测试证明注入的替身被聚合层使用

## Comments

- 快照聚合（`aggregator/snapshot.ts`）：新增 `SnapshotCronDeps`（`scheduledTaskClient` / `cronMappingStore` / `storyServiceSupervisor`）；`buildSnapshotResult`、`buildPageData`、`buildCronFacts`、`loadRuntimeSegment`、`loadCronSnapshot` 均接受注入依赖并向下透传。`loadCronSnapshot` 不再函数内 `new CronMappingStore()`，`loadRealtimeCrons` 改用注入的客户端与监督器（仅当调用方未注入任何依赖时才回退到模块默认实例，保持独立调用方兼容）。
- 服务构造处（`server.ts`）：`buildServer` 内构造唯一的 `scheduledTasks` / `cronMappings` / `storyServiceSupervisor`，组成 `defaultCronAggregatorDeps` 注入 snapshot / pageData / cronFacts 与上下文卡聚合，路由与 MCP 使用同一份实例。
- 生命周期单一实现（`services/cron/cron-lifecycle.ts`）：`pauseOwnedCronTasks` / `resumePausedCronTasks` 由 `routes/story-services.ts` 与 `agent/devtask-mcp-tools-ops.ts` 共用，删除两处重复实现；不可达告警文案由适配层传入，保持 HTTP/MCP 既有文案不变。
- 新增测试：`services/cron/cron-lifecycle.test.ts`（暂停/手动暂停跳过/不可达/补偿恢复）；`aggregator/snapshot.test.ts` 新增 3 个用例证明注入替身被 `buildSnapshot` / `buildCronFacts` / `buildPageData('crons')` 使用；`server.agent-cards.test.ts` 新增用例证明上下文卡聚合走注入客户端与映射存储。
- 验证：`pnpm --filter @devtask/server typecheck`、`pnpm lint`、`pnpm --filter @devtask/server build` 通过；服务端全量 `vitest run` 70 个测试文件 511 通过 / 1 skipped。
