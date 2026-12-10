---
Status: ready-for-agent
Type: task
Blocked by: none
---

# T01 SQLite 配置表与共享 schema

在 SQLite 新建全局配置表，提供读写封装；shared 包新增初始化配置 schema；废弃 console-settings.json 的读取（不改业务读取端，留给 T02/T03）。

## Acceptance Criteria

- `apps/server/src/storage/database.ts` 的 SCHEMA_STATEMENTS 新增 `app_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`，并在迁移/建表路径中生效。
- 新增配置存储封装（如 `apps/server/src/settings/app-settings-store.ts`）：`get(key): Promise<string | undefined>`、`set(key, value): Promise<void>`、`getAll(): Promise<Record<string,string>>`，全部带 JSDoc（作用/参数/返回值）。
- `packages/shared/src/index.ts` 新增初始化配置相关 zod schema 与类型：`setupConfigSchema`（password 非空、mcpConfigPath、tapdWorkspaceId:number positive、workspacesRoot、devtaskSourceRoot、tapdOwner、cacheDirectory 选填、storyLauncher 枚举 app-hc|herdr|spawn）、`setupStatusSchema`（initialized:boolean）、`resetPasswordResultSchema` 等；遵循现有命名风格。
- 配置表优先于环境变量：新增统一读取函数（如 `resolveConfig(key, envFallback)`），从 DB 取值，空则回退环境变量/默认值。
- 后端单测覆盖：建表、读写、getAll、resolveConfig 的 DB 优先与回退。
- `pnpm --filter @devtask/server test` 与 `pnpm typecheck` 通过。

## Notes

- 不删除 `SettingsStore` / `console-settings.json` 文件本身（T03 处理接口切换），本 ticket 只新增表与读取能力。
- 密码明文存储（Q13）。
- Q17=B 不迁移旧 json。
