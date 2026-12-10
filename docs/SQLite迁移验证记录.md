# SQLite 迁移全链路验证记录

对应 ticket 09（`.scratch/sqlite-storage-migration/issues/09-integration-verification.md`），在集成分支 `refactor/sqlite-storage`（tip `5a77695`）的独立 worktree 中执行。验证日期：2026-12-08。环境：Node `v22.20.0`、pnpm `11.22.0`、Windows 11。

## 一、自动化验证

| 项目            | 命令                                    | 结果                                                                                                                                                                                    |
| --------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 完整测试套件    | `pnpm test`                             | server `54 files / 390 passed / 1 skipped`；web `8 files / 54 passed`；全部通过                                                                                                         |
| 类型检查        | `pnpm typecheck`                        | shared / server / web 三包全部通过                                                                                                                                                      |
| 代码规范        | `pnpm lint`                             | 0 error、1 warning（`apps/web/src/views/InstancesView.vue:598` 的 `vue/no-v-html`，迁移前既有，与本次改动无关）                                                                         |
| 全仓库格式检查  | `pnpm format:check`                     | 不通过：206 个既有文件存在 Prettier 差异（含大量迁移前文件）。这是仓库基线状态，pre-commit 采用 `lint-staged` 只校验暂存文件，提交路径不受影响；本 ticket 不改动这 206 个文件，避免噪声 |
| pre-commit 钩子 | 真实 `git commit`（不传 `--no-verify`） | 钩子正常触发，`pnpm lint-staged` 对暂存的验证文档执行 Prettier；提交成功（详见文末提交记录）                                                                                            |

用例数对照：迁移前基线为 54 files / 390 passed / 1 skipped，本次结果完全一致，未低于基线。测试套件中关键迁移回归包括：`storage/database.test.ts`（备份、事务、约束映射）、`cache/db-cache.test.ts`（三类缓存 DB 读写与按命名空间删除）、`aggregator/board-cache.test.ts`（generation 失效）、`aggregator/snapshot-cache-behavior.test.ts` 与 `snapshot-cache-provider.test.ts`（强制全量、分段刷新、远端失败保留旧段）、`workspaces/bindings.test.ts`（绑定冲突与看板失效）、`services/story-service-supervisor.test.ts`（服务启停与端口冲突）、`services/cron-dispatch.test.ts` 与 `server.crons.test.ts`（派发冲突、停服暂停/恢复）、`workspaces/initializer.persistence.test.ts`（续跑前置条件、崩溃恢复、日志行存储）。

## 二、手工验证

临时脚本（不在仓库内）以 `tsx` 运行，直接调用生产模块（`initializeStorage`、`BoardCache`、`SnapshotCache`、`createCachedSnapshotProvider`），共 24 项断言全部通过：

1. **旧 JSON 备份与建库**：在临时数据目录造 10 个旧 JSON，调用 `initializeStorage()`（与 `server.ts:453` 启动 seam 一致）后：10 个文件全部复制到 `backup/<时间戳>/`，原文件改名为 `<原名>.switched`，`devtask.db` 生成且 WAL 伴随文件存在；再次调用不再产生新备份，数据库单例复用；`sqlite_master` 中 10 张业务/缓存表齐备。
2. **快照强制全量与按段刷新**：真实 `SnapshotCache`（DB 存储）+ `createCachedSnapshotProvider`，`provider(true)` 向构建器透传 `force=true` 并写回缓存；`provider(false, ['local'])` 透传 `segments=local`、`force=false`，TAPD 段保持旧值；远端失败场景（构建器返回缓存的 TAPD 段、`rebuilt.tapd=false`）写回后旧 TAPD 段保留。
3. **工作区绑定变更后看板失效**：`BoardCache.write()` 后 `read()` 命中；`invalidate()` 后 generation 从 N 递增到 N+1，旧条目不再命中，但条目仍留在 DB（按设计更新 generation，而非删除行），其它 key 的条目保留。
4. **三类缓存走 DB**：对 `snapshot` / `board` / `candidates` 三个 namespace 分别 `writeCacheEntry()` + `readCacheEntry()` 成功；快照数据目录与启动验证的数据目录中均无 `*-cache.json` 文件产生。
5. **服务启停、定时巡检、初始化续跑**：由现有测试覆盖（上文列出的用例），本轮完整测试套件全部通过，无需额外手工起进程。

## 三、结论

迁移后的全链路行为与迁移前一致：测试与类型检查全绿且用例数不低于基线；备份、建库、缓存失效、强制/分段刷新、远端失败兜底等手工验证项全部通过；pre-commit 钩子正常。`pnpm format:check` 的全仓库差异为迁移前既有基线，不属于本 ticket 引入，也未在提交路径触发。可合入集成分支。
