Status: proposed

# 拆散 /api/v1/pages/inbox + 页面加载提速 开发方案

来源：`.scratch/instances-page-latency/spec.md`（2026-12-17 实测与两轮 review）。本文把 spec 拆成可排期的开发方案：每个 ticket 含目标、改动文件、步骤、测试与验收；末尾附页面加载提速的统一实施顺序与不变量。

## 0. 本方案要解决的问题（一句话）

`/api/v1/pages/inbox` 名义上是「收件箱页接口」，实际被**实例页 / 定时页 / 看板**借用来拿 `workspacePipelines` / `requirements` / `crons` 上下文，导致每次打开这些页面都要跑完整 local + runtime 聚合（含对每个运行中 Story 的 30s 未封顶上游查询），实测 6.7–17s；会话子接口（`/sessions`、`live`、`replay`、`cost`）4.5–13.4s 无缓存无短超时；页面级接口无任何短缓存。本方案把 inbox 职责拆回原样、其他页面走自己的轻量接口，并给外部慢链路加确定性上限。

## 1. /api/v1/pages/inbox 保留的「最原始形态」

**保留**（收件箱页 `InboxView.vue` + `useConsole.inboxGroups` 真正消费的字段）：

- `inbox`：`buildInbox(workspacePipelines, { requirements, openQuestions })` 派生的待处理事项（`blocked` + 待确认问题）——`useConsole.ts:400,442`、`InboxView.vue:52-56`。
- `requirements`：本地 Harness 需求（`inboxRequirements`，标题映射与 Story 查找）——`useConsole.ts:390,444,647,914`。
- `workspacePipelines`：收件箱分组骨架（一个工作区一个 Story）——`useConsole.ts:479,642`。
- `openQuestions`：建议稿来源（仅收件箱页 `suggestionSegmentsOf`）——`useConsole.ts:535-558`。
- `snapshotAt`。

**从「被借用」里拆走**（其他页不再打 `/pages/inbox`）：

| 页面                   | 需要的数据                                                                                                                      | 新数据来源                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 实例页 `InstancesView` | `workspacePipelines`（`buildInstanceGroups` 只读 `pipeline.path/name/primaryProject/story.requirement`，不读 `pipeline.crons`） | 新增 `GET /api/v1/pages/instances`                                                                                                                                                     |
| 定时页 `CronsView`     | `crons`（本页已有 `/pages/crons` 返回 `crons+workspacePipelines`）+ 归属分组要 `requirements`：`useCronsPage.ts:108-138,215`    | `loadCrons()` 后不再 `loadInbox()`；在 `/pages/crons` 响应补 `requirements`，用 `useCronsPage` 的 `pipeline.crons` 与 `requirements`                                                   |
| 看板页 `BoardView`     | `workspacePipelines`（看板挂 cron 数/下次运行时间：`BoardView.vue:214-244`）+ `harnessActive`（发布门控 `loadReleaseGate`）     | `loadBoardContext` 改为 `Promise.all([loadPipelines(), loadReleaseGate()])`，新增 `loadPipelines()` 调轻量流水线接口（复用 `/pages/instances` 或独立 `/pages/pipelines`，见 T01 决策） |
| 壳层 `useConsole`      | 刷新分发里 `inbox`/`board`/`crons` 的 `loadInbox(true)`                                                                         | 各页刷新改调自己接口（`loadInstances(true)` / `loadCrons(true)` / 看板 `loadBoardContext(true)`）                                                                                      |

**不变量**：

- `/api/v1/pages/inbox` 响应字段与含义**不变**（仍是 5 个字段），收件箱页展示与交互不变；变的只是「谁还调它」。
- `/api/v1/snapshot` 兼容语义不变，写操作门控继续实时（不做缓存）。
- `detail`（需求详情抽屉）仍走 `loadTapdSegment` 实时，不进页面缓存。

## 2. 目标接口契约

### 2.1 `GET /api/v1/pages/instances`（新）

- 响应：`{ workspacePipelines, requirements, snapshotAt }`（与 `/pages/crons` 同级，前端 `loadInstances` 的 `instancesPageSchema`）。
- 实现：`PageKind` 增加 `'instances'`；`buildPageData('instances')` **只调用 `loadLocalSegment`**，不碰 `loadRuntimeSegment` / `loadCronSnapshot` / `detectCodeBuddyChannel`；流水线复用 `buildWorkspacePipelines`（`workspace-pipelines.ts:38`），**`crons` 入参一律传 `[]`**（实例页不读 `pipeline.crons`，`buildInstanceGroups` 只读 `pipeline.path/name/primaryProject/story.requirement`；实例页的会话「定时专属会话」标识来自 `useCronsPage` 暴露的 `crons`，即 `pageData.cronsTasks`，由 `/pages/crons` 提供，`InstancesView.vue:184-191`）。
- 实例页与看板共用该接口的流水线上下文。看板的 `cronCount/nextRun`（`BoardView.vue:214-244`）**不在 `/pages/instances` 响应里派生**，改为看板从本地 cron 事实（`readLocalCrons`，本地事实已含 `nextRun`，`cron-data.ts:323,342,379`）或 `/pages/crons` 的 `crons` 推导——看板本来就需要 cron 数据且不该依赖实例页接口的语义。
- `?refresh=1` 支持（`parseRefresh` 已有机制），行为同其他页面。

### 2.2 `GET /api/v1/pages/crons`（扩展）

- 在现有 `{ crons, workspacePipelines, snapshotAt }` 上**增加 `requirements`**（实测完整 requirements 仅 ~2.4KB）；前端 `cronsPageSchema` 增加 `requirements: z.array(requirementSchema)`，`loadCrons` 写入通用 `requirements` ref（原 `inboxRequirements` 更名，见 2.4），`CronsView` 移除 `loadInbox()`。

### 2.3 看板上下文（grill 已定）

- `loadBoardContext` 改为 `Promise.all([loadInstances(), loadReleaseGate()])`（与实例页共用 `/pages/instances`，不新开 `/pages/pipelines`），不再调 `loadInbox()`。
- 看板 `cronCount/nextRun` 由看板自身已有的 cron 来源推导（本地 crons 事实 `readLocalCrons`，本地事实已含 `nextRun`；或复用 `useCronsPage` 的 `crons`）；`/pages/instances` 不承担 cron 派生。若看板现有代码只能从 `pipeline.crons` 取，则在看板侧加 `loadCrons()` 或从 `cronsTasks` 按 `storyId`/工作区过滤，不新增后端字段。

### 2.4 全局 `requirements` ref（grill 已定，Q6）

- `usePageData` 的 `inboxRequirements` 更名为 `requirements`（它是本地 Harness 需求列表 = 全局 Story 索引，与收件箱无关；`useConsole.ts:390/444/647/914/976/1016` 6 处使用全部同步改名，测试里的 `data.inboxRequirements` 同步改）。
- `loadInbox` / `loadInstances` / `loadCrons` / `loadBoardContext` 都写 `requirements`（同一 local 源，语义一致）；`inboxRequirements` 不再保留别名。

## 3. 页面加载提速的统一实施顺序（按收益/风险）

### Phase A（P0）：止血实例页首屏 —— T01

**T01 新增 `/api/v1/pages/instances` 并切走实例页**

- 后端：
  - `apps/server/src/aggregator/snapshot.ts`：`PageKind` 加 `'instances'`；`buildPageData` 分支 'instances' 只跑 `loadLocalSegment` → `assembleSnapshot`（或直接 `buildWorkspacePipelines` + `requirements`），返回 `{ workspacePipelines, requirements, snapshotAt }`，不调用 `loadRuntimeSegment`。
  - `apps/server/src/routes/page-data.ts`：新增 `GET /api/v1/pages/instances`（同 inbox 结构，`deps.pageDataProvider('instances', force)`）。
  - `buildWorkspacePipelines` 的 `crons` 入参：实例页传 `[]`（不触碰 runtime）；看板复用则按 2.3 用本地 crons 派生。
- 前端：
  - `apps/web/src/composables/usePageData.ts`：`instancesPageSchema`；`loadInstances(force)` 改为请求 `/api/v1/pages/instances`（不再 `loadInbox`），`fetchPage` key `instances:${force}`，写入 `workspacePipelines`/`requirements`/`snapshotAt`。
  - `useConsole.ts`：`refreshCurrentPage` 的 instances 分支不变（`loadInstances(true)` 已指向新接口）。
- 测试：
  - `server.page-data.test.ts`：新增 `'instances'` case，断言 `calls` = `{ local:1, tapd:0, runtime:0, cron:0 }`（assemble 计数按实现）；响应字段为 `workspacePipelines/requirements/snapshotAt`；`server.page-data.test.ts:88-95` 的 404 断言改为 200。
  - `usePageData.test.ts`：断言实例页请求 `/api/v1/pages/instances`、不请求 `/api/v1/pages/inbox`；force 带 `?refresh=1`；`loadInstances` 写入 `requirements`，不读 `inboxRequirements`。
- 验收：实例页首屏 `pages/instances` < 1s（本地实测）；实例页左侧分组、刷新、`refreshCurrentPage` 正常。

**T01b（同属 Phase A，独立提交）**：`buildPageData('inbox')` 去掉 `loadRuntimeSegment`（只跑 `loadLocalSegment`，响应 5 字段不变）；`server.page-data.test.ts` 的 inbox case 改为 `calls` = `{ local:1, runtime:0, cron:0, tapd:0 }` 并断言 `buildInbox` 仍能派生 blocked/待确认；验证收件箱页（`inbox` 列表、分组、建议稿）不受影响。前端不改消费方（inbox 页仍读已改名的 `requirements`）。

**T01c（同属 Phase A，独立提交）**：`inboxRequirements` → `requirements` 全局 ref 重命名（`usePageData` 声明/写入/导出、`useConsole` 6 处、`usePageData.test.ts`）。此步可与 T01/T01b 合并为一个提交，但需在 PR 描述标注改名影响面。

### Phase B（P0）：runtime 段封顶与降级 —— T02

**T02 聚合只读链路的 3s 超时 + 单 Story deadline + stale 降级**

- 后端：
  - `server.ts:367-372`：为聚合只读派生 3s 客户端 `new ScheduledTaskClient(new CodeBuddyApi(RUNTIME_TIMEOUT_MS))`，只放进 `defaultCronAggregatorDeps`（供 `pageDataProvider`、`buildCronFacts`、`snapshotProvider`、`storyContextCardsProvider` 的只读路径）；全局 `scheduledTasks`（cron 写路由、MCP、cron-service）保持 30s；`RUNTIME_TIMEOUT_MS` 从 `snapshot.ts` 导出。
  - `snapshot.ts` `loadRealtimeCrons`：每个 Story 包 `withTimeout(promise, 3000)`（`Promise.race`+定时器），超时记 1 条 error 并跳过；`storyServiceSupervisor.inspect`（app-hc 可能 `hc get` 15s）也纳入该 deadline，或直接用 `list()` 里已有 service 快照不再二次 inspect。
  - 结果短缓存：按 `(storyId, port, cwd)` 缓存 `{ sources, ownerMissingTaskIds }` 3–5s；超时/失败用缓存；命中时 `channel.stale=true`，降级错误不计 `channel.ok=false`，不重复累加旧 errors。
  - `ScheduledTaskClient.listSessions` 按 `cwd` 的 5s 共享缓存（可单拆 T06）。
- 测试：`snapshot.test.ts` / `server.page-data.test.ts`：1 Story 3 cron 每次 list 阻塞 2s → `pages/inbox` ≤3s 返回且仅 1 条 timeout；缓存命中 stale；`ownerMissingTaskIds` 随缓存恢复；端口变化失效。
- 验收：`pages/inbox` 在运行中 Story 慢时 ≤3s 返回；`/pages/crons` 同步受益（同 runtime 段）。

### Phase C（P1）：页面级短缓存 + refresh 语义 —— T03

**T03 `pageDataProvider` 外层 TTL 缓存（SWR）+ `refresh=1` 通道策略下沉**

- 后端：
  - `server.ts:413-422` 外层加内存 TTL 缓存（5–10s），仅 `inbox`/`crons`/`instances`；`detail`/`release-gate` 不缓存。
  - 规则：`force=false` 命中返回旧值（`stale` 标记或原 `snapshotAt`）；过期返回旧值并异步重建（单飞）；`force=true` 穿透并回写；SWR 期间 `force=true` 到达用版本号守卫，旧 in-flight 不覆盖新值；重建失败保留旧值标 `stale`。
  - **不包** `snapshotProvider`（`/api/v1/snapshot`）——写操作门控 `devops.ts:127,176`、`story-services.ts:95`、`cron-service.ts:846` 依赖实时。
  - `refresh=1` 通道策略：`pageDataProvider` 里按 page 决定是否 `channelStatusProvider(force)`：`inbox/crons/instances` 用 `false`（8h 缓存）；`release-gate` 用 `force`（响应体依赖 `channels.devops`）；`detail` 用 `force`（TAPD 探测）。
  - 前端补偿：`useConsole.ts:106-145` `refreshCurrentPage` 的 `inbox/board/crons/instances` 分支补 `channelStatus.load()`，保证顶栏通道状态在页面刷新后仍更新。
- 测试：`inbox` 两次普通请求只构建一次；`force=1` 穿透回写；`detail` 两次不同 storyId 各构建一次；SWR 期间 force 不被旧 in-flight 覆盖；重建失败保留旧值；`release-gate?refresh=1` 仍重测通道。
- 验收：连续切换实例页/收件箱页命中缓存毫秒级；`/api/v1/snapshot` 行为不变。

### Phase D（P1）：会话接口缓存与前端加载顺序 —— T04

**T04 `/sessions*` 缓存、短超时与 `openSession` 拆分**

- 后端（`sessions-cache.ts` 统一托管）：
  - `/sessions` TTL 5s→30s（写后经 `invalidateSessionsCache(storyId)` 主动失效，已有调用点 `codebuddy-sessions.ts:118/213/235/265`、`acp.ts:155`）；服务刚启动的空列表不缓存（或 `ensureStoryService` 启动成功后 invalidate）。
  - `/sessions/live` 缓存 5s（只挡连点；`isCronOwnerSessionBusy` 直连上游不经本路由，不受影响）。
  - `/replay` 按 `(storyId, sessionId)` 缓存 30s；`/cost` 缓存 15s；四个缓存全部由 `invalidateSessionsCache(storyId)` 一次清掉。
  - 超时：`live`/`cost` 8s 级；`replay` 15–20s；超时后端显式识别 `TimeoutError` 返回 504 + 明确 code（当前 `codeBuddyError` 把超时映射 503，需统一口径），或前端按非 200/空结果降级。
- 前端（`useStoryAgentSession.ts`）：
  - `openSession`（:487）把 `cost` 移出 `Promise.all([replay, cost.catch()])`：`replay`+`ACP resume` 决定 `historyLoading`，`cost` 单独发起后回填 `sessionCost`、失败静默。
  - `replay` 失败不清空已加载的 `/sessions` 列表与骨架，不写 `actionError` 清空对话区；`loadStorySessions` 保持先 `sessions` 后（可选）`live`，`live` 失败不阻塞列表渲染。
- 测试：`sessions-cache.test.ts` 扩 TTL/单飞/四缓存统一失效/启动空列表不缓存；`codebuddy-sessions` 路由测试补 live/cost/replay 缓存与超时降级；`useStoryAgentSession.test.ts` 补 `cost` 超时 30s 消息区先渲染、`replay` 失败列表仍在、`live` 失败列表仍在。
- 验收：二次进入同一会话缓存命中毫秒级；首次不超过 8s/15s 上限且界面不卡死。

### Phase E（P2）：收尾 —— T05

**T05 `/pages/crons` 携带 `requirements`，`CronsView` 不再调 `loadInbox()`**

- 后端 `/api/v1/pages/crons` 响应加 `requirements`（`buildPageData('crons')` 已加载 local 段，直接取 `local.requirements`）。
- 前端 `cronsPageSchema` 加 `requirements`，`loadCrons(force)` 写入通用 `requirements` ref（T01c 已改名）；`CronsView.vue:75` 改为 `void loadCrons()`；`refreshCurrentPage` 的 crons 分支只调 `loadCrons(true)`。
- `BoardView` 的 `loadBoardContext` 改为 `Promise.all([loadInstances(), loadReleaseGate()])`（2.3），不再调 `loadInbox()`；`refreshCurrentPage` 的 board 分支同步；看板 `cronCount/nextRun` 改由看板侧 cron 来源推导（2.3）。
- 测试：`usePageData.test.ts` 新增「crons 页不请求 inbox」「board 上下文不请求 inbox」；`server.page-data.test.ts` `/pages/crons` 响应字段含 `requirements`。
- 验收：除收件箱页与壳层必要的收件箱数据外，不再有任何页面在首屏/刷新时请求 `/api/v1/pages/inbox`。

### Phase F（P2）：可选共享缓存 —— T06（可与 T02 合并）

**T06 `ScheduledTaskClient.listSessions` 按 `cwd` 的 5s 共享缓存**

- 放在 `ScheduledTaskClient` 层（不是只在 runtime 聚合里），让 `loadRealtimeCrons`、`cron-service`、`cron-recovery`、`story-context-cards` 共用；键含 `cwd`（`sameWorkspacePath` 归一化后）；写操作能失效。
- 测试：不同 cwd 不串；同名大小写路径归一命中同一缓存。

## 4. 不变量 / 边界（每个 ticket 都要守）

1. `/api/v1/pages/inbox` 响应字段与语义不变，收件箱页 UI 行为不变。
2. `/api/v1/snapshot` 不缓存、不改语义（写操作门控与 Story 启动实时判断）。
3. 全局 `scheduledTasks`（30s）不缩短；只给聚合只读链路派生 3s 只读客户端；不修改 cron 写路由/MCP。
4. `InstancesView.vue` 当前有未提交改动，本方案不动其 UI，只动数据加载路径；提交时逐文件核对，不 `git add -A`。
5. `detail` 不纳入页面缓存；`release-gate` 的 `force` 仍重测 `devops`，TAPD 探测语义保持。
6. 所有新增缓存仅进程内存、重启即空，不写盘、不新增缓存文件。
7. 不改审批/对话流链路，不引入新依赖。

## 5. 验证与回归

- 单测：上述各 ticket 的 case + `pnpm test` 全绿。
- 类型/lint：`pnpm lint`、`pnpm typecheck`。
- 浏览器实测（ego-browser，已登录 :5432）：复跑 spec 基准表（`pages/instances`、`pages/inbox`、运行中 Story `/sessions`、`live`、`replay`、`cost`）记录优化前后耗时；确认实例页首屏与打开会话 1s 量级、顶栏通道状态刷新后仍更新、无加载卡死。
- 图谱：`graphify update .`。
- 回归检查：`/pages/inbox` 字段对比；`/api/v1/snapshot` 行为；`refresh=1` 各页刷新；`pages/stories/:id/detail` 抽屉刷新。

## 6. 风险与回滚

- **T01 风险**：看板 `BoardView.vue:214-244` 的 `cronCount/nextRun` 取自 `pipeline.crons`（当前来自 `/pages/inbox` 的 runtime 结果）；grill 已定 `/pages/instances` 的 `crons` 一律 `[]`，看板改从本地 cron 事实/`/pages/crons` 推导——T05 需在切换 board 上下文前先确认看板 cron 来源（本地 crons 是否够用：本地事实已含 `nextRun`）。回滚：`usePageData.loadInstances` 切回 `loadInbox` 一行即可。
- **T02/T03 风险**：缓存边界放错（缓存到 `snapshotProvider` 或 `detail`）会改变写操作门控与抽屉 TAPD 刷新——缓存仅限 `pageDataProvider` 外层且白名单 `inbox/crons/instances`。回滚：临时关闭 TTL。
- **T04 风险**：`replay` 超时设太短（<15s）会把 13.4s 慢回放变成必失败；`/sessions` 30s TTL 下启动空列表需不缓存。回滚：恢复 TTL 5s 与 `Promise.all` 原样。
- **grill 已拍板**：① 看板与实例页共用 `/pages/instances`，不新开 `/pages/pipelines`；② `/pages/instances` 的 `pipeline.crons` 一律 `[]`，看板 cron 计数改由本地 crons/`/pages/crons` 推导；③ `inboxRequirements` 直接更名为 `requirements`（不留别名）；④ **仍待定**：`replay` 超时取值 15s vs 20s；⑤ **仍待定**：超时错误返回 504 还是 503 + code。
