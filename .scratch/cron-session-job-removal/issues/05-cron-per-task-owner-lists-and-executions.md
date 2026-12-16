# 05: 多任务各自 owner 查询与执行记录按任务查询

**What to build:** 定时列表（HTTP GET /crons、快照实时 cron、MCP list_crons）不再取「第一个任务的 owner」做过滤，而是按每个任务各自的归属会话分别查询后合并；只读路径不再调用兜底式的 resolveSessionId；无映射/会话缺失的任务返回空结果并标 `ownerState: 'owner_missing'`。执行记录接口按任务 ID 查询，不再使用会话过滤；若上游必须带会话 ID，只用映射里的 owner（只读不重建）。

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] 同一 Story 多个定时任务各自返回自身任务与执行记录，不串号
- [ ] 只读路径无 resolveSessionId 兜底调用
- [ ] 执行记录查询不带会话过滤参数（或仅带映射 owner）
- [ ] 新增 HTTP 接缝测试覆盖多任务与缺失 owner
