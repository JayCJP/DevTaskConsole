# DevTask Console · Node 后端设计评审与优化建议

> 评审基线：`main@600b795`，最近一次涉及后端的提交为 `b128456`。范围：`apps/server/src`，并核对共享契约与前端消费点。本文记录现状、风险与建议，修复尚未实施。
>
> 配套文档：[后端可靠性与模块化需求规格](../.scratch/backend-reliability/spec.md) · [领域术语](../GLOSSARY.md) · [前一轮架构优化记录](后端架构优化方案.md)

## 1. 结论与优先顺序

建议保留 Fastify、TypeScript、Zod 和 SQLite 的模块化单体架构。最先要解决的是三项正确性问题：不完整的扫描会清掉绑定，清理实例时使用了另一种 ID，写操作之后的查询仍能把写入前的数据存回缓存。三者都能在现有边界内修复，无需先重排目录。

第二步让 HTTP、小熊 Agent 的 MCP 工具和后台作业共享同一套写入规则。当前接口已按领域拆分，但数据变更后的清理、缓存失效和恢复仍由不同入口各自处理。最后再拆分入口文件和 Agent 编排器，优化实例并发。

| 编号 | 优先级 | 对用户或维护者的影响                                            | 核验方式                       | 需求 |
| ---- | ------ | --------------------------------------------------------------- | ------------------------------ | ---- |
| F01  | P1     | 声明文件暂时读不到，手工保存的绑定可能永久丢失                  | 模拟文件读取 + 真实临时 SQLite | R01  |
| F02  | P1     | 解绑或删除工作区后，实例可能继续运行；ID 碰巧重合时可能选错目标 | HTTP 注入记录查找键 + 源码     | R02  |
| F03  | P1     | 写操作后重新查询仍得到旧值，并按新数据缓存                      | 两个真实缓存函数的组合实验     | R03  |
| F04  | P2     | 由小熊 Agent 操作后，页面与实际结果不一致                       | 双入口调用链比对               | R04  |
| F05  | P2     | 本地页面冷启动等待无关外部通道                                  | HTTP 注入计数 + 探针调用链     | R05  |
| F06  | P2     | 第二个应用构建时把正在运行的会话标为已中断                      | 临时 SQLite + 仅构建应用       | R06  |
| F07  | P2     | 定时巡检页丢失本地需求，可能覆盖前端已有需求列表                | 本轮新增，真实聚合函数对照     | R07  |
| F08  | P2     | 修改业务需同步维护多个入口，组装和错误处理容易分叉              | 结构审查                       | R08  |
| F09  | P2     | 一个需求的慢启动会拖住其他需求的实例操作                        | 队列覆盖范围审查，未做负载实测 | R09  |
| F10  | P3     | Agent 流式展示、审批和持久化相互牵连，改动回归成本高            | 职责与测试边界审查             | R10  |

P1 表示优先修复数据丢失、操作目标错误或写后读取错误；P2 包括功能缺口、运行期风险和近期结构改进；P3 是后续等价重构。编号用于追溯，实施顺序见第 6 节。

## 2. 当前架构及已完成的工作

| 现有边界                                                                       | 已有能力                                                              | 下一步应守住的约束                                     |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------ |
| [服务入口](../apps/server/src/server.ts) 与 [路由](../apps/server/src/routes/) | `buildServer` 支持依赖注入和 Fastify `inject`，多数路由已经按领域拆出 | 应用构建可单测，启动恢复、监听和关闭分别有明确负责人   |
| [聚合器](../apps/server/src/aggregator/snapshot.ts)                            | 页面级快照按数据段构建；完整快照另有 provider                         | 页面优化不改变写操作所依赖的实时判断                   |
| [定时巡检](../apps/server/src/services/cron/cron-service.ts)                   | HTTP 与 MCP 已共用 `CronService`，专属会话与主会话分离                | 将写入后的通知也纳入共用流程                           |
| [持久化](../apps/server/src/storage/database.ts)                               | SQLite、WAL、短事务和唯一约束；工作区初始化任务仍以文件保存           | 不跨外部请求持有事务；不能把扫描失败解释为业务删除     |
| [实例监督器](../apps/server/src/services/story-service-supervisor.ts)          | 端口预留、健康检查、停服代次、失败保留现场                            | 缩小串行范围时保留同一需求互斥、端口唯一与主动停服语义 |
| [小熊 Agent](../apps/server/src/agent/orchestrator.ts)                         | SDK 运行、工具审批、SSE、消息落库、编辑重发                           | 每轮只有一个终态，前端实时展示与重载后的消息含义一致   |

**与旧资料的区别：** 前一轮方案中的路由搬迁、共享参数和部分错误映射已经完成。按 [ADR-0006](adr/0006-source-oriented-schema-without-caches.md)，不再沿用旧 JSON 缓存类、审计撤销或派发轮次表。按 [ADR-0007](adr/0007-workspaces-read-from-sqlite.md)，工作区列表通常读 SQLite。提交 `b128456` 又增加了初始化成功后的异步同步和绑定未命中的补扫，已经超出 ADR 中列举的两个扫描时机；建议补记这些例外，不恢复每次查询扫盘。

[早期页面提速规格](../.scratch/instances-page-latency/spec.md) 提过 5–10 秒页面缓存，提交 `48c0a08` 后实际为 **3 小时**；通道状态是独立的 **8 小时**缓存。两者都与写操作使用的完整快照不同。本次按现行时长评审，不擅自改回早期数值。

## 3. 优先修复的正确性问题

### F01 · 缺失和读取失败被合并成同一种结果

**触发条件。** 工作区 A 已有非空路径和绑定。编辑器保存文件的瞬间，扫描读到不完整 JSON；或者文件还在，读取暂时失败。根目录本身仍可访问，因此整轮扫描不会报根目录错误。

**代码证据。** [registry.ts](../apps/server/src/workspaces/registry.ts) 的 `readWorkspaceDeclaration`（178–193 行）把读取失败和解析失败都变成 `undefined`；`describeWorkspaceFile` 和 `listWorkspaces`（244、322 行）直接略过。随后 [bindings.ts](../apps/server/src/workspaces/bindings.ts) 的 `syncScanRows`（369–415 行）按成功解析的名称全量做差集删除。已有的 `path = ''` 占位保护不能保护 A。下一轮即使解析成功，新插入行的 `tapd_story_id` 仍为空。

| 入口                             | 当前路径                                                                          | 风险                                                      |
| -------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 启动扫描                         | [bootstrap.ts](../apps/server/src/workspaces/bootstrap.ts) → `syncScanRows`       | 任何一次不完整扫描都可能参与清理                          |
| HTTP 手动刷新                    | [workspaces.ts](../apps/server/src/routes/workspaces.ts) → `persistWorkspaceScan` | 刷新响应来自磁盘；写库失败仅记日志，下一次普通读仍来自 DB |
| 初始化成功、绑定未命中、MCP 刷新 | [scan-sync.ts](../apps/server/src/workspaces/scan-sync.ts) → `syncScanRows`       | 共用了一部分代码，但同样无法判别结果是否完整              |

**验证。** 在临时 SQLite 预置一条有路径的绑定，用内存替身提供同名声明和不完整 JSON，执行真实 `syncWorkspaceRegistry`。结果为 `before: 1, detected: 0, after: 0`。未操作真实工作区。现有 [bindings.test.ts](../apps/server/src/workspaces/bindings.test.ts) 覆盖完整替换和占位行，缺少从读取失败到数据库的联测。

**改进。** 扫描器显式产出“有效摘要、失败声明、完整性”。第一版采用保守策略：扫描不完整时整批不替换，使用上次成功数据；完整且确实为空时才对有路径行执行全量清理。所有入口共用一次判定，按根目录协调重叠扫描，避免较旧结果覆盖较新提交。允许下一次成功扫描恢复正常清理。代价是单个坏文件会延迟其他工作区的更新，因此日志必须能定位失败文件；不自动推断或重建已经丢失的绑定。

### F02 · 实例清理用 TAPD ID 代替本地需求 ID

[创建需求](../apps/server/src/routes/stories.ts) 分别写入 `storyId`（248 行）和 `sources.storyIdInTapd`（257 行）；[启动实例](../apps/server/src/routes/story-services.ts) 以 `requirement.storyId` 注册。与之相反，[工作区路由](../apps/server/src/routes/workspaces.ts) 的 `resolveBoundStoryId` 返回 `binding.tapdStoryId`，解绑还先删除记录再按路由参数清理（379–383 行）。[MCP 工作区工具](../apps/server/src/agent/devtask-mcp-tools-core.ts) 的删除和解绑也使用 TAPD ID（703–718、790–795 行）。

例如工作区 `feature-x` 绑定 TAPD `1001`，本地需求为 `S-local`，实例登记的 `cwd` 是其项目目录。解绑的 HTTP 注入实验中，替身记录到 `supervisor.get('1001')`；若只有 `S-local` 注册，会错误地报告无需清理。若另一个工作区的本地需求恰好叫 `1001`，单凭这个字符串不足以证明归属。现有 [清理测试](../apps/server/src/server.workspace-service-cleanup.test.ts) 将两个 ID 设成同值，默认桩也未按键过滤。

**改进。** 在删除绑定或物理工作区之前读取绑定、工作区及其项目路径、本地需求和实例注册，保存不可变的清理目标。按本地需求 ID 查实例，并用规范化后的实际工作目录交叉确认；不把工作区根路径与项目路径简单做字符串相等比较。执行前复核注册是否已变更。只允许明确属于目标的实例进入清理；无绑定、无实例、归属歧义和停止失败分别处理。HTTP 和 MCP 共享这一流程。品牌类型可辅助阻止两个 ID 在编译期混传，但不能代替运行时归属判断。

### F03 · 失效后的新请求复用了旧 Promise

[server.ts](../apps/server/src/server.ts) 的 `pageDataBuild`（430 行）先包 `createSingleFlight`，再包 `createPageTtlCache`（448 行）。内层键只有 `JSON.stringify([page, force])`，外层才知道某页的版本号。外层的版本比较能拒绝旧回调写回，却无法识别新回调拿到的仍是写前的 Promise。

| 时刻 | 操作                            | 当前行为                     | 修复后应有的行为      |
| ---- | ------------------------------- | ---------------------------- | --------------------- |
| T0   | 普通请求 A 读取实例页，暂缓完成 | 启动构建 1                   | 启动构建 1            |
| T1   | 写操作成功并失效实例页          | 外层版本递增，内层仍有构建 1 | 构建 1 与后续请求隔离 |
| T2   | 普通请求 B 读取同页             | 外层新版本复用构建 1         | 启动构建 2            |
| T3   | 两次请求结束，再查一次          | 旧值以新版本入缓存           | B 和后续读取均为新值  |

**验证。** 从当前源码提取两个函数，按生产顺序组合，第一次构建由可控 Promise 挂起。失效后再读、放行第一次构建，实测 `{ first: 'old', afterInvalidate: 'old', cached: 'old', builds: 1 }`。预期为 `old / new / new / 2`。[单元测试](../apps/server/src/server.page-cache.test.ts) 第 175 行只给外层传普通 provider，无法覆盖这个组合。

**改进。** 三个可缓存页面由一个模块负责在途请求、版本与回写；需要保留内层合并时，把失效代次纳入键。完整快照、详情、发布门控仍可独立合并同参在途请求。强制刷新、过期后台更新和失败回退都要检查代次，已被主动失效的旧值不能重新成为降级数据。

## 4. 跨入口、页面与运行期问题

### F04 · 同一次业务变更，只有部分入口会通知页面

创建定时巡检时，[HTTP 路由](../apps/server/src/routes/crons.ts) 在 `service.createTask` 后执行 `notifyChanged`（113–114 行），[MCP 工具](../apps/server/src/agent/devtask-mcp-tools-ops.ts) 则直接调用 `deps.cronService.createTask`（264 行）。在 [入口装配](../apps/server/src/server.ts) 中，`onSessionMutated` 处理会话列表、回放、成本和实时状态；它不会让 `/pages/crons` 失效。即使 MCP 操作成功，下一次普通页面查询仍可能命中变更前的结果。

还有两个与入口无关的缺口：`invalidatePageCache.workspace` 只覆盖收件箱、实例页，漏掉也消费工作区流水线的定时巡检页；初始化接受请求时和 [初始化成功后的后台同步](../apps/server/src/workspaces/initializer.ts)（596 行）是两个时刻，中间的读请求可能再次填入旧值。启动后异步扫描也存在相同窗口。

**建议责任划分。** 业务用例在可见状态真正改变后通知页面缓存。同步写需在返回成功前完成进程内失效；异步流程则在有效结果提交时再通知。通知按变更类别映射，不把页面名散布在 MCP 工具中。检验标准是下一次普通查询，不要求已打开的页面自动推送更新。旧 [路由回调测试](../apps/server/src/routes/crons-cache-invalidation.test.ts) 需要补充两种入口共用同一应用实例的联测。

### F05 · 本地页面在冷启动时等待全部通道

`buildPageData` 的 `inbox`、`instances` 分支只组装本地数据，符合 [ADR-0011](adr/0011-page-interface-responsibility-split.md)。但 [server.ts](../apps/server/src/server.ts) 第 433 行先等待 `channelStatusProvider(false)`。[通道状态读取器](../apps/server/src/aggregator/channel-status.ts) 只有在缓存命中且无需补测时才直接返回；冷启动或过期时，第 107 行并行调用 TAPD、GitLab、DevOps、CodeBuddy 等探针并等待全部完成。传 `false` 的含义是允许命中缓存，并不等于跳过探测。

**验证。** 使用默认页面 provider 和计数式通道替身，首次分别请求收件箱和实例页，均返回 200，通道 provider 共被调用 2 次。这里测量的是依赖调用次数，没有连接真实上游或测量现场延迟。已有 [通道策略测试](../apps/server/src/server.page-cache.test.ts) 只检查参数是否为 `false`，不能证明没有调用。

**改进。** 只在消费通道数据的路径获取通道。顶栏继续独立请求 `/api/v1/channels`；收件箱和实例页即使在通道冷启动或探针失败时也应能返回。定时巡检页保留本地数据与巡检查询；发布门控和需求详情须保留各自强制刷新语义。不要用延长 TTL 代替解除依赖。

### F06 · 应用构建时执行全库会话恢复

[server.ts](../apps/server/src/server.ts) 在 `buildServer` 第 340 行执行恢复，第 969 行才监听端口。[AgentSessionStore](../apps/server/src/storage/agent-sessions-store.ts) 第 781 行起扫描全库处于 `streaming` 或 `awaiting_approval` 的会话和消息，并标记为 `aborted`。SQLite 写锁只能保证写入有序，不能证明原来的运行者已经退出。

**验证。** 在临时库创建 `streaming` 会话，只调用 `buildServer`，不监听，读取结果已为 `aborted`。这证明构建有写入副作用。两个真实进程争用时的影响是由调用顺序推导，未对用户运行中的服务做实验。[现有恢复测试](../apps/server/src/server.agent-sessions.test.ts) 验证了残留状态的收敛，尚未验证恢复者是否有权执行。

**改进。** 针对本机场景，优先采用“一个规范化数据目录一个运行者”。在任何迁移、恢复或后台任务前取得运行权；端口绑定失败不得改动会话。可以先绑定端口但暂不开放业务请求，待必要恢复成功后再就绪。关闭时先停止接收新写入、停止后台调度，等在途任务结束或取消，释放资源后再交还运行权。不能只移动到 `listen` 后面：不同端口也可能共享目录，新会话还可能与恢复扫描竞态。

### F07 · 定时巡检页返回的需求数组始终为空（本轮新增）

[页面聚合器](../apps/server/src/aggregator/snapshot.ts) 第 592 行的 `emptySnapshot` 将 `requirements` 初始化为 `[]`。`crons` 分支已调用 `assembleSnapshot`，返回时却只覆盖 `crons` 和 `workspacePipelines`（约 690 行）。[页面路由](../apps/server/src/routes/page-data.ts) 第 78 行正常转发这个空数组；[前端 loadCrons](../apps/web/src/composables/usePageData.ts) 第 206 行将其写入共享需求列表。结果是接口字段存在、类型校验通过，但需求上下文缺失。即使强制刷新也不会补齐。

**验证。** 注入含 `S1` 的本地段和空巡检段，复用真实 `buildPageData` 和 `assembleSnapshot`。实例页输入 1 条、输出 1 条；定时巡检页输入 1 条、输出 0 条。[页面测试](../apps/server/src/server.page-data.test.ts) 的 HTTP 用例注入完整快照，分段用例则以空需求数组为样本，只统计调用次数。这两组测试都不会发现字段丢失。

**改进。** 定时巡检分支返回本次组装的 `requirements`。使用非空需求样本断言实际内容，覆盖“存在需求、尚无任何巡检”场景，避免前端再借用收件箱接口。此项恢复 ADR-0011 既定契约，无需新增接口。

## 5. 结构与性能优化

### F08 · 将装配、用例和协议适配分开

基线中 `server.ts` 有 1,027 行。更值得关注的是变更范围：一个工作区需求可能同时修改路由、MCP 工具、初始化回调、缓存映射和启动恢复。`buildServer` 还构造了实例查找、页面构建和会话失效逻辑。建议沿现有 `CronService` 逐项抽取，每次搬迁一个完整业务动作，避免先建立一批空目录。

| 目标职责                            | 建议归属                                   | 明确不承担                       |
| ----------------------------------- | ------------------------------------------ | -------------------------------- |
| 配置解析、目录运行权、启动与关闭    | 启动模块与生命周期模块                     | 业务校验和页面拼装               |
| 默认依赖构造、测试替换              | 依赖工厂，保留 `buildServer(options)` 入口 | 自动执行恢复或启动定时器         |
| HTTP 解析、返回状态、MCP 参数和展示 | 现有 routes 与 Agent 工具                  | 复制绑定判定、停服补偿和缓存规则 |
| 扫描同步、绑定、解绑、删除          | 工作区用例                                 | 自行猜测本地需求身份             |
| 身份解析、启停、注销                | 需求解析器与实例用例                       | 直接拼接 HTTP 响应               |
| 巡检归属、创建、派发                | 已有 `CronService`                         | 依赖特定页面或 Fastify           |
| 外部读写与库表访问                  | integrations、各 Store                     | 反向依赖路由或 Agent 工具        |

先归并工作区和实例用例。把 [通用错误映射](../apps/server/src/routes/errors.ts) 与 [控制错误映射](../apps/server/src/routes/support.ts) 的共性收口到协议边界，保留 HTTP 状态、机器码、MCP 结果和部分成功告警。合并请求、构建和发布后续可按重复程度提取用例，继续执行 [现有发布门控](../apps/server/src/routes/gate.ts)。不引入新的 DI 框架。

### F09 · 实例操作的串行范围过大

[StoryServiceSupervisor](../apps/server/src/services/story-service-supervisor.ts) 用同一条 `serialize` 队列保护 `stop`、`remove`、`inspect` 和 `ensureRunning`。启动时等待健康检查、停止时等待端口释放都在队列内部。A 启动缓慢，会让无关 B 的停止和检查排队。`recoverPersistedServices` 还按实例逐个重试，单个失败项的退避合计 50 秒，不含真实启动时间。该数字来自配置，不是实测延迟；退避本身发生在串行队列外。

建议以本地 `storyId` 做串行键，跨需求对探测和恢复设置并发上限；全局互斥只保护端口选择与预留，保留 [SQLite 端口唯一约束](../apps/server/src/storage/database.ts)。同一需求的并发启动应共享或串行复查结果。保留 `stopGeneration`：旧启动意图、监控重试与恢复重试都不能覆盖较新的停服操作。验收时挂起 A 的健康检查，观察 B 的操作能否先完成，比只比较平均耗时可靠。

### F10 · 小熊 Agent 按轮次状态、流处理和审批拆分

[AgentOrchestrator](../apps/server/src/agent/orchestrator.ts) 已超过 3,100 行。它同时管理轮次准备（653 行起）、编辑重发、上下文压缩、SDK 消费（1450 行起）、消息片段、审批（2495 行起）、落库与终态处理（2854 行起）。已有 `runtime.ts`、`usage-tracker.ts`、`tool-policy.ts` 可继续复用。

建议先用固定 SDK 事件序列记录当前 SSE 与 SQLite 结果，再依次抽出：① 事件到消息片段的转换；② 审批登记、超时与清理；③ 消息持久化与终态收敛。编排器保留每轮唯一的状态所有权。断流与主动中断须可区分，任何终态之后都不得继续追加增量。保留 [ADR-0009](adr/0009-bear-agent-in-process-sdk.md) 的进程内 SDK 方案与 [ADR-0010](adr/0010-openui-generative-ui-for-bear-agent.md) 的组件白名单和审批通道。

## 6. 实施顺序与回归基线

1. **先修复 F01–F03，顺带独立修复 F07。** 先补失败用例；每项独立提交，避免把数据修复与目录搬迁耦合。
2. **再做 F04–F06。** 将写后通知和运行权纳入共享流程，解除本地页面与外部探测的依赖。F04 依赖 F03 的版本隔离，F05 可独立进行。
3. **最后推进 F08–F10。** 先固定双入口行为，再缩小实例互斥范围；Agent 拆分由独立的 SSE 和持久化回归用例保护。若并发改造退化，可先恢复全局串行策略，保留前三项正确性修复。

**本轮核验基线。** Node `v22.20.0`，后端 `tsc --noEmit` 通过。Vitest 使用临时数据目录，以下 11 个文件共 **113 个测试通过**，不是全量后端测试：

- 工作区：`workspaces/registry.test.ts`、`workspaces/bindings.test.ts`、`server.workspaces.test.ts`、`server.workspace-service-cleanup.test.ts`。
- 页面和巡检：`server.page-cache.test.ts`、`server.page-data.test.ts`、`routes/crons-cache-invalidation.test.ts`。
- 实例和会话：`server.service-stop-race.test.ts`、`services/story-service-supervisor.test.ts`、`server.agent-sessions.test.ts`、`server.agent-runtime.test.ts`。

独立实验使用临时库、内存数据或替身，未连接真实上游、停止真实实例或删除真实工作区。现有用例通过仅能说明已有断言成立。实际交付应按[需求规格中的验收矩阵](../.scratch/backend-reliability/spec.md)补齐组合路径。
