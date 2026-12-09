# 按数据源重构本地数据库结构

Status: ready-for-agent

## Problem Statement

后端的本地 SQLite 库把两类性质完全不同的数据混在一起：一类是各数据源的权威数据（**需求**、**TAPD 需求源数据**、**工作区**、**定时巡检**归属、**实例**端口登记、外部身份映射），另一类是派生的缓存（`snapshot` / `board` / `candidates`）与运行期流水（审计流水、工作区初始化任务与日志、派发轮次）。用户希望「整体重构、不要历史包袱」：按数据源各一张表，DB 只存数据源数据；接口每次实时组装，不再缓存；审计流水与撤销功能、cron 轮次的站点私有状态全部取消；以空库起步，不导入旧数据，API 与前端可同步修改。

## Solution

把 `devtask.db` 从当前 10 张表重建为 7 张表：`stories`、`tapd_source`、`workspaces`、`cron_mappings`、`story_services`、`application_mappings`、`meta`。删除 `audit_entries`、`workspace_jobs`、`workspace_job_logs`、`cron_dispatches`、`cache_entries`。每次请求实时从数据源组装快照/看板，不写缓存。空库起步，旧库备份留档，不导入旧数据；对外 API 与前端同步改造，不保留旧契约。

## User Stories

1. As a developer, I want one table per data source, so that each source's data has a single clear home.
2. As a developer, I want the local Story table to hold only its identity and status, so that it stays a thin index of `story-info.json`.
3. As a developer, I want TAPD source data in one table with a self-referencing parent column, so that parent/child relations persist without a second table.
4. As a developer, I want parent rows to carry bug counts scoped to bugs directly linked to the parent TAPD story and owned by the system default owner, so that the count matches the configured owner.
5. As a developer, I want the workspace table to carry the one-to-one binding to a Story, so that the binding has a single authoritative column.
6. As a developer, I want cron ownership and mode kept in a table while jobs and executions are fetched live, so that site-specific ownership survives without a dispatch-state table.
7. As a developer, I want service port registration kept in a table while health and jobs are probed live, so that automatic port allocation and stopped intent remain deterministic.
8. As a developer, I want caches removed entirely, so that no derived data is stored in the database and every request is fresh.
9. As a developer, I want audit history and undo removed, so that the complexity of undo CAS and audit writer wrappers disappears.
10. As a developer, I want workspace initialization jobs and logs kept out of the database, so that their file-based lifecycle is not duplicated.
11. As a developer, I want dispatch rounds fetched from the live service instead of a table, so that cron state has one source.
12. As a developer, I want the empty-database start preserved, so that no legacy state leaks into the new schema.
13. As a developer, I want cross-source relations expressed as logical keys with no physical foreign keys, so that source deletion order stays decoupled.
14. As a developer, I want the parent column on `tapd_source` to be the only physical foreign key, so that same-source parent/child integrity is enforced without coupling sources.
15. As a developer, I want the database adapter's injectable data directory seam kept, so that tests stay isolated without a new seam.
16. As a developer, I want constraint violations mapped to domain errors, so that raw SQLite errors never reach routes.
17. As a developer, I want bootstrap files (`console-settings` and token) to stay on disk, so that the app works before the data directory or database exists.
18. As a developer, I want the default owner sourced from settings, so that bug-count queries use the system-configured owner rather than a logged-in user.
19. As a developer, I want API routes and front-end call sites updated together, so that removing tables does not leave broken endpoints.
20. As a developer, I want glossary terms and ADRs updated, so that the new vocabulary and the reasons for the shape are documented.

## Implementation Decisions

- **Tables**: `stories(story_id PK, tapd_story_id, title, mode, phase, created_at, updated_at)`; `tapd_source(tapd_story_id PK, parent_tapd_story_id self-FK, title, status, priority, owner, iteration_name, bug_new, bug_reopened, fetched_at)` with an index on the parent column; `workspaces(name PK, path, workspace_file, tapd_story_id UNIQUE, projects_json, updated_at)`; `cron_mappings(task_id PK, story_id, owner_session_id, mode CHECK query_only|query_fix, paused_by_service_stop)`; `story_services(story_id PK, port UNIQUE, cwd, pid_kind + pid_number + pid_string for the union-typed pid, status, updated_at)`; `application_mappings(repo_name PK, gitlab_project_id, devops_app, devops_group)` with the two existing CHECKs; `meta(key PK, value)`.
- **Removed tables**: `audit_entries`, `workspace_jobs`, `workspace_job_logs`, `cron_dispatches`, `cache_entries`.
- **Relations**: `stories.tapd_story_id` → `tapd_source.tapd_story_id` is logical; `tapd_source.parent_tapd_story_id` → itself is the sole physical foreign key; `workspaces.tapd_story_id` → `stories` is logical with a UNIQUE constraint enforcing one workspace per Story; `cron_mappings` and `story_services` reference `stories.story_id` logically. No cross-source joins; aggregation happens in memory at the read layer.
- **Bug-count口径**: `bug_new` / `bug_reopened` count only bugs directly linked to the parent TAPD story, filtered by current owner equal to `settings.tapdOwner` (the system default owner), split by `new` / `reopened` status. This replaces the previous parent-plus-children aggregate. Each row carries its own counts; children do not roll up into the parent row.
- **Live boundaries**: cron jobs and executions, service health, instance jobs, workspace project scans, connectivity and viewer identity are fetched or assembled on every request; no cache table or in-memory persistence layer is introduced.
- **Bootstrap**: `console-settings.json` (including `tapdOwner`) and the control-panel token remain files, read before the data directory is resolved.
- **Migration**: back up the existing database, start empty, and do not import legacy rows. API routes and front-end call sites are changed in the same effort; no compatibility shims.
- **Docs**: new schema design doc plus a new ADR replacing the cached TAPD-source ADR; glossary terms tightened for Story, TAPD source data, binding relation, and default owner.

## Testing Decisions

- A good test asserts external behavior only: store public methods, HTTP responses, and persisted rows through the adapter. It must not assert on SQL statements, serialization queues, or cache internals.
- Keep the existing database adapter seam (`getDatabase`, `withTransaction`, `resetDatabaseForTests`, injectable data directory) as the single isolation point; tests pass a temporary directory and reset between cases.
- Extend store-level tests for the seven new tables, covering primary-key and unique-constraint conflicts mapped to domain errors, the self-referencing parent relation, and the one-to-one workspace binding.
- Add aggregation-level tests for the new bug-count口径 (parent-only bugs, default-owner filter, new/reopened split) and for live assembly with no cache.
- Prior art: the existing adapter test, store tests, board/snapshot aggregation tests, and server route tests that already cover these seams.

## Out of Scope

- Importing any legacy database rows; old data is backed up only.
- Keeping audit history, undo operations, workspace initialization job persistence, or dispatch round state.
- Introducing any cache, whether in the database or in memory.
- Preserving old URL paths, request bodies, response bodies, or front-end behavior that depends on removed tables.
- Importing legacy JSON files from before the earlier SQLite migration.
- Changing the settings file or token formats.
- Changing caches owned by other tools inside workspaces; those remain read-only files on disk.

## Further Notes

- `story-info.json` remains the sole authority for a Story's identity; `stories` is its local index, rebuilt by scanning on cold start.
- The one-to-one binding moved from a dedicated binding table into `workspaces.tapd_story_id` (UNIQUE), so a Story without a declared `tapdStoryId` no longer gets an automatic fallback association from bindings.
- The earlier ADR that cached TAPD source data by owner is superseded; the concept boundary between TAPD source data and binding relation is kept in the glossary and design doc.
