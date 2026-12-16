Status: ready-for-agent

# 抽取对话流公共组件并移除 vue-element-plus-x（阶段 A）

把 `AgentView.vue` 内联的四个渲染片段抽成 `apps/web/src/components/agent/` 下独立组件，**行为与内容完全不变**：

- `AgentThoughtChain.vue`：承载现 `Thinking` + `ThoughtChain`（L1997–2030）及 loading 态（L1854–1867），数据仍来自 `utils/agent-elx.ts` 的 `buildThinkingSummary` / `mapToolCallsToThoughtItems` 等。
- `AgentResultBlock.vue`：承载现 `renderMarkdown` v-html 结果正文（L1989–1995）。
- `AgentStoryCard.vue`：承载消息内需求卡（L1880–1984）与 `@` 选择器项 / 已附着区的需求展示；一个组件两用（后续 OpenUI `StoryCard` 也复用它）。
- `AgentApprovalCard.vue`：承载工具卡 + 审批决策区（L2032–2229，批准/拒绝按钮与 `submitApprovalDecision` 回传）。

同时：

- 移除 `vue-element-plus-x` 的 `Thinking` / `ThoughtChain` / `BubbleList` / `Bubble` / `FilesCard` / `Attachments` 使用（import 在 AgentView.vue:41 附近），改用自有实现或原生元素（气泡用 div + scoped 样式）。
- `element-plus` 仅保留 `el-icon` 等无替代项。
- `package.json` 移除 `vue-element-plus-x` 依赖。

注意：工作树已有他人未提交改动（cron 相关），提交时逐文件核对，只提交本 issue 涉及文件，不碰无关文件，不 `git add -A`。

验证：`pnpm --filter web typecheck` / lint 通过；`/agent` 页面思考链、需求卡、审批卡视觉与交互无回归。
