Status: ready-for-agent

# 思考链通用化 + 彻底移除 vue-element-plus-x（ticket 01 补充）

Blocked by: 01

ticket 01 已把 `/agent` 对话流的四个组件抽到 `apps/web/src/components/agent/`（`AgentThoughtChain.vue` 原生复刻 Thinking+ThoughtChain），并移除了 `/agent` 对该库的使用。但发现该库仍被 `InstancesView.vue`（单需求实例主会话）的 `BubbleList` / `Thinking` / `ThoughtChain` 与 `main.ts` 的全局 CSS 使用，导致 `package.json` 无法删依赖（spec:11 验收项未达成）。用户决定（2026-12-16）：把思考链做成两个页面共用的通用组件，并一并替换气泡列表，彻底去库。

## 任务

1. **思考链通用化**：把 `AgentThoughtChain.vue` 从"小熊 Agent 专用"提升为两个页面共用的通用组件。必要时改名（如移到 `apps/web/src/components/chat/ThoughtChain.vue`）或保留现名但消除对 `agent-elx.ts` 类型的强绑定（定义通用 props：summary 状态/content/defaultExpanded/autoCollapse，items 节点 status/content，dotColors，loading，variantClass）。保持 ticket 01 已实现的行为（展开/折叠、autoCollapse、状态映射、loading 占位）。
2. **InstancesView 替换**：`apps/web/src/views/InstancesView.vue` 中 `Thinking` / `ThoughtChain`（约 L766-773、L850-864、L920-927）改为引用通用思考链组件；`BubbleList`（约 L800-929，含 `AcpBubbleItem` 气泡项结构）换成自有气泡列表组件（自建 `ChatBubbleList.vue`，保留 autoScroll 行为、气泡角色样式与既有交互，如 L379 注释所述）。业务逻辑、消息内容、滚动行为不变。
3. **移除全局 CSS**：`apps/web/src/main.ts` 删除 `import 'vue-element-plus-x/styles/index.css'`；所需样式并入自有组件/全局样式，确保视觉无回归。
4. **删除依赖**：`apps/web/package.json` 移除 `vue-element-plus-x`；更新 lockfile（pnpm install）。
5. **TDD**：为通用思考链与自有气泡列表新增/调整测试（遵循既有 seams，不测实现细节）；本 ticket 仍不引入组件挂载框架（留给 ticket 04）。
6. **验证**：全仓 `grep -r "vue-element-plus-x" apps/web/src` 零命中（注释里的迁移说明可保留为文字但不作为 import）；`pnpm --filter web test`、`pnpm --filter web typecheck`、根 `pnpm lint` 全绿。
7. **合并与提交**：merge `integ/bear-agent-openui` tip（有冲突不要自行解决，停下报告）；逐文件核对提交，不 `git add -A`，不跳 pre-commit。

完成后用 SendMessage 发给 `main`：改动文件清单、commit hash、验证结果、grep 零命中确认、有无冲突。
