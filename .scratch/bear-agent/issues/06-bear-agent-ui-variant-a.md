# 06: /agent 三栏工程工作台页面（Variant A）与详情抽屉联动

**What to build:** 开发者可以在控制台主导航进入独立一级页面「小熊 Agent」（`/agent`，快捷键 `g a`、命令面板可检索），以原型定稿的 **Variant A（三栏工程工作台）** 进行多会话管理、通过 `@` 或按钮引用 `0..N` 张**需求上下文卡**、实时观看流式回复与工具进度、在对话内审批或拒绝高风险操作、随时停止生成并切换模型；同时可在任意页面共享的 `RequirementDetailDrawer` 中一键点击「交给小熊」跳转 `/agent` 并预填该卡片。

**Blocked by:** 01: 小熊 Agent 配置存储、API Key 脱敏与 agent 通道健康状态, 02: 需求上下文卡实时聚合接口与共享契约, 03: 小熊 Agent 会话 SQLite 持久化与管理接口, 04: @tencent-ai/agent-sdk 运行时接缝、SSE 对话流、审批门控与中断恢复

**Status:** resolved

- [x] 在 `ConsoleShell` 路由与主导航新增 `/agent`（「小熊 Agent」，快捷键 `g a`，命令面板可搜索跳转），复用现有鉴权、顶栏通道状态与明暗主题语义令牌
- [x] 实现前端状态层 `useBearAgent` composable：对接会话 CRUD、实时卡片列表、`POST .../messages` SSE 流消费（`fetch` + `ReadableStream` + `x-devtask-token`，不引入 WebSocket）、审批提交、中断、模型切换、单会话忙态防重复发送与路由预填参数
- [x] 实现 Variant A 三栏页面（一手交互参考分支 `prototype/bear-agent-ui`）：左栏多会话列表（新建/切换/重命名/删除/状态点/API Key 通道状态）；中栏顶栏（标题/待审批数/切模型/右侧面板开关）、未配置 Key 跳转 `/tools` 引导条、线性对话流（发送时固化卡片摘要可展开、工具调用卡片、高亮审批卡片与倒计时/确认/拒绝）、底部输入框（`@` 与「+ 引用需求」检索弹层、可移除 Chip 托盘、Enter 发送 / Shift+Enter 换行、忙态切换「停止生成」）；右栏可折叠「当前引用上下文」5 维检视面板（支持标签切换、加入本次引用与打开实时详情抽屉）
- [x] 在跨页共享的 `RequirementDetailDrawer` 新增轻量「交给小熊」按钮，点击后携带目标卡片标识跳转 `/agent` 并自动预附着到输入框引用区
- [x] 通过前端 Vitest 测试覆盖 `useBearAgent`（会话操作、SSE 事件归并、审批、中断、单会话串行、预填引用）与 `/agent` 路由注册，且 `pnpm typecheck` 与全量测试通过

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
