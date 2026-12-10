# 用服务端进程内 @tencent-ai/agent-sdk 驱动小熊 Agent

控制台需要一个跨**需求**对话编排**工作区**、**实例**、**定时巡检**以及 GitLab / DevOps 的总控入口（**小熊 Agent**），而现有的 `codebuddy --serve` **实例**按单个**需求**的 worktree 隔离运行。我们决定在 `apps/server` 进程内集成 `@tencent-ai/agent-sdk`（使用 `CODEBUDDY_API_KEY` 认证、`settingSources: []` 隔离环境、`cwd` 固定为 `workspacesRoot`），通过进程内 MCP 工具（`createSdkMcpServer`）直接调用控制台现有后端服务，保留原生文件/Shell 工具并统一经 `canUseTool` 实施分级审批，同时用 SQLite（`agent_sessions` / `agent_messages`）持久化会话、引用卡片快照与审批记录，配合 SDK `resume` 维持多轮上下文。

## Considered Options

- **复用单个需求的 `codebuddy --serve` 实例作为总控**：它绑定到单需求 worktree 且默认 `--permission-mode bypassPermissions`，既不适合跨需求编排，也无法接入进程内控制台服务与细粒度审批卡片，否决。
- **完全禁用原生文件与 Shell 工具，仅开放业务 MCP 工具**：安全性最高，但会限制小熊 Agent 直接检索工作区文件或执行轻量辅助命令的能力；改为保留原生工具，只读自动放行、写文件与 `Bash` 强制走对话内确认卡片，兼顾灵活性与可控性。
- **依赖本机 `codebuddy` CLI 交互登录态，不配置 API Key**：在无头或切换账号场景不稳定，明确改用 `CODEBUDDY_API_KEY`（`app_settings` 脱敏存储 + 环境变量兜底）。
- **只依赖 SDK 本地 transcript，不落 SQLite**：无法保留前端特有的**需求上下文卡**发送时快照、审批卡片历史与多会话管理，且与现有 `devtask.db` 架构脱节，否决。

## Consequences

- `agent_sessions` 与 `agent_messages` 作为控制台自有新数据源落 `devtask.db`，对 `tapdStoryId` / `storyId` / `workspaceName` 仅保留逻辑关联（遵循 ADR-0004），不把消息中的历史卡片摘要当作实时缓存（遵循 ADR-0006）。
- 所有外部副作用、破坏性、发布类业务工具及原生写文件/`Bash` 工具均经 `canUseTool` 挂起为 HTTP + SSE 异步审批卡片，且继续受后端既有安全闸门（如 `HARNESS_PHASE_GATE`、部署白名单）约束。
- `sdk_session_id` 失效或服务端重启时，当前运行轮标记为中断，续聊时自动新建 SDK 会话并补注 SQLite 近期摘要；单需求**实例**内部 Job 的深度操控（创建/回复/读 transcript）延后，不在 v1 接入。
