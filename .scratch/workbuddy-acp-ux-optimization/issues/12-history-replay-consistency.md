# 12: 历史会话恢复与回放一致性优化

**What to build:** 用户打开历史会话时先看到历史消息，用量异步回填；活动轮次直接复用 Node 已跟踪状态，不重复恢复运行态。历史与实时增量合并，不出现消息清空、二次回放或闪烁；快速切换不串数据。

**Blocked by:** 02 Node 常驻 ACP 连接与会话生命周期管理, 04 ACP 双流归并与消息去重

**Status:** resolved

**实现：** 合并提交 `0e41280`（分支内合并 `b9b22d6` 解决 `acp.ts` 与 13 的冲突，保留 `connection`/`instanceGeneration` 与 12 的 `replay=1`/`history` 双方字段）。`openSession` 先 REST `/replay`、`/cost` 异步回填不阻塞；查 `/status` 复用 Node 持续跟踪的活动轮次不重复 resume/load；仅数值错误码 `-32601` 单次回退 `session/load`，其他错误保留历史并提示；回放与实时同边界合并无重复、快速切换序号守卫；`sessions-cache` 新增只读 `peekSessionReplayEvents`。验证：lint 0 error、typecheck 通过、server 99 files/905 tests、web 53 files/440 tests 全绿。

- [ ] 历史消息优先展示，用量异步回填不阻塞消息渲染
- [ ] 由本控制台持续跟踪的活动轮次直接复用状态，不重复 resume 或 load
- [ ] 确需恢复运行态时先 session/resume，仅数值错误码 -32601 回退一次 session/load
- [ ] 回放与实时增量在同一边界合并，无重复、无空白、无闪烁
- [ ] 历史回放区间内的事件不当作实时事件处理
- [ ] 快速切换会话时迟到结果不覆盖新会话
- [ ] 集成测试覆盖活动轮次复用、错误码回退、增量合并、快速切换
