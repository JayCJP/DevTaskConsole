# 05: 本地页面解耦通道探测与详情按需求收窄（R05）

**What to build:** `inbox`、`instances`、`crons` 的页面构建不再等待全局通道探测，可在探针未完成时返回；顶栏 `/api/v1/channels`、发布门控与详情页保持各自通道/增强依赖与强制刷新语义。需求详情接口按路径中的需求 ID 收窄：只针对该需求聚合与返回 TAPD 增强及需求、缺陷、Harness 缺陷、待确认问题；未知或无 TAPD 映射的需求返回 200 空数组与 `snapshotAt`，不新增 404、不请求 TAPD；详情并发去重键含需求 ID，避免跨需求共享构建。

**Blocked by:** 01, 02, 03, 04

**Status:** ready-for-agent

- [ ] 使用默认页面装配，全局探针未完成时 `inbox`、`instances`、`crons` 均可返回，触发全局探测次数为 0
- [ ] `inbox`/`instances`/`crons` 即使冷读与 `refresh=1` 也满足零全局探测依赖；所有响应保留 `snapshotAt`
- [ ] 顶栏 `/api/v1/channels` 仍可独立探测；`release-gate` 仍获取 DevOps 通道状态；`detail` 保留 TAPD 增强与强制刷新语义
- [ ] 路径需求 ID 作为详情构建参数传入；只对该需求执行 TAPD 增强（`force=1` 只查该需求的 TAPD ID，非 force 只读该 ID 的源数据）
- [ ] 详情响应各集合只含该需求；未知 ID 或无 TAPD 映射返回 200 空数组与 `snapshotAt`，不调用 TAPD
- [ ] 详情不进入 TTL 缓存，同参并发合并但不同需求 ID 不共享构建；前端 URL 与消费方式不变
- [ ] 补齐 A05 用例（探针挂起下三页返回、顶栏/门控/详情通道依赖、详情收窄与未知 ID、不同详情并发隔离）
