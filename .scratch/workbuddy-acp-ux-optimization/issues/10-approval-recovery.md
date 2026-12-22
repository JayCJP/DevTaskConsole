# 10: 权限审批与用户交互恢复

**What to build:** 权限审批与用户提问在用户离开 WorkBuddy 页面期间由 Node 保存，重新进入后仍可处理仍有效的审批；多窗口只提交一次，已处理审批同步关闭。沿用现有审批卡片与决策语义，不桥接标准 ACP 反向请求。

**Blocked by:** 04 ACP 双流归并与消息去重, 05 Session 执行状态管理与实时展示

**Status:** resolved

**实现：** 合并提交 `71f4d58`。Node 保存待处理审批/提问（含 turnId、resolved 记录），新增 `POST /sessions/:id/interactions/:interruptionId/resolve`（校验会话/轮次/待处理项，多窗口并发首请求登记在途即移出、重复返回同一结果且上游只调用一次，已处理幂等不访问上游，异常保留待处理不谎报）；SSE 新增 `turn.interaction` 全量列表与 `interaction.resolved` 同步收起；前端打开会话读 `/status` 恢复有效审批、不自动提交、重连不重发，沿用 `_codebuddy.ai/resolveInterruption`（遵循 ADR-0015）。验证：lint 0 error、typecheck 通过、server 96 files/882 tests、web 52 files/427 tests 全绿。

- [ ] Node 保存待处理审批与用户提问状态，重新进入后恢复有效项
- [ ] 复用现有审批卡片与 interruption_request 到 resolveInterruption 决策链路
- [ ] 提交时校验所属会话、轮次与待处理项，多窗口只提交一次
- [ ] 已处理审批同步到所有观察者并立即收起
- [ ] 重连不重发审批决策
- [ ] 沿用现有审批决策语义，遵循既有 ADR 边界
- [ ] 集成测试覆盖离开后恢复、多窗口单次提交、同步收起、重连不重发
