# 本地存储迁移到 SQLite

Status: ready-for-agent

## Problem Statement

后端把状态分散在十多个 JSON 文件里，全部采用「读全量 → 改对象 → 写全量」模式。实测数据目录里「工作区初始化任务」文件已膨胀到 411 KB，并残留三十多个 `.tmp` 孤儿文件；审计、绑定、映射、实例注册表、三类缓存又各是一个文件，数据来源与关联关系散落各处，难以维护。用户希望：本地只保留一个 DB，把结构化状态与缓存统一收进去，同时讲清楚「需求 / 工作区 / 实例 / 定时巡检」之间的关联口径。

## Solution

把后端的结构化 store 与三类派生缓存统一迁到单个本地 SQLite 文件，用 Node 内置 `node:sqlite` 的同步 API 替换整份文件的读写；保留所有 store 的 public 方法签名、错误类型、缓存 provider 签名与 API 契约不变。以空库起步，不导入旧 JSON 数据；旧文件仅备份留档。跨实体使用逻辑关联，只有强从属的日志与任务之间使用物理外键。

## User Stories

1. As a developer, I want all structured state stored in one local SQLite file, so that I no longer manage a dozen JSON files with atomic-write temp-file debris.
2. As a developer, I want the workspace initialization job's logs stored as rows instead of one 400 KB blob, so that appending a log line no longer rewrites the whole file.
3. As a developer, I want the same running conflict checks enforced by database constraints, so that the check-then-write race window is removed.
4. As a developer, I want cache entries written per-key instead of rewriting a whole cache file, so that writing one key has constant cost.
5. As a developer, I want all three caches stored in the same SQLite file as business state, so that the local directory has a single storage shape.
6. As a developer, I want the caches to keep their version and workspace-root validation semantics in the new table, so that stale or cross-workspace caches are still rejected.
7. As a developer, I want cache reads to stay synchronous, so that the existing single-flight provider and `force`/`segments` refresh semantics remain unchanged.
8. As a developer, I want board cache invalidation after a workspace binding change to keep working against the new storage, so that other tabs do not see stale board data.
9. As a developer, I want one seam (the database adapter) to inject a temporary data directory, so that all existing tests can run isolated without a real data directory.
10. As a developer, I want store public signatures and error types to stay identical, so that route handlers and the front end need no changes.
11. As a developer, I want database constraint violations mapped back to the existing domain errors, so that the API never leaks raw SQLite errors.
12. As a developer, I want a documented switch-over list of data that will disappear with the empty database, so that the loss of workspace bindings is explicit.
13. As a developer, I want the old JSON files backed up before the switch, so that I can recover manually if needed.
14. As a developer, I want the experimental Node SQLite dependency isolated to a single module, so that swapping to another SQLite driver is a one-file change.
15. As a developer, I want the engine floor raised to the version that supports `node:sqlite`, so that the app does not crash on older Node 22 minors.
16. As a developer, I want the row-count caps (audit 500, jobs 50, logs 5000) preserved exactly in SQL, so that behavior matches the file-based implementation.
17. As a developer, I want service restart recovery logic to keep its liveness rules (including treating EPERM as alive), so that orphaned jobs and services are still detected correctly.
18. As a developer, I want the workspace-to-story TAPD-ID fallback to be accounted for when bindings start empty, so that the consequence for auto-association is understood.
19. As a developer, I want each migration stage independently testable and revertible, so that a failure can be isolated to one store.
20. As a developer, I want the knowledge graph refreshed after the change, so that codebase navigation stays accurate.

## Implementation Decisions

- Use Node's built-in `node:sqlite` `DatabaseSync` (no new dependency); raise the `engines.node` floor to `>=22.5.0`; accept the experimental warning. Isolate the `node:sqlite` import to a single database adapter module; swapping to an alternative SQLite driver must require changing only that module.
- Use one SQLite file under the fixed data directory (`devtask.db`) with WAL mode and a busy timeout. All stores and all caches share this file; caches are separated by a namespace column, not a second database.
- Keep the two bootstrap files (`console-settings` and the control-panel token) as files: they are read before the data directory can be resolved and must work without a database.
- Keep the startup order explicit: settings file → data directory → database file. Cache directory configuration stays in settings; caches no longer write files to that directory, but the setting remains for compatibility.
- Add a single new seam: the database adapter exposes `getDatabase(dataDirectory?)` and a transaction wrapper; only this module imports `node:sqlite`. All stores receive an injectable data directory; their public method signatures and domain error types stay unchanged.
- Reuse the existing serialization queue inside stores as the batching carrier for high-frequency log writes; do not replace it with a separate buffering mechanism in this spec. The conceptual redundancy is accepted; revisit only if P6 measurements show a real problem.
- Preserve the existing provider signatures and synchronous cache-read contract. The generic cached provider, the single-flight wrapper, and the `force` / `segments` refresh semantics stay as-is; the snapshot provider's special shape (it rebuilds even on hit and writes based on a `rebuilt` flag) stays untouched.
- Cache table: a single entries table keyed by `(namespace, key)` storing the cached value as JSON text, with columns preserving the snapshot segment's version and workspace-root context, and an updated-at timestamp. Each cache class keeps its own zod validation in the application layer; the database is storage only. Clearing a namespace is a single delete.
- Board cache generation must be preserved: the generation value used for invalidation must be carried in the cache entry so the cache's invalidation decision still works.
- Cache invalidation on workspace binding changes must be redirected from file deletion to the corresponding cache-namespace delete.
- Store tables:
  - Workspace bindings: primary key on story ID, unique constraint on workspace name; constraint violations map to the existing binding conflict error.
  - Cron mappings: primary key on task ID; mode enum check; updates use a fixed allow-list of column names.
  - Cron dispatches: primary key on round ID; a partial unique index allowing only one open round per task; reserve conflicts map to the existing dispatch conflict error.
  - Audit entries: primary key on entry ID; reversible/undone flags; the 500-entry cap trims by insertion order (row id), not by timestamp; undo claim is a transaction that checks the flag and predicate before updating; releasing an undo removes the timestamp rather than writing a null, so the API shape stays unchanged.
  - Story services: primary key on story ID, unique port; the union-typed process identifier is stored as a kind discriminator plus separate numeric and string columns and restored on read; stopped services keep their identifier for troubleshooting.
  - Workspace jobs: primary key on job ID; a partial unique index allowing only one running job per workspace, so the start conflict check is enforced by the database; the 50-job cap keeps running jobs but deletes the oldest non-running ones; restart recovery marks live processes orphaned and dead ones interrupted with the stage and exit-code reset that the current implementation performs.
  - Workspace job logs: child table with a physical foreign key and cascade delete; log lines stored as rows; per-job 5000-line cap.
- Relationships: `storyId` is a logical key across five tables (bindings, cron mappings, cron dispatches, audit entries, story services) with no physical foreign keys, because the true source of a Story lives in workspace local files and may disappear before the local record does. Task-to-mapping is likewise logical. Only job logs use a physical foreign key. Aggregation into the Snapshot continues in memory; no cross-table joins.
- Snapshot refresh semantics are unchanged: segment-based rebuild (`local` / `tapd`), force refresh, stale marking, single-flight de-duplication, and keeping the old TAPD segment when a forced remote fetch fails.
- Consequence to document: with an empty bindings table, the workspace-name-to-TAPD-ID fallback used when a Story does not declare its own ID will no longer auto-associate those stories. List this in the switch-over notes.
- Migrate in seven stages, each independently testable and revertible: database adapter and table creation with a backup of the old files; the three caches; the two smallest mapping stores; the cron stores; audit; the service registry; and finally the workspace initializer.
- Any raw SQLite constraint error must be mapped to the corresponding domain error before reaching a route.
- Preserve the startup recovery branches in tests with fixtures, even though a fresh empty database will not naturally contain running records; otherwise those code paths lose coverage.

## Testing Decisions

- A good test asserts external behavior only: the values returned by a store's public methods, the errors they raise, the persisted rows through the adapter, and the HTTP responses of routes. Tests must not assert on internal queue mechanics or on which SQL statement was used.
- The single seam is the injectable data directory on the database adapter; tests pass a temporary directory and reset the adapter between cases to avoid cross-test contamination.
- Extend existing store tests to cover the database-backed implementations; keep their current public API assertions and add cases for constraint conflicts, row-count caps, and recovery classification.
- Add adapter-level tests for transaction rollback, unique-constraint-to-domain-error mapping, and namespace-scoped cache deletion.
- Add a migration fixture that briefly opens the legacy JSON files in a temporary directory to verify that the backup step copies them before the empty database starts; no data import is performed.
- Prior art: the existing vitest suites for each store, the snapshot cache behavior suite, the board cache suite, and the repository candidates cache suite. These are the primary safety net; route-level tests verify that API contracts did not change.
- Do not test implementation details such as the serialization queue; a later refactor to a batching buffer must not require test changes.

## Out of Scope

- Importing any legacy JSON data into the new database; the database starts empty and old files are only backed up.
- Changing any URL, request body, response body, error code, or front-end behavior.
- Re-running the earlier structural refactor of the server entry point and route modules; that work is already complete.
- Changing the snapshot aggregation logic, the TAPD adapter, DevOps/GitLab integrations, or the harness job client.
- Changing the settings file or the control-panel token format.
- Changing caches owned by other tools inside workspaces; those remain read-only files on disk.
- Deleting or rewriting old JSON files in place; they are backed up, then renamed out of the way as part of switch-over.
- Adding an ORM, a DI container, or a new third-party dependency beyond Node's built-in SQLite.
- Replacing the in-process serialization queue with a batching buffer; this is deferred until measured.
- The in-memory connectivity cache stays in memory; it does not move to the database.

## Further Notes

- Switch-over list — data that will disappear with the empty database: workspace bindings (small but high-value; must be re-bound manually; also removes the TAPD-ID fallback for stories that do not declare their own ID), audit entries, story service registry, and cron mappings. Caches are derived data and rebuild automatically. The user-facing switch-over guide (data-directory shape, bootstrap order, legacy backup location and recovery, API-contract verification) is `docs/SQLite迁移切换说明.md` in ticket 08.
- At startup `initializeStorage()` in `apps/server/src/storage/database.ts` calls `backupLegacyJsonFiles()` before `getDatabase()`, so legacy JSON files are archived exactly once before any store is instantiated; repeated starts are idempotent.
- The `.tmp` debris in the data directory comes from the workspace initialization jobs file, not from the caches; the cache migration does not by itself fix that symptom. The initializer migration is the stage that does.
- The cache-to-database move is a shape-unification decision (one local DB), not a performance fix: the three JSON caches are small and were stable. Its value is a single storage form, transactional writes, and constant-cost per-key updates.
- The review that preceded this spec settled six points: keep the empty start (no import); keep caches in stage one as the smallest proof of the synchronous adapter; keep a single database; keep the serialization queue; keep the initializer stage last; and keep the queue rather than introducing a separate batching buffer for now.
- Stage naming is provisional; ticket granularity will be decided by `/to-tickets`. The stage sequence is a dependency chain, not a set of parallel slices.
- Work happens in a separate git worktree on a dedicated refactor branch; the original working directory contains unrelated uncommitted changes that must not be touched.
