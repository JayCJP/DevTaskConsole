# 06: 定时巡检手动派发改 ACP 直发

**What to build:** 派发（HTTP PATCH/POST dispatch 与 MCP dispatch 工具）不再创建 Job、不调用上游创建 Job 接口；对专属会话执行 resume + prompt（ACP）并后台异步运行，HTTP 立即返回 202 与 `dispatchId`；归属会话正忙或 writer 被占用时返回明确冲突错误 `CRON_OWNER_BUSY`，不取消其它会话的生成、不建 Job、不兜底主会话；派发前按写路径规则处理缺失 owner（重建）。不持久化派发记录。

**Blocked by:** 03, 04

**Status:** resolved

- [x] 派发不再调用任何 Job 创建接口；HTTP 返回 202 + dispatchId
- [x] 专属会话被占用时返回 CRON_OWNER_BUSY（或专用错误码），不打断别人
- [x] MCP 派发行为一致
- [x] HTTP 接缝测试覆盖成功、占用冲突、缺失重建

## Comments

- 派发改 ACP 直发：`CronService.dispatchTask` 不再调用 `createJob` / `POST /api/v1/jobs`，删除 `createJob` 与 `extractJob` 引用。流程：定位任务 → `resolveOwnerForWrite`（写路径缺失专属会话时重建并改绑，不兜底主会话）→ 读 `GET /api/v1/sessions/live` 同步探测 `writerOccupied`（仅当被占用的正是目标专属会话才拒绝，其它会话被占用不影响）→ 立即返回回执并在后台异步 `dispatchPromptViaAcp`（connect → initialize → session/resume（带 sessionId+cwd）→ session/prompt → DELETE /api/v1/acp 释放 writer）。
- 回执形状：`{ taskId, storyId, dispatchId, ownerSessionId, rebuilt? }`，HTTP `POST /api/v1/crons/:taskId/dispatch` 返回 **202**（不落任何派发记录、不建 Job）。`dispatchId = randomUUID()` 仅作回执/排障，不持久化。
- 占用冲突：同步探测命中时直接抛 `CronError('CRON_OWNER_BUSY', '专属会话正忙（writer 被占用），请稍后重试。', 409)`，不发起 resume/prompt、不取消其它会话、不建 Job、不兜底主会话；并发窗口下后台 resume 返回 409/busy 时通过 `CronService.pendingDispatchConflicts`（短暂内存标记，路由 `waitForDispatchConflict` 最多等 120ms）把本次回执改写为 409 `CRON_OWNER_BUSY`。
- 新增 `services/cron/cron-owner.ts` 导出 `dispatchPromptViaAcp`、`isCronOwnerSessionBusy`、`CRON_OWNER_BUSY_CODE`；`acpJsonRpc` 支持可选超时（dispatch 全程 30s）。
- MCP `dispatch_cron` 走同一 `CronService.dispatchTask`，行为与 HTTP 一致（返回 dispatchId/ownerSessionId，不再返回 jobId/sessionId）；工具描述同步更新。
- 前端文案同步：`useCronActions.dispatch` 成功提示改「到专属会话」、失败兜底改「派发失败」（服务端 409 message 原样展示「专属会话正忙…」）；`useConsole.dispatchCron` 确认文案与 shared `cronDispatchRequestSchema` 注释更新为专属会话直发，不再提 StoryRound Job。
- 测试：`server.crons.test.ts` 覆盖 HTTP 202+dispatchId+ACP 序号与参数、不调 `/api/v1/jobs`、writerOccupied 409 CRON_OWNER_BUSY（不 resume/prompt/cancel/不建 Job/不兜底）、resume 409 冲突 409、缺失 owner 重建后派发 202 `rebuilt:true` 到新会话、多任务各自派发到各自专属会话不串号、重复派发各有独立 dispatchId；`cron-service.test.ts` 更新 ACP 直发用例与占用 409 用例；`cron-owner.test.ts` 新增 `dispatchPromptViaAcp`（顺序/参数/error 仍断开）与 `isCronOwnerSessionBusy` 单测；`server.agent-mcp.test.ts` 更新 MCP 派发断言为 dispatchId 回执（无 jobId/sessionId）。
- 验证：`pnpm --filter @devtask/server typecheck` 通过；`pnpm --filter @devtask/server exec vitest run` 73 文件 / 591 通过 1 skipped；`pnpm lint` 通过；`pnpm --filter @devtask/web typecheck` 仍为既有 InstancesView 缺失 useStoryAgentSession 等模块的报错（非本票引入，票 04 已记录）。
