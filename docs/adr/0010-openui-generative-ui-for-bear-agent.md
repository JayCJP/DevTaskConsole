# 用小熊 Agent 的 OpenUI 生成式 UI 重构对话流

小熊 Agent（**小熊 Agent**）的 `/agent` 对话流当前把思考链、结果正文、需求上下文卡与审批卡内联渲染在 `AgentView.vue`，并依赖 `vue-element-plus-x`（Thinking / ThoughtChain / BubbleList / FilesCard）。我们决定引入 `@openuidev/lang-core` + `@openuidev/vue-lang`，让模型在"展示/交互类"场景下流式输出 OpenUI Lang，由 Renderer 渲染成受控组件；同时把这些交互组件抽成项目自有公共组件，并移除 `vue-element-plus-x`。之所以这样做：要把需求卡与权限确认的呈现统一成一套可复用、受白名单约束的结构化组件，避免模型乱输出与两套样式漂移，同时摆脱对第三方 bubble/思考链组件的依赖。

## Considered Options

- **整条助手消息全量改为 OpenUI Lang**：会把纯文本问答也强制结构化，且要求模型全程用该语法，否决；采用混合模式，仅展示/交互类工具产出走 OpenUI Lang，叙述段保留 Markdown。
- **纯前端抽公共组件，不接 OpenUI 全链路**：无法让模型直接生成受控结构，"需求卡/审批卡公共组件"只剩样式复用，否决；采用前后端全链路，但复用现有 `CODEBUDDY_API_KEY` 而非引入 Thesys Gateway / API Key。
- **沿用 `vue-element-plus-x` 并叠加 OpenUI**：两套组件体系并存、样式漂移，违背重构目标，否决；本次全项目移除该库（含 InstancesView、`main.ts` 全局 CSS 与 `package.json` 依赖），`element-plus` 照常保留、不裁剪。
- **新开 OpenUI action 上报通道处理审批**：后端需新增路由把通用 action 翻译为审批决策，风险高；否决，审批卡的 onAction 仍走现有 `submitApprovalDecision` → `resolveApproval` 通道，后端审批链路零改动。
- **运行时用 CLI 动态生成 library spec**：引入运行时依赖且不可审计；否决，采用构建期生成 `openui.spec.json` 并入库。

## Consequences

- 后端 SSE 新增带 `kind: 'markdown' | 'openui-lang'` 的内容块事件（`AgentSseEvent` 扩展）；前端按块累积并分流渲染，叙述段走现有 `renderMarkdown`，结构化段走 `@openuidev/vue-lang` Renderer。
- 首版组件白名单 = `Stack` / `StoryCard`（需求上下文卡）/ `ApprovalCard`（权限确认，带 onAction 回传）/ `Metric` / `Table` / `Text`；思考链是过程文本，不进白名单、保持原生展示。
- `StoryCard` 采用一个组件两用：既作为 Renderer 的模型可生成组件，又被 `@` 选择器 / 消息附着区直接调用，杜绝两套需求卡样式漂移。
- `openui.spec.json` 由 CLI 构建期生成并提交；组件库 props 变更必须同步重新生成，纳入变更 checklist。
- Autofix 自愈与 Thesys Gateway 作为可选增强后置；本期不依赖 Thesys 服务，模型仍走 `@tencent-ai/agent-sdk`。
- 重构以 `/agent` 小熊 Agent 对话流为主；2026-12-16 补充把 `InstancesView`（单需求实例主会话）的思考链与气泡列表的呈现层一并纳入，思考链做成两页面共用的通用组件、气泡列表换成自有实现，以便彻底移除 `vue-element-plus-x`；该主会话的业务逻辑与右栏 5 维上下文检视仍不在范围。
