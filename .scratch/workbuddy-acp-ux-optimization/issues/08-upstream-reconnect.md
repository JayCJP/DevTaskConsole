# 08: Node 与上游断线恢复

**What to build:** Node 到 CodeBuddy 实例之间的连接断开后尽可能自动恢复。GET 通知流断、提示词流断、连接失效三类故障分别处理；无法确认的轮次状态明确告知用户，绝不自动重发指令或谎报完成。

**Blocked by:** 04 ACP 双流归并与消息去重, 05 Session 执行状态管理与实时展示

**Status:** resolved

**实现：** 合并提交 `2e6fc8e`。每个需求一条通知通道，意外 EOF/读取失败按 1/2/4/8/16/30 秒退避（稳定 10 秒重置），仅在 400/404/409 确认失效时释放并重新 connect+initialize，通知流断开不影响健康 POST；`runWithConnection` 失效重建重试一次；POST 缺终态保持 GET、标记 `unconfirmed` 与 `gapNotice`，校准直读上游 replay 合并补发、不重发 prompt 不用 resume；两类流独立退避清理；脱敏日志 `ACP_UPSTREAM_RECONNECT`。验证：lint 0 error、typecheck 通过、server 95 files/876 tests、web 51 files/413 tests 全绿。

- [ ] GET 通知流意外 EOF 或读取失败后按退避重建，复用有效连接，不中断健康 POST
- [ ] 检测连接是否真实存活，connectionId 失效才重新 initialize
- [ ] POST 缺少终态就结束时保持 GET，标记结果待确认，按需查询活会话与新鲜回放校准
- [ ] 恢复不重复执行 prompt，不把 session/resume 当作重新附着原输出流
- [ ] 无法恢复的数据明确提示缺口，不猜测终态
- [ ] 通知流与提示词流的重连相互独立，各自退避、各自清理
- [ ] 集成测试覆盖三类断线、连接失效重建、结果待确认、不重复执行
