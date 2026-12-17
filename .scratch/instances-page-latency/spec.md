Status: ready-for-agent

# 页面级接口职责拆清与页面加载提速

来源：2026-12-17 已登录浏览器实测 + 两轮开发者 review + `/grill-with-docs` 访谈（用户确认 Q1–Q8 全部同意；Q3 实例页与 cron 无关、Q6 `inboxRequirements` 更名为通用 `requirements`）。决策记录见 ADR-0011（修订 ADR-0008 的页面接口映射）。

## Problem Statement

开发者在实例页（`/instances`）打开或刷新页面时，左侧工作区分组要等 6.7–17s 才出现；点开运行中 Story 的主会话或历史会话，会话列表、实时状态、回放与用量要等 4.5–13.4s 白屏；收件箱页（`/inbox`）同样被拖到 6.7–17s，定时页（`/crons`）7.5s，看板上下文也要等收件箱聚合。原因是这些页面借用了收件箱页的页面级快照接口来拿工作区流水线与需求上下文，而该接口每次都跑完整本地扫描 + 运行时聚合（含对每个运行中 Story 服务的 30 秒未封顶上游查询）；页面级接口本身也没有任何短时缓存，会话子接口（实时活会话、历史回放、用量）完全无缓存、无短超时。开发者需要各页面在自己需要的数据上尽快出首屏，且上游 Story 服务慢或挂起时有确定性的等待上限和降级表现，而不是把页面拖到数十秒。

## Solution

把页面级快照接口按页面职责拆清，并给慢链路加上确定性上限：

- 收件箱页接口只保留它真正消费的本地派生数据（待决策事项、需求、工作区流水线、待确认问题、快照时间），不再触发运行时聚合；
- 重新提供实例页自己的轻量接口，只跑本地段返回工作区流水线与需求；实例页与看板的流水线上下文都走它，看板的定时任务计数与下次运行时间改由本地定时任务事实推导；
- 定时页接口补上需求列表，定时页不再请求收件箱接口；
- 前端把「收件箱需求」这个全局 Story 需求索引更名为通用的需求列表，由各页面加载共同写入；
- 运行时聚合的只读链路改用 3 秒超时的上游客户端，按 Story 整体设 3 秒截止时间，结果短时缓存并在超时/失败时降级为旧值；
- 页面级接口外层加 5–10 秒内存短缓存（过期先返回旧值再异步重建，强制刷新穿透并回写），且强制刷新不再一律重测全部外部通道；
- 会话列表缓存延长到 30 秒，实时活会话 5 秒、历史回放 30 秒、用量 15 秒，四者统一随写操作失效，并按接口区分短超时与前端降级；打开历史会话时用量不再阻塞消息渲染。

收件箱页、实例页、会话页、发布页的既有展示行为与写操作后的数据新鲜度语义保持不变。

## User Stories

1. 作为使用实例页的开发者，我打开或刷新实例页时想尽快看到工作区分组，而不是等整个收件箱聚合（含定时任务运行时查询）完成。
2. 作为使用实例页的开发者，我切到别的页面再切回实例页时想立刻看到上次的流水线分组，而不是重新等待。
3. 作为使用实例页的开发者，我点击「刷新」时想强制拿到最新的本地工作区与 Story 数据，而不是命中旧缓存。
4. 作为使用实例页的开发者，我点开某个运行中 Story 的主会话时想先看到会话列表，而不是等实时状态与历史回放都回来。
5. 作为使用实例页的开发者，我点开历史会话时想消息区先渲染，用量（cost）晚到也不应该拖住对话。
6. 作为使用实例页的开发者，当实时活会话或历史回放查询失败/超时时想保留已加载的会话列表与骨架，而不是整块白屏或清空对话区。
7. 作为使用实例页的开发者，我删除会话、重命名、发消息后想立刻看到最新会话列表与回放/用量，而不是 15–30 秒内看到旧数据。
8. 作为使用收件箱页的开发者，我打开收件箱页时想只等本地 Harness 数据（待决策事项、建议稿、工作区分组），不受运行中 Story 服务延迟影响。
9. 作为使用收件箱页的开发者，我希望收件箱接口返回的字段与之前完全一致，页面展示与交互无回归。
10. 作为使用定时页的开发者，我打开定时页时不想再被收件箱接口的运行时聚合拖慢，定时页自己的接口应直接给出它需要的需求列表与流水线。
11. 作为使用看板的开发者，我看板上的定时任务计数与下次运行时间仍要正确显示，但不应依赖收件箱接口。
12. 作为使用看板的开发者，我打开看板时流水线上下文与活跃流程应尽快返回，而不是等收件箱聚合。
13. 作为使用发布页的开发者，我在发布页点击刷新时仍会重测 DevOps 通道状态，发布门控语义不变。
14. 作为使用需求详情抽屉的开发者，我在抽屉里强制刷新时仍会实时查询 TAPD，且切换不同 Story 不会看到上一个 Story 的缓存数据。
15. 作为开发者，我希望当某个运行中 Story 服务很慢或挂起时，收件箱/定时等页面的运行时查询在 3 秒内确定性地放弃并记录错误，而不是把页面拖到 30 秒。
16. 作为开发者，我希望运行时查询超时降级时可以回退到上一次成功结果并标记数据为过期，而不是误报通道异常。
17. 作为开发者，我希望对页面数据做强制刷新（refresh=1）时不再重测 GitLab / DevOps / TAPD 等外部通道，但顶栏连接状态仍能保持更新。
18. 作为开发者，我希望连续切换页面或重复进入同一页面时命中短缓存（毫秒级），且重建失败时保留旧值不清空缓存。
19. 作为开发者，我希望新增的页面级短缓存只作用于页面派生结果，不影响写操作所依赖的实时快照门控与 Story 启动判断。
20. 作为开发者，我希望后端保留 `/api/v1/snapshot` 兼容聚合器的原有语义，不删除、不缓存、不改变写操作语义。
21. 作为开发者，我希望全局的定时任务写客户端超时（30 秒）不被缩短，只有聚合只读链路使用 3 秒超时的短客户端。
22. 作为开发者，我希望会话列表的缓存统一由同一失效入口管理，服务刚启动的空列表不会被缓存 30 秒。
23. 作为维护者，我希望前端代码里「收件箱需求」变量更名为通用的需求列表，不再误导为收件箱专属。
24. 作为维护者，我希望改动只触及页面数据聚合、会话路由缓存与前端加载顺序，不重写实例页界面与对话流组件。
25. 作为维护者，我希望每一项改动都有对应的单元测试与浏览器实测数据，且不引入新依赖。
26. 作为维护者，我希望决策有书面记录（ADR 与术语表），后续改动可追溯。

## Implementation Decisions

**API 契约与页面职责划分**

- `GET /api/v1/pages/inbox` 响应字段不变（`inbox`、`requirements`、`workspacePipelines`、`openQuestions`、`snapshotAt`），但构建时只执行本地段（`loadLocalSegment`），不再触发运行时段、定时任务运行时聚合与 CodeBuddy CLI 检测。`inbox` 由工作区流水线与本地 `blocked` 需求、待确认问题纯派生。
- 重开 `GET /api/v1/pages/instances`，返回 `{ workspacePipelines, requirements, snapshotAt }`，只执行本地段；`buildWorkspacePipelines` 的 `crons` 入参一律传空数组（实例页不读流水线 cron；其「定时专属会话」标识来自定时页接口的 `cronsTasks`）。实例页与看板共用该接口的流水线上下文，不新开 `/api/v1/pages/pipelines`。
- `GET /api/v1/pages/crons` 响应在原有 `{ crons, workspacePipelines, snapshotAt }` 上增加 `requirements`。
- 看板上下文改为并发请求 `/api/v1/pages/instances` 与 `/api/v1/pages/release-gate`，不再请求收件箱接口；看板的 `cronCount`/`nextRun` 改由本地定时任务事实（`readLocalCrons`，本地事实已含 `nextRun`）或定时页接口的 `crons` 推导，不触达运行中 Story 服务。
- 前端「收件箱需求」引用更名为通用 `requirements` 引用（全局 Story 需求索引），由 `loadInbox`、`loadInstances`、`loadCrons`、`loadBoardContext` 共同写入，不留别名。

**运行时聚合超时与降级**

- 在服务装配处为聚合只读链路派生一个 3 秒超时的 `ScheduledTaskClient`（独立 `CodeBuddyApi(3000)`）注入到页面聚合器、cron 事实构建、兼容快照聚合与 Story 上下文卡；全局 `scheduledTasks`（cron 写路由、MCP、cron 服务）保持 30 秒，不能改短。`RUNTIME_TIMEOUT_MS` 常量从聚合模块导出复用。
- `loadRealtimeCrons` 对每个运行中 Story 整体设 3 秒截止时间（`Promise.race` + 定时器），覆盖 `listSessionIds` 与全部 `list` 调用（串联调用不会再叠加 K×3 秒）；超时后跳过该 Story 并记录一条错误。`storyServiceSupervisor.inspect` 在 app-hc 模式下可能走 `hc get`（15 秒），一并纳入该 3 秒截止时间，或直接复用 `list()` 中已有的 service 快照。
- 运行中 Story 的实时查询结果按 `(storyId, port, cwd)` 缓存 3–5 秒，缓存内容含实时任务来源与 `ownerMissingTaskIds`；超时/失败时使用缓存值，服务重启换端口时旧缓存自然失效。缓存命中时通道状态标 `stale`，降级错误不计入通道 `ok=false`，不重复累加旧错误。
- `ScheduledTaskClient.listSessions` 按归一化后的 `cwd` 加 5 秒共享缓存，使运行时聚合、cron 服务、cron 恢复与 Story 上下文卡共享同一份结果（可选，可单拆）。

**页面级短缓存与强制刷新语义**

- 在页面数据 provider 的外层（`createSingleFlight` 之外）加按页面分区、仅进程内存的 TTL 缓存（5–10 秒），仅对 `inbox`、`crons`、`instances` 生效；`release-gate` 与 `detail` 不纳入页面级缓存（`detail` 含 TAPD 增强且按 storyId 维度，避免切换 Story 看到旧数据或吞掉强制刷新的 TAPD 查询）。
- 普通请求命中有效缓存直接返回（带 `stale` 标记或原 `snapshotAt`）；过期后先返回旧值并异步重建（stale-while-revalidate，单飞）；强制刷新穿透缓存重建并回写。异步重建期间若来了强制刷新请求，用递增版本号/时间戳守卫，旧的在途结果不得覆盖新结果；重建失败保留旧值并标 `stale`，不清空缓存。
- 不缓存 `/api/v1/snapshot`（写操作门控、Story 启动、cron 回退定位依赖其实时判断）。
- 强制刷新（refresh=1）时不再一律重测外部通道：`inbox`/`crons`/`instances` 使用通道状态缓存（`channelStatusProvider(false)`）；`release-gate` 与 `detail` 仍重测（发布页响应依赖 DevOps 通道状态，抽屉强制刷新要真打 TAPD）。前端 `refreshCurrentPage` 的收件箱/看板/定时/实例分支补一次通道状态加载或事件分发，保证顶栏连接状态在页面刷新后仍更新。

**会话接口缓存、超时与前端加载顺序**

- 会话列表缓存 TTL 从 5 秒延长到 30 秒；服务刚启动返回的空列表不写入缓存（或服务启动成功后主动失效）。
- `/sessions/live` 缓存 5 秒（只挡连点；前端 `isCronOwnerSessionBusy` 直连上游不经本路由，不受影响）；`/replay` 按 `(storyId, sessionId)` 缓存 30 秒；`/cost` 缓存 15 秒；四个缓存统一由 `invalidateSessionsCache(storyId)` 清理（重命名、置顶、回复、删除、ACP 写操作后失效；已确认 ACP 回复成功处已有失败调用点）。
- 子接口超时按接口区分：`live`/`cost` 用 8 秒级短超时，`replay` 用 15–20 秒（避免 13.4 秒的慢回放变成必失败）；超时时后端显式识别 `TimeoutError` 返回 504 与明确错误码（当前统一映射为 503，需统一口径），或前端按「任意非 200 / 空结果」降级。
- 前端 `openSession` 把 `cost` 移出 `Promise.all([replay, cost])`：`replay` 与 ACP 恢复决定 `historyLoading` 收尾，`cost` 单独发起后回填 `sessionCost`，失败静默；`replay` 失败不清空已加载的会话列表与骨架，不写 `actionError` 清空对话区；`loadStorySessions` 保持先 `/sessions` 后（可选）`live`，`live` 失败不阻塞列表渲染。

## Testing Decisions

- 好测试只测外部可观察行为：接口响应字段与状态码、各段构建函数的调用计数、缓存命中/穿透/降级后的响应内容、前端加载后的状态变化；不断言内部实现细节或私有函数调用顺序。
- 最高测试缝在 HTTP 路由层（`server.inject` / 页面 provider 注入假段构建器），复用 `server.page-data.test.ts` 已有的可注入段构建器计数方式；会话缓存复用 `sessions-cache.test.ts` 的 loader 桩；前端复用 `usePageData.test.ts` 的 `apiRequest` mock 与 `useStoryAgentSession.test.ts` 的 fetch/状态桩。
- 后端用例：`instances` 页只调用本地段（`calls = { local:1, tapd:0, runtime:0, cron:0 }`）并返回三字段；原 `/pages/instances` 404 断言改为 200；`inbox` 页只跑本地段且仍能派生 blocked 与待确认事项；`/pages/crons` 响应字段含 `requirements`；运行时段：1 个 Story 3 个 cron 每次 list 阻塞 2 秒时页面在 3 秒截止时间内返回且仅 1 条超时错误、缓存命中标 `stale` 且 `ownerMissingTaskIds` 一致、端口变化缓存失效；页面级缓存：两次普通请求只构建一次、强制刷新穿透并回写、`detail` 不同 storyId 不命中、重建期间强制刷新不被旧的在途结果覆盖、重建失败保留旧值；`release-gate?refresh=1` 仍重测通道；会话缓存：TTL、单飞、四缓存统一失效、启动空列表不缓存；会话路由：`live`/`cost`/`replay` 缓存与超时降级。
- 前端用例：实例页请求 `/api/v1/pages/instances`、不请求 `/api/v1/pages/inbox`，强制刷新带 `refresh=1`；定时页与看板上下文不请求 `/api/v1/pages/inbox`；`loadInstances` 写入通用 `requirements`；`openSession` 中 `cost` 超时 30 秒时消息区先渲染、`replay` 失败会话列表仍在、`live` 失败列表仍在。
- 回归：`pnpm lint`、`pnpm typecheck`、`pnpm test` 全绿；用已登录浏览器的实测脚本复跑基准（`pages/instances`、`pages/inbox`、运行中 Story `/sessions`、`live`、`replay`、`cost`）记录前后耗时，确认实例页首屏与打开会话在 1 秒量级、顶栏通道状态刷新后仍更新、无加载卡死；执行 `graphify update .` 刷新知识图谱。

## Out of Scope

- 不重写实例页界面与对话流组件（实例页当前有未提交改动，只动数据加载路径）。
- 不修改 CodeBuddy Story 服务进程本身（`/sessions`、`live`、`replay`、`cost` 的 4–13 秒延迟在 Story 服务上游，本仓库只做缓存、短超时与降级，并需向上游反馈）。
- 不改审批链路、不引入新依赖、不改 `/api/v1/snapshot` 兼容语义。
- 不下沉改造 cron 服务/cron 恢复自身的会话解析逻辑（仅共享会话列表缓存）。
- 不新增 `/api/v1/pages/pipelines`；不保留 `inboxRequirements` 别名；不缓存 `/api/v1/snapshot` 或全局缩短写客户端 30 秒超时。

## Further Notes

- 目标指标：`/pages/instances` < 1 秒；`/pages/inbox` ≤ 3 秒（运行时段封顶），命中缓存毫秒级；`/pages/inbox?refresh=1` ≤ 5 秒（不重测全部通道）；`/sessions` 缓存内 ≤ 5ms；`/sessions/live`、`/cost`、`/replay` 缓存命中毫秒级，未命中短超时降级且不阻塞会话列表渲染。
- 实测环境：web :5432 → server :7788 → 运行中 Story 服务 :60207（Story `opt-offline-pool`，1 个历史会话 `01a21742-52d8-7625-9db0-b66c221f80a2`）。运行中 Story 越多、收件箱接口运行时段越慢；已停止 Story 的会话列表返回 503 且仅 5–7ms。
- 仍待实现时拍板的两项：`replay` 超时取值 15 秒还是 20 秒；超时错误返回 504 还是 503 + 错误码（影响前端降级判断）。
- 实施顺序、分 ticket 与风险回滚见同目录 `dev-plan.md`（T01、T01b、T01c、T02–T06）；决策记录见 ADR-0011（修订 ADR-0008 的页面接口映射）。
- 代码改动前注意工作树可能混有他人未提交改动（实例页、对话流等），提交时逐文件核对，不要一次性全量暂存。
