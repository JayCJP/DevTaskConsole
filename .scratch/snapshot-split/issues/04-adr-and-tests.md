---
Status: ready-for-agent
Type: task
Blocked by: 01, 02, 03
---

# T04 补 ADR 与更新测试

记录入口架构变更，确保全量测试通过。

## Acceptance Criteria

- 在 `docs/adr/` 新增一份 ADR，说明：
  - 决策：拆 HTTP 入口为页面级接口，首屏不再拉全量快照；
  - 理由：快照聚合慢（1.7–5.6s）、首屏被非当前页数据拖累；
  - 保留 `/api/v1/snapshot` 与 `buildSnapshot` 作为兼容聚合器，因为后端写操作依赖其构建函数读 `requirements.workspacePath` / `harnessActive` / `crons`；
  - 与 ADR-0006（DB 为源、无缓存、实时组装）的关系：不冲突，本决策只拆 HTTP 入口，不缓存、不重复实现；
  - 接受跨接口数据不一致（各接口自带 `fetchedAt`）。
- 更新受影响的后端/前端测试，使 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build` 全量通过。
- 不改动与本特性无关的测试断言。

## Notes

- ADR 编号按仓库现有最大编号+1。
- 依赖 T01/T02/T03 全部实现完成。
