# 页面级接口按页面职责拆清：inbox 去 runtime、重开 instances、crons 自给 requirements

修订 ADR-0008 的页面接口映射。2026-12-17 实测（已登录浏览器 :5432）发现 `/api/v1/pages/inbox` 被实例页 `loadInstances()`、定时页 `CronsView`、看板 `loadBoardContext` 借用来拿 `workspacePipelines` / `requirements`，导致这些页面每次首屏都要跑完整 local + runtime 聚合（含对每个运行中 Story 服务的 30s 未封顶上游查询），`/pages/inbox` 实测 6.7–17s；而收件箱页自己只需要 local 派生的 `inbox`（`blocked` + 待确认问题）、`requirements`、`workspacePipelines`、`openQuestions`，并不需要任何实例/定时运行时数据。ADR-0008 原设计的 `/api/v1/pages/instances`（去 Job 化时被随实例页一并下线）恢复为「只返回流水线上下文」的最小形态。

## 决定

1. **`/api/v1/pages/inbox` 只跑 `loadLocalSegment`**：响应 5 字段不变（`inbox/requirements/workspacePipelines/openQuestions/snapshotAt`），不再触发 `loadRuntimeSegment` / `loadCronSnapshot` / `detectCodeBuddyChannel`。
2. **重开 `GET /api/v1/pages/instances`**：返回 `{ workspacePipelines, requirements, snapshotAt }`，只跑 `loadLocalSegment`；`buildWorkspacePipelines` 的 `crons` 入参一律传 `[]`（实例页不读 `pipeline.crons`，其「定时专属会话」标识来自 `/pages/crons` 的 `cronsTasks`）。实例页与看板共用该接口的流水线上下文，不新开 `/pages/pipelines`。
3. **`/api/v1/pages/crons` 响应补 `requirements`**：`CronsView` 不再调 `loadInbox()`；`refreshCurrentPage` 各分支改调本页接口。
4. **看板上下文去 inbox**：`loadBoardContext` 改为 `loadInstances()` + `loadReleaseGate()`；看板的 `cronCount/nextRun` 改由本地 cron 事实（`readLocalCrons`，本地事实已含 `nextRun`）或 `/pages/crons` 的 `crons` 推导，不触达运行中 Story 服务。
5. **`inboxRequirements` 更名为通用 `requirements` ref**：它是本地 Harness 需求列表（全局 Story 索引），由 `loadInbox`/`loadInstances`/`loadCrons`/`loadBoardContext` 共同写入；不留别名。
6. **保留不变量**：`/api/v1/snapshot` 不缓存、不改语义（写操作门控实时）；全局 `scheduledTasks` 30s 不改（仅聚合只读链路派生 3s 只读实例）；`detail`/`release-gate` 不进页面缓存；缓存仅进程内存。

## Considered Options

- **保留 `/pages/inbox` 被多页借用，只加页面级缓存**：缓存能遮住重复命中，但首次访问与 `force=1` 仍要跑 runtime 全量，且职责错配仍在（实例页为拿流水线等价价于收件箱全量聚合），否决。
- **按内部数据段拆接口（local/runtime 各一个，前端拼装）**：ADR-0008 已否决过（没有内部段干净对应一个页面），本次仍否决。
- **让 `/pages/instances` 用本地 crons 派生 `pipeline.crons` 给看板复用**：看板本来就需要 cron 数据，且 `pipeline.crons` 在「实例页接口」语义里牵强；本地事实已含 `nextRun`，看板侧推导即可，否决该耦合。
- **保留 `inboxRequirements` 别名过渡**：只有 6 处使用点，直接更名改动可控，避免长期双名，否决别名。

## Consequences

- 收件箱页首屏只等 local 段（百毫秒级），不再受运行中 Story 服务延迟影响；`/pages/inbox` 响应字段与收件箱 UI 行为不变。
- 实例页首屏 `pages/instances` 目标 < 1s；看板/定时页也不再触发 inbox 的 runtime 聚合。
- `server.page-data.test.ts` 的 `/pages/instances` 404 断言改写为 200；`usePageData.test.ts` 的「实例页复用收件箱」断言改为「实例页请求 `/pages/instances`、不请求 `/pages/inbox`」。
- 看板 `cronCount/nextRun` 在切到本地 crons 推导前需确认字段等价（本地 `nextRun` 与 runtime `nextRun` 一致；`BoardView.vue:214-244`）。
- 实施与 ticket 拆分见 `.scratch/instances-page-latency/dev-plan.md`（T01/T01b/T01c、T02–T06）；决策证据见 `.scratch/instances-page-latency/spec.md`。
