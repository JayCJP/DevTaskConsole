Status: proposed

# 实例页慢接口治理：轻量化实例页数据 + 缓存与降级

## Problem Statement

2026-12-17 用已登录浏览器实测 `http://127.0.0.1:5432/instances`（web :5432 → server :7788 → CodeBuddy Story 服务 :60207），实例页相关接口存在多类 >1s 延迟：

| 接口                                               | 实测耗时                                        | 触发时机                                                                                   |
| -------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /api/v1/pages/inbox`                          | 6.7–17s（多次 6.8s / 8.7s / 11s / 12.8s / 17s） | 实例页 `loadInstances()` 只为了拿 `workspacePipelines` 分组，却承担了整页 inbox 的聚合成本 |
| `GET /api/v1/pages/inbox?refresh=1`                | ~17s                                            | 实例页刷新按钮（`useConsole.ts:124-126` → `loadInstances(true)`）                          |
| `GET /api/v1/stories/:id/sessions`（运行中 Story） | 4.5s → 10.7s（5s TTL 命中时回到 5ms）           | 点击运行中 Story 的「主会话」                                                              |
| `GET /api/v1/stories/:id/sessions/live`            | 6.4s（返回体仅 75B）                            | 打开会话                                                                                   |
| `GET /api/v1/stories/:id/sessions/:sid/replay`     | 13.4s（返回 154KB）                             | 打开历史会话                                                                               |
| `GET /api/v1/stories/:id/sessions/:sid/cost`       | 6.5s（返回 594B）                               | 打开会话（与 replay 并行请求，不叠加）                                                     |
| `GET /api/v1/pages/crons`                          | 7.5s                                            | 定时页，与 inbox 同源的 runtime 段                                                         |
| `GET /api/v1/pages/release-gate`                   | 2.4s                                            | 仅 `force` 首次探测 6 个外部通道时                                                         |

实例页其余接口均很快：`/api/v1/workspaces` 7–14ms、`/api/v1/stories/services` 30–130ms、`/api/v1/services/events?limit=50` 8ms；已停止/未启动 Story 的 `/sessions` 直接 503（5–7ms）。

## Root Cause（代码已核实）

1. **实例页为拿流水线走了整个 inbox 聚合**：`apps/web/src/composables/usePageData.ts:167-177` 的 `loadInstances()` 直接 `await loadInbox(force)`。后端 `buildPageData('inbox')`（`apps/server/src/aggregator/snapshot.ts:622-728`）串行执行两级：`loadLocalSegment`（`readLocalHarness` 递归扫描工作区目录并 upsert stories 索引，`apps/server/src/aggregator/local-harness.ts:176`）→ `loadRuntimeSegment`（`detectCodeBuddyChannel` 执行 `codebuddy --version`，3s 超时；`loadCronSnapshot`）。
2. **runtime 段的 cron 实时查询按 Story 逐个打上游，且超时未封顶**：`loadRealtimeCrons`（`snapshot.ts:901` 起）对每个 running Story 服务先 `listSessionIds(port, cwd)`（上游 `/api/v1/sessions/live`），再对每个 cron/映射**串行** `scheduledTaskClient.list(port, ...)`。`snapshot.ts:102-104` 虽定义了 3s 的 `runtimeCronClient`，但只在聚合器默认替身里用到；`server.ts:369` 注入给页面聚合器、`buildCronFacts`、`/api/v1/snapshot`、storyContextCards 的 `scheduledTasks` 是 `new ScheduledTaskClient(codeBuddyApi)`（默认 **30s** 超时），因此单个慢/挂起的 Story 服务会把 `pages/inbox` 拖到 30s 级别；实测 6–17s 即运行中 Story :60207 的 `sessions/live` 6s 级延迟的叠加。
3. **页面级接口单飞只去重不缓存**：`server.ts:413` 的 `createSingleFlight` 每次请求仍实时构建，连续访问/刷新都重跑全程；`channel-status.ts` 有 8h 缓存，但 `loadChannelStatus(force)` 在 `force=true`（`?refresh=1`）时并行重测 GitLab/DevOps/TAPD 等外部通道，进一步抬高 refresh 路径耗时。
4. **会话列表缓存过短且子接口完全无缓存**：`sessions-cache.ts` 仅 5s TTL（按 Story 分区）且路由层 `loadSessionsPage(storyId, load)` 从未传 `force`；`/sessions/live`、`/sessions/:sid/replay`、`/sessions/:sid/cost` 路由（`apps/server/src/routes/codebuddy-sessions.ts:149-200`）均无缓存、无短超时，单次透传上游（30s 默认超时）。
5. **慢点在 Story 服务上游**：`/sessions/live`（75B）6.4s、`/sessions/:sid/cost`（594B）6.5s 说明延迟在 CodeBuddy Story 服务进程 :60207 自身处理（会话文件扫描/状态聚合），不在 DevTaskConsole 路由层（路由只做 `ensureStoryService` + 单次 `api.request`）。`replay` 154KB/13.4s 是该上游回放聚合慢，前端 `useStoryAgentSession.ts:487` 已与 `cost` 并发拉取，不叠加但都等。

## User Stories

1. 作为使用实例页的开发者，我打开或刷新 `/instances` 时，期望首屏分组数据在 1s 内出现，而不是等待整个收件箱聚合（含定时任务运行时查询）完成。
2. 作为使用实例页的开发者，我点开某个运行中 Story 的主会话或历史会话时，期望会话列表、实时状态、历史回放和用量在 1s 量级内返回，而不是 4–13s 白屏。
3. 作为开发者，我不希望优化改变实例页、会话页、收件箱页、发布页的既有展示行为和写操作后的数据新鲜度语义（写操作后应立刻看到最新）。
4. 作为开发者，我希望上游 Story 服务不可达/挂起时有确定性的降级上限，而不是把页面拖到 30s。
5. 作为维护者，我希望改动只触及「页面数据聚合、会话路由缓存、前端加载顺序」，不重写界面、不改审批/对话流链路，且每一项都有单测与浏览器实测数据。

## Proposed Changes

### 1. 实例页专用轻量接口（P0，预计收益最大）

- 新增 `GET /api/v1/pages/instances`，返回 `{ workspacePipelines, requirements, snapshotAt }`。
- 后端在 `PageKind` 增加 `'instances'`，`buildPageData` 只执行 `loadLocalSegment`（只读 `workspacePipelines` 与 `requirements`，不碰 `loadRuntimeSegment` / `loadCronSnapshot` / `codebuddy --version`）；流水线复用 `buildWorkspacePipelines`（`apps/server/src/aggregator/workspace-pipelines.ts:38`）纯派生逻辑，避免复制判定规则。
- `buildWorkspacePipelines` 的 `crons` 入参在 instances 页传空数组：实例页分组 `buildInstanceGroups`（`apps/web/src/utils/instance-groups.ts:21-59`）只读取 `pipeline.path/name/primaryProject/story.requirement`，不读取 `pipeline.crons`（该字段是 `useCronsPage.ts:108-138` 的 crons 页在用），此语义变化可接受，需在 ticket 中写测试断言。
- `usePageData.loadInstances(force)` 改请求 `/api/v1/pages/instances`（force 时带 `refresh=1`），保留 `workspacePipelines` 写入与 `loaded` 标记；`fetchPage` 去重 key 用 `instances:${force}`。
- 同步更新两处既有断言：前端 `usePageData.test.ts` 的「实例页复用收件箱接口」改为「实例页请求 `/pages/instances` 且不请求 `/pages/inbox`」；后端 `server.page-data.test.ts:88-95` 的「instances endpoint is removed and returns 404」改为 200 响应格式断言。
- 备注：`.scratch/snapshot-split/spec.md` 曾规划过 `/pages/instances` 后被下线（因实例页切到 Sessions + ACP 不再需要实例列表），本次以「只返回流水线上下文」的最小形态恢复，不是回退到旧的实例列表接口。

### 2. runtime 段 cron 查询加短超时、缓存与降级（P0）

- **超时对齐（只对聚合只读派生短客户端，不动写路径）**：在 `server.ts:367-372` 为聚合器派生一个 3s 的只读客户端 `new ScheduledTaskClient(new CodeBuddyApi(RUNTIME_TIMEOUT_MS))` 放进 `defaultCronAggregatorDeps`（或仅注入给 `buildPageData`/`buildCronFacts`/`snapshotProvider`/`storyContextCardsProvider`），全局 `scheduledTasks`（cron 写路由、MCP、cron-service）保持 30s，不能把全局实例改短。`RUNTIME_TIMEOUT_MS` 从 `snapshot.ts` 导出复用。
- **单 Story 整体 deadline（不只是单次调用超时）**：`loadRealtimeCrons` 对每个 Story 整体加 `Promise.race` + 3s deadline（例如用 AbortController/定时器包住 `listSessionIds` + 全部 `list` 调用），超时后跳过该 Story 并把错误记入 `errors`。否则一个 Story 有 K 个 cron 时最坏 (K+1)×3s 串行，目标「单页 worst-case ≤3s」不成立。同时核实 `storyServiceSupervisor.inspect`（app-hc 模式下可能走 `hc get` CLI，默认 15s）是否在 runtime 段内无超时阻塞，有则加短超时或复用已缓存的 service 信息。
- **结果短缓存 + stale 降级（缓存键含 storyId/port/cwd）**：`loadRealtimeCrons` 按 `(storyId, port, cwd)` 缓存最近一次成功结果（`sources` + `ownerMissingTaskIds`）3–5s；超时/失败时用缓存值，服务重启换端口时旧缓存自然失效。缓存命中时 `channel.stale=true`，不把降级错误计入 `channel.ok=false`（避免顶栏通道告警误报），并避免旧的 `errors` 在缓存命中时重复累加。
- **`listSessionIds` 减少上游负载**：上游 `/api/v1/sessions?cwd=<service.cwd>` 在 Windows 小写盘符下会漏会话（`codebuddy-sessions.ts:82-86` 注释），保留 `cwd=*` 全量拉取后本地过滤，但给 `ScheduledTaskClient.listSessions` 层加按 `cwd` 键的 5s 结果缓存，使 runtime 聚合、`cron-service`/`cron-recovery`/`story-context-cards` 等调用方共享同一份缓存，不只让 runtime 段受益。

### 3. 页面级快照短缓存（P1）

- 在 `createSingleFlight` **外层**（`server.ts:409-422`）加一层按 `page` 分区的 TTL 缓存（建议 5–10s），仅对 `inbox` / `crons` / `instances` 生效；`release-gate` 本身已快（只读 local 段 + channel 缓存），`detail` 含 TAPD 增强且每次切换 Story 带不同 storyId，**不纳入页面级缓存**（或按 storyId 单独建 key），避免切换 Story 显示上一份数据、以及吞掉抽屉刷新时的 `force=1` TAPD 重拉。
- 规则：`force=false` 命中有效缓存直接返回（带 `stale: true` 或原 `snapshotAt`）；过期后先返回旧值并异步重建（stale-while-revalidate）；`force=true` 穿透缓存重建并回写。异步重建期间若来了 `force=true` 请求，用递增版本号/时间戳守卫，旧的 in-flight 结果不得覆盖新结果；重建失败保留旧值并标 `stale: true`，不清空缓存。
- 缓存边界只放「页面级派生结果」，不缓存 TAPD/外部通道原始探测（`channel-status.ts` 独立 8h 缓存维持现有规则）。

### 4. `refresh=1` 路径减少不必要的通道重探测（P1，需按页面区分）

- 现状：`server.ts:368-370` 的 `pageDataProvider` 对所有页面统一执行 `channelStatusProvider(force)`，`?refresh=1` 会把 GitLab / DevOps / TAPD / CodeBuddy CLI / crons / localHarness / agent 全部重测，外部 HTTP 探测是秒级开销。
- 改动：把 `channelStatusProvider(force)` 的选择下沉到各页面：
  - `inbox` / `crons` / `instances` 的 `force=1` **不重测通道**，只用 `channelStatusProvider(false)`（8h 缓存）；
  - `release-gate` 的 `force=1` 仍要重测（其响应体依赖 `channels.devops`，`routes/page-data.ts:100-118`，`useConsole.ts` 的发布页刷新依赖此语义）；
  - `detail` 的 `force=1` 仍要重测 TAPD（`snapshot.ts:700` 依赖 `channels !== undefined` 跳过 listTools 探测，抽屉里强制刷新要真打 TAPD）。
- 同步补偿：`useConsole.ts:106-145` 的 `refreshCurrentPage` 目前依赖 `pages/*?refresh=1` 顺带刷新 `channel-status` 进程内缓存来更新顶栏；拆分后 `inbox`/`board`/`crons`/`instances`/`workspaces` 等分支需补一次 `channelStatus.load()`（或分发 `CHANNELS_UPDATED_EVENT`），保证顶栏通道状态在页面刷新后仍更新。

### 5. 会话接口缓存与前端加载顺序（P1）

- **服务端缓存**：
  - `/sessions` 的 TTL 由 5s 提到 30s（写操作经 `invalidateSessionsCache(storyId)` 主动失效，已有通道）；服务刚启动后若返回空列表不写入缓存（或 `ensureStoryService` 启动成功后主动失效），避免启动空响应被缓存 30s。
  - `/sessions/live` 单独缓存 5s（返回体仅 75B，挡连点）。注意前端 `cron-owner.ts` 的 `isCronOwnerSessionBusy` 直连上游 `/api/v1/sessions/live` 不经本路由，缓存不影响占用判定；需确认前端无「刷新活会话立即生效」按钮。
  - `/replay` 按 `(storyId, sessionId)` 缓存 30s，`/cost` 缓存 15s；**三个缓存统一纳入 `invalidateSessionsCache(storyId)` 的失效入口**，rename/pins/reply/delete/ACP 写操作后一并清理，避免删除会话后 replay 返回旧数据、发消息后 cost 15s 内不更新。
  - 子接口超时按接口区分：`live`/`cost` 用 8s 级短超时，`replay` 至少 15–20s（否则 13.4s 的慢回放会变成永远失败，只能靠缓存命中）；超时时后端显式识别 `TimeoutError` 返回 504 与明确 code，或前端按「任意非 200 / 空结果」降级（当前 `codeBuddyError` 把超时映射成 503，需统一口径），live 缺失则只显示会话列表、cost 缺失不显示用量区、replay 失败保留已渲染的会话列表。
- **前端加载顺序**：
  - 现状 `loadStorySessions` 已先 `/sessions` 后（可选）`/sessions/live`，`selectStory` 走 `loadStorySessionsOnly`（仅 sessions）；保持「`/sessions` 回来即渲染会话列表，`/sessions/live` 并行或后置且失败不阻塞」。
  - `useStoryAgentSession.ts:487` 的 `openSession` 目前是 `Promise.all([replay, cost.catch()])`，`historyLoading` 包住 replay+cost+ACP resume，导致 **cost 的超时会拖住消息渲染**；需把 `cost` 移出 `Promise.all` 单独 await/回填，不参与 `historyLoading` 的收尾；`replay` 失败不能把整个 `openSession` 的 `catch` 走到 `actionError` 而清掉会话列表渲染（保留已加载的列表与骨架）。
- **根治项（超出本仓库）**：`/sessions`、`/sessions/live`、`/replay`、`/cost` 的 4–13s 延迟来自 CodeBuddy Story 服务 :60207 进程自身（读取 Windows 会话文件、回放聚合），需同步反馈上游排查；本仓库只能通过缓存、短超时与降级把用户可感知等待压到 1s 量级。

## 目标指标

| 场景                                | 现状        | 目标                                                |
| ----------------------------------- | ----------- | --------------------------------------------------- |
| `/instances` 首屏 `pages/instances` | 6.7–17s     | < 1s（仅 local 段）                                 |
| `/pages/inbox`（含运行中 Story）    | 6.7–17s     | ≤ 3s（单 Story 整体 deadline 封顶），命中缓存毫秒级 |
| `/pages/inbox?refresh=1`            | ~17s        | ≤ 5s（不重测全部通道）                              |
| `/sessions`（缓存过期首次）         | 4.5–10.7s   | 上游返回决定；缓存内 ≤5ms                           |
| `/sessions/live` / `/cost`          | 6.4s / 6.5s | 缓存命中毫秒级；未命中短超时降级                    |
| `/replay`                           | 13.4s       | 缓存命中毫秒级；未命中不阻塞会话列表渲染            |

## Out of Scope

- 不重写实例页界面与对话流组件（`InstancesView.vue` 当前已有未提交改动，不在本方案内碰 UI 行为）。
- 不修改 CodeBuddy Story 服务（:60207）实现；仅在本仓库做缓存/降级与上游反馈。
- 不改审批链路、不引入新依赖、不改 `/api/v1/snapshot` 兼容语义（写操作内部依赖继续保留）。
- 不下沉改造 `cron-service`/`cron-recovery` 自身的会话解析逻辑（仅共享 `listSessions` 缓存）。

## Verification

1. **后端单测**：
   - `server.page-data.test.ts`：新增 `'instances'` 页不调用 `loadRuntimeSegment`/`loadCronSnapshot`/`detectCodeBuddyChannel`，只返回 `workspacePipelines`/`requirements`；旧 404 断言改写。
   - 新增 runtime 段超时/降级用例：某 Story 服务 slow/mock 超时后 `pages/inbox` 在 3s deadline 内返回且 error 记录、不抛 500；单 Story 多 cron 不叠加超时；cron 缓存命中返回 `stale` 且 `ownerMissingTaskIds` 一致。
   - 页面级短缓存：`inbox` 普通请求命中缓存、`force=1` 穿透；`detail` 不命中缓存；异步重建期间 `force=1` 不被旧 in-flight 覆盖。
   - `sessions-cache.test.ts` 扩展 TTL、单飞与三缓存统一失效；`codebuddy-sessions` 路由测试补 live/cost/replay 缓存与超时降级；`snapshot.test.ts` 注入替身的既有测试确认不受默认 `runtimeCronClient` 影响。
2. **前端单测**：`usePageData.test.ts` 改断言；`useStoryAgentSession.test.ts` 补 live 失败不影响会话列表渲染、cost 超时不阻塞消息渲染用例。
3. **浏览器实测**（ego-browser，已登录 :5432）：复跑本次基准（`pages/instances`、`pages/inbox`、运行中 Story `/sessions`、`live`、`replay`、`cost`）记录优化前后耗时；确认实例页首屏与打开会话 1s 量级、顶栏通道状态刷新后仍更新、无加载卡死。
4. **回归**：`pnpm lint`、`pnpm typecheck`、`pnpm test` 全绿；`graphify update .` 刷新图谱。

## Notes

- 本次实测环境：web :5432，server :7788，运行中 Story 服务 :60207（`opt-offline-pool`，1 个历史会话 `01a21742-52d8-7625-9db0-b66c221f80a2`）。运行中 Story 越多、`pages/inbox` 的 runtime 段越慢；已停止 Story 的 `/sessions` 返回 503 且仅 5–7ms。
- 现有限制：`.scratch/snapshot-split/spec.md` 的「无缓存、按请求实时组装」是当时决策（避免 TAPD 429），本方案只对页面级派生结果加极短 TTL（5–10s）缓存并以 `force=1` 穿透，不缓存 TAPD/外部通道原始探测；`detail` 不纳入页面缓存，抽屉刷新仍实时打 TAPD，需在评审时确认此边界可接受。
- 两处超时/通道隐患点须在 ticket 中一并修正：① `apps/server/src/aggregator/snapshot.ts:102-104` 的 `runtimeCronClient` 与 `server.ts:369` 的 `scheduledTasks` 是两套客户端，`RUNTIME_TIMEOUT_MS` 未作用到运行时 cron 只读链路（聚合器需派生 3s 只读实例，写路由保持 30s）；② 第 4 项拆分通道重探测后，`refreshCurrentPage` 要补通道状态刷新，否则顶栏状态不再随页面刷新更新。

## Comments

### 2026-12-17 开发者 agent review 结论

Reviewer（general-purpose 开发者 agent）逐条核对了根因行号与第 1–5 项可行性，结论如下，已全部吸收进正文：

**必须修改（已并入正文）**

1. 第 3 项：短缓存按 `page` 分区时须区分 `force`；`detail` 的 key 不分 storyId 会串数据且会吞掉抽屉 `force=1` 的 TAPD 重拉 → 已改为仅 `inbox`/`crons`/`instances` 纳入缓存，`detail`/`release-gate` 不纳入。
2. 第 3 项：SWR 异步重建需版本号/时间戳守卫，重建失败保留旧值并标 `stale`。
3. 第 4 项：`release-gate` 的 `force` 依赖 `channels.devops`、`detail` 依赖 TAPD 通道探测，不能一律不重测通道 → 已按页面下沉；且 `refreshCurrentPage` 现依赖 `pages/*?refresh=1` 顺带刷新顶栏通道状态，拆分后需补 `channelStatus.load()`。
4. 第 2 项：`loadRealtimeCrons` 单 Story 内 `listSessionIds` + 多次 `list` 是串行的，单次 3s 不等于页面 3s → 已改为单 Story 整体 deadline；并核实 `supervisor.inspect` 无超时阻塞风险。
5. 第 2 项：降级缓存必须连同 `ownerMissingTaskIds` 一起恢复，缓存键含 `(storyId, port, cwd)`。
6. 第 5 项：`invalidateSessionsCache` 现有入口只清 `/sessions`，新缓存必须统一纳入失效（删除会话后 replay 不能返回旧数据、发消息后 cost 要刷新）。
7. 单测：`server.page-data.test.ts:88-95` 有「/pages/instances 返回 404」的既有断言，新路由后需改写（正文已写明）。
8. 第 2 项：仅聚合只读派生一个 3s `ScheduledTaskClient`，不能改全局 `scheduledTasks`（cron 写路由/MCP 共用 30s 实例）。

**建议修改（已并入正文）**

1. `pipeline.crons`：instances 页传空数组前已核实 `buildInstanceGroups` 不读取 `pipeline.crons`（仅 `useCronsPage.ts` 使用），正文补了语义说明。
2. `openSession` 的 `cost` 目前在 `Promise.all` 内被 `historyLoading` 等待，需移出以不阻塞消息渲染；`replay` 失败不应清掉已渲染的会话列表。
3. `listSessions` 的 5s 缓存应放在 `ScheduledTaskClient` 层共享给 runtime 聚合与 cron-service/cron-recovery/story-context-cards。
4. 降级的 `channel.ok` 口径：缓存命中标 `stale` 不误报通道告警，避免旧 errors 重复累加。
5. `release-gate` 不纳入页面缓存（收益低且干扰 force 语义）。
6. 超时口径：`codeBuddyError` 现在把超时映射成 503 不是 504，需显式识别 `TimeoutError` 或前端按非 200 降级；`replay` 超时至少 15–20s。
7. `/sessions` 30s TTL 下服务刚启动的空列表不能缓存 30s，需启动成功后失效或空结果不缓存。

**无问题 / 方向确认**

- 新增 `/pages/instances` 只跑 local 段并复用 `buildWorkspacePipelines`；`usePageData` 的 `fetchPage` key 机制兼容。
- 页面级短缓存放在 `createSingleFlight` 外层，不影响 `/api/v1/snapshot` 写操作实时语义。
- 根因「:60207 Story 服务上游慢」与路由层代码事实一致。

### 2026-12-17 review 增量：值得做的补充项

以下为对「必须改 / 建议改」重新筛选后的**值得做**项（与上面正文已并入的一次 review 不重复），直接对应代码位置与实施方式，评审确认后按此拆 ticket。

#### 必做（建议并入正文对应条款）

1. **页面级短缓存的边界与单测清单**（对应第 3 项）
   - 缓存只包 `pageDataProvider`（`server.ts:413-422`），**不包** `snapshotProvider`（`/api/v1/snapshot`，写操作门控 `devops.ts:127,176`、`story-services.ts:95`、`cron-service.ts:846` 都走它，必须保持实时）；`cronFactsProvider`/`storyContextCardsProvider` 也不缓存。
   - 单测固定：① `inbox` 两次普通请求只构建一次；② `inbox?refresh=1` 不命中缓存且回写；③ `detail` 两次不同 storyId 各构建一次、不命中；④ SWR 异步重建期间来 `force=1`，旧 in-flight 结果不得覆盖新结果；⑤ 重建失败保留旧值并标 `stale`。
   - 缓存**仅进程内存**（与 `channel-status.ts` 一致），不写盘，重启即空；不引入新缓存文件。

2. **会话缓存与 `invalidateSessionsCache` 的失效矩阵**（对应第 5 项）
   - 三个新缓存（`/sessions` 30s、`live` 5s、`replay` 30s、`cost` 15s）全部挂在 `sessions-cache.ts` 同一模块，`invalidateSessionsCache(storyId)` 一次性清掉；ACP 回复/发送成功后按已有 `invalidateSessionsCache` 调用点统一触发（核对确认 `apps/server/src/routes/acp.ts:155` 已有调用，无需新增路由）。
   - 单测：rename/pins/reply/delete/ACP 写后四个缓存均失效；服务刚启动的 `sessions: []` 不写入缓存（空结果不缓存或 `ensureStoryService` 启动成功后失效）。

3. **前端 `openSession` 拆分 `cost`**（对应第 5 项）
   - 现状 `useStoryAgentSession.ts:487` 是 `Promise.all([replay, cost.catch()])`，`historyLoading`（501-563）等两者都完成才收尾；改为 `replay` 与 `ACP resume` 决定 `historyLoading`，`cost` 单独发起、完成后回填 `sessionCost`，失败静默；`replay` 失败时保留已加载的 `/sessions` 列表与会话骨架，不写 `actionError` 清空对话区。
   - 单测：mock `cost` 超时 30s 时消息区先渲染；mock `replay` 失败时会话列表仍在；`live` 失败时列表仍在。

4. **`loadRealtimeCrons` 单 Story deadline 的落地方式**（对应第 2 项）
   - 在 `snapshot.ts` 的 `loadRealtimeCrons` 里按 Story 包一层 `withTimeout(promise, 3000)`（`Promise.race` + 定时器，不用全局状态），超时后记录一条 timeout error 并跳过该 Story；`storyServiceSupervisor.inspect` 在 app-hc 模式可能走 `hc get` CLI 默认 15s，一并纳入该 3s deadline（或直接用 `list()` 里已有的 service 快照，不做二次 inspect）。
   - 单测：构造 1 个 Story 含 3 个 cron、每次 `list` 阻塞 2s，断言 `pages/inbox` 整体 ≤3s 返回、仅 1 条 timeout error。

#### 可选 / 后置（先不做，记录理由）

1. **`/pages/instances` 是否返回 `requirements`**：实例页实际上只用 `workspacePipelines`（`buildInstanceGroups` 只读 `pipeline.path/name/primaryProject/story.requirement`）；实施时先查 `useConsole.ts:478,641,769` 对 `workspacePipelines` 的消费字段，只返回用到的字段即可，避免大响应。此项为实施细节，不阻塞。
2. **`ScheduledTaskClient.listSessions` 5s 共享缓存**：收益有但不急；缓存键必须是 `cwd`（`sameWorkspacePath` 归一化后）且需要能被写操作失效，保留为 P1 第二批。
3. **`/sessions` 增加 `?refresh=1` 穿透**：当前路由从未传 force，用户没有对会话列表的强制刷新入口，本次不新增。
4. **`/api/v1/workspaces` 与 `/api/v1/stories/services` 的轮询/刷新节奏**：实测 7–130ms 已达标，不在本次范围。
5. **`release-gate` 首次全通道探测 2.4s**：仅 `force` 首次出现，8h 缓存后稳定，暂不做（如后续用户反馈发布页刷新慢再单独处理）。

#### 不建议做（记录理由，防止后续反复讨论）

1. **不碰 `/api/v1/snapshot` 的缓存**：写操作门控与 `story-services` 的 Story 启动都依赖它实时判断「是否可构建/可发布」（`devops.ts:127,176`、`story-services.ts:95`、`cron-service.ts:846`），缓存会改变门控语义。
2. **不改全局 `scheduledTasks` 的 30s 超时**：cron 写路由、MCP、`cron-service` 共用该实例，只给聚合只读链路派生 3s 实例。
3. **不在服务端缓存 `/sessions/live` 超过 5s**：前端 `isCronOwnerSessionBusy` 直连上游不经本路由，路由缓存只挡连点，不影响占用判定；再长会与「实时状态」语义冲突。
4. **不重写实例页 UI / 对话流组件**：`InstancesView.vue` 当前有未提交改动，本方案只动数据加载路径（前端改动限 `usePageData.ts` / `useStoryAgentSession.ts` 与对应测试）。
5. **不修 :60207 上游**：`/sessions`、`live`、`replay`、`cost` 的 4–13s 延迟在 Story 服务进程自身（读取 Windows 会话文件、回放聚合），需反馈上游；本仓库只做缓存 + 短超时 + 降级。
