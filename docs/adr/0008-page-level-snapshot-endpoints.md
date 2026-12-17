# 按页面拆分快照接口，首屏不再拉全量聚合

我们把 HTTP 入口从单一的 `/api/v1/snapshot`（聚合 local / tapd / runtime / connectivity 四段）拆成页面级接口：`/api/v1/pages/inbox`、`/api/v1/pages/instances`、`/api/v1/pages/crons`、`/api/v1/pages/release-gate`、`/api/v1/pages/stories/:id/detail`。App.vue 壳层首屏不再调用 `store.refresh()`，只保留顶栏连接状态的 `/api/v1/channels`；各页面在自己的 `onMounted` 拉对应接口。原因是全量快照实测普通请求 1.7–3.85s、`force` 5.6s，首屏被与当前页无关的数据拖累；且前端一直发送的 `?segments=local` 被默认 provider 明确忽略，是空转契约。

## Considered Options

- **按内部数据段拆接口（local/tapd/runtime/connectivity 各一个）**：没有任何内部段干净对应一个页面（local 段同时喂 inbox / 看板 / 流水线），按段拆前端仍需多次请求并自己拼装，否决。
- **保留单一全量快照，前端加本地缓存/预取**：与 ADR-0006「接口不缓存、按请求实时组装」冲突，且首次刷新仍要等全量，否决。
- **继续发送并让后端实现 `segments` 参数**：该参数一直空转，且按段返回会退化成「按内部段拆」的同一问题，否决；本次直接删除前后端的 segments 解析与透传。
- **删除 `/api/v1/snapshot` 与 `buildSnapshot`**：后端写操作（jobs 路由、story-service、devops 门控、cron 回退定位）内部依赖它们读 `requirements.workspacePath` / `harnessActive` / `crons`，不能删，否决。

## Consequences

- `/api/v1/snapshot` 与 `buildSnapshot` / `buildSnapshotResult` 保留为兼容聚合器，后端写操作语义完全不变。旧的 `?segments=` 参数仍返回 200，但被忽略、不透传给 provider。
- 新增 `buildPageData`：按页面只构建必要段（instances 只拉 CodeBuddy jobs；release-gate 只用 local 段的 harnessActive 并读 devops 通道缓存；crons 用 local + cron 段；inbox 用 local + runtime 段；detail 用 local + TAPD 段），内部复用同一批段构建函数，不缓存、不重复实现，与 ADR-0006 一致。
- 接受跨接口数据不一致：每个页面接口自带 `snapshotAt`；ADR-0006 下跨上游的原子性本就不成立，不再追求各页同一时刻快照。
- 收件箱接口额外返回 `openQuestions`，供「建议稿」消费；该字段取自 local 段，不触发 TAPD 段。
- 后端测试通过可注入的段构建函数计数断言各页只触发必要段；前端 `usePageData` 测试覆盖各页请求路径、force 刷新、写操作后刷新链路与陈旧响应丢弃。
- 映射修订：ADR-0011 将 `/api/v1/pages/inbox` 改为只跑 local 段、重开 `/api/v1/pages/instances`（只返回流水线上下文）、`/api/v1/pages/crons` 补 `requirements`、看板上下文改走 `/pages/instances`。
