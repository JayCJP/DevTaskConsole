---
Status: ready-for-agent
Type: task
Blocked by: 02
---

# T03 删除 segments 空转参数

清理前端一直发送、后端明确忽略的 `?segments=local` 假参数。

## Acceptance Criteria

- 前端 `apps/web/src/stores/console.ts` 删除 `SnapshotSegment` 类型、`refreshSegments` 方法、`fetchSnapshot` 的 `segments` 参数与 `inflight` 的 segments 组合 key 相关逻辑。
- 所有调用 `refreshSegments(['local'])` 的地方改为调用对应页面级接口（来自 T02 的实现）。
- 后端 `apps/server/src/routes/snapshot.ts` 删除 `segments` 查询参数的解析与白名单校验；`server.ts` 的 snapshotProvider 签名确认无需 segments。
- `SnapshotBuildOptions` 等类型中若保留 segments 仅为兼容且无实际作用，一并清理（确认无生产消费者后）。
- `pnpm test`、`pnpm typecheck`、`pnpm lint` 通过。

## Notes

- 依赖 T02 完成后前端已有页面级接口可替代 `refreshSegments(['local'])`。
- 历史测试 `server.snapshot-flight.test.ts:118-120` 若断言 segments 透传，需同步更新。
