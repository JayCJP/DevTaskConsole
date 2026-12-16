# 07: 后端去 Job（路由、契约、聚合、字段清理）

**What to build:** 彻底删除控制台对 CodeBuddy Jobs 的代理与类型：Jobs 路由与注册、CodeBuddy API 的 job 提取函数、共享契约中全部 Job schema 与类型及 `Snapshot.jobs`、`workspacePipelineStorySchema.jobs`、`requirementSchema.activeJobs`、实例上下文卡 `activeJobs`；快照聚合删除 jobs 段；上下文卡聚合删除活跃 Job 统计与对 Jobs 列表的请求（实例状态仍保留）；编排提示词去掉活跃 Job 数；删除 `/api/v1/pages/instances` 端点及其页面数据分支与相关测试。置顶走既有会话 pins（不改）。工作区初始化任务与收件箱 `blocked_job` 类型保留。

**Blocked by:** 01, 02, 06

**Status:** ready-for-agent

- [ ] 仓库内不再有 Jobs 代理路由、Job schema/类型、job 提取函数
- [ ] 快照/流水线/需求/上下文卡不再有 jobs/activeJobs 字段
- [ ] `/api/v1/pages/instances` 返回 404；相关测试更新或删除
- [ ] MCP 列表实例等仍正常；上下文卡实例状态字段仍可用
- [ ] server 全部测试通过；grep 校验仅剩允许的 job 概念（工作区初始化、blocked_job、注释/历史说明）
