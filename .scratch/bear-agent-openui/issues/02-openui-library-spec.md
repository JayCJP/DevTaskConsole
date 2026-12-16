Status: ready-for-agent

# 定义 OpenUI 组件库并生成 spec（阶段 B）

Blocked by: 01

安装 `@openuidev/lang-core`、`@openuidev/vue-lang`，用 `@openuidev/vue-lang` 的组件定义能力登记首版白名单（Zod props）：

- `Stack`（布局）
- `StoryCard`（需求上下文卡，复用 issue 01 的 `AgentStoryCard.vue`）
- `ApprovalCard`（权限确认，带 onAction 回传）
- `Metric`（指标）
- `Table`
- `Text`

用 CLI 生成 `apps/web/src/lib/openui.spec.json` 并提交入库：

```
npx @openuidev/cli@latest generate <library 定义文件> --spec --out apps/web/src/lib/openui.spec.json
```

后端 `apps/server` 读取该 spec，在 `apps/server/src/agent/orchestrator.ts:1123` 的 `systemPrompt: { append: BEAR_AGENT_SYSTEM_PROMPT }` 注入点追加 `generateSystemPrompt({ library: spec })`，使模型受白名单约束输出 OpenUI Lang。首版不接 Thesys Gateway / API Key，模型仍走 `@tencent-ai/agent-sdk` + `CODEBUDDY_API_KEY`。

把"组件 props 变更需同步重新生成 spec.json"写入变更 checklist（可放 spec.md 或 CODEBUDDY.md 附近，视项目约定）。

验证：后端能成功读取 spec 并生成 system prompt；组件白名单中的 props 与 spec.json 一致。
