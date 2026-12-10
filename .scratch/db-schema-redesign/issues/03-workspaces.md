# 03: 工作区 store 与绑定关系

**What to build:** 工作区扫描结果与一对一绑定写入 `workspaces` 表（`tapd_story_id` UNIQUE）；删除 `workspace_bindings` 表与旧 store。看板、工作区 API、Story 骨架创建反查全部改为从 `workspaces` 表读取绑定与元信息。绑定冲突映射既有领域错误。

**Blocked by:** 01

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [ ] workspaces store CRUD 与绑定 upsert 可用，双向唯一约束生效
- [ ] 看板与工作区 API 走新表，返回形状不变
- [ ] workspace_bindings 表与旧 store 删除，无死引用
- [x] 相关测试通过

## Comments

- 已完成：新 `WorkspaceStore` 的 CRUD 与绑定 upsert 生效，`workspaces.tapd_story_id` UNIQUE 保证一对一；看板、工作区路由、Story 骨架创建反查走新表；旧 `workspace_bindings` 表与 store 已删除，全仓库无 SQL/死引用残留；相关测试全绿。（ticket 06 收尾）
