---
Status: ready-for-agent
Type: task
Blocked by: none
---

# T01 后端页面级数据接口

实现页面级 HTTP 接口，内部复用现有段构建函数，只返回对应页面需要的字段。

## Acceptance Criteria

- 新增后端接口供前端各页按需加载：
  - 收件箱接口：返回 `inbox`、`requirements`、`workspacePipelines`、`openQuestions`、`snapshotAt`
  - 实例接口：返回 `jobs`、`snapshotAt`
  - 定时接口：返回 `crons`、`workspacePipelines`（归属分组所需）、`snapshotAt`
  - 发布门控接口：返回 `harnessActive`、`channels.devops`、`snapshotAt`
  - 需求详情接口：按 id 返回 `bugs`、`harnessBugs`、`openQuestions`、`requirements` 子集、`snapshotAt`
- 所有新接口内部复用 `loadLocalSegment` / `loadRuntimeSegment` / `loadTapdSegment` / `assembleSnapshot` 等已有构建函数，禁止重复实现聚合逻辑。
- 保留 `/api/v1/snapshot` 与 `buildSnapshot` 不变（后端写操作依赖它），可在响应或注释中标记 deprecated。
- 每个新接口有后端测试：验证只返回该页字段、不返回无关字段、复用构建函数（可用注入的 provider mock 验证）。
- `pnpm --filter @devtask/server test` 与 `pnpm typecheck` 通过。

## Notes

- 接口路径命名由实现者决定，但需与 T02 前端约定并在 ticket 评论中记录最终清单。
- 不修改段构建函数内部逻辑。
- 关键构建入口：`apps/server/src/aggregator/snapshot.ts:430-472`，路由注册参考 `apps/server/src/routes/`、`server.ts:244-261`。
