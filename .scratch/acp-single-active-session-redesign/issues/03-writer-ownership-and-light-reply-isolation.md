# 03: 写入归属裁决与外部轻量投递隔离

**What to build:** 由 Node 服务端结合连接持有状态、**轮次**跟踪状态与**定时巡检**锁作为唯一裁决方，实时返回**写入占位会话**的明确**写入归属**；当控制台自身持有连接且空闲或处于**结果待确认**时，界面不再误判为外部原生客户端占用而悄悄改走轻量投递；仅当确认存在真实外部客户端占用时才提示并允许向外部活会话追加轻量投递，且该投递完全独立于控制台**轮次**状态机。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 取消 `/sessions/live` 的 3 小时长期缓存，改为实时探测或极短生命周期的单飞合并，确保外部客户端抢占或释放写锁能够即时反映。
- [x] 扩展**写入占位会话**查询契约（按规范决策定义 `WriterOwner`）：

```ts
type WriterOwner = 'self' | 'external' | 'cron' | 'none'
```

- [x] 服务端按规则裁决 `writerOwner`：上游未占锁返回 `'none'`；**定时巡检**正在该会话执行派发或预热返回 `'cron'`；存在托管活动**轮次**返回 `'self'`；连接空闲持锁且记录的最后激活会话与上游活会话一致时，仅在确认连接仍有效（未被外部抢占踢掉）的前提下返回 `'self'`，否则返回 `'external'`。
- [x] 前端仅在 `writerOwner === 'external'` 且命中当前会话时展示外部占用提示并启用轻量投递；轻量投递仅作只写追加，绝不创建本地助手流式占位、不登记托管**轮次**、也不进入**结果待确认**状态。
- [x] 当 `writerOwner === 'cron'` 时，禁止**主会话**在该时段发送消息并给出明确的定时巡检占用提示。
- [x] 通过后端 HTTP 服务集成接缝与前端视图/会话编排接缝验证 `'self'` / `'external'` / `'cron'` / `'none'` 四类归属裁决、连接失效窗口及轻量投递隔离行为。

## Comments

- 已于集成分支 `integ/acp-single-active-session-redesign`（合入提交 `e401bc7`，并在 `bcbe09c` 补齐 `/status?includeLive=1` 按需合并 `liveSession` 与 `writerOwner` 回传）落地完成。全量验证：`pnpm typecheck`、`pnpm lint`、`pnpm --filter @devtask/server test`（99 文件 952/952）、`pnpm --filter @devtask/web test`（57 文件 528/528）全部通过。
