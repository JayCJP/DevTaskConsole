Status: implemented

# 小熊 Agent 对话流 OpenUI 生成式 UI 重构

## Problem Statement

开发者在 `/agent` 使用**小熊 Agent** 跨**需求**编排**工作区**、**实例**、**定时巡检**与 GitLab / DevOps 时，对话流的呈现层存在三个痛点：

1. 助手回复只能以 Markdown 正文呈现，模型无法直接生成受控的结构化界面（**需求上下文卡**、指标、表格、审批卡），复杂结果只能读大段文本。
2. **需求上下文卡**与权限确认交互没有独立公共组件，逻辑内联在单体 `AgentView.vue` 中，同一类需求卡散落在"消息内呈现 / `@` 选择器 / 已附着区"多处，样式易漂移、复用与维护困难。
3. 对话流依赖第三方 `vue-element-plus-x` 的 `Thinking` / `ThoughtChain` / `BubbleList` / `FilesCard`，与项目自有设计语言不统一，且是本次要移除的目标。

## Solution

在**小熊 Agent** 对话流中引入 OpenUI 生成式 UI：定义受白名单约束的组件库，由组件库生成 system prompt 注入模型，使模型在展示 / 交互场景下流式输出 OpenUI Lang，前端 Renderer 边接收边渲染成受控组件；同时把思考链、结果、**需求上下文卡**、审批卡抽成项目自有公共组件；**全项目移除 `vue-element-plus-x`（含 InstancesView、main.ts 全局 CSS 与 package.json 依赖），`element-plus` 予以保留**。

叙述段仍保留 Markdown；仅展示 / 交互类工具产出走 OpenUI Lang。审批卡的确认 / 拒绝仍走既有后端审批链路，无需重发消息即可继续或跳过。

## User Stories

1. 作为开发者，我希望在 `/agent` 对话中看到模型直接生成的结构化**需求上下文卡**，以便一眼核对 TAPD 信息、工作区、需求阶段、实例与定时巡检状态，而不必读大段文本。
2. 作为开发者，我希望展示类工具产出（指标、表格）以流式结构化组件呈现，边生成边出界面，以便更快获取结果。
3. 作为开发者，希望模型只能生成我登记在白名单里的组件，以便输出受控、不乱造界面。
4. 作为开发者，希望纯叙述性回答仍以 Markdown 呈现，以便普通问答不被强制结构化。
5. 作为开发者，希望同一条助手消息里"叙述段 + 结构化段"能正确分段渲染，以便文本与卡片混排时不错位。
6. 作为开发者，希望**需求上下文卡**在"消息内呈现 / `@` 选择器 / 已附着区"三处共用同一套组件与样式，以便消除样式漂移。
7. 作为开发者，希望在对话流中通过审批卡确认或拒绝高风险动作，以便人工把关后再执行。
8. 作为开发者，希望点击审批卡「确认 / 拒绝」后，当前对话无需重发即可继续执行或跳过被拒动作，以便顺畅完成多步骤任务。
9. 作为开发者，希望思考链以折叠时间线呈现（原生展示、不进白名单），以便查看过程但不被结构化约束。
10. 作为开发者，希望思考链、结果、需求卡、审批卡都是独立公共组件，以便复用与独立维护。
11. 作为开发者，希望对话流不再依赖 `vue-element-plus-x`，以便与项目设计语言统一并去除第三方组件依赖。
12. 作为开发者，希望全项目不再依赖 `vue-element-plus-x`，但照常使用 `element-plus`，以便统一设计语言而不破坏既有组件。
13. 作为开发者，希望组件库变更时有明确的 spec 重生成机制，以便组件 props 与 system prompt 不漂移。
14. 作为开发者，希望本次重构不影响单需求实例页的主会话，以便避免范围外回归。
15. 作为开发者，希望审批链路后端零改动，以便降低风险与回归面。
16. 作为开发者，希望新增的组件与分流逻辑有自动化测试覆盖，以便安心重构。

## Implementation Decisions

- 范围以 `/agent` 对话流为主；**补充（2026-12-16）**：`InstancesView`（单需求实例主会话）中的思考链与气泡列表一并纳入，把思考链重构为与小熊 Agent 共用的通用组件，气泡列表换成自有实现，以便彻底移除 `vue-element-plus-x` 依赖。右栏 5 维上下文检视面板仍不在范围。
- 两阶段推进：先抽公共组件（思考链 / 结果 / **需求上下文卡** / 审批卡，行为与内容不变）并把思考链做成小熊 Agent 与 `InstancesView` 共用的通用组件、气泡列表换成自有实现，从而全项目彻底移除 `vue-element-plus-x`（含 `package.json` 依赖与 `main.ts` 全局 CSS）；再把结果块接 OpenUI Lang。`element-plus` 保留使用，不做裁剪。
- 技术选型：`@openuidev/lang-core`（prompt 生成、解析）+ `@openuidev/vue-lang`（Vue 3 Renderer）。不接 Thesys Gateway / API Key，复用现有 `CODEBUDDY_API_KEY` 与 `@tencent-ai/agent-sdk`；Autofix 后置可选。
- 组件库白名单首版：`Stack`（布局）、`StoryCard`（**需求上下文卡**）、`ApprovalCard`（权限确认，带 action 回传）、`Metric`、`Table`、`Text`。思考链是过程文本，不进白名单、保持原生展示。
- `StoryCard` 一个组件两用：既作为 Renderer 的模型可生成组件，又被 `@` 选择器 / 消息附着区直接调用，规避两套需求卡样式漂移。
- 采用混合模式：仅展示 / 交互类工具产出走 OpenUI Lang，叙述段保留 Markdown。后端 SSE 扩展内容块事件 `{ type: 'content_block', blockId, kind: 'markdown' | 'openui-lang', text }`；前端按 `blockId` 累积、按 `kind` 分流渲染。优先扩展既有 SSE schema seam，不新开传输通道。
- System prompt 注入复用既有 `systemPrompt.append` 扩展点，追加 `generateSystemPrompt(spec)` 产出，使模型受白名单约束。
- 审批卡 onAction 仍走既有 `submitApprovalDecision` → `resolveApproval` 通道，后端审批链路零改动。
- `openui.spec.json` 由 CLI 构建期生成并入库；组件 props 变更需同步重新生成，纳入变更 checklist。
- **变更 checklist（必做）**：凡修改 `apps/web/src/lib/openui/library.ts` 中的组件 props / 描述 / 增删组件，必须重新运行
  `npx @openuidev/cli generate apps/web/src/lib/openui/library.ts --spec --out apps/web/src/lib/openui.spec.json --no-interactive --no-telemetry`
  并将新生成的 `openui.spec.json` 一并提交；后端 system prompt 由该 spec 生成，未重生成会导致模型输出与组件契约漂移。`@openuidev/lang-core` 仅含安装期遥测 postinstall，已在 `pnpm-workspace.yaml` 的 `allowBuilds` 中置为 `false` 以跳过。

## Testing Decisions

好的测试只断言外部行为，不测实现细节：SSE 事件是否按 schema 解析并携带正确 kind/blockId；system prompt 是否包含白名单组件说明；前端是否按 blockId 累积并分流到正确渲染器；审批卡确认/拒绝是否触发既有审批决策链路。

- **后端**：扩展既有 SSE 事件 schema 的 Zod 校验测试（prior art: `packages/shared` schema 与 `server.agent-runtime.test.ts` 的 `AgentSseEvent` 断言）；复用 `observations.systemPrompt` 断言验证注入。
- **前端流消费**：扩展既有 `useBearAgent.test.ts`（fetch/getReader seam）测试按块累积与 kind 分流；复用 `utils/markdown.test.ts`、`utils/agent-elx.test.ts` 验证分流目标。
- **组件测试（用户确认可新增）**：引入 `@vue/test-utils` + `happy-dom`（Vitest 4 已在 web 端安装，DOM 环境缺失），为公共组件新增挂载测试：Renderer 输出映射到 `StoryCard` / `ApprovalCard` / `Metric` / `Table`；审批卡 onAction 调用 `submitApprovalDecision`。prior art: 现有 `vitest run` 测试脚本 + `vitest` 依赖，新增 DOM 环境配置即可。
- **验收**：typecheck + lint 全通过；`graphify update .` 刷新图谱；`/agent` 页面手工验收无视觉 / 交互回归。

## Out of Scope

- 单需求实例页主会话的**业务逻辑**（仅其思考链与气泡列表的呈现层纳入共用组件重构，行为不变）。
- 右栏 5 维上下文检视面板。
- Thesys Gateway / Autofix / API Key 接入（后置）。
- 不去除 `element-plus`（照常使用，不裁剪）；本期只全项目移除 `vue-element-plus-x`。
- 审批后端链路改动。

## Further Notes

- 开发拟基于当前分支新开 git worktree 承载，避免与当前工作树里他人未提交的 cron 相关改动混在一起；提交时逐文件核对，不 `git add -A`，不跳过 pre-commit 钩子。
- 已落地文档：`docs/adr/0010-openui-generative-ui-for-bear-agent.md`、`GLOSSARY.md`（生成式 UI / OpenUI Lang / 组件白名单）、实施 issues 见本目录 `issues/01`–`04`。
- 关键代码点（可能随时漂移，实施前核对）：`orchestrator.ts` 的 `systemPrompt.append`；`AgentView.vue` 的需求卡 / 结果 / 思考链 / 审批卡内联区；`useBearAgent.ts` 的 fetch/getReader；`AgentSseEvent` schema 在 `packages/shared/src/index.ts`。

## Implementation Notes（2026-12-16 收尾）

- 集成分支 `integ/bear-agent-openui`，基线 `main`=`ffd38a8`；ticket 01/05/02/03/04 + 插槽修复 + 代码审查修复均已合并，最终 tip `e7b6b48`。
- 验证：`pnpm lint` / `pnpm typecheck` / `pnpm test` 全绿（web 170、server 583）；`graphify update .` 已在 ticket 03 执行。
- 代码审查双轴（Standards / Spec）已跑：修掉重复死代码（`agent-elx.ts` 的 `resolve*Visual`）与审批 action 正则猜测（改为显式 `params.decision` 优先）。
- 已接受的偏差（实施中明确权衡，非缺陷）：① 白名单 Renderer 的 StoryCard/ApprovalCard 是简版 `h()`，未复用富组件——为避免破坏 CLI spec 生成契约，真实交互仍由独立的 `AgentStoryCard.vue` / `AgentApprovalCard.vue` 承载；② 展示类 OpenUI Lang 由工具结果完成后一次性发射（工具结果原子性），叙述段仍走 `text_delta`；③ `kind:'markdown'` 内容块在 schema 中支持但后端当前不发射，叙述正文继续走既有 Markdown 渲染，效果等价。
- 历史消息的结构化块未持久化到 SQLite（会话内流式 UI，避免改表结构/迁移），如需历史回看卡片需后续 ticket。
