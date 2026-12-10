# Snapshot 接口拆分：首屏按需加载

来源：2026-12-09 的 `/grill-me` 访谈，用户与 AI 达成共识后通过微信确认「全部同意」。

## Problem Statement

`/api/v1/snapshot` 是一个聚合了 local / tapd / runtime / connectivity 四段数据的大接口，实测普通请求 1.7–3.85s、`force` 5.6s。前端壳层首屏就调用它，导致：

1. 刷新页面必须等整份快照返回才能渲染数据；
2. 顶栏连接状态曾因此先闪「尚未加载快照」再变「连接正常」（已于本会话前序改造中通过独立 `/api/v1/channels` 修复）；
3. `?segments=local` 参数前端一直发送、后端默认 provider 明确忽略（`server.ts:246-250`），属于空转契约。

## User Stories

- 作为用户，我打开或刷新任意页面时，壳层和当前页数据应尽快出现，不等其它页面的数据。
- 作为用户，我在某个页面执行写操作（创建 Story、构建、发布、cron 操作、回复 job）后，界面应立即刷新到最新数据。
- 作为开发者，`/api/v1/snapshot` 继续存在作为兼容聚合器，因为后端写操作内部依赖它的构建函数读 `requirements.workspacePath` / `harnessActive` / `crons`。
- 作为开发者，接口拆分后各接口只返回当前页面需要的字段，内部复用同一批段构建函数，不重复实现。

## Implementation Decisions

1. **拆分边界**：按页面/消费方拆 HTTP 入口，而不是按内部数据段。事实依据：没有任何内部段干净对应一个页面（local 段同时喂 inbox / 看板 / 流水线），按段拆前端仍需多次请求。
2. **壳层策略**：App.vue 首屏不再调用 `store.refresh()`；只保留 `channelStatus.load()`（`/api/v1/channels`，命中 8h 缓存约 5ms）。各页面 `onMounted` 自己拉自己的接口。
3. **页面接口清单**：新增 `/inbox`、`/instances`、`/crons`、`/release-gate`、`/stories/:id/detail` 等页面级接口（具体命名以 ticket T01 为准），内部复用 `loadLocalSegment` / `loadRuntimeSegment` 等构建函数，只挑本页字段组装。
4. **兼容聚合器**：保留 `/api/v1/snapshot` 和 `buildSnapshot`，因后端写操作（jobs 路由、story-service、devops 门控、cron 回退定位）内部依赖它；标记 deprecated，但不在本批删除。
5. **一致性**：接受跨接口数据不一致。ADR-0006 已是"无缓存、按请求实时组装"，跨上游原子性本就不成立；每个接口各自带 `fetchedAt`。
6. **segments 空转参数**：删除前端 `refreshSegments(['local'])` 与后端路由的 `segments` 解析兼容代码，改为调用页面级接口。
7. **后端构建函数复用**：页面级接口与兼容聚合器共用段构建函数，保证写操作语义不变。

## Out of Scope

- 6 通道 8 小时服务端内存缓存与 `/api/v1/channels` 接口（已接受的设计，不再改动）。
- `tapd_source.bugs_json` 缺陷明细持久化（已接受）。
- 重新设计后端段构建函数的内部实现（只复用，不重写）。
- 删除 `/api/v1/snapshot`（保留兼容聚合器）。
- 修复与本特性无关的历史 bug。

## Testing Decisions

- 每个页面级接口有后端测试，验证只返回该页字段、复用构建函数。
- 前端各页面 onMounted 调用正确接口，写操作后刷新链路不被破坏（回归现有测试）。
- 全量 `pnpm test`、`pnpm typecheck`、`pnpm lint` 必须通过。
- 用 ego-browser 实测刷新后各页数据出现耗时与顶栏状态，确认不再闪「尚未加载快照」。

## Further Notes

- Tickets 是任务图而非步骤清单；T01 阻塞 T02，T02 阻塞 T03，T01/T02/T03 阻塞 T04，T04 阻塞 T05。
- 工作区当前有 78 个未提交改动（含顶栏改造），作为基线一并提交后再开 worktree，避免 worktree 基于 HEAD 丢失这些改动。
- `apps/server/baseline-05.json` 是测试报告产物，不纳入提交。

## 关键事实（供实现者参考）

- `buildSnapshotResult()`（`apps/server/src/aggregator/snapshot.ts:430-472`）串行顺序：resolveWorkspaceTapdIds → loadLocalSegment → loadTapdSegment → Promise.all([loadRuntimeSegment, loadConnectivitySegment]) → assembleSnapshot。
- `segments` 解析在 `apps/server/src/routes/snapshot.ts:31-44`，默认 provider 在 `server.ts:244-261` 忽略它。
- 前端 `store.refreshSegments` / `ensureLoaded` 在 `apps/web/src/stores/console.ts:44,84-86`。
- 页面字段消费：InboxView → inbox/requirements/workspacePipelines/openQuestions；BoardView → workspacePipelines/harnessActive（看板行走独立 `/board/stories`）；InstancesView → jobs；CronsView → crons/workspacePipelines；ReleasesView → channels.devops/harnessActive；需求详情抽屉 → bugs/harnessBugs/openQuestions/requirements。`viewer` 字段前端无人使用。
- 后端写操作依赖快照的生产调用点：`server.ts:295-307`（jobs/uploads 经 ensureStoryService）、`story-services.ts:94`、`devops.ts:127/176`（经 gate.ts 读 harnessActive）、`crons.ts:140-145`（locate 回退）。
