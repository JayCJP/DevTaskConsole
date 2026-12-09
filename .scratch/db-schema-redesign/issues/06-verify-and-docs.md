# 06: 全量验证与文档收尾

**What to build:** 全量测试、类型检查、构建通过；`GLOSSARY.md`、ADR（0006）、设计文档与实现一致；运行 `graphify update .` 刷新图谱。

**Blocked by:** 05

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [x] 全量 vitest 测试通过
- [x] 类型检查与构建通过
- [x] 文档与实现一致
- [x] `graphify update .` 执行完成
- [x] 无残留死引用与编译错误

## Comments

- 已完成前端审计残留清理：删除 `useAuditTrail.ts` 与 `AuditTrailDrawer.vue`；`useCronActions.ts` 去掉审计动作查询/撤销入口，提示条改为纯成功提示（`CronNotice`）；`ActionToasts.vue`、`ConsoleShell.vue`、`CronsView.vue`、`useConsole.ts` 同步移除审计抽屉、按钮、撤销 emit 与相关 ref/函数；shared 中无引用的 `auditActionSchema` / `auditEntrySchema` / 对应类型及 `cronDispatchArchiveRequestSchema` / 类型已删除。前端不再向已删端点发请求。
- 文档一致性：`docs/数据库结构重构方案.md` 的 7 表 DDL、关系、bug 数口径与实现逐项核对一致（修正 `tapd.ts` 行号引用）；`docs/adr/0006` Consequences 一致；`GLOSSARY.md` 收紧「定时巡检」（轮次改实时 Job）与「工作区初始化任务」（改文件持久化）；ADR 0002 已删、0005 已标废弃状态正确。
- 死代码检查：全仓库无遗留表的 SQL/store 引用，`database.test.ts` 中「验证表已删」断言与 `database.ts` 中历史 JSON 备份文件名属合理保留；shared 审计/归档派发类型确认无引用后删除。
- 全量验证：`pnpm typecheck`（shared/server/web）通过；`pnpm test` server 336 passed / 1 skipped、web 54 passed（合计 390 passed / 0 failed）；`pnpm lint` 0 errors（1 个既存 `v-html` warning）；`pnpm build` server/web 均通过。
- 顺手修复前票遗留：`snapshot.ts` 两处仅供 `z.infer` 使用的 schema 触发 `no-unused-vars` 错误，加 eslint-disable 注释说明。
- `graphify update .` 已执行：2134 nodes / 4005 edges / 140 communities，图谱已刷新。
- 未解决偏差：无。
