/**
 * 小熊 Agent OpenUI 生成式 UI 组件库（首版白名单）。
 *
 * 本文件是 `@openuidev/cli generate --spec` 的入口：它导出一个 `createLibrary()` 结果，
 * CLI 用 esbuild 打包本文件后生成 `apps/web/src/lib/openui.spec.json` 并入库。
 *
 * 约束（见 docs/adr/0010）：
 * - 只登记展示 / 交互类组件；思考链是过程文本，不进白名单。
 * - `StoryCard` 一个组件两用：本白名单渲染器负责模型生成场景，
 *   与 `@` 选择器 / 消息附着区直接调用的 `AgentStoryCard.vue` 共用同一数据契约。
 * - `ApprovalCard` 的确认 / 拒绝通过 OpenUI action 回传，前端仍走既有审批通道。
 * - 渲染器只依赖 `vue` 的 `h()`，**不导入 `.vue` 单文件组件**，
 *   以保证 esbuild 能无插件打包本入口；富渲染在后续 ticket 的 Renderer 接线中完成。
 */
import { h, type VNode } from 'vue'
import { z } from 'zod/v4'
import { createLibrary, defineComponent, type ComponentRenderProps } from '@openuidev/vue-lang'

/**
 * 创建一个只渲染指定文本子节点的最小 Vue 渲染器。
 *
 * @param tag 包裹子节点的 HTML 标签名
 * @param className 可选的 class 名
 * @returns 接收 ComponentRenderProps 的渲染函数
 */
function simpleBoxRenderer(
  tag: string,
  className?: string,
): (renderProps: ComponentRenderProps<{ content: string }>) => VNode {
  /** 把 props.content 作为纯文本子节点渲染 */
  return (renderProps) => h(tag, { class: className }, [renderProps.props.content])
}

/** `Stack` 的 props：垂直 / 水平布局容器。 */
const stackPropsSchema = z.object({
  /** 排列方向 */
  direction: z.enum(['vertical', 'horizontal']).default('vertical'),
  /** 子元素间距（像素） */
  gap: z.number().int().nonnegative().default(8),
  /** 子元素（组件引用） */
  children: z.array(z.unknown()).default([]),
})

/** `StoryCard` 的 props：需求上下文卡（复用需求卡数据契约）。 */
const storyCardPropsSchema = z.object({
  /** 需求上下文卡唯一键（对应 cardId） */
  cardId: z.string(),
  /** 需求标题 */
  title: z.string(),
  /** 需求状态文案 */
  status: z.string().optional(),
  /** TAPD 需求 ID */
  tapdStoryId: z.string().optional(),
  /** 工作区名称 */
  workspaceName: z.string().optional(),
  /** 需求阶段描述 */
  phase: z.string().optional(),
})

/** `ApprovalCard` 的 props：权限确认卡，带 action 回传。 */
const approvalCardPropsSchema = z.object({
  /** 审批标题 */
  title: z.string(),
  /** 待确认操作说明 */
  description: z.string(),
  /** 风险级别 */
  risk: z.enum(['low', 'medium', 'high']).default('medium'),
  /** 审批请求 ID（回传时用于定位） */
  approvalId: z.string().optional(),
})

/** `Metric` 的 props：单个指标展示。 */
const metricPropsSchema = z.object({
  /** 指标名称 */
  label: z.string(),
  /** 指标值 */
  value: z.union([z.string(), z.number()]),
  /** 单位或补充说明 */
  hint: z.string().optional(),
})

/** `Table` 的 props：结构化表格。 */
const tablePropsSchema = z.object({
  /** 表头 */
  columns: z.array(z.string()).default([]),
  /** 数据行，每行是列名到单元格文本的映射 */
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))).default([]),
})

/** `Text` 的 props：纯文本段落。 */
const textPropsSchema = z.object({
  /** 文本内容 */
  content: z.string(),
})

/** 布局容器：把模型生成的子组件按方向排列。 */
const Stack = defineComponent({
  name: 'Stack',
  props: stackPropsSchema,
  description: '布局容器，把子元素按垂直或水平方向排列，可设置间距。',
  /** 渲染子组件节点 */
  component: (renderProps: ComponentRenderProps<z.infer<typeof stackPropsSchema>>) =>
    h(
      'div',
      {
        class: 'openui-stack',
        style: {
          display: 'flex',
          flexDirection: renderProps.props.direction === 'horizontal' ? 'row' : 'column',
          gap: `${renderProps.props.gap}px`,
        },
      },
      [renderProps.renderNode(renderProps.props.children)],
    ),
})

/**
 * 需求上下文卡：展示单条需求的 TAPD 信息、工作区与阶段摘要。
 * 富渲染（复用 `AgentStoryCard.vue`）在 Renderer 接线 ticket 中完成。
 */
const StoryCard = defineComponent({
  name: 'StoryCard',
  props: storyCardPropsSchema,
  description: '需求上下文卡，展示一条需求的标题、状态、TAPD ID、工作区与阶段摘要。',
  /** 以简洁清单渲染需求卡摘要 */
  component: (renderProps: ComponentRenderProps<z.infer<typeof storyCardPropsSchema>>) =>
    h('div', { class: 'openui-story-card' }, [
      h('strong', renderProps.props.title),
      h('span', renderProps.props.status ?? ''),
    ]),
})

/**
 * 权限确认卡：展示待确认的高风险操作，并由确认 / 拒绝动作回传审批决策。
 * 前端收到动作后仍走既有 `submitApprovalDecision` → `resolveApproval` 通道。
 */
const ApprovalCard = defineComponent({
  name: 'ApprovalCard',
  props: approvalCardPropsSchema,
  description: '权限确认卡，展示待确认操作与风险级别，用户确认或拒绝后通过动作回传审批决策。',
  /** 渲染审批说明与风险文案 */
  component: (renderProps: ComponentRenderProps<z.infer<typeof approvalCardPropsSchema>>) =>
    h('div', { class: 'openui-approval-card' }, [
      h('strong', renderProps.props.title),
      h('p', renderProps.props.description),
      h('span', renderProps.props.risk),
    ]),
})

/** 指标：展示一个名称 / 数值 / 单位三元组。 */
const Metric = defineComponent({
  name: 'Metric',
  props: metricPropsSchema,
  description: '指标展示，包含一个名称、数值与可选单位说明。',
  /** 渲染指标名称、值与提示 */
  component: (renderProps: ComponentRenderProps<z.infer<typeof metricPropsSchema>>) =>
    h('div', { class: 'openui-metric' }, [
      h('span', renderProps.props.label),
      h('strong', String(renderProps.props.value)),
      h('span', renderProps.props.hint ?? ''),
    ]),
})

/**
 * 取表格单元格的值：优先按列名取，列名与对象键不一致时回退到对象值的顺序。
 *
 * 模型生成 Table 时可能用「能力领域 / 我能帮你做什么」作 columns，而数据行却用
 * 「领域 / 说明」等自定义键；若只按列名取会得到空单元格。这里先按列名精确取，
 * 取不到时退化为按 Object.values 的位置取，保证两种写法都能渲染出内容。
 *
 * @param row 单行对象（列名或自定义键到文本的映射）
 * @param column 当前列名
 * @param index 当前列在数据行值序列中的位置
 * @returns 单元格文本（已转为字符串）
 */
function resolveTableCell(
  row: Record<string, string | number>,
  column: string,
  index: number,
): string {
  const byName = row[column]
  if (byName !== undefined && byName !== null) return String(byName)
  return String(Object.values(row)[index] ?? '')
}

/** 表格：按表头与数据行渲染结构化数据。 */
const Table = defineComponent({
  name: 'Table',
  props: tablePropsSchema,
  description:
    '表格，按列名与数据行展示结构化查询结果。columns 为表头；rows 为行对象，键建议与列名一致，不一致时按值顺序填入。',
  /** 渲染表头与数据行 */
  component: (renderProps: ComponentRenderProps<z.infer<typeof tablePropsSchema>>) =>
    h('table', { class: 'openui-table' }, [
      h(
        'thead',
        renderProps.props.columns.map((column) => h('th', column)),
      ),
      h(
        'tbody',
        renderProps.props.rows.map((row) =>
          h(
            'tr',
            renderProps.props.columns.map((column, index) =>
              h('td', resolveTableCell(row, column, index)),
            ),
          ),
        ),
      ),
    ]),
})

/** 文本：纯文本段落，用于叙述性补充说明。 */
const Text = defineComponent({
  name: 'Text',
  props: textPropsSchema,
  description: '纯文本段落，用于展示一段叙述性说明文字。',
  component: simpleBoxRenderer('p', 'openui-text'),
})

/**
 * 首版白名单组件库，供 CLI 生成 spec、后端生成 system prompt、前端 Renderer 使用。
 * `root = Text` 表示模型输出的顶层组件为 Text。
 */
export const openuiLibrary = createLibrary({
  components: [Stack, StoryCard, ApprovalCard, Metric, Table, Text],
  root: 'Text',
})

/** 默认导出，便于 CLI 自动检测入口导出。 */
export default openuiLibrary
