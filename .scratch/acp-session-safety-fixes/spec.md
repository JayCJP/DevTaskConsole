# ACP & Session 管理风险修复方案

Status: ready-for-agent

## 1. 风险汇总（基于代码 Review 与 OpenAPI / 实测约束）

### 1.1 高风险：切换历史会话时仍触发 `session/resume`，打断同连接上的在途对话

- **现状**：`apps/web/src/composables/useStoryAgentSession.ts` 中 `openSession` 的 JSDoc 注释明确要求「同一 ACP 连接上存在在途活动轮次时，不触发会打断在途 POST 的 `session/resume` / `session/load`，本次只读回放渲染，运行态恢复延后到在途轮次落定之后」，但代码实际只校验了目标 `sessionId` 自身是否被 `nodeStatus.tracked`。
- **后果**：在同一 Story 下会话 A 正在生成期间，用户切换到空闲历史会话 B，前端仍向共享 ACP 连接发出 `session/resume(B)`，导致上游终止或提前 EOF 会话 A 的 `session/prompt` SSE 流（实测进入 `unconfirmed` 或卡在 `preparing`）。

### 1.2 高风险：定时任务 ACP 调用绕开 `AcpConnectionOwner`，与单连接上限冲突

- **现状**：`apps/server/src/services/cron/cron-owner.ts` 中的 `createSessionViaAcp`、`primeCronOwnerSession`、`dispatchPromptViaAcp` 直接调用 `POST /api/v1/acp/connect` → `initialize` → `DELETE /api/v1/acp`，完全绕开了 `AcpConnectionOwner` 与 `AcpTurnManager`。
- **后果**：上游 `codebuddy --serve` 单实例实测仅允许 1 个 ACP 客户端连接（OpenAPI 亦声明 `503 连接数已达上限`）。当控制台已为该 Story 持有长连接（10 分钟空闲窗口或正在对话中）时，定时任务新建/重建/初始化/派发专属会话会撞上 `409`/`503` 或破坏控制台活动连接。

### 1.3 低风险：前端删除定时任务专属会话未处理 `409` 二次确认，也未明确提示当前活会话删除限制

- **现状**：后端 `DELETE /api/v1/stories/:storyId/sessions/:sessionId` 在命中定时任务专属会话且未传 `?confirm=true` 时返回 `409 CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED`（携带 `affectedTasks`）；此外 OpenAPI 规定删除当前活会话时上游会返回 `400`。前端 `useStoryAgentSession.ts` 的 `deleteSession` 与 `InstancesView.vue` 的 `confirmDelete` 未识别该 `409` 并提供 `?confirm=true` 二次确认闭环。

### 1.4 低风险（需注意勿误改的既有约束）

- `apps/server/src/services/acp-turn-manager.ts` 中 `session/cancel` 携带 `{ sessionId, turnId }`（OpenAPI 文档仅列出 `sessionId`），但 `apps/server/src/server.turn-cancel.test.ts:266` 明确断言 `params` 包含 `turnId`，且实测真机可用；本轮保持兼容、不破坏既有契约测试。
- `primeCronOwnerSession` 为绕过上游“空会话过滤”发送首条提示词，属于上游列表行为驱动的既定策略，本轮保留该功能，仅将其 ACP 通道纳入 `AcpConnectionOwner` 统一管理。

---

## 2. 开发方案

### 任务 A：前端 `openSession` 补齐同 Story 在途轮次守卫与延后恢复

- **修改文件**：
  - `apps/web/src/composables/useStoryAgentSession.ts`
  - `apps/web/src/composables/useStoryAgentSession.test.ts`
- **设计**：
  1. 新增 `hasActiveStoryTurn(storyId: string, excludeSessionId?: string): boolean`（或复用当前窗口状态 + `serverSessionStatus` + `turnExecutionBySession` + `streamingSessionKey`/`inFlightSendKey`）：判定同一 `storyId` 下是否存在**其他会话**的活动轮次（`running` / `waiting_permission` / `waiting_answer` / 在途发送）。
  2. 在 `openSession(storyId, sessionId, cwd)` 中，当 `hasActiveStoryTurn(storyId, sessionId)` 为 true 时：
     - 完成 `/replay`、`/cost`、`/status` 展示（只读安全）；
     - **跳过 `resumeSessionRuntime`**，把 `(storyId, sessionId)` 登记到 `deferredRuntimeResumes`（例如 `Map<string, { storyId: string; sessionId: string; cwd: string }>` 按 `storyId` 记录最新待恢复的目标会话，仅保留当前用户停留在视图中的目标）。
     - 确保延后恢复期间不错误标记 `settingsUnavailable = true`。
  3. 当该 `storyId` 下的在途轮次落定终态（`finalizeTerminalTracking`）且此时 `activeStoryId.value === storyId && activeSessionId.value === deferred.sessionId` 且已无其他活动轮次时，自动触发一次受 `openSequence` 保护的 `resumeSessionRuntime`，恢复配置与斜杠命令。
  4. 切换到另一个不同 `storyId` 的会话时不受影响（不同 Story 是独立进程与独立 ACP 连接）。
  5. 若用户离开该会话或删除会话或清理 Story，清理对应的 `deferredRuntimeResumes` 记录。

### 任务 B：后端 Cron ACP 调用统一接入 `AcpConnectionOwner` 与在途互斥守卫

- **修改文件**：
  - `apps/server/src/services/acp-turn-manager.ts`（新增只读方法 `hasActiveStoryTurn(storyId: string): boolean`）
  - `apps/server/src/services/cron/cron-owner.ts`
  - `apps/server/src/services/cron/cron-service.ts`
  - `apps/server/src/services/cron-recovery.ts`
  - `apps/server/src/server.ts`
  - 对应单测：`apps/server/src/services/cron/cron-owner.test.ts`、`apps/server/src/services/cron/cron-service.test.ts`、`apps/server/src/server.crons.test.ts`
- **设计**：
  1. 在 `AcpTurnManager` 增加 `hasActiveStoryTurn(storyId: string): boolean`：遍历 `sessionSlots`，若存在 `slot.active` 且所属 `storyId` 匹配、尚未 settled（或 `execution.state === 'unconfirmed'` 视需要可判定，主要保护 `running`/`waiting_*` 等未落定轮次），返回 `true`。
  2. 定义轻量 ACP 会话执行通道接口（例如 `AcpConnectionLease` / 可选注入 `connectionOwner?: Pick<AcpConnectionOwner, 'withConnection' | 'runWithConnection'>` 与 `isStoryAcpBusy?: (storyId: string) => boolean`）：
     - 在 `createSessionViaAcp`、`primeCronOwnerSession`、`dispatchPromptViaAcp`（以及 `ensureCronOwnerSession`）中支持可选注入 `acpChannel?: { connectionOwner?: ...; isStoryBusy?: ... }`。
     - 当提供了 `connectionOwner` 时：
       - 先校验 `isStoryBusy?.(service.storyId)`：若为 `true`（同一 Story 正有交互式 ACP 轮次在途），立即抛出带 `CRON_OWNER_BUSY` 语义的 `CronError(..., 409)`（或可识别忙错误），**不抢占连接、不中断在途流**。
       - 创建会话（`session/new`）走 `connectionOwner.runWithConnection(service.storyId, ...)`；
       - 激活与直发（`primeCronOwnerSession`、`dispatchPromptViaAcp`）走 `connectionOwner.withConnection(service.storyId, ...)`（`session/prompt` 不可自动重放）；
       - **不再自行调用 `POST /api/v1/acp/connect`、`initialize` 和 `DELETE /api/v1/acp`**（连接与生命周期由 `AcpConnectionOwner` 统一持有和回收）。
     - 当未传入 `connectionOwner` 时（兼容既有孤立单测），保留原 `connect → initialize → ... → DELETE` 行为。
  3. 在 `CronServiceDeps` 和 `CronRecoveryDeps` 增加可选 `connectionOwner` 与 `isStoryAcpBusy`（或 `turnManager` 回调），在 `apps/server/src/server.ts` 装配 `cronService` 与 `restoreCronOwners` 时注入 `acpConnectionOwner` 和 `() => acpTurnManager.hasActiveStoryTurn(storyId)`。
  4. 确认 `CronService.dispatchTask` 与 `runDispatch` 正确处理 `isStoryAcpBusy` 导致的 `CRON_OWNER_BUSY`（409）：若同步阶段检测到 `isStoryAcpBusy(storyId)` 为 `true`，同步直接抛出 `CronError(CRON_OWNER_BUSY_CODE, ..., 409)`。

### 任务 C：前端删除定时任务专属会话支持 `409` 二次确认

- **修改文件**：
  - `apps/web/src/composables/useStoryAgentSession.ts`
  - `apps/web/src/views/InstancesView.vue`
  - `apps/web/src/composables/useStoryAgentSession.test.ts`（及必要时的视图测试）
- **设计**：
  1. 在 `useStoryAgentSession.ts` 的 `deleteSession(storyId, sessionId, options?: { confirm?: boolean })` 中：
     - 支持 `options?.confirm` 时请求 `?confirm=true`；
     - 发起 `DELETE` 请求并解析返回体：若返回 `409` 且 `error.code === 'CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED'`，不直接只报泛化错误，而是返回结构化结果或暴露待确认信息（例如返回 `{ deleted: false, requiresConfirm: true, affectedTasks, message }`，同时保留向后兼容或让调用方 `InstancesView.vue` 处理）。
     - 注意检查现有 `deleteSession` 调用方和单测签名兼容性：目前 `deleteSession` 返回 `Promise<boolean>`。为不破坏现有调用方，可以：
       - 要么保持 `deleteSession(storyId, sessionId, options?: { confirm?: boolean })` 返回 `Promise<boolean>`，并在需要确认时通过传入回调 `onConfirmCronOwnerDelete` 或 `pendingDeleteConfirm` 状态（响应式 ref，含 `{ storyId, sessionId, affectedTasks, message }`）+ `confirmPendingDeleteSession()` 方法在 `InstancesView.vue` 弹出明确确认提示后调 `deleteSession(storyId, sessionId, { confirm: true })`；
       - 这样既完全兼容既有 `Promise<boolean>` 返回值与现有单测，又能让 `InstancesView.vue` 给出清晰交互确认！

---

## 3. 验证清单

- `pnpm typecheck`
- `pnpm lint`
- `pnpm --filter @devtask/server test`
- `pnpm --filter @devtask/web test`
