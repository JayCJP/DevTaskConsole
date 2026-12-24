# ACP 多会话切换调研与前后端交互重构方案

> 状态：已定稿（经过架构评审 + 两轮设计对齐）  
> 调研日期：2026-12-24  
> 参考契约：[docs/codebuddy-openapi.json](file:///D:/test-blanch/DevTaskConsole/docs/codebuddy-openapi.json)（v2.191.1）、[docs/实例管理页对话式工作台方案.md](file:///D:/test-blanch/DevTaskConsole/docs/实例管理页对话式工作台方案.md)、[GLOSSARY.md](file:///D:/test-blanch/DevTaskConsole/GLOSSARY.md)、[ADR-0001](file:///D:/test-blanch/DevTaskConsole/docs/adr/0001-node-sqlite-for-local-storage.md)、[ADR-0014](file:///D:/test-blanch/DevTaskConsole/docs/adr/0014-single-runner-per-data-directory.md)、[ADR-0016](file:///D:/test-blanch/DevTaskConsole/docs/adr/0016-single-active-acp-session-per-instance.md)  
> 调研方式：ego-browser 实时操作与 Network/CDP 抓包 + 上游实例（`127.0.0.1:60208`）直连探测 + 前后端源码逐行对照 Review

---

## 一、背景与复现现象

在实例管理页针对同一**实例**（`storyId=indicator1v1`，端口 `60208`）进行多会话操作时，用户遇到如下故障现象：

1. 两个会话同时表现为进行中状态：会话 1（`总结 README.md 的用途与结构`，`01a29df6-3f38-758f-bbf4-2bd2579976d8`）停留在「生成中 / 正在等待响应」，会话 2（`简要总结 README.md 的作用`，`01a29cb9-5695-7fd6-87f5-cee30785207f`）显示「执行中」。
2. 切到会话 2 发送「输出一个九九乘法表」并再次切换后，界面既未输出本次结果，甚至看不到刚刚发送的那条提问；会话 2 出现两条异常横幅：
   - 黄色横幅：`该会话正被其它客户端（如原生服务页）占用写入，此处发送将以「轻量投递」方式送达。`
   - 红色横幅：`结果待确认：连接中断时未收到明确终态，最后已知阶段 空闲（已持续 6 分 28 秒），不会自动重发`

### 实测抓包与上游取证结论

通过 ego-browser 监听浏览器 Network 与直连实例 `127.0.0.1:60208` 验证，得到以下关键事实：

1. **会话 1 早已在上游完成，但控制台卡在假执行态**
   - 直接查询 `127.0.0.1:60208/api/v1/sessions/01a29df6.../replay` 显示其 `01:05:42Z` 的轮次已于 `01:05:56Z` 完成输出，`snapshot.busy === false`。
   - 浏览器端 `GET .../01a29df6.../status` 返回 `tracked: false, connection.connected: false`，但前端画面仍停留在「正在等待响应 + 停止生成」；同时切换会话触发了两套重复的 `status` 与 `replay` 请求。
   - 点击「同步最新状态」时，`/status` 返回 `502`（Vite 代理 `127.0.0.1:7788` 异常），Node 后端发生重启（PID `20444` → `9224`），重启后 `/api/v1/console/session-status` 清空为 `{"sessions":[]}`。
2. **会话 2 的提问已到达上游但无回复，且前端回放把消息「吞掉」**
   - `127.0.0.1:60208` 的 `/replay` 明确记录了 `01:07:24Z` 的第一条「输出一个九九乘法表」（`messageId: 01a2a596-...`，有回复）和 `01:16:41.122Z` 的第二条「输出一个九九乘法表」（`messageId: 01a2a59f-...`，无任何 `agent_message_chunk` 或 `tool_call`，`snapshot.busy === false`）。
   - 前端收到的 `/replay` 响应实际包含这 **2 条**「输出一个九九乘法表」（11 条事件），但 DOM 中只渲染出 **1 条**。
   - 浏览器当时打开的原生服务页标签页指向的是 `60204`，**并没有外部客户端连接 `60208`**。
3. **当前代码的并发切换表现与耗时特征**
   - 当前工作区已包含 13 个未提交修改文件（新增 `reconcileActiveSessionWithServer`、`runSilentReconcile`、`syncActiveSession`、SSE 心跳看门狗、`isImmediateNotifyUpdate` 等）。
   - 刷新清除前端过期状态后重新按「会话 1 发长任务 → 1.5s 后切会话 2 → 发消息」复现：会话 1 运行中时会禁用会话 2 发送并提示「其他会话正在生成，当前会话暂不可发送（同一时间只允许一个生成轮次）」。
   - 但接口性能瓶颈明显：切换期间 `GET /sessions/live`（3.48s）、`GET /cost`（3.48s）、`GET /replay`（2.86s）均卡顿 **3 秒以上且同时返回**；延后触发的 `POST /acp`（`session/resume`）耗时 `5.13s`（返回约 `159KB` 的 `available_commands_update` 等 SSE 事件）。

---

## 二、协议视角校准与深层代码根因

对照 [docs/codebuddy-openapi.json](file:///D:/test-blanch/DevTaskConsole/docs/codebuddy-openapi.json)（v2.191.1），CodeBuddy Code 将交互划分为三套不同生命周期的 API 模型：

1. **ACP 交互协议（`/api/v1/acp/connect` + `/api/v1/acp`）**：面向 IDE / Web UI 的**单连接、有状态**协议。一个实例同一时间只有 1 个受管 `connectionId` 与 1 个写锁（writer），同一连接上并发向不同会话发 `session/resume` 与 `session/prompt` 会相互干扰（见 [实例管理页对话式工作台方案.md §8.5](file:///D:/test-blanch/DevTaskConsole/docs/实例管理页对话式工作台方案.md#L280)）。
2. **Sessions 辅助接口（`/api/v1/sessions/*`）**：提供只读列表、`/sessions/live`（**写入占位会话**与占用探测）、`/sessions/{id}/reply`（向外部活会话 inbox 投递回复，非活会话报 `409`，不建 ACP 轮次、无 SSE 输出流）、`/sessions/{id}/replay`（历史事件回放）。
3. **AgentJobs / Workers（`/api/v1/jobs`、`/api/v1/workers`）**：多进程/隔离 worktree 异步执行模型，才支持同工作区多任务并发执行。

### 协议契约 vs 真实上游 vs 现有代码的根因清单

| 维度                                | OpenAPI 契约 / 真实上游事实                                                                      | 现有代码实际行为（含未提交改动）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 导致的线上/测试问题                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| **Writer 占用归属 & 3h 缓存**       | `/sessions/live` 只返回 `{ sessionId, writerOccupied }`，无**写入归属**字段                      | [useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L2104-L2112) 用 `!isSessionGenerating()` 反推外部占用；[codebuddy-sessions.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/routes/codebuddy-sessions.ts#L173-L189) 给 `/live` 设了 **3 小时** TTL 缓存（[sessions-cache.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/aggregator/sessions-cache.ts#L7)）                                                                          | Node 自身持锁空闲或**结果待确认**时被误判为「外部占用」；外部抢占/释放后 `/live` 缓存长达 3h 不感知               |
| **`/reply` 轻量投递语义**           | `POST /sessions/{id}/reply` 仅返回 `{ delivered }`（或 `409`），无输出流与 `turnId`              | [InstancesView.vue](file:///D:/test-blanch/DevTaskConsole/apps/web/src/views/InstancesView.vue#L808-L815) 在 `writerOccupiedByExternal` 为真时路由到 `sendLightReply`                                                                                                                                                                                                                                                                                                                                                    | 误判外部占用后，正常提问走 `/reply`，脱离轮次状态机管理                                                           |
| **`/replay` 终态信号与缓存脱节**    | 真实 `/replay` 的 `events` **不含 `session_end`**，而在顶层返回 `snapshot: { busy, activeGoal }` | [codeBuddySessionReplaySchema](file:///D:/test-blanch/DevTaskConsole/packages/shared/src/index.ts#L512-L516) 剥离了 `snapshot`；`reconcileActiveSessionWithServer`（[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L1495-L1528)）与 [acp-turn-manager.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/services/acp-turn-manager.ts#L2135-L2142) 无 `session_end` 时只能收敛为 `unconfirmed`；`appendSessionReplayEvents` 也不更新 `snapshot` | 断链或 Node 重启后，已完成轮次无法靠 `/replay` 收敛，永久卡在**结果待确认**                                       |
| **`openSession` 残留假执行态**      | `/status` 返回 `tracked: false` 时代表后端无该轮次活动                                           | `openSession`（[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L2657-L2673)）在 `alreadyFresh` 时跳过重建；即使重建，`preserveLocalConversationFacts` 也会把旧 `executionState: 'running'` 回写到新桶                                                                                                                                                                                                                                                   | 切回已失踪/已完成的会话时，页面继续显示「正在等待响应 + 停止生成」                                                |
| **双发 `/status` + `/replay` 真因** | `createInstanceRouteSync` 已有防重守卫                                                           | `openSession` 置位 `activeSessionId` 后，[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L3899-L3910) 的 `watch([isStreaming, activeStoryId, activeSessionId])` 触发 `scheduleSilentReconcileTimer`（L1637），若 `lastTurnActivityBySession` 距今超过 25s 则算出 **`delay = 0ms`**，同 tick 立刻触发 `runSilentReconcile`（未与 `openSession` 互斥）                                                                                                    | 打开卡死会话瞬间必发两套 `/status` + `/replay`；叠加 `/cost`、`refreshLiveSession`、`session/resume` 并发冲击上游 |
| **接口 ~3.48s 集体卡顿真因**        | 上游 `60208` 单次 `/sessions/live` 实测仅 2.6ms                                                  | [server.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/server.ts#L641-L675) 的 `ensureStoryService` 每次都调用全量聚合 `snapshotProvider(false)` → `buildSnapshot()`，触发 `loadRuntimeSegment`（对各运行实例查 cron，单实例超时 `RUNTIME_TIMEOUT_MS = 3_000ms`）+ `codebuddy --version` + TAPD                                                                                                                                                                                                               | `/live`、`/cost`、`/replay`、`/acp` 全部被拖慢到 **3 秒以上**，导致前端切换频繁 `ERR_ABORTED`                     |
| **用户消息去重 & 前置吞消息**       | `UserMessageChunk` 带唯一 `messageId`                                                            | 1）`acp-events.ts` L1877-1885 用 `findLatestUserMessageByContent` 全历史文本匹配吞掉不同 `messageId`；<br>2）`sendPrompt`（L2985-2998）检查上一条非 `streaming` 助手消息之后是否同文（若上轮无回复则直接吞掉新发送）；<br>3）`sendLightReply`（L3381-3383）做全历史文本扫描                                                                                                                                                                                                                                              | 重复发送「输出一个九九乘法表」或上一轮无回复后重发，新消息在回放或发送瞬间即被吞掉                                |
| **`CronService` 共享连接未受控**    | **定时巡检** **专属会话**与**主会话**共用同一个 `AcpConnectionOwner`                             | [server.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/server.ts#L772,L1305) 将 `acpConnectionOwner` 注入 `CronService`；`cron-owner.ts`（L84, L304, L440）直接发 `session/resume` + `session/prompt`，**不经 `AcpTurnManager`**                                                                                                                                                                                                                                                                              | 定时任务跑在途时 `hasActiveStoryTurn` 仍为 `false`，主会话操作会直接打断定时任务或与 `activeSessionId` 状态漂移   |
| **Node 重启内存归零**               | dev 模式 `--watch` 或异常退出会重启进程（本次出现 `502` 与 `20444 → 9224`）                      | `AcpTurnManager` 与 `AcpConnectionOwner` 全在内存                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 重启后 `/console/session-status` 返回 `[]`，前后端状态分裂                                                        |

---

## 三、已定稿设计决策（交互边界与职责切分）

1. **单实例单激活会话模型（[ADR-0016](file:///D:/test-blanch/DevTaskConsole/docs/adr/0016-single-active-acp-session-per-instance.md)）**：每个**实例**同一时刻最多只有 1 个**激活会话**与 1 个在途**轮次**（含**定时巡检**互斥）；不引入客户端/服务端轮次排队，也不自动打断正在跑的轮次；同工作区真并发需求后续走 `/api/v1/jobs`。
2. **只读预览 vs 按需懒激活（彻底解除「看一眼其他会话就抢占/等 5 秒」）**：
   - 点击切换其它**主会话**默认只做**只读回放预览**（拉取 `/replay` 与 `/status`，**不发 `session/resume`**）。因此**一个会话进行中时，可以自由切去查看其它会话的历史回放与编辑草稿，而不激活它、也不打断后台进行中的轮次**；即使原轮次跑完，也不会自动后台接管预览中的会话（移除 `deferredRuntimeResumes` 的被动自动接管）。
   - 仅当用户在该会话**发送消息**、**修改设置**、**显式点击「激活此会话」**，或**当前实例尚无任何激活会话**时，才触发正式激活；界面清楚区分「当前激活会话」与「只读预览态」。
   - 为避免设置区与 `/` 菜单空白死锁：Node 按 `storyId` 缓存实例级能力元数据（模型/模式/配置项/可用命令，并从 `session/new` 响应流采集命令表），同时按 `storyId+sessionId` 记忆上次已知配置供只读预览瞬间渲染；实例完全空闲且本窗口未同步实时配置时，可后台低优先级异步做一次 `session/resume` 校准，或在发消息/改设置前由 Node 串行懒执行。
3. **外部 `/reply` 轻量投递保留但严格收口**：保留真实外部客户端占用（`writerOwner === 'external'` 且命中该**写入占位会话**）时的 `POST /sessions/{id}/reply`，只作只写追加投递，不创建本控制台轮次占位、不进入**结果待确认**状态机；`self` 与 `cron` 占用绝不走 `/reply`。
4. **多浏览器窗口独立视角**：不做跨窗口激活态 SSE 广播；各标签页各自保持当前视图与草稿，若另一窗口空闲期间切换激活了会话，当前窗口下次发消息/改设置时由 Node 懒切回（或遇到在途执行返回 `409 STORY_TURN_BUSY`）。
5. **本期交付范围**：聚焦 **P0 + P1** 落地修复与结构收敛；**P2（SQLite 持久化与重启异步校准）**作为后续独立演进阶段。

---

## 四、前后端数据交互调整方案

### 调整 0（P0）：消除 `ensureStoryService` 3s 全量快照阻塞与 `openSession` 双发

- **后端（[server.ts](file:///D:/test-blanch/DevTaskConsole/apps/server/src/server.ts#L641-L675)）**
  - `ensureStoryService(storyId)` 优先直接 `storyServiceSupervisor.inspect(storyId)`（运行中 0ms 直接返回）；仅当需要补查 `workspacePath` 时，调用轻量本地段 `pageDataProvider('instances', false)`（只跑 `loadLocalSegment`，不跑 `loadRuntimeSegment` 3s cron 探测、`codebuddy --version` 与 TAPD）。
- **前端（[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts) & [InstancesView.vue](file:///D:/test-blanch/DevTaskConsole/apps/web/src/views/InstancesView.vue)）**
  - 修复 `openSession` 置位 `activeSessionId` 触发 `watch` 立刻以 `delay = 0ms` 启动 `runSilentReconcile` 的问题：在 `openSession` 开始时先重置/刷新当前会话 `lastTurnActivityBySession` 或挂起 `silentReconcileTimer`（待 `openSession` 完成后再调度），并让 `openSession` 与 `runLockedSync` 互斥。
  - 移除 `InstancesView.vue` 在 `openSession` 时无条件并发的 `refreshLiveSession`（按需合并或降低并发）。

### 调整 1（P0）：Node 统一裁决 `writerOwner`，取消 `/sessions/live` 3 小时缓存

- **后端（`apps/server`）**
  - `codebuddy-sessions.ts` `/sessions/live` **取消 3 小时缓存**（改为实时探测或 1~2s 短 TTL 单飞），保证外部客户端抢占/释放实时可见。
  - `/sessions/live`（及 `/status`）由 Node 结合 `AcpConnectionOwner`、`AcpTurnManager` 与 `CronService` 占用状态返回：
    ```ts
    writerOwner: 'self' | 'external' | 'cron' | 'none'
    ```
  - 判定规则：
    1. `live.writerOccupied === false` → `'none'`；
    2. `CronService` 当前正在该 `storyId` 的 `live.sessionId` 执行 `dispatchPromptViaAcp` / `primeCronOwnerSession` → `'cron'`（前端禁止主会话发送并提示定时任务占用）；
    3. `acpTurnManager.hasActiveTurn(storyId, live.sessionId)` 为 true → `'self'`；
    4. 若仅是 `AcpConnectionOwner` 空闲持连接且 `lastActiveSessionId === live.sessionId`：需先校验连接有效（防外部抢占踢掉旧连接后句柄尚未报错期间的假 `'self'` 窗口），确认有效才返回 `'self'`，否则 `'external'`。
- **前端（`apps/web`）**
  - `writerOccupiedByExternal` 严格判断 `live.writerOwner === 'external' && live.sessionId === activeSessionId.value`。
  - 真实外部占用走 `sendLightReply` 时，明确提示仅向外部活会话追加投递、不创建本控制台轮次占位、不参与**结果待确认**状态机。

### 调整 2（P0）：补齐 `/replay` 的 `snapshot.busy` 终态收敛，防止缓存污染与假执行态

- **共享契约（[packages/shared/src/index.ts](file:///D:/test-blanch/DevTaskConsole/packages/shared/src/index.ts#L512-L516)）**
  - `codeBuddySessionReplaySchema` 保留可选 `snapshot: z.object({ busy: z.boolean().optional(), activeGoal: z.unknown().nullable().optional() }).optional()`。
- **缓存与服务端校准（`sessions-cache.ts` & `acp-turn-manager.ts`）**
  - `sessions-cache.ts`：只要 `appendSessionReplayEvents` 写入新事件或存在未终结轮次，清除缓存上的 `snapshot`；`/replay` 支持 `?fresh=1`（存在 `running/unconfirmed` 状态校准时穿透 3h 缓存）。
  - `acp-turn-manager.ts`：`runRecalibration` 严格守卫 `slot.active === turn`（禁止已退役轮次 `slot.retired` 用整会话 `snapshot.busy` 串台收敛）；当满足 **`snapshot.busy === false` 且（回放尾部已见本轮用户消息 OR 距 `startedAt/lastEventAt` 超过安全宽限如 8s）** 后：
    - 本轮用户消息之后已有助手输出/已结束工具调用 → 升级收敛为 `completed`（`reason: 'replay_snapshot_idle'`）；
    - 已过宽限且无任何助手输出 → 收敛为明确异常终态 `error`（「上游已空闲但未返回响应，请检查或手动重试」），**绝不自动重发**。
- **前端兜底清理（[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L2657-L2673)）**
  - `openSession` 收到 `nodeStatus?.tracked === false`（且无挂起 `inFlightSendKey`）时：**先清理 `bucket.executionState` / `managedAssistantId` / `turnExecutionBySession[key]` / `streamingSessionKey`**，再执行重建与 `preserveLocalConversationFacts`（禁止回写过期 `running` 态），并在无 `alreadyFresh` 豁免下结合 `/replay` 与 `snapshot.busy === false` 收尾过期占位与「停止生成」按钮。

### 调整 3（P0）：彻底修复三处重复文本吞消息逻辑

- **回放/事件合并（[acp-events.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/utils/acp-events.ts#L1877-L1885)）**
  - 文本对齐只匹配位于**最近一轮未落定尾部（上一条非 `streaming` 助手消息之后）**的本地乐观气泡：`isLocalUserMessageId(msg.id) && (!msg.messageId || msg.messageId.startsWith('light:'))`。
  - 允许真实 UUID `msgId` 替换合成 `light:` 前缀；凡已绑定不同真实 `messageId` 的消息绝不合并。
- **发送前置检查（[useStoryAgentSession.ts](file:///D:/test-blanch/DevTaskConsole/apps/web/src/composables/useStoryAgentSession.ts#L2985-L2998,L3381-L3383)）**
  - `sendPrompt` 仅检查是否存在尚未绑定 `messageId` 的本地同文乐观气泡（避免上轮无助手回复时误吞本次新发送）；`sendLightReply` 仅检查尾部未落定区间内的 `light-user-` 气泡，不再全历史扫描。

### 调整 4（P1）：只读切换 + 元数据缓存 + `AcpConnectionOwner` 统一串行队列与 Cron 互斥

- **实例级/会话级设置元数据缓存**
  - Node 侧按 `storyId` 缓存实例级可用能力元数据（`availableModels`, `availableModes`, `configOptions`, `availableCommands`，同步在 `session/new` 流中提取 `available_commands_update`），同时按 `storyId+sessionId` 记录最近已知的会话选型（`currentModelId` / `currentModeId`）。
  - 前端切换会话只读看 `/replay` 时由 `/status`（或轻量端点）直接带回上述设置与 `/` 菜单数据；若实例**完全空闲（无主会话轮次且无 Cron 在途）**且本窗口尚未同步该会话实时配置，再低优先级异步校验一次（不阻塞浏览、绝不在在途期间抢发）。
- **`AcpConnectionOwner` 统一串行队列与全链路互斥**
  - 在 `AcpConnectionOwner` 内维护每 `storyId` 的**唯一串行执行队列**、`activeSessionId`（连接释放/重建/代次变化时清空）与统一忙锁：
    - `session/new`、`session/resume`、`session/load`、`session/set_*` 与 `session/prompt` 全部受控；
    - **`CronService` / `cron-owner.ts`（`dispatchPromptViaAcp`、`createSessionViaAcp`、`primeCronOwnerSession`）接入同一把忙锁并同步更新 `activeSessionId`**：Cron 运行中主会话发消息/改设置返回 `409 STORY_TURN_BUSY`，主会话运行中 Cron 返回 `409 CRON_OWNER_BUSY`。
  - 前端在只读预览会话点击发送、修改设置或点击「激活此会话」时，由 Node 在该串行队列内先检查忙锁，空闲且 `targetSessionId !== activeSessionId` 时自动先执行 `session/resume(targetSessionId)` 再继续执行请求；若其他窗口或定时任务正在运行，直接返回 `409 STORY_TURN_BUSY`。

### 调整 5（P2 后续演进）：对齐 ADR-0001 / ADR-0014 的轻量轮次持久化

- **存储规范（[ADR-0001](file:///D:/test-blanch/DevTaskConsole/docs/adr/0001-node-sqlite-for-local-storage.md) / ADR-0004）**：仅在 `apps/server/src/storage/database.ts` 引入 `node:sqlite` 并保持 Store 方法 `async`；持久化 `storyId, sessionId, turnId, sendId, state, phase, startedAt, updatedAt`，**不落盘明文 `prompt`**。
- **启动恢复两步走（[ADR-0014](file:///D:/test-blanch/DevTaskConsole/docs/adr/0014-single-runner-per-data-directory.md)）**：
  1. `listen()` 后、`ready = true` 前：纯本地 SQLite 收敛，把遗留 `running / waiting_permission / waiting_answer` 轮次**标为 `unconfirmed`（内存态 `settled = true`）**加载进 `AcpTurnManager`（耗时 <10ms，且不阻塞 `restoreCronOwners`）；
  2. `ready = true` 且 `storyServiceSupervisor.recoverPersistedServices()` 恢复实例端口后：异步对恢复出来的 `unconfirmed` 轮次逐一调 `/sessions/{id}/replay` 结合 `snapshot.busy` 做终态校准并通过 SSE 广播。

---

## 五、本期落地顺序（P0 + P1）

1. **P0（止血与正确性）**：
   - `ensureStoryService` 脱离全量快照依赖（`inspect` + 轻量 `instances` 段）；
   - 修复 `openSession` + `scheduleSilentReconcileTimer(0ms)` 双发请求及 `openSession` 对 `tracked: false` 残留 `streaming` 的清理；
   - 修复 `acp-events.ts` + `sendPrompt` + `sendLightReply` 三处吞消息；
   - 取消 `/sessions/live` 3h 缓存、Node 落地 `writerOwner`、共享契约透传 `snapshot.busy` 并加安全宽限收敛。
2. **P1（单激活架构与只读预览）**：
   - `AcpConnectionOwner` 统一串行队列、`activeSessionId` 跟踪与 Cron 共享互斥；
   - 移除 `deferredRuntimeResumes` 被动接管，落地实例/会话元数据缓存、只读预览与按需懒 `session/resume` 激活。
