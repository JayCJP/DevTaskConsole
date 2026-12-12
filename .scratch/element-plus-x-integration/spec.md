# Element-Plus-X（`vue-element-plus-x`）接入与重构设计方案

Status: implemented

## 1. 背景与依赖选型

- **库名称**：`vue-element-plus-x`
- **版本**：`2.0.3`（License: MIT）
- **Peer Dependencies**：`vue: ^3.5.17`（当前工程 `^3.5.44`）、`element-plus: ^2.9.7`（当前工程 `^2.11.8`）、`@element-plus/icons-vue: ^2.3.1`（当前工程 `^2.3.2`）
- **样式引入顺序**：在 `apps/web/src/main.ts` 中于 `element-plus/dist/index.css` 之后、`./style.css` 之前引入 `vue-element-plus-x/styles/index.css`，保证工程自定义 OKLCH 语义令牌覆盖 `--elx-*` 默认值。

## 2. 接入范围边界

| 模块 / 区块                                                  | 决策                     | 说明                                                                                                                                                             |
| ------------------------------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 对话消息流（`.va-stream` / `.va-msg`）                       | **直接替换**             | 引入 `BubbleList` + `Bubble`（通过 `#avatar` / `#header` / `#content` / `#loading` / `#backToBottom` 插槽保留状态徽标、重填、复制、Markdown 与引用卡）。         |
| 折叠工具时间线（`.va-tools` / `.va-tool-card`）              | **直接替换（常规步骤）** | 引入 `ThoughtChain` 展示常规只读/已完成/执行中工具的折叠参数、摘要与返回结果，并由 `Thinking` 承载实时思考态与执行过程折叠容器。                                 |
| 流式思考态 & 过程摘要（`.va-thinking-row` / 工具总览）       | **增量引入 `Thinking`**  | 替代手写 `.va-thinking-row` 呼吸点，用于流式首帧思考占位（`status="thinking"`）及多步工具执行过程总览（运行中展开，结束后自动收起、可点击回看 `ThoughtChain`）。 |
| 会话内引用卡与暂存区（`.va-chip-tray` / `.va-cited-stack`）  | **直接替换**             | 底部输入台引用区改用 `Attachments` + `FilesCard`；消息内引用卡改用 `FilesCard` 包裹并保留快照展开与详情抽屉联动。                                                |
| 输入台（`.va-composer`）                                     | **保持自研**             | 保留 `@` / `#` / `/` 弹层、`AgentModelPickerPopover` 与忙态预约草稿逻辑。                                                                                        |
| 流式传输（`useBearAgent.ts`）                                | **保持自研**             | 现有基于 `fetch` SSE + 轮询兜底的 `runSseTurn` 已覆盖 `approval_required` 与 `/compact` 边界，不强行替换为 `useXStream`。                                        |
| 左侧会话轨 / 空态引导 / 审批卡 / 模型选择器 / ConfigProvider | **保持自研 / 不引入**    | `Conversations`（状态/重命名/防误删）、`Prompts`（风险标签+`/` 指令检索）、`Welcome`（仅浅蓝硬编码）、`ConfigProvider`（与 `App.vue` 主题写入重叠）均不引入。    |

## 3. 组件与 `.va-*` 区块逐项映射

### 3.1 `BubbleList` + `Bubble` → `.va-stream` / `.va-msg`

- **原区块**：[AgentView.vue](file:///D:/test-blanch/DevTaskConsole/apps/web/src/views/AgentView.vue) `.va-stream-wrap > .va-stream > .va-stream-inner > article.va-msg` 以及 `.va-scroll-bottom-btn`。
- **新结构**：
  - `isStreamLoading` 或 `activeMessages.length === 0` 时保留原有骨架屏与 `.va-empty` 空态引导卡片。
  - 有消息时在 `.va-stream-wrap` 内渲染 `<BubbleList ref="bubbleListRef" :list="bubbleListItems" :auto-scroll="true" :show-back-button="true" :back-button-threshold="64" max-height="100%" :back-button-position="{ right: '18px', bottom: '14px' }" ...>`。
  - 通过纯函数 `mapMessagesToBubbleItems(messages)` 将 `AgentMessage` 映射为 `AgentBubbleListItem`：
    - `placement`: `msg.role === 'user' ? 'end' : 'start'`
    - `variant`: `msg.role === 'user' ? 'filled' : 'borderless'`
    - `shape`: `'corner'`
    - `maxWidth`: `msg.role === 'user' ? '78%' : '90%'`（窄屏 `@media (max-width: 768px)` 覆盖为 `88%` / `94%`）
    - `loading`: `msg.role === 'assistant' && msg.status === 'streaming' && !msg.content && msg.toolCalls.length === 0`
  - **插槽保留现有交互**：
    - `#avatar`：渲染 `.va-role-avatar`（`我` / `熊`）
    - `#header`：渲染 `.va-msg-head`（角色名、流式/等待审批/已中断状态徽标、用户重填、助手复制、时间戳）
    - `#loading`：渲染 `.va-thinking-row`（`小熊正在结合实时需求快照思考…`）
    - `#content`：依次渲染引用上下文卡（`FilesCard`）、用户文本 / 助手 Markdown、工具链（`ThoughtChain`）与待审批/提问卡
    - `#backToBottom`：渲染原有 `.va-scroll-bottom-btn`，若存在 `firstPendingApproval` 优先显示「定位到待审批」并滚动至 `[data-approval-card="..."]`。

### 3.2 `ThoughtChain` → `.va-tools`（常规折叠工具时间线）

- **原区块**：`.va-tools > .va-tool-card`（非待审批、非 `AskUserQuestion` 的常规工具调用）。
- **新结构**：
  - 使用纯函数 `partitionMessageToolCalls(toolCalls)` 拆分每条消息的 `toolCalls`：
    - **时间线组（`timelineTools`）**：常规工具调用（包括 `completed` / `running` / `rejected` / `aborted` / 已完成的 `approved` 非提问工具）映射为 `ThoughtChain` 节点：
      - `id`: `tc.id`
      - `title`: `${labelZh} · ${shortName} · ${sourceLabel} · ${statusLabel}`
      - `thinkTitle`: `summary || targetLabel || '查看参数与返回'`
      - `thinkContent`: 组装 `调用参数`、`返回结果`、`审批备注` 与 `错误信息` 纯文本块
      - `status`: `'loading' | 'success' | 'error'`
      - `isCanExpand`: 仅当存在 `thinkContent` 时允许展开，且默认折叠（`isDefaultExpand: false`）
    - **交互审批组（`interactiveTools`）**：所有 `tc.status === 'awaiting_approval'` 或 `tc.toolName === 'AskUserQuestion'` 的调用，保留独立自研卡片：
      - `AskUserQuestion` 使用 `<AgentAskQuestionPanel>`
      - 其他高风险工具保留 `.va-tool-card.is-awaiting_approval` + 倒计时 + 拒绝理由 + 批准/拒绝按钮 + `data-approval-card` 定位属性

### 3.3 `Attachments` + `FilesCard` → `.va-chip-tray` 与 `.va-cited-stack`

- **输入区暂存区（原 `.va-chip-tray`）**：
  - 使用 `<Attachments :items="stagedAttachmentItems" :hide-upload="true" overflow="wrap" class="va-attachments-tray">`，通过 `#file-list` 插槽渲染 `<FilesCard>`：
    - 点击卡片主体触发 `focusInspectorCard(card.cardId)`
    - 右上角提供显式移除按钮（不依赖 hover，保障键盘与无障碍访问及自动化点击），点击触发 `agent.unstageCard(card.cardId)`。
- **消息内引用卡（原 `.va-cited-stack > .va-inline-card`）**：
  - 每张已固化引用卡使用 `<FilesCard :uid="..." :name="..." file-type="link" max-width="100%" class="va-cited-files-card">` 作为容器底座，通过 `#icon` 与 `#content` 插槽承载展开箭头、短 ID、标题、类型芯片、实例状态徽标、快照时间及展开后的「打开实时详情抽屉 →」。

## 4. 设计 Token 映射（暗/亮双主题一致）

在 `apps/web/src/style.css` 的 `:root, :root[data-theme='dark']` 与 `:root[data-theme='light']` 中统一桥接 `--elx-*` 与基础 `--el-*` 变量：

- 品牌与语义色：`--elx-color-primary -> var(--brand)`、`--elx-color-success -> var(--success)`、`--elx-color-warning -> var(--warning)`、`--elx-color-danger -> var(--danger)`、`--elx-color-info -> var(--info)`
- 文本色：`--elx-text-color-primary -> var(--text-strong)`、`--elx-text-color-regular -> var(--text)`、`--elx-text-color-secondary -> var(--text-muted)`、`--elx-text-color-placeholder -> var(--text-faint)`
- 表面与边框：`--elx-bg-page -> var(--bg-page)`、`--elx-bg-surface -> var(--bg-surface)`、`--elx-fill-color -> var(--bg-raised)`、`--elx-fill-color-light -> var(--bg-surface)`、`--elx-border-color -> var(--line)`
- 气泡局部 token：在 `.va-bubble-item-user` / `.va-bubble-item-assistant` 上设置 `--elx-bubble-bg`、`--elx-bubble-border-color`、`--elx-bubble-text-color`、`--elx-bubble-radius`，保持左（Assistant `--bg-raised`）/右（User `--brand-soft`）双侧视觉语义完全不变。

## 5. 风险点与规避措施

1. **上游类型定义拼写瑕疵**：`vue-element-plus-x@2.0.3` 中 `FilesCard/types.d.ts` 存在 `CSSPropertiess` / `numbe` 拼写问题。`apps/web/tsconfig.app.json` 继承自 `@vue/tsconfig/tsconfig.dom.json`（开启 `skipLibCheck`），且业务代码不显式传 `hoverStyle`/`percent` 属性，构建前用 `pnpm typecheck` 验证。
2. **暗/亮主题变量优先级**：`vue-element-plus-x/styles/index.css` 使用 `html.dark` 且局部组件如 `BubbleList` 有硬编码浅色常量（如默认 back-to-bottom 按钮）。通过 `#backToBottom` 自定义插槽与 `style.css` 中对 `--elx-*` 的主题桥接完全消除浅色泄漏。
3. **`ThoughtChain` 无自定义正文插槽**：其展开体仅支持纯文本 `thinkContent`，不支持内嵌表单控件；因此通过 `partitionMessageToolCalls` 将待审批与 `AskUserQuestion` 保留给自研交互卡片，仅常规工具时间线走 `ThoughtChain`。
4. **滚动与待审批跳转**：`BubbleList` 内部自行维护滚动容器 `.elx-bubble-list__list`。通过暴露 `bubbleListRef.value?.scrollToBottom()` 并在 `scrollToPendingApproval()` 中查询 `bubbleListRef.value?.$el?.querySelector('[data-approval-card="..."]')` 保持原有自动贴底与定位跳转行为。
5. **跨端视口（`1440×900` & `1280×800`）**：`1280×800` 下右侧栏转为绝对定位抽屉，中栏需保持 `min-width: 0` 与工具栏单行无溢出；`BubbleList` 使用 `max-height="100%"` + `.va-stream-wrap { flex: 1; min-height: 0; }` 确保输入台始终锚定底部。
