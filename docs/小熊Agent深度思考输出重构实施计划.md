# 小熊 Agent 深度思考输出重构 · 团队实施计划

> 输入方案：`docs/小熊Agent深度思考与SDK全类型输出开发方案.md`（v3 评审修订版）
> 目标：按方案 M1–M4 实施代码改造，并由 QA 使用 `web-qa-flow` 完成端到端测试。
> 工作区：`d:\test-blanch\DevTaskConsole`（主分支 `main`，当前存在他人未提交改动，见 §5 约束）。

---

## 1. 团队分工与文件所有权

| 角色             | 名称           | 负责范围                                                                                           | 禁止触碰                               |
| ---------------- | -------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Lead（主 agent） | team-lead      | 契约协调、集成校验、文档、最终验收                                                                 | 不直接代写子 agent 负责的代码          |
| 后端开发         | `backend-dev`  | `packages/shared/src/index.ts`、`apps/server/src/**`（settings / agent / storage / routes / 测试） | `apps/web/**`                          |
| 前端开发         | `frontend-dev` | `apps/web/src/**`（composables / utils / components / views / 测试）                               | `packages/shared/**`、`apps/server/**` |
| 测试             | `qa-tester`    | `web-qa-flow` 测试流程、`.docs/web-qa-flow/<run-id>/` 与 `~/.web-qa-flow/runs/...`                 | 源码（只读被测代码）                   |

依赖顺序：**backend-dev 先冻结 `packages/shared` 契约并 SendMessage 通知 frontend-dev**；frontend-dev 先做不依赖新契约的独立基础件，收到通知后接入协议改造。开发完成且全量校验通过后，再启动 qa-tester。

---

## 2. 任务清单

### 后端（backend-dev）

| 任务              | 内容                                                                                                                                                                                                                                                                                                                                                                                                                     | 主要文件                                                                                                                             | 完成标准                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| B1 契约冻结       | 按方案 2.2.1/2.3.1 重写 `packages/shared`：`agentPartStatusSchema`、7 种 part schema、`agentMessagePartSchema`、`agentMessageSchema`（`parts` 必填，删 `content`/`contentBlocks`/`toolCalls`）、`AgentToolCall.elapsedSeconds?`、6 类 SSE 事件 schema 与联合、`collectMessageToolCalls`/`collectMessageText`、导出类型；删旧 `agentContentBlock*` 与旧事件 schema/类型                                                   | `packages/shared/src/index.ts`                                                                                                       | 契约完成即 SendMessage 通知 `frontend-dev`                                             |
| B2 SDK 全类型消费 | `runtime.ts`/`agent-config.ts` 透传 `thinking`（`agentThinkingMode`，默认 `adaptive`）；`orchestrator.ts` 按方案 3.2/4 实现：`ActiveTurnState.parts`、`upsertPart`/`emitPartDelta`/`closeReasoning`、`stream_event` 6 类 + delta 4 类、`assistant` 全 ContentBlock、`user` tool_result/image、`system`（init/compact/status/task_*）、`tool_progress`/`error`/`result`、审批并入 `part`、终态闭合落盘且终态后不再发 part | `apps/server/src/agent/runtime.ts`、`apps/server/src/agent/orchestrator.ts`、`apps/server/src/settings/agent-config.ts`              | 事件 schema 全部通过校验；fake runtime 回放覆盖全类型                                  |
| B3 持久化与路由   | `agent_messages` 重建（仅 `parts_json`、`cited_cards_json`、`status`、`created_at`），`ensureAgentMessagesPartsSchema` 幂等迁移（旧库丢弃旧消息）；`agent-sessions-store.ts` 读写/恢复扫描/体积保护（reasoning 截断、超大 base64 图片替换 notice）；`routes/agent-sessions.ts` 透传新事件                                                                                                                                | `apps/server/src/storage/database.ts`、`apps/server/src/storage/agent-sessions-store.ts`、`apps/server/src/routes/agent-sessions.ts` | 迁移幂等；store 读写测试通过                                                           |
| B4 后端测试       | 按方案 3.5/7.1 重写/新增 server 测试断言（旧事件断言全部改为新协议）；保留并适配工作区已有 `tool-policy.ts` / `server.agent-runtime.test.ts` 未提交改动                                                                                                                                                                                                                                                                  | `apps/server/src/**/*.test.ts`                                                                                                       | `pnpm --filter @devtask/server typecheck` 与 `pnpm --filter @devtask/server test` 通过 |

### 前端（frontend-dev）

| 任务                  | 内容                                                                                                                                                                                                                                                                                                                                           | 主要文件                                                                                                                                  | 完成标准                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| F1 独立基础件         | `formatDuration`（`format-time.ts`）、`agent-tool-icon.ts`（含未知兜底、工具名归一化对齐）、`ReasoningBlock.vue`（状态机/折叠/redacted/aria/reduced-motion）、`agent-parts.ts`（`upsertPart`/`appendPartDelta` 占位兜底/`toolCallsOf`/`isInteractiveToolCall`/`partitionToolCalls`/`buildRenderItems`/`finalizeLocallyAbortedTurn`）及对应单测 | `apps/web/src/utils/{format-time,agent-tool-icon,agent-parts}.ts` 及 `.test.ts`、`apps/web/src/components/chat/ReasoningBlock.vue` + test | 独立单测通过                                                                     |
| F2 协议接入与视图模型 | `useBearAgent.ts`：`applySseEvent` 接入 6 类事件、`recomputeMessageTurnStatus`、`resolveApproval` 乐观回写、删除本地合成 `turn_aborted` 与旧事件分支、加载/终止兜底；`agent-elx.ts`/`chat-view-model.ts` 适配 `parts`                                                                                                                          | `apps/web/src/composables/useBearAgent.ts`、`apps/web/src/utils/agent-elx.ts`、`apps/web/src/utils/chat-view-model.ts`                    | `useBearAgent.test.ts`/`agent-elx.test.ts` 通过                                  |
| F3 组件与页面         | `AgentMessageParts.vue`（computed + OpenUI 兜底 memo，仅 emit `openui-action`）、`AgentImagePart.vue`、`AgentTaskPart.vue`、`AgentNoticeRow.vue`；增强 `ThoughtChain.vue`（保留既有 DOM/类名与测试兼容，新增 icon/耗时）、`AgentThoughtChain.vue`；`AgentView.vue` 按方案 5.4.5 迁移对照表改造（loading 占位、审批卡保留、OpenUI 兜底）        | `apps/web/src/components/{chat,agent}/*`、`apps/web/src/views/AgentView.vue`                                                              | 模板分支 ≤2（否则 computed/子组件）；OpenUI 行为不回退                           |
| F4 前端测试           | 按方案 7.2 新增/重写测试；不新增 `AgentView` 组件级单测（以纯函数单测 + 手工验收覆盖）                                                                                                                                                                                                                                                         | `apps/web/src/**/*.test.ts`                                                                                                               | `pnpm --filter @devtask/web typecheck` 与 `pnpm --filter @devtask/web test` 通过 |

### QA（qa-tester）

| 任务                | 内容                                                                                                                                                                                                                                                    | 完成标准                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Q1 web-qa-flow 测试 | 在本地开发环境启动后端 `7788` + 前端 `5432`，按 `web-qa-flow` 8 阶段规程对 `/agent` 新输出（深度思考折叠、工具轨迹 icon、结果块、审批、OpenUI 兜底、历史回显、停止/中断）执行可测试性评估、方案与用例设计、浏览器自动化（`ego-browser`）与缺陷/报告输出 | 文档输出到 `.docs/web-qa-flow/<run-id>/`；重型证据输出到 `~/.web-qa-flow/runs/...`；无执行证据不标 `PASS` |

---

## 3. 协作与同步机制

1. Lead 创建团队 `bear-agent-parts` 与上述任务，分派 owner。
2. `backend-dev` 完成 B1 后立刻 `SendMessage` 通知 `frontend-dev`（内容：shared 契约已完成，可接入）。
3. `frontend-dev` 先做 F1 独立件；收到通知后继续 F2/F3/F4；若发现契约缺口，直接 `SendMessage` 给 `backend-dev` 并同步 Lead。
4. 若双方修改冲突：以文件所有权为准，各自只改自己负责的目录；`packages/shared` 仅 `backend-dev` 可改。
5. 开发完成且各自 typecheck/test 通过后，Lead 执行集成校验（§4），再启动 `qa-tester`。
6. 收尾：更新相关文档、`graphify update .`（如可用）、汇总验收结果。

---

## 4. 验证命令

```bash
# 后端
pnpm --filter @devtask/server typecheck
pnpm --filter @devtask/server test

# 前端
pnpm --filter @devtask/web typecheck
pnpm --filter @devtask/web test

# 全量（集成阶段）
pnpm lint
pnpm typecheck
pnpm test

# 本地运行（QA）
pnpm dev            # web: http://localhost:5432  server: 127.0.0.1:7788
```

- 本地登录令牌由服务首次启动生成于 `%LOCALAPPDATA%\DevTaskConsole\control-panel-token`（QA 运行时读取，严禁写入报告/日志明文）。
- 若 `pnpm dev` 因端口占用或数据目录状态异常，QA 记录环境阻塞并继续可执行部分，不得伪造执行结果。

---

## 5. 约束与风险提示

- **保留他人未提交改动**：`apps/server/src/agent/tool-policy.ts`、`apps/server/src/server.agent-runtime.test.ts`（修改）与 `apps/server/src/agent/tool-policy.test.ts`（新增）为工作区既有改动，不得回退；相关审批用例需按现有 `NATIVE_LOCAL_AUTO_TOOLS`（Bash/Write/Edit/MultiEdit/NotebookEdit 自动放行 `local_low`）与 `WebFetch` 只读自动放行适配。
- **不兼容历史消息**：`agent_messages` 迁移丢弃旧消息（发布说明需声明）；不要写历史归一化兼容代码。
- **Open UI 不动**：`apps/web/src/lib/openui/library.ts`、`openui.spec.json`、`openui-actions.ts`、`AgentOpenUiBlock.vue` 渲染逻辑、后端 `openui-spec.ts`、`isDisplayTool`/`buildOpenUiLangForToolResult` 保持；仅将输入来源改为 `openui` part，text 兜底判定收敛到 `AgentMessageParts`。
- **审批链路**：后端 `submitApprovalDecision` → `resolveApproval` 决策逻辑与 `AgentApprovalCard.vue` 不改；审批卡仍由 `AgentView` 渲染。
- **不复用实例页组件**：不得 import `SessionThoughtChain.vue` / `acp-events.ts`；icon 语义在 `agent-tool-icon.ts` 独立实现。
- **编码规范**：JSDoc 注释、async/await 配 try/catch、复杂逻辑注释、hooks 命名 `use*`、模板条件超过 2 个改 computed/子组件。
- **提交约束**：不跳过 pre-commit hooks；合并冲突不自动解决。
- **QA 授权边界**：仅在本机本地开发环境（`localhost:5432` / `127.0.0.1:7788`）操作；允许登录本地控制台、创建/删除本地测试会话；禁止触发真实发布/部署/Git 写操作以及对外部系统（TAPD/GitLab/DevOps）的写操作；如遇真实账号/API Key 缺失导致真实模型流不可测，按 `web-qa-flow` 规则记录阻塞，不伪造结果。

---

## 6. 交付物

1. 代码：`packages/shared`、`apps/server`、`apps/web` 按方案改造并通过各自 typecheck/test。
2. 文档：主方案文档（v3）、本实施计划、`web-qa-flow` 产出的测试方案/用例/缺陷/报告。
3. 验收摘要：变更文件清单、测试命令结果、QA 结论（真实执行证据为准）。

---

## 7. 执行结果与 QA 记录（2026-12-19）

### 7.1 开发与校验

- 团队 `bear-agent-parts`：B1 契约（lead）+ B2/B3/B4 后端（backend-dev）+ F1–F4 前端（frontend-dev），全部完成。
- 集成校验：根级 `pnpm typecheck` 通过；`pnpm lint` 0 error（仅 `slash-keyboard.test.ts` 既有 2 条 warning）；`pnpm test` 全绿（server 650、web 329；修复前 645/324）。
- 既有未提交改动（`apps/server/src/agent/tool-policy.ts`、`server.agent-runtime.test.ts`、`tool-policy.test.ts`）保留未回退。

### 7.2 QA（web-qa-flow）

| run-id                                           | 目的                   | 结果                                                                                                                                                                                                                  |
| ------------------------------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261219-1345-bear-agent-thinking-parts`        | 首轮端到端测试         | `FAIL`：PASS 11 / FAIL 2（TC-05、TC-08）/ NOT_RUN 3；4 个产品缺陷：BUG-01（P2 总览文案）、BUG-02（P2 重复 reasoning）、BUG-03（P2 停止后 reasoning 仍 done）、BUG-04（P3 拒绝节点标题/空 action）；旧 BUG-05 复核撤销 |
| `20261219-1448-bear-agent-thinking-parts-retest` | 修复后按原测试 ID 回归 | `PASS`：PASS 13 / FAIL 0 / BLOCKED 0 / NOT_RUN 3（TC-04 redacted、TC-06b OpenUI ApprovalCard 动作、TC-13 image/task/notice 模型未产出）；BUG-01..04 全部 Fixed                                                        |

- 首轮文档：`.docs/web-qa-flow/20261219-1345-bear-agent-thinking-parts/`；证据：`C:/Users/Intel/.web-qa-flow/runs/DevTaskConsole/20261219-1345-bear-agent-thinking-parts/`。
- 复测文档：`.docs/web-qa-flow/20261219-1448-bear-agent-thinking-parts-retest/`；证据：`C:/Users/Intel/.web-qa-flow/runs/DevTaskConsole/20261219-1448-bear-agent-thinking-parts-retest/`（原 run 只读未改写）。
- 残余风险：TC-05 的 N>1 多项合并组文案、TC-08 的 task `stopped`、TC-04/06b/13 真实流未触发（由后端单测与源码覆盖说明）；OBS-R01..R05 观察项非缺陷。
- 测后恢复：仅删除 `qa-` 会话，基线维持既有 3 个会话 / `agent_messages` 0 行；前端 5432 / 后端 7788 健康。
