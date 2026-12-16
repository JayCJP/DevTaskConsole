Status: ready-for-agent

# 混合流：SSE 内容块事件 + 前端分流渲染（阶段 C）

Blocked by: 02

后端扩展 `AgentSseEvent`（shared 层，约 index L2145），新增内容块事件：

```
{ type: 'content_block', blockId: string, kind: 'markdown' | 'openui-lang', text: string }
```

由展示 / 交互类工具产出打 `kind: 'openui-lang'`，叙述段打 `kind: 'markdown'`；在 `routes/agent-sessions.ts`（`streamPreparedTurnSse` L84）透传。纯对话与思考保持 Markdown，不强制结构化。

前端 `useBearAgent.ts`（约 L884 fetch / L911 getReader）按 `blockId` 累积内容块；`AgentView.vue` 结果区按块分流：

- `kind === 'markdown'` → `AgentResultBlock.vue`（现有 `renderMarkdown`）
- `kind === 'openui-lang'` → `@openuidev/vue-lang` 的 `Renderer`，`isStreaming` until 流关闭

`StoryCard` / `ApprovalCard` 用 issue 01 的公共组件注册进 Renderer。`ApprovalCard` 的 onAction 仍调用 `submitApprovalDecision` → `agent.resolveApproval`，后端审批链路（orchestrator.ts L897/L1485、routes L265）零改动。

验证：单测覆盖 SSE 内容块事件解析与按 blockId 累积；展示类工具产出能被 Renderer 流式渲染；审批卡确认/拒绝后无需重发即可继续或跳过（复用现有审批测试）。
