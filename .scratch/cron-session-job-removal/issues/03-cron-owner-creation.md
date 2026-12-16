# 03: 定时巡检专属会话创建与归属看门

**What to build:** 创建定时巡检时（HTTP 与 MCP 两条入口），由控制台通过 Story 服务的 ACP 连接（initialize → session/new 带 cwd 与 mcpServers: [] → 断开临时连接）新建一个专属会话，先用临时名 `_creating-{uuid}`，任务与归属映射写入成功后重命名为 `cron-{taskId}`；调用方传入的 owner 一律忽略并返回 warning；创建失败时回滚删除刚建的会话并保持任务/映射一致；映射保存失败时补偿删除任务与会话（补偿也失败则返回明确错误码并记日志）。归属映射新增 `owner_origin`（`console` | `legacy`，存量迁移默认 `legacy`，控制台创建写 `console`）与可选 `owner_session_name`（DDL 幂等补列）。

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] 创建任务不再读取或兜底当前活会话/最近会话，而是新建专属会话
- [ ] HTTP 与 MCP 创建都走同一创建路径；传入 ownerSessionId 被忽略并带 warning
- [ ] 任务创建失败与会话保留/删除行为符合补偿规则；映射保存失败有补偿
- [ ] `owner_origin` 列存在、存量行默认 `legacy`、新建行为 `console`
- [ ] 在服务端 HTTP 接缝用假 ACP/会话客户端测试上述路径（沿用现有 crons 测试写法）
