---
Status: ready-for-agent
Type: task
Blocked by: 01
---

# T02 前端改为打开页面按需加载

壳层首屏不再拉全量快照；各页面 onMounted 自己拉 T01 提供的页面级接口。

## Acceptance Criteria

- `apps/web/src/App.vue` 的 `onMounted` 移除 `void validateSession()` 内的 `store.refresh()` 全量快照拉取；保留 `channelStatus.load()` 与令牌校验。
  - 注意：`validateSession` 的健康检查逻辑保留，只去掉强制拉快照那一步。
- 各页面视图在 `onMounted` 调用对应的页面级接口：
  - InboxView、InstancesView、CronsView、ReleasesView、需求详情抽屉
  - BoardView 看板行已走 `/api/v1/board/stories`，无需改动；但如用到 `workspacePipelines`/`harnessActive`，需从相应接口获取
- 写操作后的刷新链路不破坏：创建 Story、cron 操作、发布门控、job 服务变更等仍能得到最新界面数据。
- 前端新增或调整 composable / store 以承载页面级数据加载（命名遵循项目规范：hooks 以 `use` 开头，JSDoc 注释函数作用/参数/返回值）。
- `pnpm --filter @devtask/web test` 与 `pnpm typecheck` 通过。

## Notes

- 依赖 T01 的最终接口清单；实现前先读 T01 评论或 spec。
- 不在本 ticket 处理 `segments` 参数清理（由 T03 负责）。
- 已核实：前端所有 `store.refresh()` 后都只是响应式更新界面，没有 `await refresh(); if (snapshot.xyz)` 的命令式链式依赖。
