# 按数据源分表，取消缓存与审计流水

我们把本地 DB 从「业务状态 + 三类派生缓存 + 审计流水」的混合结构，重构为「每个数据源一张表、DB 只存数据源数据、接口不缓存」的形态：保留 `stories`、`tapd_source`、`workspaces`、`cron_mappings`、`story_services`、`application_mappings`、`meta` 七张表；删除 `audit_entries`、`workspace_jobs`、`workspace_job_logs`、`cron_dispatches`、`cache_entries`。空库起步，不导入旧数据，API 与前端可同步改。原因是用户要「整体重构、不要历史包袱」：缓存层、审计撤销与 cron 轮次终态带来的复杂度超过其价值，且 `cache_entries` 把派生数据与业务数据混在一个存储形状里。

## Considered Options

- **保留缓存表，只改业务表**：维护成本仍在，且违背「接口不缓存」的要求，否决。
- **把 TAPD 源数据、绑定、工作区合并成一张 `stories` 宽表**：读一次出全部，但混存不同数据源、生命周期与真源，推翻 ADR-0005 的分层，否决。
- **保留审计流水与 cron 派发轮次**：这是上游没有的站点语义（撤销 CAS、轮次唯一性），但用户明确不要撤销功能、要求 cron 实时查，否决。
- **缓存回退为 JSON 文件**：形态不统一，且用户要「本地只留一个 DB、接口不缓存」，否决。

## Consequences

- TAPD 源数据（`tapd_source`）与本地绑定（`workspaces.tapd_story_id`）仍是独立两层，但缓存层整体消失；每次请求实时组装快照/看板。
- `tapd_source` 的 bug 数口径改为「只查直接关联父 TAPD 需求的 bugs、处理人限定为 `settings.tapdOwner`（系统默认处理人）」，区别于旧的「父+子汇总」。
- `story-info.json` 仍是 Story 身份的唯一依据；`stories` 表只是它的本地索引。
- `settings.tapdOwner` 与 token 仍以文件形式存在于数据目录，保证无 DB 也能自举。
- 旧 ADR `0002-sqlite-backing-for-caches.md` 已被本决策取代并删除；`0005-separate-tapd-source-from-binding-relations.md` 的缓存部分被取代（已加废弃标注，保留其概念边界）；`0003`、`0004` 中与本决策冲突的部分以本 ADR 为准。

## 修订（2026-12-21）

`inbox`、`crons`、`instances` 三个页面级接口的进程内 TTL 缓存是「接口不缓存」的有限例外，见 ADR-0012；完整快照、`detail` 与 `release-gate` 仍每次实时组装，不恢复持久化缓存表。
