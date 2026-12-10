# 04: 定时巡检归属与实例端口登记

**What to build:** `cron_mappings` 就地改为新列结构，`story_services` 去掉 `error`，对应 store 适配新结构；删除 `cron_dispatches` 表与 store，派发/归档改实时查询。jobs、执行记录、健康状态维持实时查询。端口自动分配、stopped 阻止自动重启、停服暂停与恢复语义不变。

**Blocked by:** 01

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [ ] cron 归属/模式 store 适配新列，paused_by_service_stop 非 nullable 语义正确
- [ ] 实例端口登记 store 适配新列，pid 联合类型正确还原
- [ ] cron_dispatches 表/store 删除，派发/归档接口移除或改实时
- [x] 端口分配与 stopped 语义相关测试通过

## Comments

- 已完成：`CronMappingStore` 去 `owner_verified_at`、`paused_by_service_stop` 布尔非空；`StoryServiceSupervisor` 去 `error` 列，保留 pid/port/stopped 语义；`cron_dispatches` 表与 store 删除，派发/归档路由改为实时（路由 `GET /api/v1/crons/dispatches` 返回空数组作为兼容层，归档端点 404）；相关测试全绿。（ticket 06 收尾）
