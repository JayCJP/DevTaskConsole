# 02: Node 常驻 ACP 连接与会话生命周期管理

**What to build:** 把 ACP 逻辑连接的持有者从浏览器迁移到控制台 Node 服务。用户可以正常新建和打开主会话，页面刷新、切换不再直接销毁运行中的连接；连接按需复用、空闲回收，原有其他 ACP 调用方的行为保持兼容。

**Blocked by:** 01 真实 ACP 长对话与断线行为验证

**Status:** resolved

**实现：** 合并提交 `e1a8d68`。新增 ACP 连接 owner（按 Story 复用、connect+initialize 单飞、协议版本只读记录、空闲与在途流回收），路由层在缺少显式连接头时由 Node 解析连接、保留显式头兼容路径，实例停止/删除时释放连接，只读请求不唤醒已停服务。验证：lint 0 error（2 既有 warning）、typecheck 通过、server 89 files / 849 tests 全绿。前端完全不持有 connectionId 属后续前端工单范围。

- [ ] Node 按需求实例建立并复用一条 ACP 逻辑连接，并发初始化合并为一次
- [ ] connect、initialize、session/new、session/resume 由 Node 托管，浏览器不再直接持有 connectionId
- [ ] 记录并比对协商后的协议版本与服务信息，能力字段原样保存但不驱动业务分支
- [ ] 页面切换、浏览器断开不释放活动连接；实例停止与空闲宽限期后才释放
- [ ] 只读请求不唤醒已停止的实例服务，遵守现有目录运行权约束
- [ ] 现有会话列表、回放、用量、轻量回复等 REST 接口行为无回归
- [ ] 集成测试覆盖连接复用、并发初始化去重、空闲回收、停止实例不误唤醒
