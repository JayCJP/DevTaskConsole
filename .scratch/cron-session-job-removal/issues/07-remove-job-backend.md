# 07: 后端去 Job（路由、契约、聚合、字段清理）

**What to build:** 彻底删除控制台对 CodeBuddy Jobs 的代理与类型：Jobs 路由与注册、CodeBuddy API 的 job 提取函数、共享契约中全部 Job schema 与类型及 `Snapshot.jobs`、`workspacePipelineStorySchema.jobs`、`requirementSchema.activeJobs`、实例上下文卡 `activeJobs`；快照聚合删除 jobs 段；上下文卡聚合删除活跃 Job 统计与对 Jobs 列表的请求（实例状态仍保留）；编排提示词去掉活跃 Job 数；删除 `/api/v1/pages/instances` 端点及其页面数据分支与相关测试。置顶走既有会话 pins（不改）。工作区初始化任务与收件箱 `blocked_job` 类型保留。

**Blocked by:** 01, 02, 06

**Status:** resolved

- [x] 仓库内不再有 Jobs 代理路由、Job schema/类型、job 提取函数
- [x] 快照/流水线/需求/上下文卡不再有 jobs/activeJobs 字段
- [x] `/api/v1/pages/instances` 返回 404；相关测试更新或删除
- [x] MCP 列表实例等仍正常；上下文卡实例状态字段仍可用
- [x] server 全部测试通过；grep 校验仅剩允许的 job 概念（工作区初始化、blocked_job、注释/历史说明）

## Comments

- 路由与注册：删除 `apps/server/src/routes/jobs.ts` 并从 `server.ts` 移除 `registerJobRoutes`/`JobRouteDeps` 注册与 import；`routes/schemas.ts` 删除 `jobIdSchema`/`jobParamsSchema`；`routes/errors.ts` 注释去掉 jobs 提及（`codeBuddyError` 仍被 uploads 使用）。
- 共享契约 `packages/shared/src/index.ts`：删除 `jobSchema`/`jobDetailSchema`/`jobPrefsSchema`/`jobPinRequestSchema`/`jobCreateRequestSchema`/`jobReplyRequestSchema`/`jobRenameRequestSchema`/`resumableSessionSchema` 与类型 `Job`/`JobDetail`/`JobPrefs`；删除 `Snapshot.jobs`、`workspacePipelineStorySchema.jobs`、`requirementSchema.activeJobs`、`storyContextCardInstanceSchema.activeJobs`、`agentCitedCardSchema.instance.activeJobs`。保留 `workspaceInitializationJobSchema`/`WorkspaceInitializationJob` 与 `inboxItemSchema` 的 `blocked_job`。
- `services/codebuddy-api.ts`：删除 `extractJob`/`extractJobList`/`extractJobPrefs`/`extractResumableSessions` 及其测试 `codebuddy-api.test.ts`；保留 `CodeBuddyApi`/`CodeBuddyApiError`。
- 聚合：`aggregator/snapshot.ts` 删除 `RuntimeSegment.jobs`、`loadRuntimeSegment` 改并发 `detectCodeBuddyChannel` + `loadCronSnapshot`、删除 `loadCodeBuddySnapshot` 与 `PageSegmentLoaders.loadCodeBuddySnapshot`、`assembleSnapshot` 不再输出/传递 `jobs`、`emptySnapshot` 去掉 `jobs`、`PageKind` 去掉 `instances` 与 `buildPageData('instances')` 分支；`aggregator/workspace-pipelines.ts` 去掉 `jobs` 入参与 `story.jobs`；`aggregator/story-context-cards.ts` 删除 `countActiveJobs`、`/api/v1/jobs?all=1` 请求与 `StoryContextCardDeps.codeBuddyApi`（实例维度仍输出 `status`/`port`）。
- 页面数据：`routes/page-data.ts` 删除 `GET /api/v1/pages/instances` 处理；现返回 404。
- 编排提示词：`agent/orchestrator.ts` 实例行去掉 `activeJobs=` 片段。
- 测试：删除仅覆盖 job 代理的 `server.codebuddy.test.ts`；`server.page-data.test.ts` 增加 `pages/instances` 返回 404 且不触发 provider、`/api/v1/snapshot` 无 `jobs` 字段、按页段计数去掉 codebuddy 段；`server.agent-cards.test.ts` 移除 codeBuddyApi 注入并断言实例对象仅 `status`/`port`（无 activeJobs）、不再用 `/api/v1/jobs`；`workspace-pipelines.test.ts`/`snapshot.test.ts`/`server.agent-mcp.test.ts`/`server.agent-runtime.test.ts`/`server.agent-sessions.test.ts` 及其余构造 Snapshot/SampleCard 的测试移除 `jobs`/`activeJobs` 空字段；`server.service-stop-race.test.ts` 删除对已不存在的 `/jobs*` 路由的用例（改用实际存在的只读接口断言停服后只读不拉起），并新增“在途 POST /uploads 卡在快照期间遇停服不复活”用例（全库无 `/api/v1/stories/:storyId/sessions` 代理路由，session-delete-guard.ts 有注释说明该代理尚未合入）。
- 验证：`pnpm --filter @devtask/shared typecheck`、`pnpm --filter @devtask/server typecheck` 通过；`pnpm --filter @devtask/server build` 通过；`pnpm --filter @devtask/server test` 71 文件 / 575 通过 1 skipped（`server.test.ts` 既有 1 skipped）；`pnpm lint` 通过。
- 残留 grep 仅剩允许概念：`WorkspaceInitializationJob`/`workspace-initialization-jobs`/`WORKSPACE_JOB_*`/`get_workspace_init_job`（工作区初始化）、`blocked_job`、`devtask-catalog.ts`/`devtask-mcp-tools-ops.ts`/`tool-policy.ts`/`cron-*.ts`/`story-service-supervisor.ts` 中“不含实例内部 Job / 不创建 Job”说明性文案与注释。
- 前端（票 08 清理，本票未做 web typecheck）：`packages/shared` 删除后 web 现有引用点——`composables/useConsole.ts`（`jobSchema`/`resumableSessionSchema`/`Job`/`JobDetail` 及 `resumableSessions`/`jobs` 计算相关）、`composables/usePageData.ts` 与 `usePageData.test.ts`（`jobSchema`/`Job`/`instancesJobs`/`/pages/instances` 请求与测试）、`composables/useJobExtras.ts` 与 `useJobExtras.test.ts`（`jobDetailSchema`/`jobPrefsSchema`/`JobDetail`/`JobPrefs`）、`components/JobDetailPanel.vue`（`JobDetail`）、`utils/job-output-elx.ts(.test)` 与 `utils/job-respawn.ts(.test)`（`Job`/`JobDetail`）、`utils/agent-cards.ts` 与 `agent-cards.test.ts`（`card.instance.activeJobs`）、`composables/useBearAgent.test.ts`（sample instance `activeJobs`）、`views/AgentView.vue`（展示 `card.instance.activeJobs`）、`views/InstancesView.vue`（`Job`/`CodeBuddySession` 导入及缺失的 `useStoryAgentSession`、`acp-events`、`session-display` 既有问题）。
