# 06: 定时巡检手动派发改 ACP 直发

**What to build:** 派发（HTTP PATCH/POST dispatch 与 MCP dispatch 工具）不再创建 Job、不调用上游创建 Job 接口；对专属会话执行 resume + prompt（ACP）并后台异步运行，HTTP 立即返回 202 与 `dispatchId`；归属会话正忙或 writer 被占用时返回明确冲突错误 `CRON_OWNER_BUSY`，不取消其它会话的生成、不建 Job、不兜底主会话；派发前按写路径规则处理缺失 owner（重建）。不持久化派发记录。

**Blocked by:** 03, 04

**Status:** ready-for-agent

- [ ] 派发不再调用任何 Job 创建接口；HTTP 返回 202 + dispatchId
- [ ] 专属会话被占用时返回 CRON_OWNER_BUSY（或专用错误码），不打断别人
- [ ] MCP 派发行为一致
- [ ] HTTP 接缝测试覆盖成功、占用冲突、缺失重建
