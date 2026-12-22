# 第二轮 code-review 修复清单

基线：`integration/workbuddy-acp-live@c96790c`。工作树 `.worktrees/review-fixes-2`，分支 `fix/code-review-2`。
不改工单状态、不合并集成分支、不跳过 pre-commit；每条回一句修复说明。

## Spec

1. 真机断网验证缺口（spec:133、e2e-findings.md:64）：尝试 ego-browser/CDP 做「仅浏览器离线再恢复」真实实验；无法注入的保持自动化说明；不伪造。
2. 迟到事件校验 turnId（spec:90，acp-turn-manager.ts:3651-3660）：已落定轮次不被迟到事件改写。
3. 重复点击停止不得重发 cancel（acp-turn-manager.ts:1517-1519、spec:111）：普通重复点击幂等，仅显式重试且同 turnId 才重发。
4. 取消后未落定期不阻塞新消息（acp-turn-manager.ts:1440-1444、e2e-findings.md:23）：按 spec 语义解除旧轮阻塞，不与在途旧轮冲突。
5. 不把显式 acp-connection-id 头当作持有写入证据（spec:58）：仅 Node 管理轮次判定写入归属。
6. Last-Event-ID 兼容（routes/acp.ts:458-466）非规格要求：无需要则移除（保留 afterSequence/generation），同步测试。
7. 取消成功后重复取消语义统一（server.turn-cancel.test.ts:434）：按 spec/工单让代码与测试一致。
8. POST /prompt 冲突返回可区分 error.code（routes/acp.ts:1250-1254）：内容冲突/轮次重叠/实例停止等。

## Standards

9. acp-turn-manager.ts:512 iterateStreamBody 补 JSDoc 与 try/finally。
10. InstancesView.vue:1177、:1593 等模板 v-if 超 2 条件改计算属性（全局搜索同类）。
11. 短函数补 JSDoc：cwdOf、sessionsOf、useStoryAgentSession.ts:1020 state_ 等。
12. 去重复：isRecord 三处统一；handleExecutionEvent 两处判断去重；isConfigValueType 与 shared isConfigValue 统一；SSE 订阅/过滤与 turn-manager 同构逻辑尽量共享。
13. 去重复 switch：runSettingMutation(:1740-1760) 与 handleExecutionEvent 级联改映射/单一路径。
14. 超长模块抽取：AcpTurnManager(~3900 行) 与 useStoryAgentSession.ts(~4000 行) 做有意义的子模块抽取；InstancesView.vue:1178-1194 重复导航抽 computed。
15. Primitive Obsession/Data Clumps：sessionExecKey/parseSessionExecKey、scope {storyId,sessionId,configId?} 抽类型助手；设置结果用具体类型替代 Record<string, unknown>。
16. Speculative Generality：核查 acp-stream.ts 的 formatElapsed/isActiveAgentPhase/extractUsageInfo 与 acp-events.ts 生产引用，无用则删/收敛。

## 约束

遵循编码规范与 ADR-0014/0015；不回退已有能力；不引入新依赖；不改上游 OpenAPI 快照。
完成后跑 lint、typecheck、server test、web test 全绿，执行 graphify update .，合并 integration 到分支（仅解决自己范围冲突），提交并回报。
