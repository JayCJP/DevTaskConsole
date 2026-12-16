# 定时任务与实例 Session 统一重构方案（去 Job 化）

> 状态：**评估/方案（未实施；2026-12-16 用户已拍板 Q1–Q7，见 §4.4）**
> 合并自：`docs/定时任务专属Session方案.md` + `docs/定时任务模块重构评审.md`，并新增 **实例 Session 化 / 去除 Job 相关的接口平替评估** 与统一重构设计。
> 背景：实例管理页已改为以 CodeBuddy **Sessions + ACP** 为主的人机对话工作台（见 `docs/实例管理页对话式工作台方案.md`）。本方案把「定时任务（scheduled task）」与「实例对话」统一到 Session 模型，评估拆除 Job 体系的可行性，并给出重构路线。

## 0. 总览与目标

| 目标                     | 说明                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| G1 一任务一专属 Session  | 每个定时任务绑定自己的 owner session，执行记录归属该 session；不打断、不混淆主会话             |
| G2 去除 Job 相关         | 实例页/收件箱/快照/上下文卡/定时派发/前端状态里不再依赖 CodeBuddy AgentJobs 接口               |
| G3 统一 Session 生命周期 | 会话创建/恢复/重命名/删除/置顶/历史回放/实时流全部走 Sessions + ACP                            |
| G4 结构重构              | 定时任务模块去重（HTTP 路由 + MCP 工具两套并行实现收成用例层）；DI 收口；前端抽领域 composable |

**关键结论（先说）**：Job 接口**大部分**能被 Sessions + ACP 平替，但有 **8 类无法直接平替**（见 §3.2），去 Job 前必须对这几类给出替代设计或明确放弃；建议分「平替驱除 → 不可平替项重定义 → 结构重构」三步走。

---

## 第一部分：定时任务专属 Session（G1）

### 1.1 Review 结论

**需要调整。** 现状有多个路径会把定时任务的 **owner session 落到实例页的「当前活会话 / 最近活跃会话」**——也就是用户正在对话的主会话：

- daemon 调度触发的**执行记录（scheduled task executions）挂在 owner session 上**；
- 若 owner session = 主会话，执行记录会混进主会话，且定时任务运行时可能占用该会话 ACP writer，与用户对话冲突（`sessions/live.writerOccupied`）。

这对应需求规格 M4-18 / M4-22 的原则（「每个 scheduled task 绑定一个持久专属 owner session，不复用 StoryRound 会话」「禁止多个 task 共用会话上下文」）—— 但当前实现默认走了 `resolveSessionId` 的兜底，没有把「专属」落实。

### 1.2 事实（当前代码）

| #   | 事实                                                                                                                                                                      | 位置                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| F1  | `resolveSessionId(port, cwd, preferred?)` 优先级：**显式 preferred 且仍属于该工作区 → 当前活会话(`/sessions/live`) → 最近活跃会话**；都没有才 409                         | `apps/server/src/services/scheduled-tasks.ts`                                 |
| F2  | 创建定时任务 `POST /api/v1/crons` 调 `resolveSessionId(..., body.data.ownerSessionId)`；前端 `submitCronEditor` 创建时**不传 ownerSessionId** → 命中 F1 的活会话/最近会话 | `apps/server/src/routes/crons.ts`、`apps/web/src/composables/useConsole.ts`   |
| F3  | 前端创建弹层 `CronEditorDialog` 没有 owner session 的选择/展示；只提交 `{storyId, cron, prompt, mode, durable, expiryDays}`                                               | `CronEditorDialog.vue`、`useConsole.ts`                                       |
| F4  | `ScheduledTaskClient.create` 把 `ownerSessionId` 映射为上游 payload 的 **`sessionId`**；即 scheduled task 的 `sessionId` 就是 owner session                               | `services/scheduled-tasks.ts`                                                 |
| F5  | 启停/改调度/删除/续期/派发都走 `resolveSessionId(..., 已有 owner)`——owner 有效时保留；**但 owner 失效（被删）时静默兜底到活会话/最近会话（=主会话）**                     | `routes/crons.ts`                                                             |
| F6  | 服务恢复 `restoreCronOwners` 只在 `pausedByServiceStop=true` 时恢复，恢复前校验 owner 仍在该工作区 session 中，不存在则跳过（不兜底，这点对）                             | `services/cron-recovery.ts`                                                   |
| F7  | 执行记录按 session 过滤：`listExecutions(port, taskId, { sessionId })`；daemon 产生的执行记录也归属 scheduled task 的 `sessionId`                                         | `routes/crons.ts`、OpenAPI `ScheduledTaskExecution.sessionId`                 |
| F8  | 定时任务列表每 Story **只取第一个** cron 的 owner 去 `list(port, { sessionId })` → 多任务串号/漏                                                                          | `aggregator/snapshot.ts`、`routes/crons.ts`、`agent/devtask-mcp-tools-ops.ts` |
| F9  | 派发 `POST /crons/:taskId/dispatch` 用 `createJob` → `POST /api/v1/jobs`，**不传 `sourceSessionId`**，Job 由上游开自己的 session（独立于 owner）                          | `routes/crons.ts`                                                             |
| F10 | `cron_mappings` 持久化 `taskId → storyId, owner_session_id, mode, paused_by_service_stop`；无「专属会话是否由控制台创建」标记                                             | `aggregator/cron-data.ts`                                                     |
| F11 | 实例页会话列表现列出该 Story 所有 session（含 cron owner），无「定时任务」标识；Job 折叠区仍列出 jobs 并点 `job.sessionId` 打开                                           | `views/InstancesView.vue`                                                     |

### 1.3 风险分级

| 级别   | 问题                                                 | 后果                                                   |
| ------ | ---------------------------------------------------- | ------------------------------------------------------ |
| **P0** | 创建任务默认 owner=活会话/最近会话（多为**主会话**） | 触发执行记录写进主会话，打断/污染主会话，可能争 writer |
| **P0** | owner 被删后写路径静默兜底到主会话                   | 任务悄悄迁到主会话，用户无感知                         |
| **P1** | 多任务共享「第一个 cron 的 owner」过滤（F8）         | 列表/执行记录串号                                      |
| **P1** | 没有「为任务创建专属会话」的能力                     | 控制台新建任务没有专属会话来源                         |
| **P2** | 实例页分不清哪些 session 属于定时任务                | 人机对话与任务会话混淆                                 |

### 1.4 方案：一任务一 Session

#### A. 专属 Owner Session 创建（服务端）—— 控制台持有（Q8）

新增 `services/cron/cron-owner.ts` 的 `ensureCronOwnerSession(storyId)`，**所有创建路径唯一出口**（HTTP `POST /crons` 与 MCP `create_cron` 共用）：

1. 通过 Story 服务 ACP 通道：`POST /acp/connect` → `initialize` → `session/new`（params `{ mcpServers: [], cwd: service.cwd }`；实测上游要求 `cwd`）→ 得到新 `sessionId`；
2. 用 `POST /api/v1/sessions/:sid/rename` 命名为可识别名（如 `定时任务 · {任务名}`）；
3. `DELETE /acp` 断开临时连接释放 writer；
4. 该 `sessionId` 作为 `ownerSessionId` 传给 `ScheduledTaskClient.create`（→ 上游 `sessionId`）并写 `cron_mappings`。

> 备选：用 `POST /api/v1/jobs` 创建空 Job 拿 `job.sessionId` 当 owner——会启动 worker、产生运行态；**推荐 ACP session/new**。若目标也要去掉 Job（§3），这是唯一自然来源。

**约束（Q8：控制台看门）**：

- 创建弹层不再选 session；`CronCreateRequest.ownerSessionId` **不再作为可选入口**：调用方（skill / MCP / 旧客户端）传入时服务端**忽略并回 warning**（`OWNER_SESSION_ID_IGNORED`），`ownerSessionId` 一律取 `ensureCronOwnerSession` 结果。只有控制台建出来的才叫「专属」。
- `PATCH /crons/:taskId` 同样不接受改 `ownerSessionId`（传了忽略/400）；「换专属会话」只通过「重建（Q10）」动作发生。
- 创建半成品处理：第 4 步 `ScheduledTaskClient.create` 失败或映射写入失败时，**回滚**——对刚建的 `sessionId` 调 `DELETE /sessions/:sid`（取消失败仅记日志，不阻塞报错），不留下无任务归属的孤儿会话。

#### B. 取消「主会话兜底」—— CronOwnerResolver 分级（Q8/Q10/Q12）

拆分两种语义，**绝不互相兜底**：

- **CronOwnerResolver（严格，写路径）**：只认 `cron_mappings.owner_session_id`（或重建）；**不读** `/sessions/live` 与最近活跃会话。
- **只读路径**：按任务各自 `mapping.ownerSessionId` 查；没有 mapping → `CRON_STORY_UNMAPPED` 或不过滤；owner 不在 `/sessions` 列表 → 返回空列表 + 标 `owner_missing`，**不调 `resolveSessionId`**。

| 调用点                                                      | 新行为                                                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /crons`                                               | 只用 `ensureCronOwnerSession`；**禁止** live/latest 兜底；传入的 `ownerSessionId` 被忽略（Q8）                                                       |
| `PATCH /crons/:taskId`、DELETE、renew、dispatch、executions | 用 mapping 的 `ownerSessionId` 并**校验仍属于工作区**；不存在 → 按 Q10 写路径惰性重建专属；重建失败 → `CRON_OWNER_SESSION_MISSING`，**不兜底主会话** |
| 只读列表（GET /crons、snapshot）                            | 按每个任务各自 mapping.ownerSessionId 查（见 C），不做兜底；owner 不存在时显示 `owner_missing`，不触发重建（Q10）                                    |

#### Q10 owner 缺失状态机（已决议：写路径惰性重建 + 删除前提醒）

- **写路径**（PATCH/启停/renew/dispatch/executions 或服务恢复发现 owner 不在 `/sessions`）：自动 `ensureCronOwnerSession` 建新专属 → 校验新 session 属于工作区 → `PATCH /scheduled-tasks/:id` 改绑 `sessionId` → 更新 mapping（`owner_origin=console`）→ 原操作继续执行，响应带 `rebuilt: true, ownerSessionId: newId`。
- **读路径**（列表、snapshot、执行记录、实例页徽标）：**不触发重建**；标记 `owner_missing` 展示（定时页提示「专属会话已丢失，下次操作将自动重建」；实例页不给已删会话挂徽标）。
- **服务恢复 `restoreCronOwners`**：owner 存在 → 恢复启用；owner 缺失 → 先尝试重建再启用（重建失败则保持暂停并记入 `failed`），不兜底。
- **删除会话时的提醒（用户补充）**：`DELETE /sessions/:id` 前反查 `cron_mappings`：该 `sessionId` 是某任务 `owner_session_id` → 先提醒（服务端返回受影响任务列表，默认 409 需显式确认如 `?confirm=true`，或前端删除确认弹窗说明「该会话是 N 个定时任务的专属会话，删除后任务将在下次操作自动重建专属会话」）；用户确认后仍可删除，之后按 Q10 惰性重建。**提醒不阻止删除，也不改绑到主会话**。

#### C. 每任务按各自 owner 查列表 / 执行记录（修 F8，Q12）

- `GET /api/v1/crons?storyId=` / `snapshot.loadRealtimeCrons` / MCP `list_crons`：不要 `localCrons.find(...)` 取一个 bound；按该 Story 每个任务的 owner 分别 `list(port, { sessionId })` 合并；**只读路径不调 `resolveSessionId` 兜底**；owner 不存在（或 mapping 缺失）时该任务执行记录为空、状态标 `owner_missing`，不兜底主会话。
- 执行记录 `GET /crons/:taskId/executions`：用该任务 owner，来自 mapping（不 resolve）。

#### D. 数据模型

`cron_mappings` 增加：

- `owner_origin`（`console` | `legacy`，存量迁移时写 `legacy`）—— 标识专属 session 是否由控制台创建；**不设 `skill`**（Q8：调用方不指定 owner）；
- （可选）`owner_session_name` —— 重命名展示名缓存。

#### E. 前端（定时页 / 实例页）

- **定时页**：`CronEditorDialog` 不再选 session，创建成功提示专属 session id；`CronTaskRow` 的「执行归属」显示**专属会话**（带「专属」徽标、可跳转实例页该 session）；`owner_missing` 时展示「专属会话已丢失，下次操作将自动重建」。
- **实例页**：会话列表给 cron 专属 session 加徽标（`定时任务`），主会话无标记；删除带该徽标的会话时**先提醒**（见 Q10）；可选折叠/分组。

#### F. 存量迁移（Q11：选 C）

- **不处理存量**：迁移时给已有 mapping 记 `owner_origin=legacy`（只为可识别来源；不比对 `/sessions/live`、不弹迁移警告、不提供迁移按钮）；存量任务保持现有 owner 归属继续运行。
- 新建任务一律走 `ensureCronOwnerSession` + `owner_origin=console`；存量旧任务若日后在写操作中触发 owner 重建（Q10），重建后的 owner 自然变为 `console`。

### 1.5 时序（新建定时任务，目标态）

```
POST /api/v1/crons {storyId, cron, prompt, mode, ...}
  └ cron-service:
     1. requireService(storyId)
     2. ensureCronOwnerSession(storyId)   // ACP connect→initialize→session/new(cwd)→rename→disconnect
     3. ScheduledTaskClient.create({...payload, sessionId: ownerSessionId}) → taskId
     4. CronMappingStore.save({taskId, storyId, ownerSessionId, mode, pausedByServiceStop:false, ownerOrigin:'console'})
     5. 返回 { taskId, ownerSessionId, ... }
  └ 前端: 刷新定时页 + 提示专属会话
```

**删除任务**：停用 scheduled task → 删 mapping → 专属 session **保留**（历史执行记录可回看）；不触碰主会话。

### 1.6 验收（测试要点）

| 用例                                | 预期                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| 新建定时任务（不传 ownerSessionId） | 新建专属 session（`/sessions` 新增且名 `定时任务 · xxx`），不是 live session，也不是最近活跃会话 |
| 与主会话比对                        | 主会话（`/sessions/live`）不是 owner；主会话 messageCount 不因任务触发增长                       |
| 定时任务触发（daemon）              | `/crons/:taskId/executions` 记录 `sessionId` = 专属 session；主会话无新增消息/记录               |
| 对话/触发并发                       | 用户在主会话 ACP 对话期间触发定时任务，无 writer 冲突错误                                        |
| owner 被删后 enable/update          | 写操作自动惰性重建专属（`rebuilt: true`），**不兜底主会话**；读路径只标 `owner_missing` 不重建   |
| 同 Story 多任务                     | 按任务各自 owner 查，无串号（F8 修复）                                                           |
| 服务重启恢复                        | 专属存在→恢复启用；不存在→先重建再启用，重建失败则保持暂停（不兜底）                             |
| 存量 cron（owner=主会话）           | Q11 选 C：不处理存量，仅记 `owner_origin=legacy`；不警告、不迁移                                 |
| 实例页会话列表                      | 专属 session 有「定时任务」徽标，主会话无；可点击看该 session 与执行记录；删除专属会话前先提醒   |
| 删除专属会话                        | 提醒受影响任务（N 个），确认后删除；下次写操作自动重建专属会话，不兜底主会话                     |

---

## 第二部分：定时任务模块结构重构（G4，来自《定时任务模块重构评审》）

### 2.1 重构视角的问题清单

| #   | 问题                                                   | 现状（事实）                                                                                                                                                                                                                                                                                                                                                                                                                                             | 影响                                                                        | 建议                                                                                                                        |
| --- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| R1  | **路由层与 MCP 工具两套并行实现**                      | routes/crons.ts（558 行）自实现 create/update/patch/delete/renew/dispatch/executions/mapping/locate/requireService/verifyOwner/createJob/safeJoin/extractTaskId；agent/devtask-mcp-tools-ops.ts 又逐行重写一遍（createCronTool/updateCronTool/deleteCronTool/renewCronTool/dispatchCronTool/listCronExecutionsTool/listCronTool…）；agent/devtask-mcp-helpers.ts 的 locateCronTask/requireCronStory/requireRunningService/extractTaskId 与 crons.ts 重复 | 改一处漏一处；两套行为/文案不一致                                           | 抽 services/cron/cron-service.ts 用例层；HTTP 路由与 MCP 工具都只做 adapter                                                 |
| R2  | **暂停/恢复逻辑写两份**                                | routes/story-services.ts 的 pauseOwnedTasks/resumePausedTasks 与 agent/devtask-mcp-helpers.ts 的 pauseOwnedCronTasks/resumePausedCronTasks 几乎逐字相同；cron-recovery.ts 又是第三处相关逻辑                                                                                                                                                                                                                                                             | 同步漂移                                                                    | 合并 services/cron/cron-lifecycle.ts（pauseOwned/resumePaused/restore）                                                     |
| R3  | **owner session 解析是隐式全局语义**                   | resolveSessionId 被 10+ 处调用（crons.ts 7、snapshot.ts 1、devtask-mcp-tools-ops.ts 5），同一方法服务「严格绑定 owner」与「只读过滤」两种目的                                                                                                                                                                                                                                                                                                            | **默认绑主会话的根源**                                                      | 拆 CronOwnerResolver（严格，只认 mapping/显式，不存在→明确错误）供写路径；CronSessionFilter（容错）只用于只读               |
| R4  | **owner 概念不唯一：ownerSessionId 与 sessionId 并存** | Cron 同时有本地 ownerSessionId 与上游 sessionId；前端到处 cron.sessionId ?? cron.ownerSessionId（CronTaskRow、useConsole 的 cronNeedsAttention/matchesCronFilters、cron-merge 的 sessionId = remote.sessionId ?? base?.sessionId）                                                                                                                                                                                                                       | 读代码不知谁是 owner；任一处兜底顺序错就串                                  | 统一：**ownerSessionId 是唯一 owner**；sessionId 改名 remoteSessionId 标注仅上游回显；所有判断/展示/过滤只读 ownerSessionId |
| R5  | **多任务只用一个 session（F8）**                       | snapshot.loadRealtimeCrons、routes/crons.ts GET、devtask-mcp-tools-ops.listCronTool 都取「第一个」cron 的 owner 过滤                                                                                                                                                                                                                                                                                                                                     | 多任务漏/串                                                                 | 随 R3 的单一出口修：按任务各自 owner 查询                                                                                   |
| R6  | **隐藏依赖/实例不统一**                                | startServer() new CronMappingStore(...)+new ScheduledTaskClient() 传进 buildServer（buildServer 内也有默认 new）→ 多实例；snapshot.ts 模块级 runtimeCronClient + 函数内 new CronMappingStore() 绕过 DI                                                                                                                                                                                                                                                   | 测试注入被绕过；依赖图不可见                                                | 所有 cron 依赖从 buildServer deps 注入；snapshot 的 loadCronSnapshot 也接 deps                                              |
| R7  | **前端 cron 状态散乱**                                 | useConsole.ts（≈3800 行）里 cron 相关：cronQuery/cronStatusFilter、crons、cronGroups、cronGroupsEmpty/activeCronCount/pausedCronCount/attentionCronCount、visibleCronGroups、cronHasActiveFilters/resetCronFilters、cronEditorOpen/editingCron/editorStoryId/editorRequirement/editorPlansDir/editorServiceReady/cronSaving/cronEditorError … + useCronActions + useCronExecutions + 3 组件                                                              | 改「专属 session」要动多处；与「页面内容去 view / 领域 composable」方向不符 | 抽领域 useCronsPage；useConsole 只保留跨页共享（cron 列表源 + refreshCurrentPage 分发）                                     |
| R8  | **响应归一化散落**                                     | extractTaskId 两份；extractJob/extractArray/toRemoteTask/parseExecutionPage 分散在 codebuddy-api/scheduled-tasks                                                                                                                                                                                                                                                                                                                                         | 上游 shape 变化改多处                                                       | 在 scheduled-tasks.ts 收口上游适配层                                                                                        |
| R9  | **错误码/领域错误分散**                                | crons.ts 用 RouteError（CRON_TASK_NOT_FOUND/CRON_STORY_UNMAPPED/CRON_OWNER_INVALID…）；mcp-helpers 用 McpToolDomainError；codebuddy-api 抛 CodeBuddyApiError                                                                                                                                                                                                                                                                                             | 新增错误要写两套                                                            | 定义 CronError(code)，两 adapter 各映射一次                                                                                 |
| R10 | **CRUD 骨架重复**                                      | 每个路由都手写 parse → locate → requireStory → requireService → resolveSessionId → client.xxx → controlError；MCP 同上                                                                                                                                                                                                                                                                                                                                   | 改取 owner 方式要动 8~10 处                                                 | service 层 withCronOwner(taskId, fn) 封装                                                                                   |

### 2.2 目标模块结构

```
apps/server/src/services/cron/            ← 定时任务领域（从 routes/ + agent/ + aggregator/ 抽出）
├─ cron-service.ts      ← 用例层：createTask/updateTask/setEnabled/deleteTask/renewTask/
│                          dispatchTask/listTasks/listExecutions/deleteExecutions/saveMapping
│                          （HTTP 路由 + MCP 工具共用）
├─ cron-owner.ts        ← CronOwnerResolver（严格）+ CronOwnerSession（专属 session 创建/重建）
├─ cron-lifecycle.ts    ← pauseOwned / resumePaused / restoreOwned（停服暂停↔恢复单一实现）
├─ cron-errors.ts       ← 领域错误 CronError（含 CRON_OWNER_SESSION_MISSING / CRON_OWNER_NEEDS_REBUILD）
└─ scheduled-tasks.ts   ← 上游适配层（保留；resolveSessionId 收窄为只读容错 filter）

apps/server/src/routes/crons.ts              ← 薄 HTTP 适配（校验 + 调 cron-service + 错误映射），目标 <120 行
apps/server/src/agent/devtask-mcp-tools-ops.ts ← MCP 工具只调 cron-service
apps/server/src/aggregator/snapshot.ts       ← loadCronSnapshot 接 deps；loadRealtimeCrons 调 cron-service

apps/web
├─ composables/useCronsPage.ts   ← 新：cron 页领域状态（filters/groups/counts/editor）+ 调 useCronActions
├─ composables/useCronActions.ts ← 保留（可改调 service 层 API 模块）
├─ composables/useCronExecutions.ts
└─ views/CronsView.vue / components/CronTaskRow.vue / CronEditorDialog.vue / CronExecutionList.vue
```

### 2.3 重构边界（不可丢失）

- MCP 工具原有错误码（CRON_CREATE_FAILED 等）与 McpToolDomainError 语义保留，不能被 HTTP 包装覆盖。
- validateCronExpression（禁 0/30 分）合并后只在 service 做一次（现在路由/MCP 各调）。
- PUT /crons/:taskId/mapping 的 verify（默认校验 owner 属于工作区）保留。
- CronCreateRequest.ownerSessionId 保留（供 skill/MCP 显式传），必须走严格校验。
- 第一步抽 service **不动行为**（含现有 resolveSessionId 兜底），让现有测试作回归基线；后续逐步改行为并补测试。

---

## 第三部分：实例 Session 化 / 去除 Job —— 接口平替评估（G2，本次新增重点）

> 用户要求：**先评估 job 的各个接口哪些无法被平替**。以下按 apps/server/src/routes/jobs.ts 代理的全部接口（+ openapi 中未被代理的 AgentJobs 端点）逐条评估，平替对象为已有/已建的 **Sessions API + ACP**（/api/v1/sessions* + /api/v1/acp 及控制台 routes/codebuddy-sessions.ts / routes/acp.ts）。

### 3.1 评估总表

| #   | Job 接口                          | 控制台路由                           | 项目内使用点                                                                                                                                                                                               | Sessions+ACP 平替                                                              | 结论                                                                                                                     |
| --- | --------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| J1  | GET /api/v1/jobs?all=1&cwd= 列表  | GET /stories/:storyId/jobs           | snapshot.loadCodeBuddySnapshot→instances 页数据；useConsole.loadStoryJobs；InboxView「运行中实例」=jobs.filter(busy)；story-context-cards.activeJobs（countActiveJobs）；实例页后台 Job 折叠区 jobsByStory | GET /sessions 给会话元数据；/sessions/live 给当前活会话 + writerOccupied       | **部分可平替**：会话清单 ✅；「运行中/忙碌状态、节拍」❌（见 §3.2-A）                                                    |
| J2  | POST /api/v1/jobs 创建            | POST /stories/:storyId/jobs          | 旧实例页「新建」useConsole.createJob；crons.ts createJob（dispatch）；MCP dispatchCronTool 直接调 /api/v1/jobs                                                                                             | ACP session/new + session/prompt（常驻 --serve 下不需要起 worker）             | **部分可平替**：prompt/name/cwd 可；bash:true、sourceSessionId、bgIsolation、agent、toolMode、authToken 无等价（§3.2-B） |
| J3  | GET /api/v1/jobs/:id 详情         | GET /stories/:storyId/jobs/:jobId    | useConsole.jobDetail（jobExtras.loadDetail；自动 respawn 判定 needsRespawnBeforeReply）；重写后的 InstancesView **已不再引用**                                                                             | 无直接标量等价（detail/needs/waitingFor/suggestedReply/alive/settled/webUrl）  | **不可完全平替**（§3.2-C）                                                                                               |
| J4  | GET/PUT /api/v1/jobs/prefs        | GET/PUT /stories/:storyId/jobs/prefs | jobExtras.loadPrefs/togglePin（selectedJobPinned）                                                                                                                                                         | 置顶→PUT /sessions/pins ✅；**groups 分组 ❌**                                 | **部分可平替**（§3.2-D）                                                                                                 |
| J5  | GET /api/v1/jobs/:id/transcript   | GET .../jobs/:jobId/transcript       | 实例详情「历史对话」（旧页；重写后不用）                                                                                                                                                                   | GET /sessions/:id/replay                                                       | ✅ 可平替                                                                                                                |
| J6  | GET /api/v1/jobs/:id/stream SSE   | GET .../jobs/:jobId/stream           | useConsole.streamJobOutput（带 last-event-id 断点续传）                                                                                                                                                    | ACP：POST /acp（session/prompt 的 SSE）+GET /acp 通知流 + /sessions/:id/replay | **部分可平替**：无同一 Last-Event-ID 断点续传/「先回放尾部再跟随」①                                                      |
| J7  | POST /api/v1/jobs/:id/reply       | POST .../jobs/:jobId/reply           | useConsole.replyToJob（旧页；含自动 respawn 后重试、needsRespawnBeforeReply、isJobReadyForReply）                                                                                                          | session/prompt（ACP）或 POST /sessions/:id/reply（不占 writer）                | **部分可平替**：「worker 已退出时保存 pending、重启后继续」语义无等价（§3.2-E）                                          |
| J8  | POST /api/v1/jobs/:id/stop        | POST .../jobs/:jobId/stop            | useConsole.controlJob('stop')（旧页）                                                                                                                                                                      | session/cancel notification（打断当前生成）                                    | **部分可平替**：「停整个 Job/worker 退出(settled)」≠ session/cancel（§3.2-F）                                            |
| J9  | POST /api/v1/jobs/:id/respawn     | POST .../jobs/:jobId/respawn         | useConsole.controlJob('respawn')、triggerAutoRespawn                                                                                                                                                       | session/resume / session/load + session/prompt（常驻服务无须重拉进程）         | ✅ 可平替（甚至不需要 respawn）                                                                                          |
| J10 | DELETE /api/v1/jobs/:id           | DELETE .../jobs/:jobId               | useConsole.controlJob('delete')                                                                                                                                                                            | DELETE /sessions/:id                                                           | ✅ 可平替                                                                                                                |
| J11 | PATCH /api/v1/jobs/:id/name       | PATCH .../jobs/:jobId/name           | useConsole.renameJob                                                                                                                                                                                       | POST /sessions/:id/rename                                                      | ✅ 可平替                                                                                                                |
| J12 | GET /api/v1/jobs/resumable?cwd=   | GET .../jobs/resumable               | useConsole.loadResumableSessions（旧页下拉）                                                                                                                                                               | GET /sessions（按 cwd 过滤）                                                   | ✅ 可平替（过滤口径改成 messageCount>0 等近似）                                                                          |
| J13 | POST /api/v1/jobs/resume          | POST .../jobs/resume                 | useConsole.resumeSelectedSession（旧页）                                                                                                                                                                   | session/resume / session/load + session/prompt                                 | ✅ 可平替                                                                                                                |
| J14 | GET /api/v1/jobs/events SSE       | （未代理）                           | web 未使用                                                                                                                                                                                                 | Sessions 无变化推送流                                                          | **不可平替但未用**                                                                                                       |
| J15 | GET /api/v1/jobs/dispatch-context | （未代理）                           | 未用                                                                                                                                                                                                       | 无                                                                             | 未用                                                                                                                     |
| J16 | GET /api/v1/jobs/:id/session      | （未代理）                           | 未用                                                                                                                                                                                                       | 会话模型下无此概念（不需要）                                                   | 可删                                                                                                                     |
| J17 | GET /api/v1/jobs/:id/wecom        | （未代理）                           | 未用                                                                                                                                                                                                       | 无（企微绑定）                                                                 | **不可平替但未用**                                                                                                       |

> 附：routes/jobs.ts 还导出 jobCreateRequestSchema 等；shared 中 job 相关类型/schema：jobSchema、jobDetailSchema、jobPrefsSchema、jobPinRequestSchema、jobCreateRequestSchema、jobReplyRequestSchema、jobRenameRequestSchema、resumableSessionSchema；codebuddy-api.ts 的 extractJob/extractJobList/extractJobPrefs/extractResumableSessions。

### 3.2 无法平替的清单（去 Job 前必须处理）

#### A. 「运行中 / 忙碌」状态与活动统计（J1）

- 现依赖：InboxView 顶部「运行中实例」= jobs.filter(job => job.status === 'busy').length；story-context-cards 的 activeJobs（GET /api/v1/jobs?all=1 → countActiveJobs，过滤 settled / state / status）；jobsByStory 状态点/文案 jobStateLabel。
- Job 提供而 Session 没有：state（working/done/…）、status（busy/idle/waiting/stopped）、tempo、settled、alive。GET /sessions 只有 id/name/createdAt/updatedAt/messageCount/...；/sessions/live 只给「当前活会话 + writerOccupied」（单会话，非全量）。
- 平替难点：要知道「某 Story 是否有会话正在跑 / 有几个忙」需要：订阅所有会话的 ACP 事件（昂贵）或轮询 session 的 status（/sessions 列表实测无「运行中」状态）。
- **决议（Q1=不要了）**：取消该统计——删除收件箱「运行中实例」卡片（不再需要新口径、不做替代统计）；上下文卡 `activeJobs` 字段与 `countActiveJobs`/对 `/api/v1/jobs` 的请求一并删除；`jobsByStory` 状态点/文案随后台 Job 折叠区删除。

#### B. POST /jobs 的特有参数（J2）

| 参数                                | 含义                            | ACP 等价？                                                                         |
| ----------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------- |
| bash: true                          | 派发 shell command job          | ❌ 无                                                                              |
| sourceSessionId (+ sourceMessageId) | 继承某会话上下文                | ❌ session/new 无此参数（要手动把历史拼进 prompt）                                 |
| bgIsolation: 'worktree'             | 写文件自动进隔离 worktree       | ❌                                                                                 |
| agent / toolMode                    | 自定义 Agent / 独立工具交付模式 | ❌                                                                                 |
| effort / permissionMode / model     | 运行参数                        | 部分：set_model/set_mode/set_config_option（注意实测上游要 cwd、thought_level 等） |
| authToken                           | 本次 job 专用令牌               | ❌                                                                                 |

#### C. GET /jobs/:id 的即时详情字段（J3）

- detail（当前活动/结果摘要）、needs / waitingFor / suggestedReply（在等什么/建议怎么回）、alive、settled、webUrl（本机 worker Web UI 入口）。
- ACP 只能从 session/update 事件流推导（如 interruption_request / session_end），没有「一次性查询快照」接口；webUrl 无等价。

#### D. /jobs/prefs 的 groups（J4）

- jobPrefsSchema = { pinned: string[], groups: Record<string,string> }；/sessions/pins 只解决置顶；**项目分组 groups 无等价**（可自存本地或放弃）。

#### E. reply 的「pending 落盘 + 重启后继续」（J7）

- 旧实现：Job worker 已退出时 POST /jobs/:id/reply 只保存 pending reply，重启后消费；前端为此有 needsRespawnBeforeReply / triggerAutoRespawn / waitForJobReady 等一整套。
- 在常驻 --serve + Session 模型下：会话一直在，不需要 respawn；但「对已停止/无连接的会话先存消息、稍后投递」的排队语义没有直接等价（要自己做队列或在 UI 提示）。

#### F. stop 的「停整个 Job」语义（J8）

- POST /jobs/:id/stop 对应 controlJob('stop')「暂停」；ACP session/cancel 是「取消当前轮生成，服务仍在」。若需要「会话进入 stopped 且不再可续」可改用 DELETE /sessions/:id（删除，会丢会话）——语义不等价。

#### G. GET /jobs/:id/stream 的断点续传 / 回放语义（J6）

- /jobs/:id/stream 支持 Last-Event-ID 断线重连、先回放尾部再跟随（代码里 streamJobOutput 有 5 次重试 + 消费 id: 行 lastEventId）。
- ACP 的通知流（GET /acp）无 Last-Event-ID 游标；prompt 的 SSE 是一次请求的响应。断线后要靠 /sessions/:id/replay 全量（或增量截断）重新对齐 + 去重（我们已有 openSequence + acp-events 归并，但「游标续传」需另实现）。

#### H. 未代理但属 Job 体系的端点（J14/J17）

- GET /jobs/events（SSE：job 列表 added/changed/removed/keepalive）——Sessions 无变更推送；GET /jobs/:id/wecom（企微绑定会话）无等价；GET /jobs/dispatch-context、GET /jobs/:id/session 亦无。**本轮 web 均未调用**，去 Job 时可一并删（不影响当前前端）。

### 3.3 可平替的对照（已具备能力）

| 旧 Job 能力         | Session+ACP 平替                                            | 现状                                     |
| ------------------- | ----------------------------------------------------------- | ---------------------------------------- |
| 历史回放 transcript | GET /sessions/:id/replay → buildConversationFromReplay      | 已实现（routes/codebuddy-sessions.ts）   |
| 实时输出 stream     | POST /acp（session/prompt 的 SSE）+ GET /acp 通知流         | 已实现（routes/acp.ts），需处理续传/去重 |
| 回复 reply          | session/prompt / POST /sessions/:id/reply（sendLightReply） | 已实现                                   |
| 停/取消             | session/cancel                                              | 已实现（cancelTurn）                     |
| 重命名              | POST /sessions/:id/rename                                   | 已实现                                   |
| 删除                | DELETE /sessions/:id                                        | 已实现                                   |
| 置顶                | PUT /sessions/pins                                          | 已实现                                   |
| 可恢复列表 / 恢复   | GET /sessions / session/resume、session/load                | 已实现                                   |
| 重启                | session/resume（常驻服务无需 respawn）                      | 已实现天然替代                           |
| 新建（prompt）      | session/new + session/prompt                                | 已实现（sendPrompt 自动建会话）          |
| 列表                | GET /sessions                                               | 已实现                                   |

### 3.4 去除 Job 的受影响面（代码清单）

**后端**

- apps/server/src/routes/jobs.ts（368 行，整个文件）+ server.ts 的 registerJobRoutes 注册 + JobRouteDeps
- packages/shared/src/index.ts：jobSchema/jobDetailSchema/jobPrefsSchema/jobPinRequestSchema/jobCreateRequestSchema/jobReplyRequestSchema/jobRenameRequestSchema/resumableSessionSchema + 类型；Snapshot.jobs 等字段
- apps/server/src/services/codebuddy-api.ts：extractJob/extractJobList/extractJobPrefs/extractResumableSessions
- apps/server/src/aggregator/snapshot.ts：loadCodeBuddySnapshot、Snapshot.jobs、buildPageData('instances') 的 jobs
- apps/server/src/aggregator/story-context-cards.ts：activeJobs/countActiveJobs/对 /api/v1/jobs 的请求（需改为 session 口径或删字段）
- apps/server/src/routes/crons.ts：createJob（dispatch）→ 改 ACP 直发专属 session；agent/devtask-mcp-tools-ops.ts 的 dispatchCronTool 同样
- apps/server/src/agent/orchestrator.ts 里 activeJobs 文案（来自上下文卡）
- apps/server/src/services/scheduled-tasks.ts 的 resolveSessionId 对 /sessions/live 的依赖保留（session 领域）

**前端**

- apps/web/src/composables/useConsole.ts：storyJobs/loadStoryJobs/jobs/jobsByStory/selectedJob/jobDetail/createJob/openJob/streamJobOutput/replyToJob/renameJob/controlJob/prepareJob（jobPrompt 仍可保留给模板）/自动 respawn 等（**大量为死代码**：重写后的 InstancesView 仅用 jobsByStory（后台 Job 折叠区）、jobPrompt、jobStateLabel/jobDotClass）
- apps/web/src/composables/useJobExtras.ts + useJobExtras.test.ts + utils/job-output-elx.ts、job-output.ts、job-respawn.ts（+ tests）——可删或并入 session 版
- apps/web/src/composables/usePageData.ts：instancesJobs（instancesPageSchema.jobs，instances 页数据改由 sessions 提供）
- apps/web/src/views/InstancesView.vue：「后台 Job」折叠区（jobsByStory、openJob）；若去 Job 则删除，后台任务以**专属 session**形态出现在会话列表（带徽标）+ 可看 replay/执行记录
- apps/web/src/views/InboxView.vue：「运行中实例」jobs.filter(busy) → 需新口径（见 §3.2-A）
- 其它：InstanceStoryCard.vue 的 countLabel（已用「会话」）

**文档**

- docs/DevTask-Console-需求规格.md 的 M3-1/M3-7/M3-17 等「实例 = Job」表述需后续更新
- docs/实例管理页对话式工作台方案.md 的「后台 Job 折叠区」将随之调整

### 3.5 去 Job 的替换设计建议

| 不可平替项                                | 建议                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A 运行中状态/activeJobs                   | **已决议（Q1=不要了）**：删除收件箱「运行中实例」统计卡片；删上下文卡 `activeJobs` 字段及 `countActiveJobs`/对 `/api/v1/jobs` 的请求（不做替代统计）                                                                                                               |
| B POST /jobs 特有参数                     | **已决议（Q6=放弃）**：放弃 `bash:true`、`sourceSessionId`、`bgIsolation`、`agent`、`toolMode`、`authToken` 这些能力（不找 ACP 替代）；`model`/`effort`/`permissionMode` 如需可用 `session/set_model`、`session/set_config_option`、`session/set_mode`（已有能力） |
| C 详情 detail/needs/suggestedReply/webUrl | 放弃「即时详情」（会话模型靠事件流，无快照查询）；webUrl（worker Web UI）在 --serve 下已有「服务页 ↗」（服务级），job 级 webUrl 不保留                                                                                                                             |
| D prefs.groups                            | **已决议（Q2=不要了）**：放弃分组（`groups` 不迁移）；置顶仍走 `/sessions/pins`                                                                                                                                                                                    |
| E reply pending                           | 常驻服务下不需要；若仍要「离线排队」由前端/控制台自做队列（先不做）                                                                                                                                                                                                |
| F stop 语义                               | 用 session/cancel 代替「停止生成」；真正的「删除/终止」用 DELETE /sessions/:id（明确不可恢复）                                                                                                                                                                     |
| G stream 断点续传                         | 基于 /replay 的全量/增量对齐 + GET /acp 通知流去重（已有 acp-events 归并基础）；不追求 Last-Event-ID 精确游标                                                                                                                                                      |
| H events/wecom                            | **已决议（Q5=删）**：彻底删除 Job 路由/类型/代理（含未代理的 `/jobs/events`、`/jobs/:id/wecom`、`/jobs/dispatch-context`、`/jobs/:id/session`），保留上游原样由上游自行提供                                                                                        |

> 另：session/prompt 的 ACP 服务端已有 session/update 事件 → 可直接替代 Job 的实时输出渲染；会话列表直接替代「实例列表」；新建会话 + 发送直接替代「新建实例/回复」（实例页已完成）。

---

## 第四部分：统一重构目标与实施路线（G1+G2+G3+G4 合并）

### 4.1 统一领域模型（目标态）

| 概念                     | 定义                                                                                                                        | 归属                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **Story 服务**           | 每 Story 一个长期 `codebuddy --serve`（不变）；端口由 supervisor 持久映射                                                   | story-services / supervisor                |
| **主会话（对话）**       | 用户在实例页 ACP 对话用的 session；不绑定任何定时任务                                                                       | session 模型（实例页）                     |
| **定时任务专属 Session** | 每个 scheduled task 一个 owner session（`ownerSessionId`），创建时由控制台用 ACP session/new 新建并重命名；执行记录归属它   | `cron_mappings.owner_session_id` + session |
| **轮次/执行 Session**    | 每次异步执行（daemon 触发或手动 dispatch）产生的 session；与 owner 分离                                                     | 上游/ACP                                   |
| **Job**                  | **不再作为控制台的一等概念**：不建 job、不列 job、不查 job 详情；需要后台执行时用 ACP `session/prompt` 直接发到目标 session | 去除                                       |

**关联关系**：`taskId ↔ ownerSessionId`（唯一，持久）；执行记录 `execution.sessionId = ownerSessionId`（daemon 触发）；手动 dispatch 改为 **ACP 直发 owner session**（`session/resume` + `session/prompt`，不建 job，Q3 已决议）。**轮次执行 Session**：控制台只保证 owner 专属，不碰上游 daemon 触发内部（Q7：按观察处理）；若上游触发产生额外 session，按只读观察。
主会话、专属 owner、轮次执行三者不再混用，`/sessions/live.writerOccupied` 用于写冲突提示。

### 4.2 统一的分层结构

```
apps/server/src
├─ routes/
│  ├─ codebuddy-sessions.ts   ← 会话管理（列表/置顶/重命名/删除/replay/cost/reply）
│  ├─ acp.ts                  ← ACP 连接/SSE/JSON-RPC 代理
│  ├─ crons.ts                ← 薄 HTTP 适配（← cron-service）
│  └─ jobs.ts                 ← **删除**（随去 Job）
├─ services/cron/             ← 定时任务领域（见第二部分 2.2）
├─ services/sessions/         ← 可选：会话领域服务（resolve/list/replay/rename/delete 的统一出口，供 crons 的 owner 解析与会话路由共用）
└─ aggregator/
   ├─ snapshot.ts             ← 去掉 jobs 段（instances 页数据改 sessions 或去除）
   └─ story-context-cards.ts  ← 删 activeJobs/countActiveJobs（Q1）

apps/web/src
├─ composables/useStoryAgentSession.ts   ← 实例页对话（保留）
├─ composables/useCronsPage.ts           ← 新（cron 页领域）
├─ composables/useConsole.ts             ← 大幅瘦身（去掉 job 状态与旧对话逻辑；保留跨页共享）
└─ views/InstancesView.vue               ← 会话列表（带定时任务徽标）+ 删除「后台 Job」折叠区
```

### 4.3 实施步骤（建议顺序）

**阶段 A — 结构整理（行为不变，先保回归）**

1. 抽 `services/cron/cron-service.ts`，把 `routes/crons.ts` 与 `agent/devtask-mcp-tools-ops.ts` 的 cron 逻辑合并进用例层；routes/MCP 改薄 adapter；现有 `server.crons*.test.ts` 全绿。
2. 合并 `cron-lifecycle.ts`（`pauseOwnedTasks`/`pauseOwnedCronTasks` 等）、抽 `cron-errors.ts`（`RouteError`/`McpToolDomainError` 领域错误收口）。
3. DI 收口：`snapshot.ts` 去掉模块级 `runtimeCronClient` 与 `new CronMappingStore()`；`startServer` 单份实例注入 `buildServer`。
4. 统一 owner 概念：`Cron.ownerSessionId` 唯一；`sessionId` → `remoteSessionId`（共享类型 + merge + 前端消费处同步）。

**阶段 B — 定时任务专属 Session（第一部分）** 5. 新增 `services/cron/cron-owner.ts`（`ensureCronOwnerSession`：ACP session/new + rename）；`cron-service.createTask` 用它；写路径改 `CronOwnerResolver` 严格校验（无兜底）；owner 不存在 → `CRON_OWNER_SESSION_MISSING`。
6. 修多任务串号：`listTasks`/`snapshot.loadRealtimeCrons`/`MCP list_cron` 按任务各自 owner 查。
7. `cron_mappings` 加 `owner_origin`（+可选 `owner_session_name`）；存量只标 `legacy`、不迁移（Q11-C）；`DELETE /sessions/:id` 对专属 owner 先提醒。
8. 前端：`CronEditorDialog` 不选 session；`CronTaskRow` 专属徽标可跳转；实例页会话列表加「定时任务」徽标。

**阶段 C — 去除 Job（第三部分）** 9. `dispatch` 改 ACP（Q3）：对 owner session `session/resume`+`session/prompt` 替代 `POST /api/v1/jobs`；`crons.ts createJob` 与 MCP `dispatchCronTool` 同步（不建 job）；实测 writer 冲突处理。
10. 删 `routes/jobs.ts` 注册、`shared` job schemas、`codebuddy-api.ts` 的 extractJob 系列、`snapshot` 的 `jobs` 段与 `loadCodeBuddySnapshot`、`story-context-cards.activeJobs`（Q1）；按 Q5 一并删 `/jobs/events`、`/jobs/:id/wecom` 等（本未代理）。
11. 前端移除 job 相关（`useJobExtras`、`job-output-elx`、`job-output`、`job-respawn`、`useConsole` 中的 job 状态与操作、`usePageData.instancesJobs`、`InstancesView` 后台 Job 折叠区、`InboxView` 的运行中实例统计）。
12. 按 §3.5 决议处理不可平替项：Q1 删运行中统计与 activeJobs、Q2 放弃 groups、Q6 放弃 bash/sourceSessionId/bgIsolation 等；详情/stream 按 §3.5 C/G 方案（放弃即时详情、replay+通知去重）。

**阶段 D — 前端架构 & 收尾** 13. 抽 `useCronsPage`；`useConsole` 瘦身；`InstancesView` 会话列表徽标/分组。
14. 文档与需求规格（M3-*）同步；typecheck/lint/单测全绿；ego-browser 真机回归（实例页对话、会话管理、定时任务专属会话、dispatch、执行记录）。

### 4.4 用户已确认的决议（2026-12-16）

> 用户对 Q1–Q7 的答复如下（原「待确认」已全部拍板）。

| #   | 问题                                                                                                                          | 用户答复                 | 决议（实施口径）                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | 「运行中实例」统计（收件箱卡片）去 Job 后用什么口径？                                                                         | **不要了**               | 删除收件箱「运行中实例」统计卡片；上下文卡删 `activeJobs` 字段；不做替代统计                                                                                      |
| Q2  | `store.groups`（/jobs/prefs 分组）是否还需要？                                                                                | **不要了**               | 放弃项目分组（`groups` 不迁移）；置顶仍走 `/sessions/pins`                                                                                                        |
| Q3  | 手动 dispatch 改为 ACP 直发 owner session 还是保留 job？                                                                      | **改**                   | 改 ACP 直发 owner session（`session/resume` + `session/prompt`），不建 job；实测 writer 冲突处理                                                                  |
| Q4  | `scheduled-tasks` 是否接受「新 session/new 的空白 session」作 sessionId；触发后 execution.sessionId 取 owner 还是 run session | **是**                   | 确认接受（按此实现：ACP `session/new` 建专属 owner，直接作 scheduled task sessionId；触发后 `execution.sessionId` 取 owner）；联调时再验证                        |
| Q5  | 是否彻底删除 job 路由/类型（含未被代理的 /jobs/events、/jobs/:id/wecom）                                                      | **删**                   | 彻底删除 Job 路由/类型/代理（含未代理的 `/jobs/events`、`/jobs/:id/wecom`、`/jobs/dispatch-context`、`/jobs/:id/session`），上游能力由上游自行提供，控制台不代理  |
| Q6  | 上游 ACP 能否替代 `bash:true`、`bgIsolation`、`sourceSessionId` 等能力                                                        | **放弃**                 | 放弃这些能力（不做 ACP 替代）；`model`/`effort`/`permissionMode` 如需要可用已有 `set_model`/`set_config_option`/`set_mode`                                        |
| Q7  | 轮次执行 session 的形态（daemon 触发是否会产生新的 session 无法控制）                                                         | **1（按默认/只做观察）** | 控制台只保证 owner 专属、不碰上游 daemon 触发内部；轮次 session 形态按观察处理（如上游产生额外 session 只读观察）                                                 |
| Q8  | 专属 owner 由调用方指定还是控制台持有？                                                                                       | **A（控制台看门）**      | `POST /crons` 永远用 ACP `session/new` 新建并重命名；调用方传 `ownerSessionId` 一律忽略并回 warning；`PATCH` 不接受改 owner；创建失败回滚删除新建 session         |
| Q9  | 执行记录按 `taskId` 拉还是按 `sessionId` 过滤？                                                                               | **A**                    | `listExecutions` 按 `taskId` 拉，不再按 `sessionId` 过滤；`execution.sessionId` 仅作展示/溯源（轮次 session 形态只看不承诺）                                      |
| Q10 | owner 被删后的状态机                                                                                                          | **A + 删除时提醒**       | 写路径惰性自动重建专属（`rebuilt: true`）；读路径只标 `owner_missing` 不重建；`DELETE /sessions/:id` 若命中 cron owner 先提醒受影响任务，确认后可删；不兜底主会话 |
| Q11 | 存量 cron owner=主会话是否迁移？                                                                                              | **C**                    | 不处理存量：只记 `owner_origin=legacy`，不警告、不迁移、不比对 live                                                                                               |
| Q12 | 只读列表是否继续 `resolveSessionId`？                                                                                         | **A**                    | 只读路径不再用 `resolveSessionId` 兜底；按任务各自 mapping owner 查，owner 不存在时返回空并标 `owner_missing`                                                     |
| Q13 | 删除定时任务时专属 session 怎么处理？                                                                                         | **A**                    | 删除任务只停用并删 mapping，专属 session 保留供回看历史执行记录                                                                                                   |
| Q14 | GLOSSARY / ADR 是否更新？                                                                                                     | **A**                    | 已更新 `GLOSSARY.md`（定时巡检定义 + 主会话/专属会话/轮次执行会话）；暂不新建 ADR，决议留在本文档 §4.4                                                            |

#### 第二轮追问问答（2026-12-16，Q15–Q22）

| #   | 问题                                                                       | 决议（实施口径）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q15 | `POST /crons/:taskId/dispatch` 与 daemon 触发撞车 / owner 正被占用怎么办？ | 在 owner 上 `session/resume`+`session/prompt` 前先看 `GET /sessions/live` 的 `writerOccupied`（或 resume 报 409）；被占用时**不自动 cancel 别人、不建 job、不兜底主会话**，返回 `409 CRON_OWNER_BUSY`→前端显示「专属会话正忙，稍后重试」；dispatch 改**后台异步**（不阻塞 HTTP）：接受后 `202` + `dispatchId` 立即返回，`GET /sessions/:sid/replay` 可看进展（不存 dispatch 记录，回看会话即可）；`session/new` 建到空白 session 后需先 `session/prompt` 再 `session/close` 关闭连接，之后 dispatch 时重新 `session/resume` 或再发 prompt |
| Q16 | 无 Task 名时专属会话叫啥？（"定时任务 · 名" 来源）                         | 上游 taskId 拿到后名称固定 **`cron-{taskId}`**，先以临时名 `_creating-{uuid}` 建会话（避免半成品显示成正式 cron），任务+映射写入成功后 `POST /sessions/:sid/rename` 改名为 `cron-{taskId}`（不带中文前缀，避免名字过长/特殊字符；UI 用徽标标识属于定时任务）                                                                                                                                                                                                                                                                              |
| Q17 | `read` 发现 `owner_missing` 时状态怎么显示？                               | 服务端在 `GET /api/v1/crons` 响应里按任务返回 `ownerState`：`ok`/`missing`（保持 `Cron` schema 向后兼容，新增可选字段 `ownerState` + `ownerMissingTasks`）；前端定时页 `CronTaskRow` 用 status 点/提示显示「专属会话已丢失，下次操作将自动重建」；实例页不给不存在会话挂徽标；不改 `Cron` 既有字段名                                                                                                                                                                                                                                      |
| Q18 | 执行记录 `listExecutions` 去 `sessionId` 过滤怎么落？                      | `GET /crons/:taskId/executions` 保留 `{ taskId }` 路径必填，不再从 resolve 取 sessionId；`query.sessionId` 如传入直接**忽略**（不传上游或传但只作叠加过滤都属行为歧义 → 用「不传 sessionId」）；若上游必须带 sessionId 才返回该任务的执行记录，则查 mapping 里的 owner（只读，不触发重建）                                                                                                                                                                                                                                                |
| Q19 | `POST /crons` 创建失败回滚的边界？                                         | ACP `session/new` 成功但 `rename` 失败 → 仍用该 session 继续（名不重要，用 `cron-{taskId}` 建后再改一次），不把 rename 失败当创建失败；`ScheduledTaskClient.create` 失败 → 删刚建 session（`DELETE /sessions/:sid`，失败只记日志）+ 不写 mapping；`mapping.save` 失败 → 删已建 task（`DELETE /scheduled-tasks/:taskId`）+ 删 session，两样都失败记 `CRON_CREATE_ROLLBACK_PARTIAL` 并在日志留 orphan 供人工清理                                                                                                                            |
| Q20 | Q9 轮次 session 只读观察的落地面在哪？                                     | 会话列表（实例页）加徽标区分：`定时任务`（=mapping 里的 owner）与普通会话；若 daemon 触发产生了 `execution.sessionId !== ownerSessionId` 的额外 session，列表不特殊处理（就是普通会话），执行记录里展示其 `sessionId` 可溯源；控制台**不创建、不改名、不删除**这些轮次 session                                                                                                                                                                                                                                                            |
| Q21 | `cron_mappings` 迁移脚本/DDL 怎么做？                                      | `owner_origin TEXT NOT NULL DEFAULT 'legacy'`（`ALTER TABLE cron_mappings ADD COLUMN` 在既有建表迁移里追加，DB 打开时幂等执行）；新建 mapping 写 `console`；存量行自动落 `legacy`，不逐个迁移转换                                                                                                                                                                                                                                                                                                                                         |
| Q22 | 阶段 B/C 实施顺序 / 测试基线：先做哪块？                                   | 顺序保持 **阶段 A（结构整理，行为不变，现有测试全绿）→ 阶段 B（专属 session：Q8/Q10/Q11/Q15/Q16 等）→ 阶段 C（去 Job：Q1/Q2/Q3/Q5/Q6）→ 阶段 D（前端 useCronsPage 等）**；A 阶段必须保留现有 `resolveSessionId` 兜底行为作回归基线，B 阶段才切换其为严格模式并新增「不兜底」测试；阶段 C 的 dispatch 改 ACP 须有 writer 冲突、owner_missing 重建、多任务不串号三组新增集成测试                                                                                                                                                            |

### 4.5 字段 / 数据层去 Job 清理（用户 2026-12-16 补充确认）

> 用户指令：Q15–Q22 都可以，然后把「DB 里的字段和数据里的字段」中与 job 相关的也一并去掉。下面列出**所有 job 相关字段的清理清单**（含沿用 start/rename 前缀建议）。

#### 4.5.1 不动的（避免误删）

- **工作区初始化任务**（`WorkspaceInitializationJob` / `workspaceInitializationJobSchema` / `workspace-initialization-jobs.json`）——这是工作区创建流程的初始化 job，与 CodeBuddy AgentJobs 无关，**保留**。
- 通用领域词 `job` 只在上述初始化语境保留；其余「实例 = Job」语境的字段全部删除。

#### 4.5.2 数据库（SQLite）

| 对象                                                | 现状                                                                                                                                 | 处置                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `cron_mappings` 表                                  | `task_id, story_id, owner_session_id, mode, paused_by_service_stop`                                                                  | **无 job 列**；只按 Q21 新增 `owner_origin TEXT NOT NULL DEFAULT 'legacy'`（+可选 `owner_session_name`），不做任何 job 相关变更 |
| 其它表                                              | `stories / tapd_source / workspaces / story_services / application_mappings / meta / app_settings / agent_sessions / agent_messages` | 均无 job 字段；`agent_sessions` 是**小熊 Agent**（控制台级）会话，与 CodeBuddy Session 不是同一体系，不动                       |
| 旧文件迁移清单 `database.ts` 的 `LEGACY_DATA_FILES` | 含 `workspace-initialization-jobs.json`（保留）；**无** jobs/prefs 文件（jobs 从不落本地库）                                         | 无需删除项；确认 `cron-dispatches.json` 等历史条目按现行代码保持                                                                |

#### 4.5.3 后端类型 / 接口字段（packages/shared + apps/server）

| 位置                                                                                 | 字段 / 符号                                                                                                                                                                                                                  | 处置                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared/src/index.ts`                                                       | `jobSchema` / `jobDetailSchema` / `jobPrefsSchema` / `jobPinRequestSchema` / `jobCreateRequestSchema` / `jobReplyRequestSchema` / `jobRenameRequestSchema` / `resumableSessionSchema` 及其 `Job`/`JobDetail`/`JobPrefs` 类型 | **删**（Q5）                                                                                                                                                                                                                                   |
| 同上                                                                                 | `Snapshot.jobs`（1075 行）、`workspacePipelineStorySchema.jobs`（1139 行）                                                                                                                                                   | **删字段**（pipeline 的 jobs 段不再返回）                                                                                                                                                                                                      |
| 同上                                                                                 | `requirementSchema.activeJobs`（478）                                                                                                                                                                                        | **删**（Q1）                                                                                                                                                                                                                                   |
| 同上                                                                                 | `storyContextCardInstanceSchema.activeJobs`（1331）、上下文卡 `instance.activeJobs`（1911 推断块）                                                                                                                           | **删**（Q1）                                                                                                                                                                                                                                   |
| 同上                                                                                 | `inboxItemSchema.kind` 里的 `'blocked_job'`                                                                                                                                                                                  | **保留**——它不是 CodeBuddy Job，是 harness/流水线 blocked 状态（`snapshot.ts:806` 产生，由 `local.status === 'blocked'` 而来）；仅名字带 job。若强求字面去掉可改 `'blocked_story'`（需同步 Inbox UI 与测试），默认**保留不改**以免牵动无关行为 |
| `apps/server/src/services/codebuddy-api.ts`                                          | `extractJob` / `extractJobList` / `extractJobPrefs` / `extractResumableSessions`                                                                                                                                             | **删**                                                                                                                                                                                                                                         |
| `apps/server/src/aggregator/snapshot.ts`                                             | `runtime.jobs`、`loadCodeBuddySnapshot` 的 jobs 段、`assembleSnapshot` 的 jobs、`buildPageData('crons')` 里的 `jobs: []`、instances 页分支                                                                                   | 删 jobs 段；`RuntimeSnapshot.jobs` 字段删掉；`loadCodeBuddySnapshot` 改为只返回 channel（或拆出不带 jobs 的函数）；`crons` 分支删 `jobs: []`                                                                                                   |
| `apps/server/src/aggregator/story-context-cards.ts`                                  | `countActiveJobs`、`/api/v1/jobs?all=1` 请求、`instanceByStoryId` 的 `activeJobs` 字段、`deps.codeBuddyApi` 若只为 jobs 才引则一并删                                                                                         | **删**（Q1）                                                                                                                                                                                                                                   |
| `apps/server/src/agent/orchestrator.ts:303`                                          | 提示词里 `activeJobs=${inst.activeJobs}`                                                                                                                                                                                     | 删该片段                                                                                                                                                                                                                                       |
| `apps/server/src/routes/jobs.ts` + `server.ts` 的 `registerJobRoutes`/`JobRouteDeps` | 整个文件 + 注册                                                                                                                                                                                                              | **删**（Q5）                                                                                                                                                                                                                                   |
| `apps/server/src/routes/crons.ts`                                                    | `createJob`（dispatch 用）                                                                                                                                                                                                   | 改 ACP 直发（Q3）                                                                                                                                                                                                                              |
| `apps/server/src/routes/page-data.ts:75`                                             | `instances` 页返回 `{ jobs: snapshot.jobs, snapshotAt }`                                                                                                                                                                     | **改为不返回 jobs**：该端点去 jobs 后仅剩 snapshotAt → 演化方案见 §4.5.4                                                                                                                                                                       |
| `apps/server/src/aggregator/snapshot.ts` `loadCodeBuddySnapshot` 内                  | `GET /api/v1/jobs` 拉取与 `jobSchema` 解析                                                                                                                                                                                   | **删**                                                                                                                                                                                                                                         |

#### 4.5.4 `/api/v1/pages/instances` 端点处置（推荐：删端点）

- 现状：`buildPageData('instances')` 只拉 jobs，返回 `{ jobs, snapshotAt }`；前端 `usePageData` 的 `instancesPageSchema` 校验 `jobs` 写入 `instancesJobs`，实例页首屏靠它。
- 去 Job 后该端点**没有任何数据来源**（实例页现在完全走 `GET /api/v1/stories/:storyId/sessions*` + `/acp`）。
- 推荐：**删除** `/api/v1/pages/instances` 路由 + `buildPageData` 的 `instances` 页面分支与类型枚举值 + 前端 `usePageData` 里的 `instancesPageSchema`/`instancesJobs`/拉取分支/对应测试。若未来实例页需要页面级聚合数据，再新建端点。
- 备选（若想少动）：保留路由但返回 `{ snapshotAt }`，不推荐——留一个永远空数据的端点。

#### 4.5.5 前端字段

| 位置                                                                                 | 字段 / 符号                                                                                                                                                                                                                                                             | 处置                                                          |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `apps/web/src/composables/usePageData.ts`                                            | `instancesPageSchema`、`instancesJobs`、`jobSchema`/`Job` import、`loadAll` 中的 instances 拉取                                                                                                                                                                         | 删                                                            |
| `apps/web/src/composables/useConsole.ts`                                             | `storyJobs`、`jobs`、`jobsByStory`、`jobDetail`、`createJob`、`openJob`、`replyToJob`、`renameJob`、`controlJob`、`prepareJob`、`streamJobOutput`、`loadStoryJobs`、`loadResumableSessions`、`resumeSelectedSession`、自动 respawn 等；`storyJobs` 相关 `jobsPollTimer` | 删（保留 `jobPrompt` 若定时/实例模板仍用，或改通用 `prompt`） |
| `apps/web/src/composables/useJobExtras.ts`（+ test）                                 | 整个文件（prefs/detail/自动 respawn）                                                                                                                                                                                                                                   | 删（Q2 放弃 groups；置顶改 `/sessions/pins`）                 |
| `apps/web/src/utils/job-output-elx.ts`、`job-output.ts`、`job-respawn.ts`（+ tests） | 整个文件                                                                                                                                                                                                                                                                | 删                                                            |
| `apps/web/src/views/InstancesView.vue`                                               | 「后台 Job」折叠区（`jobsByStory` / `openJob` / `isJobOutputActive` 等）                                                                                                                                                                                                | 删；后台任务以专属会话形态出现在会话列表（带徽标）            |
| `apps/web/src/views/InboxView.vue`                                                   | 顶部「运行中实例」= `jobs.filter(busy)`                                                                                                                                                                                                                                 | 删（Q1）                                                      |
| `apps/web/src/utils/agent-cards.ts:185`                                              | `card.instance.activeJobs`                                                                                                                                                                                                                                              | 删                                                            |
| `apps/web/src/views/AgentView.vue:2991`                                              | `inspectorCard.instance.activeJobs` 展示                                                                                                                                                                                                                                | 删该行                                                        |
| `apps/web/src/composables/useInboxAnswers.ts`、`useJobExtras` 等                     | 对 `jobPrefsSchema` 等 import                                                                                                                                                                                                                                           | 删                                                            |

#### 4.5.6 验证清单

1. `rg -in '\bjobs?\b' apps packages --glob '!**/dist/**'` 剩余命中只允许：`WorkspaceInitializationJob` / `workspaceInitializationJobSchema` / `workspace-initialization-jobs.json` / `blocked_job`（如保留）/ 注释里的历史说明。
2. `pnpm typecheck` 与 `pnpm lint` 全绿；`pnpm test`（server + web）全绿。
3. `pnpm graphify update .` 后 graphify 中不再有 `routes/jobs.ts`、`jobSchema` 等节点。
4. 手工验证：启动 web，打开收件箱（无「运行中实例」卡片）、实例页（无后台 Job 折叠区、会话列表带定时任务徽标）、定时页（无选 session 控件）。

### 4.5 与原两份文档的关系

本文件合并并取代 `docs/定时任务专属Session方案.md`（第一部分）与 `docs/定时任务模块重构评审.md`（第二部分），并新增第三部分（Job 接口平替评估）与第四部分（统一目标与实施路线）。两旧文件在合并后删除。
