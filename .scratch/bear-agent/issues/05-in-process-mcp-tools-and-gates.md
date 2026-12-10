# 05: 进程内 devtask 业务 MCP 工具集与既有安全闸门接入

**What to build:** **小熊 Agent** 在对话中能够通过服务端进程内注册的 `devtask` MCP 工具集，完整编排控制台现有 6 大领域能力——TAPD 需求查询、**工作区**管理与绑定、**实例**启停与健康事件（不含实例内部 Job）、**定时巡检**查询与管理派发、GitLab 现有查询与批量建 MR、DevOps 现有查询与构建/白名单发布——并严格遵循分级权限策略与后端既有安全闸门。

**Blocked by:** 04: @tencent-ai/agent-sdk 运行时接缝、SSE 对话流、审批门控与中断恢复

**Status:** resolved

- [x] 通过 `createSdkMcpServer`（挂载名 `devtask`）在服务端进程内注册全部业务工具，复用现有后端服务/适配器（不另起子进程、不扩展 Out of Scope 的新上游 GitLab/DevOps 接口、不暴露实例内部 Job 工具）
- [x] 只读与低风险工具接入 `read_auto` / `local_low` 自动放行策略：查**需求上下文卡**实时快照、查 TAPD 看板与需求、查工作区列表与候选仓库、预览工作区初始化、查实例状态与健康事件、启动实例、查定时巡检与执行记录、查 GitLab 项目与 MR（列表/详情/diff 摘要）、查 DevOps 分组/应用/分支/构建记录
- [x] 写操作与外部副作用工具接入 `confirm_required` 审批策略：初始化/移除/删除工作区、绑定/解绑 TAPD、停止/注销实例、创建/修改/删除/续期/单次派发定时巡检、按工作区批量创建 GitLab MR、触发 DevOps 构建与批量部署
- [x] DevOps 构建与批量部署工具复用后端既有安全校验：当存在活跃 Harness Phase 4–6 流程时触发 `HARNESS_PHASE_GATE` 拒绝并返回结构化错误；批量部署严格限制仅允许 `dev | pre | pre-txnj` 环境，绝不绕过既有闸门
- [x] 通过 `buildServer` + 假 `AgentSdkRuntime` 调用真实进程内 MCP 处理器与既有适配器测试桩，验证只读放行、高风险经审批执行、审批拒绝不产生副作用以及 `HARNESS_PHASE_GATE` / 环境白名单拦截

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
