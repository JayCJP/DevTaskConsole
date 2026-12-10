# 01: 数据库 schema 一步切到 7 表

**What to build:** `devtask.db` 的 schema 直接改成最终 7 表：`stories`、`tapd_source`、`workspaces`、`cron_mappings`、`story_services`、`application_mappings`、`meta`。`cron_mappings` 去掉 `owner_verified_at`、`paused_by_service_stop` 改 NOT NULL DEFAULT 0；`story_services` 去掉 `error`；删除 `audit_entries`、`workspace_jobs`、`workspace_job_logs`、`cron_dispatches`、`cache_entries`。同步修改 `database.test.ts` 的表断言与备份逻辑（旧库备份后新库从空开始）。

**Blocked by:** None (can start immediately).

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [ ] 数据库最终只含 7 张表，DDL 与 `docs/数据库结构重构方案.md` 一致
- [ ] 旧 `devtask.db` 备份幂等，新库空库起步
- [ ] `database.test.ts` 断言新 7 表
- [x] 类型检查通过（即使其它模块尚未适配，报错只来自调用方）

## Comments

- 已完成：`SCHEMA_STATEMENTS` 为最终 7 表，DDL 与 `docs/数据库结构重构方案.md` 一致；`cron_mappings` 去 `owner_verified_at`、`paused_by_service_stop` 非空；`story_services` 去 `error`。旧库备份幂等（`backupLegacyJsonFiles` 保留历史 JSON 文件名属合理留档），新库空库起步；`database.test.ts` 断言 7 表验证通过。（ticket 06 收尾）
