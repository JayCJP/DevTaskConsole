# 09: 集成验证与收尾

**What to build:** 整条 spec 的最终回归：全仓 typecheck / lint / 测试通过；对关键用户路径做浏览器级或 HTTP 级手工验证（实例页对话、会话管理、定时页专属会话创建、派发 202 与冲突、删除专属会话提醒、恢复/重建）；确认 `graphify update` 后无 Job 节点；更新受影响的文档表述（需求规格 M3-* 中「实例 = Job」与巡检相关句子、实例管理页方案中后台 Job 折叠区描述；把本 spec 相关已完成的要点回填方案文档如需要）。

**Blocked by:** 06, 07, 08

**Status:** ready-for-agent

- [ ] `pnpm typecheck`、`pnpm lint`、`pnpm test` 全绿
- [ ] 关键路径手工验证通过（可由 implementer 用现有 API 启动服务验证并记录）
- [ ] `graphify update .` 后无 Job 路由/schema 节点
- [ ] 文档表述已同步（需求规格/方案文档中与去 Job 冲突处）
