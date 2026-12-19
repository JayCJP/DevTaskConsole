# 小熊 Agent 深度思考与 SDK 全类型输出开发方案（v3 · 评审修订版）

> 范围：`/agent`（`AgentView.vue` + `useBearAgent.ts`）与 `apps/server/src/agent/*`、`packages/shared`、`agent_messages` 持久化。
> 修订前提：**现有事件协议整体重构，不再兼容历史消息数据**；必须兼容前后端已有的 **Open UI** 链路。
> 约束：不复用实例页 `SessionThoughtChain.vue` / `acp-events.ts`，仅参考其 icon 语义与「运行轨迹」视觉；审批后端决策链路不改；不引入 `vue-element-plus-x`；不引入外部 Thesys Key / API Key。

---

## 0. 评审修订记录（相对 v2）

### 0.1 评审待确认项落定（10 项）

| #   | 问题                                             | 落定结论                                                                                                                                                     |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `part` 与 `part_delta` 顺序保证 / delta 先到兜底 | 服务端保证 `part` 先于同 id 的 `part_delta`；前端仍兜底：找不到 part 时按 id 前缀建占位片段，后续 `part` 合并取更长文本（见 5.3）                            |
| 2   | 本地合成 `turn_aborted` 是否保留                 | **删除**本地合成 SSE 事件（`useBearAgent.ts:1004-1010`），改为纯函数 `finalizeLocallyAbortedTurn` 闭合本地片段与状态；服务端终态事件 `assistantMessage` 必填 |
| 3   | 审批卡渲染归属                                   | **保留在 `AgentView`**（由 `interactiveTools` 渲染），`AgentMessageParts` 只渲染非审批片段并仅 emit `openui-action`，审批事件零透传                          |
| 4   | `resolveApproval` 本地乐观回写                   | **保留**乐观回写，并抽 `recomputeMessageTurnStatus` 统一推导消息/session 状态；后续 `part` 快照到达时以服务端为准覆盖                                        |
| 5   | `ThoughtChain.vue` 是否保留 DOM 结构             | **保留** `el-timeline`/`el-collapse` 及 `.elx-thinking*` / `.elx-thought-chain*` 类名与层级；icon/耗时/摘要是新增子元素                                      |
| 6   | `AgentRenderItem` 结构与 key 规则                | 在 5.3 给出完整 TS 定义与 key 生成规则                                                                                                                       |
| 7   | `openui` 片段是否补 `aborted`                    | **补**：`status: 'streaming'                                                                                                                                 | 'done' | 'error' | 'aborted'`，与通用片段状态对齐 |
| 8   | `AgentView.vue` 测试策略                         | 不新增组件级单测；以 `agent-parts.ts` 等纯函数/子组件单测 + M4 手工验收覆盖；重写 `useBearAgent.test.ts`                                                     |
| 9   | OpenUI 兜底 parse 频次                           | `AgentMessageParts` 内 `computed` 统一计算（不在模板调用），按 `part.id + text.length` 做有界 memo；沿用 `looksLikeOpenUiLangProgram` 的前缀正则短路         |
| 10  | `formatDuration` 落点                            | 放 `apps/web/src/utils/format-time.ts`（与现有时间工具同文件）                                                                                               |

### 0.2 评审问题修复清单

| 级别   | 评审问题                                                                                       | 本版落点                                                               |
| ------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| P0-1   | `part_delta` 先于 `part` 被静默丢弃                                                            | 5.3 占位片段 + 合并规则；7.1/7.2 单测                                  |
| P0-2   | 本地合成 `turn_aborted` 缺 `assistantMessage`、schema 必填导致整条丢弃；`session` 缺失分支未定 | 2.3.1 必填说明 + 5.5 `finalizeLocallyAbortedTurn` + `session` 缺失回退 |
| P0-3   | 删除 `content`/`toolCalls` 后 12+ 处硬依赖未列清单                                             | 5.4.5 迁移对照表                                                       |
| P0-4   | `resolveApproval` 乐观回写与 `part` 快照、消息级状态不同步                                     | 5.5 `recomputeMessageTurnStatus` 规则                                  |
| P0-5   | 审批 / `AskUserQuestion` 分流条件写窄                                                          | 5.3 `INTERACTIVE_TOOL` 条件（含 `timed_out`）；5.4.4/5.4.5             |
| P1-1   | `ReasoningBlock` 折叠状态机在重渲染下竞态                                                      | 5.4.1：key 用 `part.id`、只初始化一次、单边沿折叠、`userToggled` 守卫  |
| P1-2   | `redacted` 文案/耗时规则不自洽                                                                 | 5.4.1 补「status × redacted」对照表                                    |
| P1-3   | `ThoughtChain` 重做 DOM 与测试/`:deep` 样式冲突                                                | 5.4.2 明确保留既有 DOM 与类名                                          |
| P1-4   | `ThoughtItem.icon` 类型与兜底                                                                  | 5.4.2/5.4.3 未知键兜底 `other`                                         |
| P1-5   | `AgentRenderItem` 未定义                                                                       | 5.3 完整类型 + key 规则                                                |
| P1-6   | OpenUI 兜底判定每帧全文 parse                                                                  | 5.3/5.4.4 computed + 有界 memo                                         |
| P1-7   | `AgentMessageParts` 审批事件上抛契约缺失                                                       | 5.4.4/5.5：审批卡留 `AgentView`，子组件只 emit `openui-action`         |
| P1-8   | 测试改写/新增清单未列，`AgentView` 无单测                                                      | 7.2 明确清单                                                           |
| P1-9   | `formatDuration` 落点 / 适配层命名                                                             | 5.4.1、utils/format-time.ts；`ReasoningBlock` 通用直接消费，无适配层   |
| P1-10  | `openui` status 缺 `aborted`                                                                   | 2.2.1 已补                                                             |
| P1-11  | base64 图片体积保护与前端兜底                                                                  | 3.3.2 服务端替换策略；5.4.4 `AgentImagePart` `onerror`/`lazy`          |
| P1-12  | `upsertPart` index 口径、终态后事件                                                            | 5.3 规则 + 终态忽略后续 part 事件                                      |
| P2-1~7 | loading 文案、80ms 合批、图标归一化、task 状态、aria id、`AgentBubbleItem`、相邻 tool 合并边界 | 6.1/5.4.5/9、5.2、3.2.6、5.4.1、5.4.5/agent-elx、5.3                   |

---

## 1. 背景与目标

### 1.1 现状缺口（均已在代码中核实）

| 能力              | 现状                                                                                                                                       | 代码位置                                                                           | 缺口                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ----------------------------------- |
| 深度思考 / 思考链 | 「思考链」实为工具调用时间线的再包装；loading 文案为静态占位                                                                               | `apps/web/src/utils/agent-elx.ts:122,173`、`apps/web/src/views/AgentView.vue:1982` | 无模型原生 reasoning 输出           |
| SDK thinking 流   | `stream_event` 只处理 `text_delta` 与 `tool_use` 起点，`thinking_delta` / `signature_delta` 全部丢弃；`assistant` 只读 `text` / `tool_use` | `apps/server/src/agent/orchestrator.ts:1194-1277`                                  | 需完整消费 SDK 所有类型             |
| thinking 开启     | `runtime.ts` 的 `Options` 未传 `thinking` 配置                                                                                             | `apps/server/src/agent/runtime.ts:129-145`                                         | extended thinking 未启用            |
| 内容块类型        | 仅 `text` / `tool_use` / `tool_result` 被处理；`thinking` / `redacted_thinking` / `image` 被忽略                                           | 同上                                                                               | 图片、脱敏思考缺失                  |
| 持久化            | `agent_messages` 无内容块 / parts 列，`contentBlocks` 仅在会话内存活；`turn_done` 需前端特判保留本地块                                     | `apps/server/src/storage/agent-sessions-store.ts:40`、`useBearAgent.ts:475-479`    | 刷新/历史回看丢失思考与结构化块顺序 |
| 事件协议          | 10 类事件粒度不一致（`text_delta` 是增量、`content_block` 是整块、`tool_start` 是整个 toolCall 快照）；审批与工具状态双写                  | `packages/shared/src/index.ts:2017-2136`                                           | 需要统一重构                        |
| 消息模型          | `content` / `contentBlocks` / `toolCalls` 三套并行字段，无法表达真实交错顺序                                                               | `index.ts:1860-1874`                                                               | 统一为有序 `parts`                  |
| 工具视觉          | 仅状态圆点 + 文字，没有工具类型 icon                                                                                                       | `apps/web/src/components/chat/ThoughtChain.vue`                                    | 参考 ACP 的 kind icon 方案补 icon   |
| 图标依赖          | `@lucide/vue@1.92.0` 已在 `apps/web/package.json`                                                                                          | `apps/web/package.json:17`                                                         | 可直接使用，无需新增依赖            |

### 1.2 目标

1. **真实深度思考**：消费 SDK `thinking` / `redacted_thinking` 块，流式展示；思考结束后**自动折叠成一行**（含耗时），可点击重新展开。
2. **工具执行轨迹带 icon**：每个工具节点展示图标（按工具语义归类）、名称、执行摘要、状态、耗时、可展开详情；视觉参考实例页 ACP「运行轨迹」，但用 agent 域独立实现。
3. **兼容 SDK 输出的所有类型内容**：16 种 `Message`、6 种 `ContentBlock`、6 种 `raw stream_event`（含 4 种 delta）全部有明确处理策略，未知类型安全兜底。
4. **统一事件与消息模型**：`part` / `part_delta` 事件 + 有序 `parts` 消息；去除三套并行字段与历史兼容代码。
5. **保持 Open UI 完整可用**：白名单库/spec、system prompt、展示类工具产出、前端 Renderer、兜底识别、审批动作全部保持。

### 1.3 非目标

- 不改审批后端决策逻辑（`submitApprovalDecision` → `resolveApproval` 链路保持）。
- 不改右栏 5 维检视、不涉及定时任务页。
- 不做检查点回滚 UI、不做子代理完整会话树（`task_*` 只映射为任务片段）。
- 不引入外部依赖。

---

## 2. 总体设计

### 2.1 数据流总览

```
@tencent-ai/agent-sdk query()  ──AsyncIterable<Message>──▶  orchestrator
  16 种 Message / 6 种 ContentBlock / 6 种 stream_event
        │
        ▼  (parts 组装 + 事件映射：part / part_delta)
  agent_messages.parts_json  <── persist ──  ActiveTurnState.parts
        │
        ▼  自定义 SSE（6 类事件：part / part_delta / usage_update / turn_done / turn_error / turn_aborted）
  useBearAgent.applySseEvent  ──▶  utils/agent-parts.ts 归并（按 id upsert + 追加增量 + 状态同步）
        │
        ▼
  AgentView ▶ AgentMessageParts（非审批片段）
        ├─ ReasoningBlock.vue        （深度思考：流式展开 → 完成折叠）
        ├─ AgentThoughtChain.vue     （工具轨迹：ThoughtChain 增强 + icon）
        ├─ AgentResultBlock.vue      （text 片段 Markdown）
        ├─ AgentOpenUiBlock.vue      （openui 片段 / OpenUI Lang 兜底）
        ├─ AgentImagePart.vue        （图片）
        └─ AgentTaskPart.vue / AgentNoticeRow.vue（任务 / 提示）
  AgentView ▶ interactiveTools ──▶ AgentApprovalCard.vue（审批 / AskUserQuestion，保留在 AgentView）
```

### 2.2 统一消息模型：有序 `parts`（唯一内容模型）

**方案**：`AgentMessage.parts` 是消息内容的唯一真源；删除 `content` / `contentBlocks` / `toolCalls`。工具调用内嵌在 `tool` 片段里，审批、审计、恢复扫描都从片段读取（提供共享 helper）。`citedCards` 仍保留在消息上（用户消息附带的卡片快照，不属于模型输出）。

用户消息的 `parts` 约定为单个文本片段：`[{ type: 'text', id: 'u:<messageId>', text: <用户输入> }]`，前端渲染用户文本时用 `collectMessageText(message)`。

#### 2.2.1 Zod 契约（`packages/shared/src/index.ts`）

```ts
/** 片段在流式/终态下的通用状态 */
export const agentPartStatusSchema = z.enum(['streaming', 'done', 'error', 'aborted'])

/** 深度思考片段（来自 SDK thinking / redacted_thinking 块） */
export const agentReasoningPartSchema = z.object({
  type: z.literal('reasoning'),
  id: z.string().min(1),
  text: z.string(),
  status: agentPartStatusSchema,
  /** redacted_thinking：加密思考，text 恒为空串，UI 仅提示不可展示 */
  redacted: z.boolean().optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  durationMs: z.number().int().nonnegative().optional(),
})

/** Markdown 文本片段 */
export const agentTextPartSchema = z.object({
  type: z.literal('text'),
  id: z.string().min(1),
  text: z.string(),
})

/** 工具调用片段：完整 toolCall 内嵌，审批/审计/恢复同一数据源 */
export const agentToolPartSchema = z.object({
  type: z.literal('tool'),
  /** 片段 id，固定等于 toolCall.id（SDK tool_use.id） */
  id: z.string().min(1),
  toolCall: agentToolCallSchema,
})

/** OpenUI Lang 结构化片段 */
export const agentOpenUiPartSchema = z.object({
  type: z.literal('openui'),
  id: z.string().min(1),
  text: z.string(),
  /** 与通用片段状态对齐，含 aborted */
  status: agentPartStatusSchema,
})

/** 图片片段 */
export const agentImagePartSchema = z.object({
  type: z.literal('image'),
  id: z.string().min(1),
  mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
  source: z.discriminatedUnion('type', [
    z.object({ type: z.literal('url'), url: z.string().min(1) }),
    z.object({ type: z.literal('base64'), data: z.string() }),
  ]),
})

/** 后台 / 子代理任务片段（SDK system/task_*） */
export const agentTaskPartSchema = z.object({
  type: z.literal('task'),
  id: z.string().min(1),
  taskId: z.string().min(1),
  title: z.string(),
  status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'stopped', 'killed']),
  detail: z.string().optional(),
})

/** 提示片段（上下文压缩、状态等非工具类系统提示） */
export const agentNoticePartSchema = z.object({
  type: z.literal('notice'),
  id: z.string().min(1),
  kind: z.enum(['compacting', 'status', 'info']),
  text: z.string(),
  status: z.enum(['pending', 'running', 'done', 'error']).optional(),
})

/** 小熊 Agent 消息的有序片段联合 */
export const agentMessagePartSchema = z.discriminatedUnion('type', [
  agentReasoningPartSchema,
  agentTextPartSchema,
  agentToolPartSchema,
  agentOpenUiPartSchema,
  agentImagePartSchema,
  agentTaskPartSchema,
  agentNoticePartSchema,
])
```

`agentMessageSchema` 重构为：

```ts
export const agentMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  role: agentMessageRoleSchema,
  /** 消息内容的唯一有序载体 */
  parts: z.array(agentMessagePartSchema),
  citedCards: z.array(agentCitedCardSchema),
  status: agentMessageStatusSchema,
  createdAt: z.string().datetime(),
})
```

配套共享 helper（供 orchestrator / store / 前端复用）：

```ts
/** 提取消息中全部工具调用（按 parts 出现顺序） */
export function collectMessageToolCalls(message: AgentMessage): AgentToolCall[]
/** 提取消息纯文本（用于预览/复制/日志/标题，不再持久化冗余 content 字段） */
export function collectMessageText(message: AgentMessage): string
```

`AgentToolCall` 可选增补 `elapsedSeconds?: number`（承载 SDK `tool_progress` 上报；运行中前端仍可用 `startedAt` 本地计时兜底）。

#### 2.2.2 兼容策略

- **不兼容历史消息数据**：`parts` 为必填；不写历史归一化函数；旧 `agent_messages` 数据在迁移时丢弃（见 3.3）。
- `tool` 片段内嵌 `toolCall` 后，删除 `AgentMessage.toolCalls`；后端与审批恢复代码改为 `collectMessageToolCalls` 或 `ActiveTurnState.toolCalls`（运行期内存 Map，保留）。
- `content` 字段不再持久化；需要纯文本的地方用 `collectMessageText` / 局部 `assistantText`。

### 2.3 事件协议重构（统一 part 生命周期）

现有 10 类事件**全部移除**，替换为 6 类事件。SSE 单连接保序，事件到达顺序即片段顺序；`part` 事件携带 `index` 作为排序兜底。

#### 2.3.1 事件契约（Zod）

```ts
/** SSE 事件：片段全量 upsert（新增或状态变更，按 part.id 幂等覆盖；index 首次创建时确定后不变） */
export const agentSsePartEventSchema = z.object({
  type: z.literal('part'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  /** 片段在消息内的顺序下标（服务端从 0 递增生成） */
  index: z.number().int().nonnegative(),
  part: agentMessagePartSchema,
})

/** SSE 事件：片段文本增量（仅 text / reasoning / openui 使用，按 partId 追加到 text） */
export const agentSsePartDeltaEventSchema = z.object({
  type: z.literal('part_delta'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  partId: z.string().min(1),
  delta: z.string(),
})

/** SSE 事件：会话上下文占用或积分消耗实时更新（保留） */
export const agentSseUsageUpdateEventSchema = z.object({
  type: z.literal('usage_update'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  usage: agentSessionUsageSchema,
})

/** SSE 事件：本轮结束（服务端已落盘，assistantMessage.parts 为权威终态） */
export const agentSseTurnDoneEventSchema = z.object({
  type: z.literal('turn_done'),
  sessionId: z.string().min(1),
  userMessage: agentMessageSchema,
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema,
})

/** SSE 事件：本轮失败（assistantMessage 必填：已闭合未完成片段并落盘） */
export const agentSseTurnErrorEventSchema = z.object({
  type: z.literal('turn_error'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  code: z.string().min(1),
  message: z.string(),
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema.optional(),
})

/** SSE 事件：本轮被主动中断（assistantMessage 必填：已闭合未完成片段并落盘） */
export const agentSseTurnAbortedEventSchema = z.object({
  type: z.literal('turn_aborted'),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  reason: z.string().optional(),
  assistantMessage: agentMessageSchema,
  session: agentSessionSchema.optional(),
})

/** 小熊 Agent SSE 事件联合契约（重写） */
export const agentSseEventSchema = z.discriminatedUnion('type', [
  agentSsePartEventSchema,
  agentSsePartDeltaEventSchema,
  agentSseUsageUpdateEventSchema,
  agentSseTurnDoneEventSchema,
  agentSseTurnErrorEventSchema,
  agentSseTurnAbortedEventSchema,
])
```

> **终态 `assistantMessage` 必填的保证**：服务端在发出任一终态事件前完成「闭合未完成片段 + 落盘 + 组装完整 `assistantMessage`」。前端**不再本地合成** `turn_aborted` 事件（原 `useBearAgent.ts:1004-1010` 的合成逻辑删除，改为 5.5 的本地闭合 helper），因此 schema 必填不会导致事件被 `safeParse` 静默丢弃。
> `session` 为可选：缺失时沿用现有回退语义（`turn_done` 无 session 不会出现；`turn_error` 缺失时 `patchLocalSession({ status: 'idle' })`，`turn_aborted` 缺失时 `patchLocalSession({ status: 'aborted' })`，与现 `useBearAgent.ts:503,522` 一致）。

#### 2.3.2 各类片段的协议行为

| 片段        | 创建                                                                                  | 流式增量               | 状态更新                                                                                                                                      | 终态                                                                         |
| ----------- | ------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `reasoning` | `part`（status=`streaming`，可带 `redacted`）                                         | `part_delta` 到该 part | —                                                                                                                                             | `part`（status=`done`/`error`/`aborted` + `finishedAt` + `durationMs`）      |
| `text`      | `part`（text=`''`）                                                                   | `part_delta`           | —                                                                                                                                             | 终态由 `turn_*` 的 message 权威覆盖                                          |
| `tool`      | `part`（`toolCall.status='running'`，含 `startedAt`）                                 | —                      | 每次状态变化发 `part` 全量快照：审批挂起（`awaiting_approval` + `approval`）、审批决策结果、`tool_progress`（`elapsedSeconds`）、输入参数补全 | `part`（`done`/`rejected`/`aborted` + `resultPreview`/`error`/`finishedAt`） |
| `openui`    | `part`（展示类工具结果一次性 `status='done'`；未来流式则 `streaming` + `part_delta`） | 可选 `part_delta`      | —                                                                                                                                             | `part`（`done`/`error`/`aborted`）                                           |
| `image`     | `part`（一次性完整数据）                                                              | —                      | —                                                                                                                                             | 无                                                                           |
| `task`      | `part`（`running`）                                                                   | —                      | 每次更新发 `part` 快照                                                                                                                        | `part`（终态）                                                               |
| `notice`    | `part`（同 id 复用，如 `notice:compacting`）                                          | —                      | —                                                                                                                                             | `part`（`status='done'`）                                                    |

> 审批不再单独有事件：工具进入待审批时，服务端把 `toolCall.status` 置为 `awaiting_approval` 并附带 `toolCall.approval` 记录，发 `part` 快照；用户决策后（经既有 REST 提交）服务端更新 `toolCall` 再发 `part` 快照。前端按 `toolCall.status` 渲染 `AgentApprovalCard` 或时间线节点，语义与现状一致。
> **终态后不再发事件**：同一轮在发出 `turn_done`/`turn_error`/`turn_aborted` 之后，服务端不再为该 `messageId` 发送任何 `part`/`part_delta`；前端对终态后的迟到 `part` 事件忽略（每轮流维护 `terminalProcessed` 标记）。

#### 2.3.3 part id 生成规则（服务端统一生成）

| 片段      | `id`                                        | 说明                                                                        |
| --------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| reasoning | `r:${stepMessageId}:${contentBlockIndex}`   | `stepMessageId` 取 `message_start.message.id`，缺失时用后端自增 `step-${n}` |
| text      | `t:${stepMessageId}:${contentBlockIndex}`   | 同一 SDK 文本块（含 assistant 回填差量）共用一个 id                         |
| tool      | `${toolUseId}`                              | 即 `toolCall.id`                                                            |
| openui    | `tool:${toolUseId}`                         | 展示类工具产出，与 tool 片段区分                                            |
| image     | `img:${stepMessageId}:${contentBlockIndex}` | tool_result 内嵌图片用 `img:${toolUseId}:${n}`                              |
| task      | `task:${task_id}`                           | —                                                                           |
| notice    | `notice:${kind}`                            | 如 `notice:compacting`；图片过大省略提示用 `notice:image-omitted:${seq}`    |

---

## 3. 后端设计

### 3.1 运行时配置：开启 extended thinking

SDK 仅在启用 thinking 时才会产出 `thinking` 内容块（`@tencent-ai/agent-sdk/lib/types.d.ts:386-398`）。`ThinkingConfig` 支持 `{ type: 'adaptive' }`（自适应，上限 32k tokens）/ `{ type: 'enabled', budgetTokens }` / `{ type: 'disabled' }`。

改造点：

1. `packages/shared` 增加 `AgentThinkingMode = 'adaptive' | 'disabled'`（默认 `adaptive`）。
2. `apps/server/src/settings/agent-config.ts` 增加配置键 `agentThinkingMode`（可回退环境变量 `CODEBUDDY_AGENT_THINKING`，默认 `adaptive`）。
3. `AgentSdkQueryRequest`（`runtime.ts:22`）增加 `thinking?: ThinkingConfig`；`createDefaultAgentSdkRuntime.startQuery` 组装 `Options` 时透传 `thinking`。
4. `PreparedAgentTurn`（`orchestrator.ts:215`）与 `prepareTurn` 传递该配置；`orchestrator.ts:1136` 附近调用处传入。
5. 容错：模型不支持 thinking 时不产出 thinking 块，前端不渲染思考块、退化为工具轨迹（零回归）。

### 3.2 orchestrator：完整消费 SDK 流并组装 parts

#### 3.2.1 `ActiveTurnState` 增补（`orchestrator.ts:233`）

```ts
interface ActiveTurnState {
  // ...现有字段
  /** 有序消息片段（权威顺序） */
  parts: AgentMessagePart[]
  /** part id → 数组下标，用于 upsert 定位 */
  partIndexById: Map<string, number>
  /** 下一个可分配的顺序下标 */
  nextPartIndex: number
  /** 当前正在流式接收的 content block 缓冲（按 SDK index） */
  blockBuffers: Map<
    number,
    { kind: 'thinking' | 'text' | 'tool'; partId: string; raw: string; startedAt: number }
  >
  /** 工具输入 JSON 增量累积（input_json_delta → content_block_stop 解析） */
  toolInputBuffers: Map<number, { toolUseId: string; partialJson: string }>
  /** 已开启但未闭合的 reasoning（关闭时写 durationMs） */
  openReasonings: Map<string, { startedAt: number }>
}
```

配套私有方法（orchestrator 内）：

- `upsertPart(activeTurn, part, { emit })`：若 `partIndexById` 命中则原位替换（**保持原 index**，不重排）；否则追加并分配 `nextPartIndex++`；`emit` 时发送 `{ type:'part', index, part }`。
- `emitPartDelta(activeTurn, partId, delta)`：先更新内存 part.text，再发 `{ type:'part_delta', ... }`。
- `closeReasoning(activeTurn, partId, status)`：写 `status` / `finishedAt` / `durationMs`，`upsertPart(..., { emit: true })`。
- 服务端顺序保证：同一 `partId` 的 `part` 创建事件必定先于其 `part_delta` 发出（同一 SSE 连接写序）。

#### 3.2.2 `stream_event` 分支（替换 `orchestrator.ts:1194-1227`）

按 SDK `RawMessageStreamEvent`（6 种）与 `ContentBlockDeltaEvent.delta`（4 种）逐一处理：

| SDK 事件                                         | 处理                                                                                                                                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_start`                                  | 记录 `currentStreamMessageId = message.id`；缺失时用后端自增 `step-${n}`；重置 `stepStreamedText`                                                                                                         |
| `content_block_start` `type:'text'`              | 记 `blockBuffers[index] = { kind:'text', partId:'t:'+stepMsgId+':'+index }`；暂不发事件，等首个 `text_delta` 再 `part`（避免空片段）                                                                      |
| `content_block_start` `type:'thinking'`          | `upsertPart(reasoning{ id:'r:'+stepMsgId+':'+index, text:'', status:'streaming', startedAt }, { emit:true })`；记 buffer 与 `openReasonings`                                                              |
| `content_block_start` `type:'redacted_thinking'` | 同上，`redacted:true`，正文恒为空（不落 `data`）                                                                                                                                                          |
| `content_block_start` `type:'tool_use'`          | `recordToolUseStart(activeTurn, content_block, toolUseId)`：创建/更新 `toolCalls`、`upsertPart(tool, { emit:true })`；初始化 `toolInputBuffers[index]`（若 `content_block.input` 已有完整内容则直接使用） |
| `content_block_delta` `text_delta`               | 若该 text part 尚未创建，先 `upsertPart(text{ id, text:'' }, { emit:true })`；再追加 buffer 并发 `part_delta{ partId, delta }`                                                                            |
| `content_block_delta` `thinking_delta`           | 追加 buffer + `emitPartDelta(reasoningId, delta)`                                                                                                                                                         |
| `content_block_delta` `signature_delta`          | 忽略（签名不展示、不落盘）                                                                                                                                                                                |
| `content_block_delta` `input_json_delta`         | 累积 `partial_json` 到 `toolInputBuffers[index]`；不每片发事件（避免半成品 JSON）                                                                                                                         |
| `content_block_stop`                             | thinking → `closeReasoning(partId, 'done')`；text → 清理 buffer；tool → 尝试 `JSON.parse(partial_json)` 补全 `toolCall` 参数预览，必要时 `upsertPart(tool, { emit:true })`，解析失败不阻断                |
| `message_delta`                                  | 沿用 `usageTracker`；可读取 `stop_reason`                                                                                                                                                                 |
| `message_stop`                                   | 结束当前 step：清理 `blockBuffers` / `toolInputBuffers`；未闭合 reasoning 按 `done` 关闭                                                                                                                  |

> 关键点：事件里的 `messageId` 一律为本次 `assistantMessage.id`（UI 消息）；`partId` 用 SDK 消息 id + block index 保证唯一。

#### 3.2.3 `assistant` 完整消息分支（替换 `orchestrator.ts:1229-1277`）

`assistant.message.content: ContentBlock[]`（6 类）全部处理：

- `text`：沿用现有去重补发逻辑（`emittedTextByMessageId` / `stepStreamedText` / `lastAssistantStepText`），补发差量时带同一 `partId`（`t:${msgId}:${index}`，若未创建则先 `part`）；不新建重复片段。
- `tool_use`：若该 `id` 尚未 `recordToolUseStart`，用完整 `input` 补建 `tool` part 并发 `part`（覆盖未收到流式 `content_block_start` 的降级路径）。
- `thinking`：若该步未通过流式发出 reasoning（`openReasonings` 无记录），一次性 `upsertPart(reasoning{ text:'', status:'streaming' })` + `part_delta` + `closeReasoning('done')`（无 `startedAt` 时以当前时间为起点）。
- `redacted_thinking`：同上但 `redacted:true`、无正文。
- `image`：追加 `image` part 并发 `part`。
- `tool_result`：理论上不出现在 assistant；若出现按 `recordToolResult` 容错处理。

#### 3.2.4 `user` 分支（工具结果，扩展 `orchestrator.ts:1279-1290`）

SDK `UserMessage.message.content: string | ContentBlock[]`：

- 数组：遍历 block：
  - `tool_result` → `recordToolResult(activeTurn, block)`（现有逻辑保留）
  - `image` → 追加 `image` part（`img:${toolUseId}:${n}`）并 `emit part`
  - 其他类型忽略
- 字符串：内部回灌，忽略。

`recordToolResult` 适配（`orchestrator.ts:1625`）：

- `tool_result.content` 支持 `string | ContentBlock[]`：字符串用 `formatToolResultPreview`；数组时拼接文本块作为 `resultPreview`，`is_error` 记入 `toolCall.error`，内含 `image` 块追加图片片段。
- 更新内存 `toolCall` 后 `upsertPart(tool, { emit:true })`（终态：`done`/`rejected`/`aborted`，写 `resultPreview`/`error`/`finishedAt`）。
- 若 `toolCall` 不存在（`tool_result` 先到）则创建占位 `toolCall` 并 `upsertPart`。
- **展示类工具 OpenUI 产出保留**：`if (!is_error && isDisplayTool(toolName))` → `buildOpenUiLangForToolResult(toolName, resultPreview)` 生成 OpenUI Lang 文本，追加 `openui` part（`id:'tool:'+toolUseId`，`status:'done'`）并 `emit part`。

#### 3.2.5 审批流程（事件层面合并进 `part`）

- `requestToolApproval`（原 `orchestrator.ts:1431` 发送 `approval_required`）：把 `toolCall.status = 'awaiting_approval'`、`toolCall.approval = record` 写回 map → `upsertPart(tool, { emit:true })`。
- `settleApprovalEntry`（原 `:1527` 发送 `approval_resolved`）：更新 `toolCall.status`（`approved`/`rejected`/`aborted` 等）与 `approval` → `upsertPart(tool, { emit:true })`。
- 其余代码（`resolveApproval`、`PendingApprovalEntry`、REST `AgentApprovalDecisionResponse`、前端 `submitApprovalDecision` → `resolveApproval`）**语义与结构不变**；仅消息落盘/读取从 `toolCalls` 改为 parts 中的 tool 片段（`collectMessageToolCalls`）。

#### 3.2.6 `system` 分支（`compact_boundary` 之外全部补齐）

| `system.subtype`    | 新处理                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`              | 忽略（debug 记录，不产生 UI）                                                                                                                                                           |
| `compact_boundary`  | 保留现有 `compactPreTokens` 处理                                                                                                                                                        |
| `status`            | `status === 'compacting'` → `upsertPart(notice{ id:'notice:compacting', kind:'compacting', text:'正在压缩上下文…', status:'running' })`；`status === null` → 同 id 更新 `status:'done'` |
| `task_started`      | `upsertPart(task{ id:'task:'+task_id, taskId, title:description, status:'running' })`                                                                                                   |
| `task_progress`     | 同 `taskId` 更新：`detail` 取 `last_tool_name` / `workflow_progress` 摘要，保持 `running`                                                                                               |
| `task_updated`      | 更新 `status`；`patch.status` 非法值统一兜底为 `failed`（避免整帧 zod 校验失败）；`patch` 信息可拼 `detail`；终态只认最后一次命中                                                       |
| `task_notification` | 更新终态（`completed`/`failed`/`stopped`）+ `summary`                                                                                                                                   |
| 未知 subtype        | 忽略 + debug 日志                                                                                                                                                                       |

#### 3.2.7 其他 `Message` 类型

| `Message.type`          | 处理                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_progress`         | 更新 `toolCall.elapsedSeconds` → `upsertPart(tool, { emit:true })`                                                                                         |
| `error`                 | 保留现有 `AGENT_SDK_ERROR` 处理；把未闭合 reasoning 置 `error`、未完成 task 置 `failed`，`emit part`                                                       |
| `result`                | 保留成功/错误分支；成功且无文本时把 `msg.result` 写成 `text` part 兜底（`upsertPart` + `part_delta` 或直接 `part` 终态）；`structured_output` 记录但不渲染 |
| `topic`                 | 忽略（会话标题由控制台会话 API 管理）                                                                                                                      |
| `ai-title`              | P2：可更新会话标题；本版忽略                                                                                                                               |
| `file-history-snapshot` | 忽略（无检查点 UI）；预留未来 `checkpoint` 片段扩展位                                                                                                      |
| 未知 `type`             | default 忽略 + debug 日志                                                                                                                                  |

#### 3.2.8 终态落盘与闭合

- `turn_done`：确保所有 streaming reasoning 已 `done`、running tool 已终态、running task 已终态；将 `parts` 随 `updateMessage` 持久化；`assistantMessage.parts` 返回权威终态；不写 `content`。
- `turn_error` / `turn_aborted`：`turn_error` 未闭合 reasoning → `error`；`turn_aborted` 将本轮**所有** `reasoning`（`streaming` 与已 `done` 均）置为 `aborted`（补/保留 `finishedAt`，按 `startedAt` 计算 `durationMs`，已 `aborted`/`error` 不变），保证停止生成后思考块显示「思考中断」；未完成 openui → `error` / `aborted`；未完成 task → `failed` / `stopped`；未完成 tool → `aborted`；落盘后再发终态事件（携带完整 `assistantMessage`）。
- 终态事件发出后，本轮不再发送 `part`/`part_delta`。

### 3.3 持久化（不兼容历史数据）

#### 3.3.1 表结构重建（`apps/server/src/storage/database.ts`）

`agent_messages` 重建为只存 `parts_json`：

```sql
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  parts_json TEXT NOT NULL DEFAULT '[]',
  cited_cards_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'done'
    CHECK (status IN ('streaming', 'awaiting_approval', 'aborted', 'done')),
  created_at TEXT NOT NULL
);
```

迁移函数（与现有 `ensure*Column` 同模式接入 `database.ts:291-299` 附近）：

```ts
/**
 * 迁移 agent_messages 到 parts_json 单一内容模型。
 * 按需求不兼容历史消息：检测到旧列（content / tool_calls_json）时直接丢弃旧表并重建，
 * 旧会话的消息历史将不可回放（会话元数据表 agent_sessions 不受影响）。
 * 幂等：重复执行安全。
 * @param database SQLite 数据库实例
 */
export function ensureAgentMessagesPartsSchema(database: DatabaseSync): void
// 实现：pragma_table_info('agent_messages') 检查列；存在 content/tool_calls_json 或缺少 parts_json 时
// DROP TABLE agent_messages 后按新 DDL 重建。
```

> 此迁移会清空旧消息数据，符合「不用考虑兼容历史数据」的前提；需在发布说明中明确。

#### 3.3.2 `agent-sessions-store.ts`

- `AgentMessageRow`：`{ id, session_id, role, parts_json, cited_cards_json, status, created_at }`。
- 行映射：`parts: parseJsonArray<AgentMessagePart>(row.parts_json)`。
- 写入：`createMessage` / `updateMessage` 仅处理 `parts` / `status` / `citedCards` 补丁；移除 `content`、`toolCalls` 列读写。
- 恢复扫描（`abortPendingToolCalls` 等）：改为遍历 `collectMessageToolCalls(message)`，对 `running`/`awaiting_approval` 工具置 `aborted` 并写回 `parts_json`（同步更新 `approval` 状态）。
- **体积保护（`persistParts`）**：
  - 单条 `parts` JSON 上限 512KB。
  - 超限时依次处理：先截断 `reasoning.text`（保留首尾/省略标记）；仍超限则**丢弃超大 base64 图片片段**，并把该图片片段替换为 `notice`（`id: 'notice:image-omitted:' + seq`，`kind: 'info'`，`text: '图片过大已省略'`）；仍超限则继续丢弃低优先级 notice。
  - `tool` / `openui` / `task` 等结构化数据优先保留。

### 3.4 路由与契约

- `packages/shared/src/index.ts`：重写 `agentSseEventTypeSchema` 与 `agentSseEventSchema`（6 类事件）；移除 `agentContentBlockSchema` / `agentContentBlockKindSchema` 及旧事件类型；新增 parts 相关类型与 `collectMessageToolCalls` / `collectMessageText`。
- `apps/server/src/routes/agent-sessions.ts`：`writeSseEvent` / `streamPreparedTurnSse` 直接透传新事件；检查是否有硬编码事件分支并同步更新。
- 审批相关 REST 路由与响应契约（`AgentApprovalDecisionResponse` 等）不变。

### 3.5 后端单测

- `orchestrator`（沿用 fake runtime 注入模式）：
  - `thinking_delta` → `part(reasoning streaming)` + `part_delta` + `part(done, durationMs)`；顺序正确。
  - `redacted_thinking` → redacted 且无正文、不落原文。
  - `assistant.thinking` 非流式路径一次性生成 reasoning 片段。
  - `image` 块（base64/url）→ `image` part；超大 base64 被替换为 notice（体积保护）。
  - `tool_result` 为 `ContentBlock[]`（text + image + is_error）正确提取。
  - `input_json_delta` 累积到 `content_block_stop` 再解析；半成品不产生错误事件。
  - `system/status`、`task_*` → `notice` / `task` part；`task_updated.patch.status` 非法值兜底 `failed`；未知 subtype 不抛错。
  - `tool_progress` 更新 `toolCall.elapsedSeconds`；`result` success 无文本兜底生成 text part。
  - 审批：挂起/决策/超时/中断通过 `part` 更新 tool 片段；`AgentApprovalDecisionResponse` 行为不变。
  - 终态：`turn_done`/`turn_error`/`turn_aborted` 均携带完整 `assistantMessage.parts` 且已落盘；终态后不再发 `part`/`part_delta`。
  - 展示类工具结果追加 `openui` 片段、`buildOpenUiLangForToolResult` 输出未变。
- `agent-sessions-store`：新表结构读写；旧库迁移重建（旧列存在 → 重建 + 旧数据丢弃）；恢复扫描基于 `collectMessageToolCalls`；体积保护与图片替换。
- `shared`：6 类事件 schema 校验；parts 联合校验。
- 更新既有 server 测试（旧事件断言全部改写为新事件断言）。

---

## 4. SDK 全类型兼容映射表

> 来源：`@tencent-ai/agent-sdk@0.3.311` 的 `lib/types.d.ts`（`Message` 见 L804-L812，`ContentBlock` 见 L405，`RawMessageStreamEvent` 见 L486）。

### 4.1 `Message` 联合（16 种）

| SDK `type`                                                                 | 关键字段                                    | 新模式处理结果                                                           |
| -------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| `system` (`subtype:'init'`)                                                | tools / model / mcp_servers                 | 忽略（debug）                                                            |
| `system` (`subtype:'compact_boundary'`)                                    | `compact_metadata.pre_tokens`               | 现有 `compactPreTokens` 处理；不产 part                                  |
| `system` (`subtype:'status'`)                                              | `status:'compacting' \| null`               | `part`：`notice`（`notice:compacting`）                                  |
| `system` (`subtype:'task_started'`)                                        | task_id / description / task_type           | `part`：`task`（running）                                                |
| `system` (`subtype:'task_progress'`)                                       | usage / last_tool_name / workflow_progress  | `part`：更新 `task.detail`                                               |
| `system` (`subtype:'task_updated'`)                                        | patch / status                              | `part`：更新 `task.status`（非法值兜底 `failed`）                        |
| `system` (`subtype:'task_notification'`)                                   | status / summary                            | `part`：更新 `task` 终态                                                 |
| `user`                                                                     | `message.content: string \| ContentBlock[]` | 提取 `tool_result`（含内嵌 image）→ 更新 `tool` part + 可选 `image` part |
| `assistant`                                                                | `message.content: ContentBlock[]`           | text / tool_use / thinking / redacted_thinking / image 全量兜底          |
| `stream_event`                                                             | `event: RawMessageStreamEvent`              | 完整流式处理（见 4.3）                                                   |
| `result` (success)                                                         | result / usage / structured_output          | 文本兜底生成 text part + usage；终态                                     |
| `result` (error_during_execution / error_max_turns / error_max_budget_usd) | errors                                      | 现有错误码 + `turn_error`                                                |
| `tool_progress`                                                            | tool_use_id / elapsed_time_seconds          | `part`：更新 `toolCall.elapsedSeconds`                                   |
| `error`                                                                    | error                                       | `AGENT_SDK_ERROR` + 闭合未完成片段                                       |
| `topic`                                                                    | topic                                       | 忽略（标题归会话 API）                                                   |
| `ai-title`                                                                 | aiTitle                                     | 忽略（P2 可接会话标题）                                                  |
| `file-history-snapshot`                                                    | snapshot.trackedFileBackups                 | 忽略（预留 checkpoint 扩展位）                                           |
| 未知 `type`                                                                | —                                           | 安全忽略 + debug 日志                                                    |

### 4.2 `ContentBlock`（6 种）

| SDK `block.type`    | 字段                                 | 映射片段 / 事件                                                               |
| ------------------- | ------------------------------------ | ----------------------------------------------------------------------------- |
| `text`              | `text`                               | `text` part + `part_delta`                                                    |
| `thinking`          | `thinking`, `signature`              | `reasoning` part（`part_delta`）；`signature` 忽略不落盘                      |
| `redacted_thinking` | `data`（加密）                       | `reasoning` part（`redacted:true`，正文空，不落 `data`）                      |
| `tool_use`          | `id`, `name`, `input`                | `tool` part（内嵌 `toolCall`，含风险分类/审批）                               |
| `tool_result`       | `tool_use_id`, `content`, `is_error` | 更新 `tool` part；`content` 支持 `string \| ContentBlock[]`，提取文本 + image |
| `image`             | `source`（base64/url）, `media_type` | `image` part                                                                  |

### 4.3 `RawMessageStreamEvent`（6 种 + 4 种 delta）

| SDK 事件              | 子类型              | 新协议输出                               |
| --------------------- | ------------------- | ---------------------------------------- |
| `message_start`       | —                   | 记录 step message id（无事件）           |
| `content_block_start` | `text`              | 记 buffer（首个 delta 时发 text `part`） |
|                       | `thinking`          | `part`：reasoning（streaming）           |
|                       | `redacted_thinking` | `part`：reasoning（streaming，redacted） |
|                       | `tool_use`          | `part`：tool（running）                  |
| `content_block_delta` | `text_delta`        | `part_delta`（partId=T）                 |
|                       | `thinking_delta`    | `part_delta`（partId=R）                 |
|                       | `signature_delta`   | 忽略                                     |
|                       | `input_json_delta`  | 累积，`content_block_stop` 时解析        |
| `content_block_stop`  | —                   | `part`：reasoning done；tool input 补全  |
| `message_delta`       | —                   | usageTracker 消费（无独立事件）          |
| `message_stop`        | —                   | 收尾清理（无事件）                       |

### 4.4 兜底原则

- 所有 switch 都有 default 分支 + 可选 debug 日志，**不因未知类型抛错**。
- 所有帧发出前可按 `agentSseEventSchema` 校验（dev 或测试断言）。
- **文本去重**：流式 `text_delta` 与 `assistant` 完整文本共用同一 `partId`，只做差量追加。
- **工具输入**：优先 `content_block_start.input`；为空则由 `input_json_delta` 在 stop 时解析补齐；失败回退 `{}` 不阻断。

---

## 5. 前端设计

### 5.1 模块划分与文件清单

| 文件                                                  | 类型 | 职责                                                                                                                                          |
| ----------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/utils/agent-tool-icon.ts`               | 新增 | 工具名 → icon 键 → lucide 组件；独立于 ACP                                                                                                    |
| `apps/web/src/utils/agent-parts.ts`                   | 新增 | `upsertPart` / `appendPartDelta` / `toolCallsOf` / `partitionToolCalls` / `buildRenderItems` / `finalizeLocallyAbortedTurn`（纯函数，可单测） |
| `apps/web/src/utils/format-time.ts`                   | 扩展 | 新增 `formatDuration(ms)`（JSDoc + 单测）                                                                                                     |
| `apps/web/src/components/chat/ReasoningBlock.vue`     | 新增 | 深度思考块：流式展开、完成折叠、耗时、redacted/error/aborted 态                                                                               |
| `apps/web/src/components/chat/ThoughtChain.vue`       | 增强 | 工具节点增加可选 icon / 耗时 / 新「运行轨迹」视觉；**保留既有 DOM 与类名**                                                                    |
| `apps/web/src/components/agent/AgentMessageParts.vue` | 新增 | 按渲染项顺序渲染非审批片段；仅 emit `openui-action`                                                                                           |
| `apps/web/src/components/agent/AgentImagePart.vue`    | 新增 | 图片片段缩略图 + 点击放大；`onerror` 占位、`loading="lazy"`                                                                                   |
| `apps/web/src/components/agent/AgentTaskPart.vue`     | 新增 | 任务片段（状态/标题/可展开 detail）                                                                                                           |
| `apps/web/src/components/agent/AgentNoticeRow.vue`    | 新增 | 提示片段（compacting 等）                                                                                                                     |
| `apps/web/src/components/agent/AgentThoughtChain.vue` | 改造 | 适配层透传 icon / duration / 节点字段                                                                                                         |
| `apps/web/src/components/agent/AgentResultBlock.vue`  | 微调 | 仅渲染 Markdown 文本                                                                                                                          |
| `apps/web/src/components/agent/AgentOpenUiBlock.vue`  | 保持 | OpenUI Lang Renderer（`is-streaming` 由片段状态传入）                                                                                         |
| `apps/web/src/components/agent/AgentApprovalCard.vue` | 保持 | 审批 / AskUserQuestion（仍由 `AgentView` 渲染）                                                                                               |
| `apps/web/src/views/AgentView.vue`                    | 改造 | 消息体改为 `AgentMessageParts`；审批卡仍在此渲染；迁移对照表见 5.4.5                                                                          |
| `apps/web/src/composables/useBearAgent.ts`            | 改造 | `applySseEvent` 接入 6 类新事件 + 状态同步；删除本地合成 `turn_aborted`；删除旧审批事件分支                                                   |
| `apps/web/src/utils/chat-view-model.ts`               | 扩展 | `ThoughtItem` 增加可选 `icon?: string`、`durationMs?: number`                                                                                 |
| `apps/web/src/utils/agent-elx.ts`                     | 改造 | 适配 `AgentMessage.parts`（不再读 `content`/`toolCalls`/`contentBlocks`）；`AgentThoughtChainItem` 增 optional `icon` / `durationMs`          |

删除 / 停用：

- `AgentMessage.content` / `contentBlocks` / `toolCalls` 相关读取逻辑。
- `agent-elx.ts` 的 `mapMessagesToBubbleItems` 对 `content` / `toolCalls` 的直接依赖。
- `AgentView.vue` 的 `resultBlocksOf` / `isFallbackContentOpenUi` 主路径与旧 loading 占位（`loadingThinkingSummary`）。
- `useBearAgent.ts` 的旧事件分支（`text_delta` / `content_block` / `tool_start` / `tool_result` / `approval_required` / `approval_resolved`）与本地合成 `turn_aborted`。

> 模板规范提醒：组件中分支超过 2 个时收敛为 computed 或子组件（项目编码规范第 7 条）。

### 5.2 图标体系（参考 ACP，不复用）

参考 `SessionThoughtChain.vue` 的「语义键 → lucide 图标」思路与 `acp-events.ts` 的 `AcpThoughtIconKey` 分组，但在 agent 域**新建独立文件**，不 import `SessionThoughtChain.vue` / `acp-events.ts`。

`apps/web/src/utils/agent-tool-icon.ts`：

```ts
import {
  Brain,
  FileText,
  Globe,
  Move,
  Search,
  Send,
  SquarePen,
  Terminal,
  Trash2,
  Wrench,
  type LucideIcon,
} from '@lucide/vue'

/** 工具语义图标键（与实例页 ACP 的思考链图标分组同构，但独立实现） */
export type AgentToolIconKey =
  'read' | 'edit' | 'search' | 'fetch' | 'execute' | 'send' | 'delete' | 'move' | 'think' | 'other'

/** 图标键 → lucide 组件映射 */
export const AGENT_TOOL_ICON_MAP: Record<AgentToolIconKey, LucideIcon> = {
  read: FileText,
  edit: SquarePen,
  search: Search,
  fetch: Globe,
  execute: Terminal,
  send: Send,
  delete: Trash2,
  move: Move,
  think: Brain,
  other: Wrench,
}

/** 未知 / 非法图标键兜底（渲染侧永远有图标） */
export function resolveToolIconComponent(key: unknown): LucideIcon {
  return AGENT_TOOL_ICON_MAP[key as AgentToolIconKey] ?? AGENT_TOOL_ICON_MAP.other
}

/**
 * 按 SDK / 展示工具名推导图标键（大小写不敏感，支持 MCP 前缀）。
 * 先精确匹配常见原生工具，再按关键词归类，最后兜底 other。
 * 工具名规范化复用 tool display 的统一短名（去 mcp 前缀），避免与 resolveToolDisplayName 规则分叉。
 * @param toolName SDK 报告的工具名（如 `Read`、`mcp__devtask__get_story`）
 * @returns 图标语义键
 */
export function resolveAgentToolIconKey(toolName: string): AgentToolIconKey
```

**归类规则（前端单点维护）**

| 工具名特征（去 `mcp__*__` 前缀后）                                    | 图标键    | 图标        |
| --------------------------------------------------------------------- | --------- | ----------- |
| `Read` / `ReadFile` / `get_file` / `get_*` 等读取类                   | `read`    | `FileText`  |
| `Edit` / `Write` / `MultiEdit` / `replace` / `update_*` / `create_*`  | `edit`    | `SquarePen` |
| `Grep` / `Glob` / `Search` / `search_*` / `list_*`                    | `search`  | `Search`    |
| `WebFetch` / `WebSearch` / `fetch`                                    | `fetch`   | `Globe`     |
| `Bash` / `PowerShell` / `Execute` / `run_*` / `trigger_*` / `build_*` | `execute` | `Terminal`  |
| `SendMessage` / `message` / `notify`                                  | `send`    | `Send`      |
| `Delete` / `Remove` / `delete_*`                                      | `delete`  | `Trash2`    |
| `Move` / `Rename` / `move_*` / `sync_*`                               | `move`    | `Move`      |
| `AskUserQuestion` / `Think` / `Skill` / `Agent`（子代理）             | `think`   | `Brain`     |
| 其余（含未知 MCP 工具）                                               | `other`   | `Wrench`    |

> 与 `agent-catalog.ts` 的 `resolveToolDisplayName`/前缀剥离逻辑对齐：优先复用其短名归一化；若后端 `AgentToolCatalogItem`（`index.ts:2196`）未来带 `kind` 字段，优先使用后端字段。

### 5.3 `agent-parts.ts`（前端片段归并、渲染项与本地闭合）

纯函数、可单测；`useBearAgent` 只负责调用。

```ts
/** 渲染项：AgentMessageParts 的 v-for 数据源（审批类工具不进入渲染项，由 AgentView 单独渲染） */
export type AgentRenderItem =
  | { kind: 'reasoning'; key: string; part: AgentReasoningPart }
  | { kind: 'text'; key: string; part: AgentTextPart; fallbackOpenUi: boolean }
  | { kind: 'openui'; key: string; part: AgentOpenUiPart }
  | { kind: 'image'; key: string; part: AgentImagePart }
  | { kind: 'task'; key: string; part: AgentTaskPart }
  | { kind: 'notice'; key: string; part: AgentNoticePart }
  | { kind: 'tools'; key: string; toolCalls: AgentToolCall[] }

/**
 * 全量 upsert：按 part.id 命中则原位替换（忽略传入 index），否则按 index 插入排序。
 * 可流式片段（text/reasoning/openui）命中时：若 incoming.text 比现有短（迟到快照），保留更长文本。
 */
export function upsertPart(
  parts: AgentMessagePart[],
  index: number,
  part: AgentMessagePart,
): AgentMessagePart[]

/**
 * 文本增量：向指定 part 的 text 追加 delta。
 * 找不到 part 时按 partId 前缀创建占位片段（兜底，服务端保证 part 先到）：
 *   `t:` → text；`r:` → reasoning（startedAt=nowIso, status='streaming'）；`tool:` → openui（status='streaming'）；
 * 其它前缀忽略并原样返回。
 */
export function appendPartDelta(
  parts: AgentMessagePart[],
  partId: string,
  delta: string,
  nowIso: string,
): AgentMessagePart[]

/** 提取 part 中全部工具调用（按出现顺序） */
export function toolCallsOf(parts: readonly AgentMessagePart[]): AgentToolCall[]

/** 审批 / 问答类工具判定（沿用并补齐现 partitionMessageToolCalls 语义） */
export function isInteractiveToolCall(tc: AgentToolCall): boolean
// = tc.status === 'awaiting_approval' || tc.toolName === 'AskUserQuestion' || tc.approval?.status === 'timed_out'

/** 工具调用分区：时间线工具 vs 交互（审批卡）工具 */
export function partitionToolCalls(toolCalls: readonly AgentToolCall[]): {
  timelineTools: AgentToolCall[]
  interactiveTools: AgentToolCall[]
}

/** 将 parts 归并为渲染项：相邻非交互 tool 合并为 tools 组；交互工具仅作为分组分隔符（不进入渲染项） */
export function buildRenderItems(parts: readonly AgentMessagePart[]): AgentRenderItem[]

/** 本地闭合（无终态事件时）：把 streaming 片段与运行中工具置为 aborted/stopped */
export function finalizeLocallyAbortedTurn(
  parts: readonly AgentMessagePart[],
  nowIso: string,
): AgentMessagePart[]
```

**归并规则（不可变更新）**

| SSE 事件       | `parts` 操作                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `part`         | `upsertPart(parts, event.index, event.part)`；若本轮已处理终态则忽略                                                                                                        |
| `part_delta`   | `appendPartDelta(parts, event.partId, event.delta, nowIso)`（含占位兜底）；终态后忽略                                                                                       |
| `usage_update` | 不写 parts；`patchLocalSession({ usage })`                                                                                                                                  |
| `turn_done`    | 直接以 `event.assistantMessage`（含完整 `parts`）覆盖本地消息；`userMessage` 替换用户消息；`upsertSession(event.session)`；`flushPendingModel`；置 `terminalProcessed=true` |
| `turn_error`   | 用 `event.assistantMessage` 覆盖助手消息；`error = event.message`；`session ? upsertSession : patchLocalSession({ status: 'idle' })`；置终态标记                            |
| `turn_aborted` | 用 `event.assistantMessage` 覆盖助手消息；`session ? upsertSession : patchLocalSession({ status: 'aborted' })`；置终态标记                                                  |

- `upsertPart` 规则：命中 → 原位替换并保留原 index；可流式片段 `text = incoming.text.length >= existing.text.length ? incoming.text : existing.text`（防止迟到空快照覆盖已收增量）；未命中 → 按 `index` 插入（同 index 冲突保持到达顺序，插在其后）。
- **key 规则**：单片段 `key = ${part.type}:${part.id}`；`tools` 组 `key = 'tools:' + toolCalls[0].id`。
- **交互工具边界示例**：`[tool1, approvalTool, tool2]` → `buildRenderItems` 输出 `[tools(tool1), tools(tool2)]`（交互工具作为分组分隔符，不跨边界合并）；审批卡由 `AgentView` 在消息底部按 `interactiveTools` 渲染（与现有布局一致）。
- 不再需要 `normalizeMessageParts`（不兼容历史数据）；不再需要「`turn_done` 保留本地 contentBlocks」。

### 5.4 组件设计

#### 5.4.1 `chat/ReasoningBlock.vue`（新增，通用）

```ts
const props = withDefaults(
  defineProps<{
    /** 思考状态 */
    status: 'streaming' | 'done' | 'error' | 'aborted'
    /** 思考正文（redacted 时为空） */
    content: string
    /** 是否加密不可展示 */
    redacted?: boolean
    /** 完成耗时（毫秒） */
    durationMs?: number
    /** 是否默认展开（缺省：streaming 展开、其余折叠） */
    defaultExpanded?: boolean
    /** 完成时是否自动折叠 */
    autoCollapse?: boolean
  }>(),
  { content: '', redacted: false, autoCollapse: true },
)
```

- 通用组件直接消费 `AgentReasoningPart` 的字段（`status` / `content=text` / `redacted` / `durationMs`），**不建 `AgentReasoningBlock` 适配层**。
- **状态初始化与折叠规则（防竞态）**：
  - `isExpanded = ref(props.defaultExpanded ?? (props.status === 'streaming'))`，仅初始化一次。
  - 父级 `AgentMessageParts` 的 `v-for` 必须使用稳定 `key`（`${part.type}:${part.id}`），避免增量更新导致组件重建、展开态丢失。
  - `watch(() => props.status, (next, prev) => { if (prev === 'streaming' && next !== 'streaming' && props.autoCollapse && !userToggled.value) isExpanded.value = false })`：只在 `streaming → 非流式` 这一条边沿触发折叠；`done` / `error` / `aborted` 均适用。
  - 用户点击触发器置 `userToggled = true` 并切换；用户手动展开后，后续自动折叠不再生效（服务端终态消息覆盖时 `key` 不变，组件实例保留）。
- **「status × redacted」展示规则**：

| status      | redacted | 状态图标            | 文案                                       | 可展开（默认） | 耗时                           |
| ----------- | -------- | ------------------- | ------------------------------------------ | -------------- | ------------------------------ |
| `streaming` | 否       | `LoaderCircle` 旋转 | `深度思考中…`                              | 是（默认展开） | 不显示                         |
| `streaming` | 是       | `LoaderCircle` 旋转 | `深度思考中…`                              | 否             | 不显示                         |
| `done`      | 否       | `Check`             | `已深度思考 ${formatDuration(durationMs)}` | 是（默认折叠） | 显示在文案                     |
| `done`      | 是       | `Check`             | `深度思考（内容已加密，不可查看）`         | 否（无箭头）   | 有 `durationMs` 时右侧显示耗时 |
| `error`     | 任意     | `CircleX`           | `思考中断`                                 | 是（默认折叠） | 可选                           |
| `aborted`   | 任意     | `CircleX`           | `思考中断`                                 | 是（默认折叠） | 可选                           |

- 内容区：`white-space: pre-wrap` 纯文本插值（**不用 `v-html`**），左侧细竖轨（`var(--line-subtle)`），`max-height: 240px; overflow:auto`，字体 `var(--font-sans)`、字号 `var(--text-sm)`、颜色 `var(--text-muted)`。
- 内容区滚动锚定：`ReasoningBlock` 自己维护内部滚动容器，用户未上翻时流式跟随到底（与 `AgentView` 外层会话滚动锚定相互独立）。
- 无障碍：触发器 `aria-expanded`、`aria-controls="reasoning-${part.id}"`（id 用 `part.id` 保证同消息多片段唯一，或 Vue 3.5 `useId()`）；内容区 `role="region"`；组件 scoped style 内单独写 `@media (prefers-reduced-motion: reduce)` 关闭旋转（scoped 不继承全局样式）。
- `formatDuration(ms)` 放在 `apps/web/src/utils/format-time.ts`：`< 1s` 不显示或 `不足 1 秒`；`< 60s` 显示 `N 秒`；`≥ 60s` 显示 `M 分 N 秒`。

#### 5.4.2 `chat/ThoughtChain.vue` 增强（工具轨迹带 icon）

- **DOM / 类名兼容（评审 P1-3）**：保留现有 `el-timeline` / `el-collapse` 结构与 `.elx-thinking*` / `.elx-thought-chain*` 类名（`ThoughtChain.test.ts:57-67`、`AgentThoughtChain.test.ts`、`AgentView.vue:3925-3959` 的 `:deep` 样式依赖这些选择器）。icon 与耗时是**新增子元素**，不替换/删除既有节点。
- `ThoughtItem`（`chat-view-model.ts:51`）新增可选字段：`icon?: string`（图标键）、`durationMs?: number`。
- 每个工具节点：
  - 左侧沿用现有圆点/时间线结构；状态视觉：loading 旋转、success `Check`、error `CircleX`，颜色取 `dotColors`（沿用 `resolveThoughtStatusVisual`）。
  - 正文行在标题前新增 `kind-icon`（13px，`resolveToolIconComponent(item.icon)`，`color: var(--text-muted)`）；标题后新增动作摘要（mono、`--text-2xs`、`--text-faint`，单行省略）；右侧新增耗时（`formatDuration(item.durationMs)`，运行中不显示）。
  - 展开详情保持现有 `thinkContent` 分节与 `max-height: 220px` 滚动。
- 未知/非法 `icon` 键经 `resolveToolIconComponent` 兜底为 `Wrench`，不渲染空图标。
- 兼容：新增字段全部可选；`SessionThoughtChain.vue` 不引用 `ThoughtChain.vue`，不受影响。

#### 5.4.3 `agent/AgentThoughtChain.vue`（适配层）

- `AgentThoughtChainItem`（`agent-elx.ts:32`）新增可选 `icon?: AgentToolIconKey`、`durationMs?: number`。
- `mapToolCallsToThoughtItems` 调用 `resolveAgentToolIconKey(tc.toolName)` 写入 `icon`；`durationMs` 由 `startedAt`/`finishedAt` 计算（运行中不传）。
- 适配层透传 `icon`、`durationMs` 给通用 `ThoughtChain`。

#### 5.4.4 `agent/AgentMessageParts.vue`（新增，渲染核心）

- Props：`message: AgentMessage`、`isStreaming: boolean`（由 `AgentView` 传入）。
- Emits：仅 `(e: 'openui-action', event: ActionEvent)`；**不处理审批事件**（审批卡留在 `AgentView`）。
- 内部 `computed`：`renderItems = buildRenderItems(message.parts)`；对 `text` 片段的 OpenUI 兜底判定在 computed 内一次性完成（不在模板调用函数）：
  - 使用模块级有界 memo（`Map<string, boolean>`，key = `${part.id}:${part.text.length}`，上限 128 条，FIFO 淘汰），底层调用 `looksLikeOpenUiLangProgram`（已有 `^root\s*=` 正则短路）。
  - 判定为 true 时渲染项 `fallbackOpenUi: true`，模板渲染 `AgentOpenUiBlock`（`:is-streaming="false"`）；否则 `AgentResultBlock`。
- 模板按 `renderItems` 顺序渲染：
  - `reasoning` → `<ReasoningBlock :status="item.part.status" :content="item.part.text" :redacted="item.part.redacted" :duration-ms="item.part.durationMs" />`
  - `text` → `fallbackOpenUi ? AgentOpenUiBlock : AgentResultBlock`
  - `openui` → `<AgentOpenUiBlock :text="item.part.text" :is-streaming="item.part.status === 'streaming'" @action="emit('openui-action', $event)" />`
  - `tools` → `<AgentThoughtChain :items="…" />`（toolCalls → thought items）
  - `image` → `<AgentImagePart :part="item.part" />`（内部 `onerror` 占位、`loading="lazy"`、点击放大）
  - `task` → `<AgentTaskPart :part="item.part" />`
  - `notice` → `<AgentNoticeRow :part="item.part" />`
- 模板分支（`v-if`/`v-else-if`）通过 `item.kind` 判别，枚举固定 ≤ 7 个分支时按子组件分发；若某分支仍有 >2 条件，抽成子组件/计算属性（规范第 7 条），建议用一个小的 `AgentPartRenderer` 映射或 `v-if` 链（每个分支 1 个条件）。

#### 5.4.5 `AgentView.vue` 集成与迁移对照表

- 助手消息正文改为 `<AgentMessageParts :message="entry.message" :is-streaming="isEntryStreaming(entry.message)" @openui-action="handleOpenUiAction($event, entry.message)" />`。
- 审批卡保持在 `AgentView` 原有底部区域：`partitionToolCalls(toolCallsOf(entry.message.parts)).interactiveTools` → `<AgentApprovalCard v-for="tc in …" … />`，事件绑定不变（`@toggle` / `@copy` / `@submit-decision` / `@update:reject-reason`）。
- 时间线工具由 `AgentMessageParts` 的 `tools` 组渲染（等价于原 `timelineTools`）。
- loading 占位：当 `entry.message.parts.length === 0 && entry.message.status === 'streaming'` 时渲染 `<ReasoningBlock status="streaming" content="" :auto-collapse="false" :default-expanded="false" />`（展示「深度思考中…」占位）；删除 `loadingThinkingSummary`（`AgentView.vue:778-784`）与旧硬编码文案（`:1982-1990`）。
- `handleOpenUiAction(event, message)`：把 `message.toolCalls.find` 改为 `toolCallsOf(message.parts).find`；`resolveOpenUiApprovalDecision` / `submitApprovalDecision` 逻辑不变。
- 滚动锚定：外层 watch 改为依赖 `parts` 文本长度（`collectMessageText(message).length` 或 `AgentMessageParts` 的更新信号），逻辑与现 `AgentView.vue:1372` 等价。

**字段删除迁移对照表（评审 P0-3）**

| 原代码位置                        | 原依赖                                                                      | 新实现                                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `AgentView.vue:2044-2046`         | 用户消息 `entry.message.content`                                            | `collectMessageText(entry.message)`（用户消息 parts 的单 text 片段）                                         |
| `AgentView.vue:1916/1924`         | 复制按钮 `v-if="entry.message.content"` / `copyText(entry.message.content)` | `collectMessageText(entry.message)`                                                                          |
| `AgentView.vue:1372`              | 自动滚动 watch `entry.message.content.length`                               | 依赖 parts 总文本长度 / 片段变更                                                                             |
| `AgentView.vue:1999`              | `has-tools: entry.message.toolCalls.length > 0`                             | `toolCallsOf(entry.message.parts).length > 0`（或由 `AgentMessageParts` 内部处理）                           |
| `AgentView.vue:2073-2100`         | 工具区渲染 `getMessageToolView(...)`（`toolCalls` 驱动）                    | `AgentMessageParts` 渲染时间线；`AgentView` 仅渲染 `interactiveTools` 审批卡                                 |
| `AgentView.vue:709-717`           | `resultBlocksOf` / `resultBlocksOf`                                         | 删除；由 `AgentMessageParts` 渲染项驱动                                                                      |
| `AgentView.vue:726-728`           | `isFallbackContentOpenUi`                                                   | 删除；OpenUI 兜底收敛到 `AgentMessageParts` 的 text 片段判定                                                 |
| `AgentView.vue:739-751`           | `handleOpenUiAction` 中 `message.toolCalls.find`                            | `toolCallsOf(message.parts).find`                                                                            |
| `AgentView.vue:764-789`           | `getMessageToolView` 基于 `msg.toolCalls` / `msg.status`                    | `AgentMessageParts`/`AgentThoughtChain` 改从 parts 取；或 `AgentView` 仅保留 `interactiveTools` 计算         |
| `agent-elx.ts:74-91`              | `mapMessagesToBubbleItems` 用 `msg.content` / `msg.toolCalls.length`        | `content = collectMessageText(msg)`；loading 判定 = `parts.length === 0 && status === 'streaming'`           |
| `agent-elx.ts:98-111`             | `partitionMessageToolCalls(toolCalls)`                                      | 改为 `partitionToolCalls`（同上语义，含 timed_out）；`mapToolCallsToThoughtItems` 从 `toolCallsOf(parts)` 取 |
| `useBearAgent.ts:269` 附近        | `pendingApprovals` 遍历 `msg.toolCalls`                                     | 遍历 `toolCallsOf(msg.parts)`                                                                                |
| `useBearAgent.ts:866-886`         | 乐观占位消息构造（`content` / `toolCalls` / `contentBlocks`）               | 用户消息 parts = 单 text 片段；助手占位 `parts: []`                                                          |
| `useBearAgent.ts:1173-1201`       | `resolveApproval` 本地回写 `toolCalls`                                      | 遍历 parts 更新匹配 `tool` 片段的 `toolCall`（辅助函数），再走 `recomputeMessageTurnStatus`                  |
| `useBearAgent.ts:418-462`         | 旧审批事件分支                                                              | 由 `part` 事件的 tool 状态同步替代（见 5.5）                                                                 |
| `useBearAgent.ts:475-479`         | `turn_done` 保留本地 `contentBlocks`                                        | 删除；直接采用服务端 `assistantMessage`                                                                      |
| `AgentView.vue:778-784,1982-1990` | `loadingThinkingSummary` 与静态占位文案                                     | 复用 `ReasoningBlock` 占位（见上）                                                                           |

#### 5.4.6 Open UI 兼容矩阵（必须保持）

| Open UI 能力                                                                   | 现有实现位置                                                                                            | 本方案处理                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 白名单组件库 `openuiLibrary`（Stack/StoryCard/ApprovalCard/Metric/Table/Text） | `apps/web/src/lib/openui/library.ts`                                                                    | **保持不动**                                                                                                                                                                                                         |
| `openui.spec.json` 契约与构建期 CLI 生成                                       | `apps/web/src/lib/openui.spec.json`                                                                     | **保持不动**                                                                                                                                                                                                         |
| 后端白名单 system prompt 注入                                                  | `apps/server/src/agent/openui-spec.ts`、`BEAR_AGENT_SYSTEM_PROMPT_WITH_OPENUI`                          | **保持不动**                                                                                                                                                                                                         |
| 展示类工具判定 + OpenUI Lang 生成                                              | `tool-policy.ts` 的 `isDisplayTool` / `buildOpenUiLangForToolResult`                                    | 保持不变；产出改为追加 `openui` part（替代 `content_block`）                                                                                                                                                         |
| 前端 OpenUI Renderer                                                           | `AgentOpenUiBlock.vue`                                                                                  | 保持；`is-streaming` 改由 `part.status === 'streaming'` 驱动                                                                                                                                                         |
| 模型自行输出的 OpenUI Lang 防泄漏（BUG-01/02）                                 | `openui-result.ts` 的 `looksLikeOpenUiLangProgram`、`AgentView` 的 `resultBlocksOf`                     | 保留 `looksLikeOpenUiLangProgram`（判定口径与已修复版一致：以 `root =` 开头、`result.root !== null && !incomplete`、容忍 props 校验错误）；判定收敛到 `AgentMessageParts` 的 text 片段渲染单点，computed + 有界 memo |
| OpenUI action → 审批决策                                                       | `openui-actions.ts`、`AgentView.handleOpenUiAction` → `submitApprovalDecision` → 后端 `resolveApproval` | **保持不动**；approval 查找改从 tool 片段读取                                                                                                                                                                        |
| 组件白名单 `ApprovalCard` 动作                                                 | `library.ts`                                                                                            | **保持不动**                                                                                                                                                                                                         |

### 5.5 审批 / 中断 / 状态同步规则

#### 5.5.1 `part`（tool）到达后的消息/会话状态推导（评审 P0-4）

抽公共 pure helper `recomputeMessageTurnStatus(message, session)` 或 composable 内的统一函数，在以下时机调用：

1. `part` 事件更新了 `tool` 片段之后；
2. `resolveApproval` 本地乐观回写之后；
3. `finalizeLocallyAbortedTurn` 之后（终态直接 fixed）。

规则（与现有 `useBearAgent.ts:418-462` 等价）：

- 遍历 `toolCallsOf(message.parts)`：
  - 若存在 `status === 'awaiting_approval'` → `message.status = 'awaiting_approval'`，`patchLocalSession(sessionId, { status: 'awaiting_approval' })`；
  - 否则若 `message.status === 'awaiting_approval'` → 回落为 `'streaming'`（非终态），`patchLocalSession({ status: 'streaming' })`；
  - 否则保持当前状态。
- 终态（`turn_done` / `turn_error` / `turn_aborted`）由事件直接设置消息/session 状态，不再走该推导。

审批卡仍由 `AgentView` 渲染，`isAwaitingApproval` 沿用现有判定（`toolCall.status === 'awaiting_approval'`）。

#### 5.5.2 `resolveApproval` 本地乐观回写（保留）

- REST `POST /approvals/:id` 成功后，立即在本地 `parts` 中定位匹配的 `tool` 片段（按 `approvalId` / `toolCall.id` / `toolCall.approval.approvalId`），用现有 `mapApprovalStatusToToolStatus(event.approval.status)` 更新 `toolCall.status` 与 `toolCall.approval`；
- 随后调用 `recomputeMessageTurnStatus` 同步消息/session 状态；
- 后续服务端 `part` 快照到达时，`upsertPart` 以服务端 `part` 为准覆盖（含 `approval` 终态）。

#### 5.5.3 本地中断闭合（替代本地合成 `turn_aborted`）

- `runSseTurn` 的 `catch` 分支在 `controller.signal.aborted && !receivedTerminalEvent` 时（原 `useBearAgent.ts:1004-1010` 合成事件处），改为调用 `finalizeLocallyAbortedTurn(assistantMessage.parts, nowIso)` 写回助手消息并设置 `message.status = 'aborted'`、`patchLocalSession({ status: 'aborted' })`；**不再构造 `AgentSseEvent`**。
- `finalizeLocallyAbortedTurn` 纯函数规则：`reasoning` 的 `status === 'streaming' || status === 'done'` → `'aborted'`（写 `finishedAt`，有 `startedAt` 则算 `durationMs`；已 `aborted`/`error` 保持）；`tool` 的 `toolCall.status` 为 `running`/`awaiting_approval` → `'aborted'`，`toolCall.approval?.status === 'pending'` → `'aborted'`；`task` 的 `running`/`pending` → `'stopped'`；`openui` 的 `streaming` → `'aborted'`。
- 流正常结束但未收到终态事件时（`useBearAgent.ts:996-1001`）：保留现有 `patchLocalSession({ status: 'idle' })` + 轮询兜底；若仍存在 `streaming` 片段，同样用 `finalizeLocallyAbortedTurn` 闭合后再进入轮询。

### 5.6 状态与无障碍

- 所有折叠触发器统一 `button` + `type="button"` + `aria-expanded`；图标 `aria-hidden`。
- `prefers-reduced-motion: reduce` 时关闭旋转与过渡动画（组件 scoped style 内单独声明）。
- 流式期间展开的思考内容自动滚到底部（仅当用户未上翻，`ReasoningBlock` 内部维护；外层会话滚动锚定独立）。
- 颜色沿用既有 token（`--text-muted` / `--text-strong` / `--brand` / `--success` / `--danger` / `--warning`），不新增硬编码色值。

---

## 6. UI 交互规范

### 6.1 深度思考块（核心）

**状态机**

```
streaming ──(part: reasoning status=done)──▶ done（自动折叠为一行，可展开）
    │
    ├──(reasoning status=error / turn_error)──▶ error（折叠，可展开看已到达文本）
    └──(reasoning status=aborted / turn_aborted)──▶ aborted（折叠，可展开）
```

**线框**

```
流式中（默认展开）：
┌────────────────────────────────────────────────────────┐
│ ⏳ 深度思考中…                                    [ ^ ] │
│ ┌────────────────────────────────────────────────────┐ │
│ │ 先确认需求卡里的验收标准，再查看相关代码……       │ │
│ │ （流式追加，左侧细竖轨，最大高 240px 内部滚动）  │ │
│ └────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────┘

完成后（自动折叠）：
[ ✓ 已深度思考 12 秒                                        ⌄ ]

点击展开后：
[ ✓ 已深度思考 12 秒                                        ^ ]
│ 先确认需求卡里的验收标准，再查看相关代码……
│ （内部滚动）

加密思考（无展开箭头）：
[ ✓ 深度思考（内容已加密，不可查看）              12 秒 ]
```

**细节规则**

- 时长展示：`formatDuration` 统一处理（`< 1s` 不显示或 `不足 1 秒`；`< 60s` 显示 `N 秒`；`≥ 60s` 显示 `M 分 N 秒`）。
- 同一消息有多个 reasoning 片段（多步）时，按 `parts` 顺序各自折叠为一行。
- 历史消息回看：已完成思考默认折叠，点击可展开。
- 无 reasoning 片段：不渲染，不占位。

### 6.2 工具执行轨迹

```
运行中：
┌──────────────────────────────────────────────────────────┐
│ ◐ 正在执行 2 项工具调用…                              ^  │
│ ┌──────────────────────────────────────────────────────┐ │
│ │ ● │ 📄 读取文件 (Read) · 控制台 MCP · 执行中   src/a.ts ⌄ │
│ │ ● │ 🔍 搜索代码 (Grep) · 控制台 MCP · 执行中   foo      ⌄ │
│ └──────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────┘

完成后（总览自动收起；单步可点开）：
[ ✓ 已执行 3 项工具 · 8.4 秒                              ⌄ ]
  ● 📄 读取文件 (Read)   src/a.ts                        0.3s ⌄
  ● ✏️ 编辑文件 (Edit)   HistoryOneToOne.vue             1.2s ⌄
  ● ⌨️ 执行命令 (Bash)   npm run test                    6.9s ⌄
```

- 工具节点图标 = `resolveToolIconComponent(resolveAgentToolIconKey(toolName))`；MCP 工具显示 `labelZh` + 图标。
- 状态：running 旋转 `LoaderCircle`；done 状态点 `Check`；error/aborted/rejected 状态点 `CircleX`；`awaiting_approval` / `AskUserQuestion` / `timed_out` 拆为 `AgentApprovalCard`（由 `AgentView` 渲染）。
- 动作摘要：沿用现有 `resolveItemAction` 思路（Read/Edit → 文件名；Bash → description 或命令首行；Grep → pattern；其余首个有效参数），单行省略，`title` 显示全文。
- 展开详情：调用参数、返回结果、审批备注、错误信息，超长截断 + 内部滚动。
- 风险提示：`confirm_required` / `native_confirm` 工具节点右侧加轻量标签（如「需确认」）。
- 相邻非交互 tool 片段合并为一条连续时间线；交互工具作为分组分隔符（示例见 5.3）。

### 6.3 结果块 / 图片 / 任务 / 提示

| 片段     | 呈现                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `text`   | `AgentResultBlock`（Markdown）；若是完整 OpenUI Lang 则改走 `AgentOpenUiBlock`（兼容兜底）                               |
| `openui` | `AgentOpenUiBlock`（OpenUI Lang Renderer），`status==='streaming'` 时禁用交互                                            |
| `image`  | 缩略图卡片（最大高 180px，圆角 `--radius-sm`，边框 `--line-subtle`），点击查看大图；`onerror` 显示占位、`loading="lazy"` |
| `task`   | 细条卡片：状态图标 + 标题 + 状态文案（运行中/完成/失败/停止）+ 可展开 detail                                             |
| `notice` | 低强调提示行（compacting：「正在压缩上下文…」带 spinner，完成后自动消失/折叠；图片过大省略等 info 提示）                 |

### 6.4 审批 / 问答卡片

保持 `AgentApprovalCard.vue` 不变：审批倒计时、批准/拒绝、AskUserQuestion 表单与错误处理路径不调整；后端 `submitApprovalDecision` → `resolveApproval` 链路零改动。渲染位置保持在 `AgentView` 消息底部（`interactiveTools`），与现布局一致；`data-approval-card` 锚点与 `scrollToPendingApproval`（`AgentView.vue:831-839`）继续生效。

---

## 7. 测试与验收

### 7.1 后端

- [ ] `orchestrator`：`thinking_delta` → `part`(streaming) + `part_delta` + `part`(done, durationMs)；顺序正确。
- [ ] `redacted_thinking`：redacted 片段无正文、不落原文。
- [ ] `assistant` 携带 `thinking`（无流式事件场景）时一次性补发 reasoning 片段。
- [ ] `image` 块（base64 / url）→ `image` part；超大 base64 被替换为 notice。
- [ ] `tool_result` 为 `ContentBlock[]`（含 text + image + is_error）正确提取并更新 tool 片段。
- [ ] `input_json_delta` 累积到 `content_block_stop` 再解析，半成品 JSON 不产生错误事件。
- [ ] `system/status`、`task_started/progress/updated/notification` → `notice` / `task` 片段；非法 `patch.status` 兜底 `failed`；未知 subtype 不抛错。
- [ ] `tool_progress` 更新 `elapsedSeconds`；`result` success 无文本时兜底生成 text 片段。
- [ ] 审批：挂起/决策/超时/中断通过 `part` 更新 tool 片段；`AgentApprovalDecisionResponse` 行为不变。
- [ ] 终态：`turn_done` / `turn_error` / `turn_aborted` 均携带完整 `assistantMessage.parts` 且已落盘；终态后不再发 `part`/`part_delta`。
- [ ] 展示类工具结果追加 `openui` 片段、`buildOpenUiLangForToolResult` 输出未变。
- [ ] `agent-sessions-store`：新表结构读写；旧库迁移重建（旧列存在 → 重建并丢弃旧消息）；恢复扫描基于 `collectMessageToolCalls`；体积保护与图片替换。
- [ ] 既有 server 用例按新事件模型改写并通过。

### 7.2 前端（评审 P1-8 清单）

**新增测试文件**

| 文件                                                      | 覆盖内容                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/utils/agent-parts.test.ts`                  | `upsertPart`（新增/原位覆盖/迟到更长文本保留/乱序 index 排序/同 index 冲突）、`appendPartDelta`（含先于 `part` 的占位兜底、未知前缀忽略）、`toolCallsOf`、`isInteractiveToolCall`（含 `timed_out` / `AskUserQuestion`）、`partitionToolCalls`、`buildRenderItems`（相邻 tool 合并、交互工具作分隔符的 `[tool1, approvalTool, tool2]` 示例、`fallbackOpenUi` 判定与 memo）、`finalizeLocallyAbortedTurn` |
| `apps/web/src/utils/agent-tool-icon.test.ts`              | 各工具名归类（含 MCP 前缀、大小写、未知兜底 `other`）                                                                                                                                                                                                                                                                                                                                                   |
| `apps/web/src/utils/format-time.test.ts`                  | `formatDuration` 三档规则                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/chat/ReasoningBlock.test.ts`     | streaming 默认展开 → done 自动折叠；用户手动展开后不被自动折叠（含 key 稳定复现）；`done`/`error`/`aborted` 折叠；redacted 无箭头不可展开；duration 文案；aria-expanded/aria-controls；reduced-motion                                                                                                                                                                                                   |
| `apps/web/src/components/agent/AgentMessageParts.test.ts` | 渲染项顺序与 key；text 中 OpenUI Lang 兜底走 Renderer；`openui` `is-streaming` 透传；`openui-action` 事件上抛；审批工具不渲染                                                                                                                                                                                                                                                                           |

**重写 / 改造既有测试**

| 文件                                                      | 说明                                                                                                                                                                                                                         |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/composables/useBearAgent.test.ts`           | 6 处旧事件构造（行 189/313/549/681/761/850）改写为 `part` / `part_delta` / `turn_*`；补充 `part`(tool awaiting_approval) 的状态同步、`resolveApproval` 乐观回写 + `part` 覆盖、终态后忽略迟到 part、本地中断闭合并无合成事件 |
| `apps/web/src/utils/agent-elx.test.ts`                    | `buildMessage` 改为 `parts` 构造；`mapMessagesToBubbleItems` / `mapToolCallsToThoughtItems` / `buildThinkingSummary` 适配 parts                                                                                              |
| `apps/web/src/components/chat/ThoughtChain.test.ts`       | 既有断言保持通过（依赖 5.4.2 保留 DOM/类名）；新增 icon / duration 渲染断言                                                                                                                                                  |
| `apps/web/src/components/agent/AgentThoughtChain.test.ts` | 既有断言保持；新增 `icon` / `durationMs` 透传断言                                                                                                                                                                            |
| `apps/web/src/views/AgentView.vue`                        | **无组件级单测**（5368 行，既有无 `.test.ts`）；以 7.4 手工验收覆盖，核心逻辑下沉到 `agent-parts.ts` 单测                                                                                                                    |

### 7.3 回归清单

- [ ] BUG-01 / BUG-02：OpenUI Lang 不泄漏原文（收敛到 `AgentMessageParts` 的 text 兜底判定，口径保持已修复版）。
- [ ] 审批链路：高风险工具挂起 → 批准/拒绝 → 继续/结束；中断时审批取消；超时处理；`data-approval-card` 锚点滚动。
- [ ] `AskUserQuestion` 已答复 / 待审批 / `timed_out` 三态展示与提交。
- [ ] `turn_error` / `turn_aborted` 状态与消息表现（含流结束时无终态事件的本地闭合与轮询兜底）。
- [ ] 多会话串行锁、停止按钮、模型切换、上下文压缩提示、usage 更新。
- [ ] 实例页 `InstancesView` 的 `SessionThoughtChain` 不受影响（未改其组件/工具函数）。
- [ ] `AgentView.vue` 既有 `:deep(.elx-thinking*)` 样式仍生效（5.4.2 保留 DOM）。

### 7.4 手工验收场景

1. 发消息触发带思考的模型 → 「深度思考中…」流式展开 → 完成后折叠为「已深度思考 N 秒」→ 点击可展开；用户流式中手动展开后，完成后保持展开。
2. 多工具调用（读文件、搜索、执行命令）→ 节点带对应 icon、执行摘要、状态、耗时；完成总览收起；单步可展开。
3. 审批类工具 → `AgentApprovalCard` 正常；批准后本地即时更新且服务端 `part` 快照到达后一致；工具继续并有结果；思考/工具/正文顺序正确。
4. 刷新页面重进会话 → 历史消息中的思考块、工具轨迹、OpenUI 卡片、正文完整回显。
5. 展示类工具结果 / 模型 OpenUI Lang 输出 → OpenUI Renderer 正常渲染；`ApprovalCard` 动作可提交审批。
6. 停止生成 → 思考块「思考中断」、运行中工具 `aborted`、任务 `stopped`；无本地合成事件导致的卡死。
7. SDK 返回图片 → 缩略图显示、可放大；图片加载失败显示占位；超大 base64 显示「图片过大已省略」提示。
8. 加载占位：发消息后首帧显示「深度思考中…」占位而非旧静态文案。

---

## 8. 实施计划

| 里程碑                   | 内容                                                                                                                                                                                                                                                                                                | 主要文件                                                                                                                                         | 验收                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| **M1 契约与后端映射**    | shared 重写 parts / 6 类 SSE 事件 + helpers；runtime 透传 `thinking`；orchestrator 全类型消费、parts 组装与去重、审批并入 part                                                                                                                                                                      | `packages/shared/src/index.ts`、`apps/server/src/agent/{runtime,orchestrator}.ts`、`apps/server/src/settings/agent-config.ts`                    | 后端单测；`agentSseEventSchema` 校验；fake runtime 全类型回放 |
| **M2 持久化**            | 重建 `agent_messages` 表（仅 `parts_json`）；迁移函数；store 读写与恢复扫描适配；体积保护（含超大图片替换 notice）                                                                                                                                                                                  | `apps/server/src/storage/{database,agent-sessions-store}.ts`                                                                                     | 迁移幂等测试；历史回显测试；体积保护测试                      |
| **M3 前端协议与思考 UI** | `agent-parts.ts`、`format-time.ts` 的 `formatDuration`、`ReasoningBlock.vue`、`agent-tool-icon.ts`、`ThoughtChain.vue` 增强（保留 DOM）、`AgentThoughtChain.vue`、`AgentMessageParts.vue`、图片/任务/提示组件；`useBearAgent` 接入新事件 + 状态同步 + 本地闭合；`AgentView` 切换（按 5.4.5 对照表） | `apps/web/src/utils/*`、`apps/web/src/components/{chat,agent}/*`、`apps/web/src/composables/useBearAgent.ts`、`apps/web/src/views/AgentView.vue` | web 单测（7.2 清单）；OpenUI 回归；视觉走查                   |
| **M4 联调与验收**        | 端到端手测 8 个场景；回归清单；更新 `docs/adr/0010` 说明、`GLOSSARY`、发布说明（声明不兼容历史消息）                                                                                                                                                                                                | 文档                                                                                                                                             | 全量 lint / typecheck / test 通过；`graphify update .`        |

> 建议顺序 M1 → M2 → M3 → M4；`AgentView.vue` 与 `orchestrator.ts` 各自独占提交；相关旧测试随对应里程碑改写。
> 80ms 合批（性能优化）不强制在 M3 完成；若后续引入：`turn_done` / `turn_error` / `turn_aborted` 以及 tool `awaiting_approval` 的 `part` 必须**立即 flush**，不可延迟。

---

## 9. 风险与回滚

| 风险                                         | 应对                                                                                                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 旧会话消息不可回放                           | 需求已明确不兼容历史数据；迁移会在发布说明中声明（`agent_sessions` 保留，`agent_messages` 重建）                                                                               |
| 模型不支持 thinking 或无 `thinking` 事件     | 不显示思考块；工具轨迹照常；无功能回归                                                                                                                                         |
| SDK 版本升级新增 Message / ContentBlock 类型 | 所有分支 default 兜底 + debug 日志；`agentSseEventSchema` 校验保护                                                                                                             |
| `thinking` / base64 图片导致 SQLite 膨胀     | `persistParts` 体积保护：截断 reasoning、超大 base64 图片替换为 notice，结构化数据优先保留                                                                                     |
| 前端流式高频更新卡顿                         | 当前逐事件同步；若引入 80ms 合批，终态与审批 `part` 立即 flush；OpenUI 兜底判定走 computed + 有界 memo                                                                         |
| `turn_done` 与流式片段不一致                 | 终态事件以服务端 `assistantMessage.parts` 为准直接覆盖；服务端先闭合再落盘再发事件；终态后前端忽略迟到 part 事件                                                               |
| 本地合成终态事件被 schema 拒绝               | 已删除本地合成；改为 `finalizeLocallyAbortedTurn` 关闭本地状态；终态 `assistantMessage` 必填由服务端保证                                                                       |
| 审批链路受重构影响                           | 不触碰 `submitApprovalDecision` / `resolveApproval` 后端与 `AgentApprovalCard` 交互；审批卡保留 `AgentView` 渲染；乐观回写通过 `recomputeMessageTurnStatus` 同步；回归清单覆盖 |
| Open UI 回归                                 | 保持白名单库/spec/system prompt/Renderer/action 不动；仅替换输入来源（`openui` 片段 + text 兜底单点判定 + memo）；回归用例显式覆盖 BUG-01/02 场景                              |
| 回滚                                         | 事件协议与消息模型是整体切换：回滚需同时还原 shared 契约、orchestrator、store、前端；准备分支级回滚，不以「双协议并存」方式兼容                                                |

---

## 10. 附录：SDK 类型清单（`@tencent-ai/agent-sdk@0.3.311`）

- **Message（16）**：`system`（含 `init` / `compact_boundary` / `status` / `task_started` / `task_progress` / `task_updated` / `task_notification`）、`user`、`assistant`、`stream_event`、`result`（success / error_during_execution / error_max_turns / error_max_budget_usd）、`tool_progress`、`error`、`topic`、`ai-title`、`file-history-snapshot`。
- **ContentBlock（6）**：`text`、`tool_use`、`tool_result`、`image`、`thinking`、`redacted_thinking`。
- **RawMessageStreamEvent（6）**：`message_start`、`content_block_start`、`content_block_delta`、`content_block_stop`、`message_delta`、`message_stop`。
  - `content_block_delta.delta`（4）：`text_delta`、`input_json_delta`、`thinking_delta`、`signature_delta`。
- **ThinkingConfig**：`{ type: 'adaptive' } | { type: 'enabled', budgetTokens?: number } | { type: 'disabled' }`。
- **现有状态枚举（供 5.5 对齐）**：
  - `agentSessionStatusSchema`: `idle | streaming | awaiting_approval | aborted`（`index.ts:1667-1672`）
  - `agentMessageStatusSchema`: `done | streaming | awaiting_approval | aborted`（`index.ts:1678-1683`）
  - `toolCallStatusSchema`: `running | done | awaiting_approval | approved | rejected | aborted`（`index.ts:1686-1693`）
- **相关现状代码锚点**：
  - `apps/server/src/agent/orchestrator.ts:1156`（SDK 消息循环）、`:1194-1277`（流与 assistant 处理）、`:1625`（工具结果）、`:1697`（中断落盘）
  - `apps/server/src/agent/runtime.ts:119-145`（SDK Options 组装，当前无 `thinking`）
  - `packages/shared/src/index.ts:1846-1874`（旧 contentBlock / message schema）、`:2017-2136`（旧 SSE 事件）
  - `apps/server/src/storage/agent-sessions-store.ts:40`（旧消息行结构）
  - `apps/web/src/composables/useBearAgent.ts:377-490`（旧事件归并）、`:418-462`（旧审批分支）、`:475-479`（旧 turn_done 特判）、`:1004-1010`（本地合成 turn_aborted）、`:996-1001`（无终态兜底）
  - `apps/web/src/views/AgentView.vue:709`（旧块兜底）、`:739-751`（handleOpenUiAction）、`:778-784,1982-1990`（旧 loading 占位）、`:1916/1924/2044-2046`（content 硬依赖）、`:2073-2100`（旧工具/审批渲染）、`:3925-3959`（`:deep(.elx-thinking*)` 样式）
  - `apps/web/src/utils/agent-elx.ts:74-111`（bubble 与工具分区映射）
  - Open UI 兼容锚点：`apps/server/src/agent/openui-spec.ts`、`apps/server/src/agent/tool-policy.ts:104,120`、`apps/web/src/lib/openui/library.ts`、`apps/web/src/utils/openui-result.ts`、`apps/web/src/utils/openui-actions.ts`、`apps/web/src/components/agent/AgentOpenUiBlock.vue`
  - 参考（不复用）：`apps/web/src/components/chat/SessionThoughtChain.vue`、`apps/web/src/utils/acp-events.ts`（`AcpThoughtIconKey` / `resolveAcpToolIconKey`）
