# 04: @tencent-ai/agent-sdk 运行时接缝、SSE 对话流、审批门控与中断恢复

**What to build:** 开发者可以向指定**小熊 Agent** 会话附着 `0..N` 张**需求上下文卡**发送消息，实时通过 HTTP + SSE 接收模型文本增量、工具执行进度与分级审批卡片；高风险业务动作与原生写文件/`Bash` 工具会自动挂起等待人工确认或拒绝（超时自动拒绝），支持随时「停止生成」中断执行、会话中热切换模型、单会话串行防重入，并在 SDK `resume` 失效时自动降级续接上下文。

**Blocked by:** 01: 小熊 Agent 配置存储、API Key 脱敏与 agent 通道健康状态, 02: 需求上下文卡实时聚合接口与共享契约, 03: 小熊 Agent 会话 SQLite 持久化与管理接口

**Status:** resolved

- [x] 服务端安装 `@tencent-ai/agent-sdk`，并抽象单一外部边界接缝 `AgentSdkRuntime`（通过 `buildServer` 选项可注入测试替身）；真实实现使用配置的 `CODEBUDDY_API_KEY` / `CODEBUDDY_INTERNET_ENVIRONMENT`、固定 `settingSources: []`、`cwd = workspacesRoot`、配置的最大轮数，并保留原生文件/Shell 工具
- [x] 实现 `POST /api/v1/agent/sessions/:sessionId/messages`：未配置 API Key 返回明确错误；同一会话正在运行或等待审批时返回 `409`（单会话串行，跨会话不阻塞）；发送时实时拉取所引用 `cardIds` 的最新 5 维**需求上下文卡**快照（含工作区绝对路径）落盘用户消息并注入上下文，随后通过 `reply.hijack()` 以 `text/event-stream` 推送 `text_delta`、`tool_start`、`tool_result`、`approval_required`、`approval_resolved`、`turn_done`、`turn_error`、`turn_aborted` 事件并持久化助手消息
- [x] 实现统一 `canUseTool` 分级权限判定与审批桥：只读工具（`Read`/`Glob`/`Grep`/`LS` 及只读业务工具）与低风险本地工具自动放行；原生写/`Bash` 与需确认业务工具生成 `approvalId` 挂起 Promise（可配置超时，默认 5 分钟自动拒绝）并推送 `approval_required` 事件；实现 `POST /api/v1/agent/approvals/:approvalId` 接收 `approve` / `reject` 恢复执行（已处理或不存在返回 `409`/`404`）
- [x] 实现 `POST /api/v1/agent/sessions/:sessionId/abort`（调用活跃 `Query.interrupt()`、取消挂起审批并落盘 `aborted`），以及 `DELETE` 运行中会话时先中断再删除、`PATCH` 会话模型时同步调用活跃 `Query.setModel()`
- [x] 实现 SDK `resume` 失效降级：携带 `sdk_session_id` 续聊失败时自动清空旧 ID、开启新 SDK 会话并将 SQLite 中该会话最近若干轮精简摘要注入上下文，写回新 `sdk_session_id`
- [x] 通过 `buildServer` + 内存假 `AgentSdkRuntime` + 真实临时 `node:sqlite` 与回环 SSE 端口测试覆盖流式输出、分级自动放行/批准/拒绝/超时/中断、单会话 `409`、动态切模型及 `resume` 降级

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
