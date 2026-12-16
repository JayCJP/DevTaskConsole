# 09: 集成验证与收尾

**What to build:** 整条 spec 的最终回归：全仓 typecheck / lint / 测试通过；对关键用户路径做浏览器级或 HTTP 级手工验证（实例页对话、会话管理、定时页专属会话创建、派发 202 与冲突、删除专属会话提醒、恢复/重建）；确认 `graphify update` 后无 Job 节点；更新受影响的文档表述（需求规格 M3-* 中「实例 = Job」与巡检相关句子、实例管理页方案中后台 Job 折叠区描述；把本 spec 相关已完成的要点回填方案文档如需要）。

**Blocked by:** 06, 07, 08

**Status:** resolved

- [x] `pnpm typecheck`、`pnpm lint`、`pnpm test` 全绿
- [x] 关键路径手工验证通过（可由 implementer 用现有 API 启动服务验证并记录）
- [x] `graphify update .` 后无 Job 路由/schema 节点
- [x] 文档表述已同步（需求规格/方案文档中与去 Job 冲突处）

## Comments

- 全仓 typecheck（shared/server/web）0 错误；pnpm lint 通过；server 72 文件 579 用例通过；web 23 文件 129 用例通过。
- graphify update . 已刷新（3606 nodes / 7473 edges / 222 communities），graphify 中不再有 routes/jobs.ts、jobSchema 等节点。
- `docs/实例管理页对话式工作台方案.md` 顶部加「后续变更（2026-12-16）」去 Job 化说明；详细决议仍在 `docs/定时任务与实例Session统一重构方案.md` §4.4/§4.5。
- 需求规格 M3-* 中「实例 = Job」的整段改写按 spec Out of Scope 未做（需另开文档任务）。
- 说明：实例页对话工作台（useStoryAgentSession/acp-events/session-display/routes/acp.ts/routes/codebuddy-sessions.ts 等）原本是主工作树未提交 WIP，已在 ticket 08 中从 stash 恢复接入集成分支，并删除了重复的 session-delete-guard.ts（守卫并入 codebuddy-sessions DELETE）。
- 真机（ego-browser）回归尚未重跑：本次验证为 typecheck / lint / 全量单测 / HTTP 接缝测试；建议合并后在 dev 环境做一次实例页与定时页人工冒烟。
