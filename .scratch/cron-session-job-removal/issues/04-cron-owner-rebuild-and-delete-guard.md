# 04: 专属会话缺失状态机与删除会话提醒

**What to build:** 写路径（更新、启停、续期、派发、执行记录清理/查询、服务恢复）发现归属会话不在该 Story 的会话列表时，自动重建全新专属会话并改绑任务与映射，响应带 `rebuilt: true` 与新会话 ID；读路径（定时列表、快照、上下文卡、执行记录）不重建，只给任务返回 `ownerState: 'owner_missing'`（同步在共享契约中为 Cron 增加可选 `ownerState` 字段）；全部路径都不兜底主会话。删除会话接口在执行删除前反查归属映射：若该会话是某些任务的专属会话，返回受影响任务列表并要求显式确认后才删除，确认后不改绑任何其它会话。恢复流程对缺失 owner 先尝试重建再启用，重建失败保持暂停并报告。

**Blocked by:** 03

**Status:** resolved

- [x] 写路径缺失自动重建、读路径只标缺失（HTTP 接缝测试覆盖）
- [x] 定时列表/快照契约含 `ownerState`，不破坏既有字段
- [x] 删除专属会话需确认并返回受影响任务；确认后删除成功
- [x] 恢复流程先重建再启用或保持暂停
- [x] 任何路径均不落到主会话

## Comments

- 写路径重建（`CronService.resolveOwnerForWrite` / `rebuildOwnerSession`）：写路径只认真实映射的 owner（映射 → 显式传入 → 任务存量绑定），不再调用 `resolveSessionId`；发现已保存归属会话不在该 Story 会话列表时经 ACP 创建全新专属会话（临时名 `_creating-uuid`）→ `client.update` 改绑上游任务 → 保存映射（`ownerOrigin=console`、`ownerSessionName=cron-{taskId}`）→ 重命名为 `cron-{taskId}`；任一步失败清理新会话并抛 `CRON_OWNER_SESSION_MISSING`（409），不兜底主会话。覆盖更新/启停、续期、删除任务（重建后仍 204）、派发（重建后继续派发）、执行记录查询/批量删除（重建后以新 owner 查询/删除）。响应形状：`updateTask`→`{ taskId, updated: true, rebuilt?: true, ownerSessionId? }`；`renew`/执行记录删除结果附带 `rebuilt`/`ownerSessionId`；`dispatch` 附带 `rebuilt`/`ownerSessionId`。
- 读路径只标缺失：共享契约 `Cron` 新增可选 `ownerState: 'ok' | 'owner_missing'`（新增 `cronOwnerStateSchema` / `cronOwnerOriginSchema` 与 `CronOwnerState`/`CronOwnerOrigin` 类型），`StoryContextCardCron` 亦新增可选 `ownerState`；既有字段不变。`GET /api/v1/crons?storyId=` 按该 Story 每个任务各自的映射 owner 分别 `list` 并合并、缺失任务不查询只标 `ownerState: 'owner_missing'`；`snapshot.loadCronSnapshot` / `story-context-cards.ts` 同步（新增 `listSessionIds` 只读依赖，不调 `resolveSessionId`、不重建）；上下文卡把仅有映射、本地未收录的任务也并入合并。
- 删除会话守卫：新增 `routes/session-delete-guard.ts` 的 `registerSessionDeleteGuardRoutes`，注册 `DELETE /api/v1/stories/:storyId/sessions/:sessionId`：先反查 `findCronOwnerTasksForSession(mappings.list(), sessionId, storyId)`；命中且未带 `?confirm=true` 返回 409 `{ error: { code: 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED', message }, affectedTasks: [...], requiresConfirm: true }`；未命中或已确认则透传 `client.deleteSession(port, sessionId, cwd)`，确认后不改绑任何任务。说明：本分支尚无 WIP 中的 `routes/codebuddy-sessions.ts`；待其合入并为 DELETE 处理器时，开头调用同一 `findCronOwnerTasksForSession` 守卫函数即可复用同一语义。
- 恢复流程：`restoreCronOwners` 依赖新增可选 `api`（`startServer` 已传入同一 `CodeBuddyApi`）；owner 存在直接启用；owner 缺失先经 `ensureCronOwnerSession` 重建并改绑上游任务与映射（`ownerOrigin=console`）再启用并重命名；重建失败或缺少 ACP API 时保持暂停并记入 `failed` 与日志，不兜底主会话。
- 测试：`server.crons.test.ts` 新增写路径重建（启停/续期/删除/派发/执行记录查询与批量删除、重建失败 `CRON_OWNER_SESSION_MISSING`）、读路径 `ownerState`、删除会话守卫（未确认 409+受影响任务、确认后 200 且不改绑、非专属直接透传），并把「未绑定任务启用和编辑自动绑定主会话」的旧断言改为严格语义（409 `CRON_OWNER_INVALID` 且不调 `resolveSessionId`）；`snapshot.test.ts`、`server.agent-cards.test.ts` 更新注入用例并新增只标 `owner_missing` 用例；`cron-recovery.test.ts` 覆盖 owner 存在恢复、缺失重建后启用、重建失败保持暂停；`cron-owner.test.ts` 覆盖守卫纯函数与 owner 取值。
- 验证：`pnpm --filter @devtask/server typecheck`、`pnpm --filter @devtask/shared typecheck`、`pnpm lint`、服务端全量 `vitest run`（73 文件 / 573 通过 1 skipped）、web 全量 `vitest run`（25 文件 / 146 通过）。备注：`apps/web` 自身 `vue-tsc` 在既有缺失的 `useStoryAgentSession` 上本就报错，非本票引入。
