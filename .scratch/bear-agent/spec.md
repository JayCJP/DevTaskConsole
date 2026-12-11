# 小熊 Agent（Bear Agent）：需求对话编排工作台

Status: ready-for-agent

## Problem Statement

当前开发者在 DevTask Console 中推进一条需求时，需要在看板、工作区初始化、实例、定时巡检、发布门控与本地终端之间频繁切换，手动拼装上下文并逐页点选操作：

1. 查一个**需求**的完整状态（**TAPD 需求源数据**、**工作区**目录与分支、本地**需求**阶段、**实例**状态与端口、**定时巡检**配置）需要跨多个页面核对；
2. 批量或跨系统串联操作（例如“先核对工作区未提交改动 → 按工作区给 `pre` 批量建 GitLab MR → 触发 DevOps 构建”，或“给尚未建工作区的 TAPD 项初始化工作区并写入绑定关系”）仍需人工分步操作；
3. 现有的 `codebuddy --serve` **实例**按单个**需求**的 worktree 隔离运行且默认跳过权限确认，无法作为跨**需求**、可审计、可人工二次确认的控制台级总控入口。

## Solution

在 DevTask Console 中新增控制台级总控智能体页面 **小熊 Agent**（`/agent`），以三栏工程工作台（Variant A）为核心形态：

1. 开发者通过自然语言对话跨**需求**编排**工作区**、**实例**生命周期、**定时巡检**、GitLab 与 DevOps，并可在受控审批下借助原生文件/Shell 工具查看或操作工作区；
2. 对话中支持将任意 **TAPD 需求源数据**、本地**工作区**或完整**需求**作为 **需求上下文卡** 引用（单条消息支持引用 `0..N` 张），发送时由服务端实时聚合 5 维最新**快照**注入模型，并在右侧可折叠上下文面板集中检视；
3. 后端在服务端进程内集成 `@tencent-ai/agent-sdk`（`CODEBUDDY_API_KEY` 认证 + 进程内业务 MCP 工具），通过 `canUseTool` 与 HTTP/SSE 实现分级审批——只读查询与低风险本地动作自动放行，外部副作用、破坏性、发布类及原生写文件/`Bash` 动作在对话中弹出确认卡片经用户明确批准后再执行，并严格保留既有后端安全闸门。

## User Stories

1. 作为开发者，我希望在控制台左侧主导航中看到「小熊 Agent」入口（路由 `/agent`，支持快捷键与命令面板跳转），以便一键进入统一的对话编排工作台。
2. 作为开发者，我希望在任意页面的需求详情抽屉中点击「交给小熊」按钮，自动跳转到 `/agent` 并将该需求预附着为待发消息的**需求上下文卡**，以便从看板、收件箱、实例、定时或发布页无缝切入对话处理。
3. 作为开发者，我希望在 `/agent` 页面采用三栏工程工作台布局（左栏多会话列表、中栏线性对话流与输入框、右栏可折叠的「当前引用上下文」面板），以便同时兼顾会话切换、对话阅读与多维状态核对。
4. 作为开发者，我希望创建、切换、重命名和删除多个**小熊 Agent** 会话，并在刷新页面或重启服务后保留完整聊天记录、历史卡片摘要与审批结果，以便并行推进多条工作线。
5. 作为开发者，我希望在发送消息前通过输入 `@` 或点击「+ 引用需求」按钮，按 TAPD ID、需求标题或**工作区**名称检索并附着 `0..N` 张**需求上下文卡**到当前待发消息，以便针对单个需求下指令或对多个需求做对比与批量操作。
6. 作为开发者，我希望可引用的**需求上下文卡**覆盖三种常见状态——尚未建**工作区**的 **TAPD 需求源数据**、已绑定但尚无 `story-info.json` 的**工作区**、以及未绑定 TAPD 的纯本地**工作区**——缺失维度以明确空态呈现，以便直接引用未绑定项让小熊完成初始化与绑定。
7. 作为开发者，我希望**父需求**与**子需求**都能各自独立作为一张**需求上下文卡**被引用，且引用**父需求**时能看到其**子需求**摘要，以便精准控制操作粒度。
8. 作为开发者，我希望每张**需求上下文卡**清晰呈现 5 个维度信息（TAPD 信息与缺陷数、**工作区**本地路径与项目分支列表、本地**需求**模式/阶段/Harness 状态、**实例**运行状态/端口/活跃 Job 数、**定时巡检**条数与启停状态），以便一眼核对全貌。
9. 作为开发者，我希望每次发送消息时后端重新拉取所引用**需求上下文卡**的最新实时**快照**（包含**工作区**绝对路径）注入给 **小熊 Agent**，以便模型始终基于最新事实而非过期页面缓存决策。
10. 作为开发者，我希望历史消息中保留当时发送时固化的**需求上下文卡**摘要，点击卡片打开需求详情抽屉时再拉取最新实时详情，以便既能追溯当时决策现场又能查看当前状态。
11. 作为开发者，我希望在右侧可折叠的「当前引用上下文」面板中按标签切换查看本会话引用过的所有**需求上下文卡**，并可一键「加入本次引用」或打开需求详情抽屉，以便在多轮对话中持续对照状态。
12. 作为开发者，我希望在发送消息后通过实时流式输出查看 **小熊 Agent** 的回复文本增量与每个工具调用的进度和结果摘要，以便及时掌握执行过程。
13. 作为开发者，我希望 **小熊 Agent** 在执行只读业务查询（查 TAPD、工作区、实例状态与事件、定时巡检与执行记录、GitLab 项目/MR、DevOps 分组/应用/分支/构建记录）、原生只读工具（`Read`/`Glob`/`Grep`/`LS`）以及低风险本地动作（启动**实例**、预览**工作区**初始化、刷新数据）时自动放行，以便减少无谓打扰。
14. 作为开发者，我希望 **小熊 Agent** 在尝试执行外部副作用、破坏性或发布类业务动作（初始化/移除/删除**工作区**、修改**绑定关系**、停止/注销**实例**、增删改/续期/派发**定时巡检**、批量创建 GitLab MR、触发 DevOps 构建与批量部署）或原生写文件/`Bash` 工具时，在对话流中暂停并展示带工具名、目标资源和参数预览的确认卡片，以便人工把关后再执行。
15. 作为开发者，我希望在审批卡片上点击「确认执行」或「拒绝」后，当前对话流无需重发即可无缝继续执行或跳过被拒绝的动作，以便顺畅完成多步骤任务。
16. 作为开发者，我希望挂起超过超时阈值（默认 5 分钟）的审批自动拒绝并通知模型，以便避免服务端长期悬空挂起会话。
17. 作为开发者，我希望当 **小熊 Agent** 尝试触发 DevOps 构建或批量部署时，继续严格遵守后端既有的 `HARNESS_PHASE_GATE`（Harness Phase 4–6 拦截）与部署环境白名单（仅 `dev`/`pre`/`pre-txnj`），以便确保对话入口不会绕过平台安全防线。
18. 作为开发者，我希望在流式生成或等待审批期间随时点击「停止生成」，立即中止本轮推理并自动取消所有挂起中的审批，以便随时收回控制权。
19. 作为开发者，我希望同一个会话在流式生成或等待审批期间禁止重复发送新消息（单会话串行），而不同会话之间互不阻塞，以便避免同一会话状态交错。
20. 作为开发者，我希望在服务端意外重启导致挂起审批丢失时，将受影响轮次明确标记为「已中断」，并在后续继续对话时正常衔接，以便不会出现永久卡死的会话。
21. 作为开发者，我希望当底层 SDK 会话无法通过 `resume` 恢复时，系统自动创建新的 SDK 会话并注入 SQLite 中最近几轮对话摘要继续推理，以便前端同一会话无感延续。
22. 作为开发者，我希望在「连接与配置」（`/tools`）页面配置 `CODEBUDDY_API_KEY`、网络环境标识（默认国内版 `'internal'`，可清空切海外版）、默认模型与最大轮数（缺省回退服务端环境变量），且已保存的 API Key 永不以明文回传前端，以便安全管理凭证。
23. 作为开发者，我希望在 `/api/v1/channels` 中看到新增的 `agent` 通道状态（是否已配置 Key 与当前模型），并在未配置 Key 时于 `/agent` 顶部看到明确引导跳转 `/tools`，以便快速排查不可用原因。
24. 作为开发者，我希望在 `/agent` 对话顶栏快捷切换当前会话使用的模型，以便按任务复杂度在速度与推理深度间随时切换。

## Implementation Decisions

### 1. 架构与运行时边界（遵循 ADR-0009）
- **服务端进程内 SDK 驱动**：在服务端引入 `@tencent-ai/agent-sdk`，封装单一外部边界模块 `AgentSdkRuntime`，负责构造并运行 `query()`、维护活跃 `Query` 句柄、转发 `interrupt()` 与 `setModel()`。
- **进程内业务 MCP**：使用 `createSdkMcpServer` 与 `tool` 在服务端进程内注册控制台业务工具集（`devtask`），直接调用现有领域服务与适配器（TAPD、工作区初始化与绑定、实例生命周期与健康事件、定时巡检、GitLab、DevOps），不另起外部 MCP 子进程。
- **环境隔离与工作目录**：SDK 调用固定传入 `settingSources: []`（不加载本机个人配置或重复挂载外部 MCP），`cwd` 固定为 `app_settings.workspacesRoot`，并在每轮提示词上下文中显式给出被引用**需求上下文卡**对应的**工作区**绝对路径。
- **原生工具保留与门控**：保留 `@tencent-ai/agent-sdk` 原生文件与 Shell 工具；所有原生工具与 `devtask` 业务工具统一经 `canUseTool` 策略分类与审批门控。

### 2. 工具清单与分级权限策略
- **自动放行（`read_auto`）**：
  - 业务只读：查**需求上下文卡**实时快照、查 TAPD 看板/需求、查**工作区**列表与候选仓库、查**实例**状态与健康事件、查**定时巡检**列表与执行记录、查 GitLab 项目与 MR（列表/详情/diff 摘要）、查 DevOps 分组/应用/分支/构建记录；
  - 原生只读：`Read`、`Glob`、`Grep`、`LS` 等纯读取工具。
- **自动放行（`local_low`）**：启动**实例**、预览**工作区**初始化、手动刷新工作区/通道数据。
- **强制人工确认（`confirm_required` / `native_confirm`）**：
  - 业务写操作：初始化/移除/删除**工作区**、绑定/解绑 **TAPD 需求源数据**、停止/注销**实例**、创建/修改/删除/续期/单次派发**定时巡检**、按**工作区**批量创建 GitLab MR、触发 DevOps 构建与批量部署；
  - 原生写与执行：`Edit`、`Write`、`MultiEdit`、`NotebookEdit`、`Bash` 等任何修改文件或执行命令的原生工具。
- **后端既有闸门不可绕过**：所有业务写工具底层复用现有写路径的校验逻辑（包括 `HARNESS_PHASE_GATE` 与 DevOps 部署环境白名单 `dev | pre | pre-txnj`）；工具被闸门拒绝时向模型返回结构化错误而非强制执行。

### 3. 需求上下文卡数据形态与聚合（原型 `prototype/bear-agent-ui` 验证定稿）
- 新增只读实时聚合能力，将 `tapd_source`、`workspaces`、`stories`、`story_services`、`cron_mappings` 与运行期巡检/Harness 状态按逻辑键（`tapd:<tapdStoryId>` / `story:<storyId>` / `ws:<workspaceName>`）组装为统一的**需求上下文卡**列表与按 ID 批量快照（遵循 ADR-0006，每次请求实时组装、不设派生缓存）。
- 以下核心结构提炼自 UI 原型分支 `prototype/bear-agent-ui`（`d455f5d`），用于精确锁定卡片 5 维契约与工具审批状态机：

```ts
type CardBindingKind = 'full_story' | 'tapd_unbound' | 'workspace_only' | 'bound_no_story'

interface StoryContextCard {
  cardId: string
  kind: CardBindingKind
  tapd?: {
    tapdStoryId: string
    title: string
    status: string
    iterationName: string
    owner: string
    priority: string
    bugNew: number
    bugReopened: number
    hierarchy: 'parent' | 'child' | 'standalone'
    parentTapdStoryId?: string
    childrenSummary?: Array<{ tapdStoryId: string; title: string; status: string }>
  }
  workspace?: {
    name: string
    localPath: string
    repos: Array<{ name: string; branch: string; dirty?: boolean }>
    missingProjects: string[]
  }
  story?: {
    storyId: string
    mode: 'run' | 'fixbugs'
    phase: number
    harnessActive: boolean
  }
  instance?: {
    status: 'running' | 'stopped' | 'error'
    port?: number
    activeJobs: number
  }
  crons: Array<{
    taskId: string
    name: string
    schedule: string
    enabled: boolean
    mode: 'query_only' | 'query_fix'
  }>
  snapshotAt: string
}

type ToolCallStatus =
  | 'running'
  | 'done'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'aborted'
```

### 4. SQLite Schema 与持久化（遵循 ADR-0001 / ADR-0004 / ADR-0006）
- 在 `devtask.db` 新增两张控制台自有数据源表：
  - `agent_sessions`：`id`（PK）、`title`、`model`、`sdk_session_id`（可空）、`pinned_card_ids_json`、`status`（`idle | streaming | awaiting_approval | aborted`）、`created_at`、`updated_at`；
  - `agent_messages`：`id`（PK）、`session_id`（强从属，会话删除时级联清理）、`role`（`user | assistant`）、`content`、`cited_cards_json`（发送时固化的卡片摘要数组）、`tool_calls_json`（工具调用、参数预览、审批状态与结果摘要）、`status`（`done | streaming | awaiting_approval | aborted`）、`created_at`。
- 卡片引用的 `tapdStoryId` / `storyId` / `workspaceName` 仅作为逻辑关联存放在 JSON 中，不建跨表物理外键（遵循 ADR-0004）。
- 服务端启动时执行一次恢复扫描：将任何残留为 `streaming` 或 `awaiting_approval` 的会话与未完成消息标记为 `aborted`（说明“因服务重启已中断”），保证无幽灵锁。

### 5. 认证、配置与通道扩展
- 在 `app_settings` 新增 4 个配置键：`agentApiKey`、`agentInternetEnv`（默认 `'internal'`）、`agentModel`、`agentMaxTurns`；读取时若 `app_settings` 未设置，则回退环境变量 `CODEBUDDY_API_KEY` 与 `CODEBUDDY_INTERNET_ENVIRONMENT`。
- 扩展设置读写接口与 `/tools` 配置页：支持写入上述 4 项，GET 响应仅返回 `hasAgentApiKey` 与脱敏提示，绝不回传 `agentApiKey` 明文。
- 扩展 `/api/v1/channels` 增加第 7 个通道 `agent`（反映 Key 是否就绪与当前生效模型），前端顶栏连接状态与 `/tools` 同步识别该通道。

### 6. HTTP + SSE API 契约与执行编排
- **上下文卡检索**：`GET /api/v1/agent/cards`（返回全量实时组装的可引用**需求上下文卡**列表，支持前端 `@` 检索与面板展示）。
- **会话管理**：
  - `GET /api/v1/agent/sessions`（列表）
  - `POST /api/v1/agent/sessions`（新建）
  - `GET /api/v1/agent/sessions/:sessionId`（会话详情与消息历史）
  - `PATCH /api/v1/agent/sessions/:sessionId`（重命名 / 更新模型并调用活跃句柄 `setModel`）
  - `DELETE /api/v1/agent/sessions/:sessionId`（若正在运行先中断，再删除会话与消息）
- **对话流、审批与中断**：
  - `POST /api/v1/agent/sessions/:sessionId/messages`（校验单会话串行锁，冲突返回 `409`；实时拉取本次引用的 `cardIds` 最新快照落盘用户消息并注入上下文；通过 `reply.hijack()` 返回 `text/event-stream`，推送 `text_delta`、`tool_start`、`tool_result`、`approval_required`、`approval_resolved`、`turn_done`、`turn_error`、`turn_aborted` 事件）；
  - `POST /api/v1/agent/approvals/:approvalId`（提交 `approve` 或 `reject`，唤醒服务端 `canUseTool` 挂起的 Promise；审批不存在或已超时返回 `404`/`409`）；
  - `POST /api/v1/agent/sessions/:sessionId/abort`（调用活跃 `Query.interrupt()`，同时取消所有挂起审批并落盘 `aborted` 状态）。
- **`resume` 失效降级**：携带 `sdk_session_id` 调用 `resume` 若抛出不可恢复错误，自动清空旧 `sdk_session_id`、开启新 SDK 会话并将 SQLite 中该会话最近若干轮精简摘要作为补充上下文注入，写回新 `sdk_session_id`。

### 7. 前端页面与跨页联动（Variant A 定稿）
- 在 `ConsoleShell` 主导航新增 `/agent` 一级页面（快捷键 `g a` + 命令面板可检索），实现经原型定稿的 **Variant A（三栏工程工作台）**：
  - 左栏：多会话列表（新建、切换、重命名、删除、待审批/运行中状态点、API Key 通道状态提示）；
  - 中栏：顶栏（会话标题、待审批计数、模型快捷切换、右侧面板开关）、未配置 Key 告警引导条、线性对话流（历史消息可展开的固化卡片摘要、工具进度卡、高亮审批确认卡）、底部输入框（`@` 触发与「+ 引用需求」双入口检索弹层、可移除引用 Chip 托盘、Enter 发送 / Shift+Enter 换行、运行态切换为「停止生成」）；
  - 右栏：可折叠「当前引用上下文」面板，按标签展示本会话引用卡片的 5 维实时信息，提供「加入本次引用」与打开 `RequirementDetailDrawer` 入口。
- 在跨页共享的 `RequirementDetailDrawer` 新增「交给小熊」按钮，携带目标卡片标识跳转 `/agent` 并预填至输入框引用区。

## Testing Decisions

- **测试原则**：只测可观测的外部行为（HTTP 状态码、SSE 事件序列、SQLite 持久化状态、权限放行/拦截结果、前端 composable 状态迁移），不耦合内部私有函数或易碎 DOM 结构。
- **核心接缝设计（全仓仅新增 1 个外部边界接缝）**：
  1. **后端最高层接缝**：复用既有 `buildServer` 工厂 + 真实 Fastify 鉴权路由 + 临时目录真实 `node:sqlite` 数据库（`server.inject()` 测 REST，回环端口测真实 SSE 流），仅在 `buildServer` 选项中新增注入点 `AgentSdkRuntime`（替代真实 `@tencent-ai/agent-sdk` 网络推理），用于确定性模拟流式文本、触发真实 `canUseTool` 审批回调、执行真实进程内业务 MCP 工具、触发 `interrupt()` / `setModel()` 以及模拟 `resume()` 失效。
  2. **既有业务适配器接缝**：复测业务 MCP 工具触发既有安全门控（如 `HARNESS_PHASE_GATE` 与部署白名单）时，沿用现有 `buildServer` 注入的适配器与 `StoryServiceSupervisor` 测试桩。
  3. **前端接缝**：沿用既有 Vitest composable 测试方式，通过 mock `apiRequest` 与构造可控 `ReadableStream` SSE 响应测试 `useBearAgent`（会话 CRUD、单会话串行锁、卡片暂存与快照展示、SSE 增量归并、审批提交、中断、路由参数预填）以及 `useChannelStatus`（新增 `agent` 通道判定）和路由表定义。
- **测试覆盖重点模块**：
  - 后端：`agent_sessions`/`agent_messages` 存储与重启恢复扫描、**需求上下文卡** 5 维实时聚合（覆盖 4 种绑定形态与父子结构）、`app_settings` API Key 脱敏与环境变量回退、`/api/v1/channels` 第 7 通道、HTTP/SSE 对话流 + `canUseTool` 分级权限（批准/拒绝/超时/中断/单会话串行/`resume` 降级）、进程内 MCP 工具与后端闸门联动；
  - 前端：小熊 Agent 会话与流式状态 composable、SSE 解析与审批动作、通道状态第 7 项扩展、`/agent` 路由挂载。
- **仓内先例参考（Prior Art）**：
  - 后端 REST + 真实 SQLite + 注入适配器测试模式：参见现有频道、设置、看板、构建、部署、工作区与 CodeBuddy SSE 代理服务端集成测试；
  - 前端 Composable 与路由测试模式：参见现有通道状态、页面数据加载、控制台设置与初始化路由单元测试。

## Out of Scope

- 扩展新的上游 GitLab 接口（如合并 MR、审批 MR、评论 MR、查询/触发 Pipeline、创建/删除分支）。
- 放宽 DevOps 批量部署环境白名单（保持仅允许 `dev`、`pre`、`pre-txnj`）或允许对话入口绕过 `HARNESS_PHASE_GATE`。
- 深度联动单需求**实例（Service Instance）**内部 Job（在 `codebuddy --serve` 上创建/回复/停止 Job 或读取 Job transcript）。
- 将小熊 Agent 做成全局悬浮抽屉或跨页常驻聊天气泡（v1 仅提供独立一级页面 `/agent` 与 `RequirementDetailDrawer` 快捷跳转）。
- 本机 `codebuddy` CLI 交互登录态自动复用（v1 明确采用 `CODEBUDDY_API_KEY` 认证）。
- 多用户并发隔离与细粒度 RBAC 权限体系（控制台维持现有单密码本地工具模型）。

## Further Notes

- 领域术语以仓库根目录 `GLOSSARY.md` 为唯一准绳（已录入 **小熊 Agent** 与 **需求上下文卡**，统一使用 **工作区** 与 **定时巡检**）。
- 架构选型与权衡背景见 `ADR-0009`（服务端进程内 `@tencent-ai/agent-sdk` 驱动小熊 Agent）。
- UI 方案对比原型已作为一手参考归档在分支 `prototype/bear-agent-ui`（提交 `d455f5d`），最终选定 **Variant A（三栏工程工作台）**。
