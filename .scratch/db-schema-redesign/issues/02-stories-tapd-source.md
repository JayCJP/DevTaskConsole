# 02: 需求与 TAPD 源数据 store

**What to build:** 新增 `stories` 与 `tapd_source` 的 store；本地需求从 `story-info.json` 扫描建索引，TAPD 源数据（父子自关联、状态、缺陷数）落 `tapd_source`。缺陷数按新口径：只统计直接关联父 TAPD 需求、处理人等于 `settings.tapdOwner`、状态 new/reopened 的 bugs；父行子行各存各的，不汇总。看板与快照读路径改为使用这两个 store。

**Blocked by:** 01

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [ ] stories / tapd_source store CRUD 可用，约束冲突映射领域错误
- [ ] 父子自关联可查询，缺陷数新口径可验证
- [ ] 看板与快照的需求/缺陷数据来自新 store
- [x] 相关测试通过

## Comments

- 已完成：`stories` / `tapd_source` store 就绪，父子自关联与唯一约束冲突映射领域错误；bug 数按父 TAPD 直接关联 + `settings.tapdOwner` + new/reopened 口径实现（`tapd.ts:398-401` 计数、`tapd.ts:415` 写入 `parentTapdStoryId`），看板与快照读路径已切换；相关测试全绿。（ticket 06 收尾）
