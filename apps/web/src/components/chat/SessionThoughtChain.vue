<script setup lang="ts">
/**
 * 单需求实例页（CodeBuddy Sessions + ACP）专用的思考链组件。
 *
 * 与小熊 Agent 的通用 `chat/ThoughtChain.vue` 解耦：本组件只消费 ACP 域类型
 * （agent_thought_chunk 的思考文本 + tool_call / tool_call_update 的工具节点），
 * 状态语义直接来自 `utils/acp-events.ts`，不再复用共享视图模型
 * `utils/chat-view-model.ts` 的 ThoughtSummary / ThoughtItem。
 *
 * - Thinking 部分：状态触发器（图标随 ACP 状态变化、可展开/折叠、结束时按 autoCollapse 收起）
 *   加一个承载思考正文的内容区。
 * - ThoughtChain 部分：基于 element-plus 的 Timeline/Collapse 展示 ACP 工具调用步骤，
 *   节点圆点颜色由 dotColors 映射，支持 loading/success/error 三态。
 * - `loading` 变体用于消息为空时的占位（不可点击）。
 */
import { computed, ref, watch } from 'vue'
import {
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  CircleX,
  FileText,
  Globe,
  LoaderCircle,
  Move,
  PocketKnife,
  Search,
  Send,
  SquarePen,
  Terminal,
  Trash2,
  Wrench,
  type LucideIcon,
} from '@lucide/vue'
import {
  resolveAcpThinkingVisual,
  resolveAcpToolIconKey,
  type AcpThinkingStatus,
  type AcpThoughtChainItem,
  type AcpThoughtIconKey,
} from '../../utils/acp-events'

/** 思考链工具节点图标映射：ACP 语义键 → lucide 图标组件 */
const THOUGHT_ICON_MAP: Record<AcpThoughtIconKey, LucideIcon> = {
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

/** 圆点颜色映射：键为 ACP 工具节点状态，值为 CSS 颜色 */
export interface AcpThoughtDotColors {
  loading: string
  success: string
  error: string
}

const props = withDefaults(
  defineProps<{
    /** ACP 思考过程状态（为 null 时不渲染；loading 变体可传 thinking 态） */
    status: AcpThinkingStatus | null
    /** 思考正文（来自 agent_thought_chunk 累积） */
    content?: string
    /** 是否默认展开正文区 */
    defaultExpanded?: boolean
    /** status 变为 end 时是否自动收起 */
    autoCollapse?: boolean
    /** ACP 工具调用节点列表（来自 tool_call / tool_call_update） */
    items: readonly AcpThoughtChainItem[]
    /** 节点圆点颜色映射 */
    dotColors: AcpThoughtDotColors
    /** 是否是不可交互的 loading 占位 */
    loading?: boolean
    /** 是否仅渲染时间线（无 Thinking 触发器） */
    bare?: boolean
    /** 根节点附加样式类名（承载外部定位，如 ac-thinking-summary） */
    variantClass?: string
  }>(),
  {
    content: '',
    defaultExpanded: false,
    autoCollapse: false,
    loading: false,
    bare: false,
    variantClass: 'ac-thinking-summary',
  },
)

/**
 * 解析节点状态图标：加载中 spinner / 成功对勾 / 失败叉号。
 * @param item 思考链节点
 * @returns 状态图标组件
 */
function resolveStatusIcon(item: AcpThoughtChainItem): LucideIcon {
  return item.status === 'error' ? CircleX : Check
}

/** 节点圆点背景色：loading/success/error 三态映射，未知状态按 success 处理 */
function dotColor(item: AcpThoughtChainItem): string {
  const key = item.status === 'loading' || item.status === 'error' ? item.status : 'success'
  return props.dotColors[key]
}

/** 触发器缺省文案（外部 slot 会覆盖） */
const visual = computed(() => resolveAcpThinkingVisual(props.status ?? 'start'))
/** 错误态用固定文案替代正文 */
const displayedContent = computed(() =>
  props.status === 'error' ? '思考过程中出现错误' : (props.content ?? ''),
)
/** 展开状态（由 defaultExpanded 初始化并同步） */
const isExpanded = ref(Boolean(props.defaultExpanded))
watch(
  () => props.defaultExpanded,
  (value) => {
    isExpanded.value = Boolean(value)
  },
)
/** status 变为 end 且 autoCollapse 时自动收起 */
watch(
  () => props.status,
  (status) => {
    if (status === 'end' && props.autoCollapse) isExpanded.value = false
  },
)

/** 内容区是否可见：bare 模式始终展示时间线；否则由展开态与正文共同决定 */
const showContent = computed(
  () => props.bare || (isExpanded.value && Boolean(displayedContent.value)),
)

/** 切换展开/折叠；loading 占位禁用交互 */
function toggleExpand(): void {
  if (props.loading) return
  isExpanded.value = !isExpanded.value
}

/**
 * 切换单个可展开工具节点的展开态。
 * @param id 节点 id
 */
function toggleNode(id: string): void {
  const index = activeNames.value.indexOf(id)
  if (index >= 0) activeNames.value.splice(index, 1)
  else activeNames.value.push(id)
}

/** 默认展开节点的 name 集合（复刻 ACP 工具节点的 isDefaultExpand） */
const defaultActiveNames = computed(() =>
  props.items.filter((item) => item.isCanExpand && item.isDefaultExpand).map((item) => item.id),
)
const activeNames = ref<string[]>([...defaultActiveNames.value])
watch(defaultActiveNames, (names) => {
  activeNames.value = [...names]
})

/**
 * 解析思考链节点的图标键：优先取 item.icon，其次按工具调用兜底。
 * @param item 思考链节点
 * @returns 图标键
 */
function resolveItemIconKey(item: AcpThoughtChainItem): AcpThoughtIconKey {
  return item.icon ?? item.toolKind ?? resolveAcpToolIconKey(item.toolCall)
}

/**
 * 截取标题：取前 20 个字符，超出部分以省略号结尾（按码点切分，避免截断中文/emoji）。
 * @param text 原始文本
 * @param max 最大字符数，默认 20
 * @returns 截断后的文本
 */
function truncateText(text: string, max = 20): string {
  const chars = Array.from((text ?? '').trim())
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/**
 * 解析思考链节点的图标组件。
 * @param item 思考链节点
 * @returns lucide 图标组件
 */
function resolveItemIcon(item: AcpThoughtChainItem): LucideIcon {
  return THOUGHT_ICON_MAP[resolveItemIconKey(item)] ?? Wrench
}

/**
 * 从对象安全读取字符串字段。
 * @param obj 任意对象
 * @param key 字段名
 * @returns 非空字符串或 undefined
 */
function readStr(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!obj) return undefined
  const v = obj[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/**
 * 取文件路径的文件名（兼容 Windows 反斜杠与 POSIX 斜杠）。
 * @param filePath 完整路径
 * @returns 文件名；路径为空时返回空串
 */
function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? filePath
}

/**
 * 从字符串中提取首个非空且非纯 JSON 括号行（如 `{`、`}`、`[`、`]`），
 * 避免通用兜底在工具入参/出参为格式化 JSON 时只显示孤立的 `{`。
 * @param text 原始多行文本
 * @returns 首个有效内容行；无有效行时返回空串
 */
function firstMeaningfulLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[{}[\],]+$/.test(line))
  return lines[0] ?? ''
}

/**
 * 提取工具调用的「执行内容」摘要，供节点名称后展示。
 * 不同工具取不同字段（依据 docs/codebuddy-openapi.json 与真实 replay 样本）：
 * - Read/Edit：文件路径的文件名（如 HistoryOneToOne.vue）
 * - Bash：rawInput.description，其次 rawInput.command 首行，再次输出
 * - Grep：rawInput.pattern
 * - DeferExecuteTool：rawInput.toolName（MCP 工具名）+ params 首个参数值
 * - ToolSearch：rawInput.tool_names 首项
 * - Skill：rawInput.skill
 * - SendMessage：recipient + summary，其次 summary / recipient / content 首行
 * - TaskCreate / TaskUpdate / TaskOutput：主题 / 任务进度 / task_id
 * - Agent / TeamCreate / TeamDelete / AskUserQuestion：任务描述 / 团队名 / 首条问题
 * - 其余：locations / diffs → rawInput.description → rawInput.pattern → rawInput.command → 有效输入/输出首行
 * @param item 思考链节点
 * @returns 原始执行内容摘要（可能为空串）
 */
function resolveItemAction(item: AcpThoughtChainItem): string {
  const tc = item.toolCall
  const raw = tc.rawInput
  const name = tc.toolName
  const firstLine = (text: string): string => {
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return lines[0] ?? ''
  }
  if (name === 'Grep' || name === 'Glob') {
    const pattern = readStr(raw, 'pattern') ?? readStr(raw, 'glob')
    if (pattern) return pattern
  }
  if (name === 'Skill') {
    const skill = readStr(raw, 'skill') ?? readStr(raw, 'name')
    if (skill) return skill
  }
  if (name === 'SendMessage') {
    const recipient = readStr(raw, 'recipient')
    const summary = readStr(raw, 'summary')
    if (recipient && summary) return `→ @${recipient} · ${summary}`
    if (summary) return summary
    if (recipient) return `→ @${recipient}`
    const content = readStr(raw, 'content')
    if (content) return firstLine(content)
  }
  if (name === 'TaskCreate') {
    const subject = readStr(raw, 'subject')
    if (subject) return subject
    const desc = readStr(raw, 'description')
    if (desc) return firstLine(desc)
  }
  if (name === 'TaskUpdate') {
    const rawId = readStr(raw, 'taskId') ?? readStr(raw, 'task_id')
    const taskId = rawId ? `#${rawId.replace(/^#/, '')}` : undefined
    const status = readStr(raw, 'status')
    const subject = readStr(raw, 'subject')
    if (taskId && status && subject) return `${taskId} → ${status} · ${subject}`
    if (taskId && status) return `${taskId} → ${status}`
    if (taskId && subject) return `${taskId} · ${subject}`
    if (taskId) return taskId
    if (status) return status
    if (subject) return subject
  }
  if (name === 'TaskOutput') {
    const taskId = readStr(raw, 'task_id') ?? readStr(raw, 'taskId')
    if (taskId) return taskId
  }
  if (name === 'Agent') {
    const desc = readStr(raw, 'description')
    if (desc) return desc
    const subagentType =
      readStr(raw, 'subagent_type') ?? readStr(raw, 'subagentType') ?? tc.subagentType
    const agentName = readStr(raw, 'name')
    if (subagentType && agentName) return `${subagentType} · ${agentName}`
    if (subagentType) return subagentType
    if (agentName) return agentName
  }
  if (name === 'TeamCreate' || name === 'TeamDelete') {
    const teamName = readStr(raw, 'team_name') ?? readStr(raw, 'teamName')
    if (teamName) return teamName
  }
  if (name === 'AskUserQuestion') {
    const questions = raw?.questions
    if (Array.isArray(questions) && questions.length > 0) {
      const firstQ = questions[0]
      if (firstQ && typeof firstQ === 'object') {
        const qRecord = firstQ as Record<string, unknown>
        const header = readStr(qRecord, 'header')
        const question = readStr(qRecord, 'question')
        if (header) return header
        if (question) return question
      }
    }
  }
  if (name === 'DeferExecuteTool') {
    const toolName = readStr(raw, 'toolName')
    const params = raw?.params
    if (toolName) {
      if (params && typeof params === 'object') {
        const firstParam = Object.values(params as Record<string, unknown>).find(
          (v) => typeof v === 'string' && v.trim(),
        )
        if (typeof firstParam === 'string') return `${toolName} ${firstParam}`
      }
      return toolName
    }
  }
  if (name === 'ToolSearch') {
    const toolNames = raw?.tool_names
    if (Array.isArray(toolNames) && toolNames.length > 0) {
      const names = toolNames.filter((n): n is string => typeof n === 'string' && n.length > 0)
      if (names.length > 0) return names.join(', ')
    }
  }
  if (name === 'Bash' || name === 'execute') {
    const desc = readStr(raw, 'description')
    if (desc) return desc
    const cmd = readStr(raw, 'command')
    if (cmd) return firstLine(cmd)
  }
  if (name === 'Read' || name === 'Edit' || name === 'Write') {
    const filePath = readStr(raw, 'file_path') ?? readStr(raw, 'path')
    if (filePath) return fileNameOf(filePath)
  }

  // 通用兜底顺序
  if (tc.locations.length > 0) {
    const first = tc.locations[0]!
    return first.line ? `${first.path}:${first.line}` : first.path
  }
  if (tc.diffs.length > 0) return tc.diffs[0]!.path
  const desc = readStr(raw, 'description')
  if (desc) return desc
  const pattern = readStr(raw, 'pattern')
  if (pattern) return pattern
  const command = readStr(raw, 'command')
  if (command) return firstLine(command)
  const input = (tc.inputText ?? '').trim()
  if (input) {
    const line = firstMeaningfulLine(input)
    if (line) return line
  }
  const output = (tc.outputText ?? '').trim()
  if (output) {
    const line = firstMeaningfulLine(output)
    if (line) return line
  }
  return ''
}
</script>

<template>
  <div
    v-if="bare || status"
    :class="[bare ? 'ac-thought-chain-root' : 'ac-thinking', variantClass]"
  >
    <button
      v-if="!bare"
      type="button"
      class="ac-thinking__trigger"
      :class="[`ac-thinking__trigger--${status}`, loading ? 'ac-thinking__trigger--disabled' : '']"
      :disabled="loading"
      @click="toggleExpand"
    >
      <span class="ac-thinking__status-icon">
        <LoaderCircle
          v-if="visual.icon === 'loading'"
          class="ac-thinking__icon-center is-spinning"
          :size="14"
        />
        <Check
          v-else-if="visual.icon === 'success'"
          class="ac-thinking__icon-center ac-thinking__end-color"
          :size="14"
        />
        <CircleX
          v-else-if="visual.icon === 'error'"
          class="ac-thinking__icon-center ac-thinking__error-color"
          :size="14"
        />
        <PocketKnife v-else class="ac-thinking__icon-center ac-thinking__start-color" :size="14" />
      </span>
      <span class="ac-thinking__label">
        <slot name="label" :status="status">{{ visual.defaultLabel }}</slot>
      </span>
      <ChevronUp
        v-if="!loading && isExpanded"
        class="ac-thinking__arrow ac-thinking__icon-center"
        :size="12"
      />
      <ChevronDown
        v-else-if="!loading"
        class="ac-thinking__arrow ac-thinking__icon-center"
        :size="12"
      />
    </button>

    <div v-if="showContent" :class="bare ? undefined : 'ac-thinking__content-wrapper'">
      <div :class="bare ? undefined : 'ac-thinking__content'">
        <slot name="content">
          <!-- 无工具节点时直接展示 agent_thought_chunk 的思考正文 -->
          <div v-if="!items.length" class="ac-thinking__thought-text">{{ displayedContent }}</div>
          <div v-else class="ac-thought-chain">
            <div class="ac-thought-chain__list">
              <div v-for="item in items" :key="item.id" class="ac-thought-chain__item">
                <div class="ac-thought-chain__rail" aria-hidden="true">
                  <span
                    class="ac-thought-chain__item-dot"
                    :style="{ '--dot-color': dotColor(item) }"
                  >
                    <LoaderCircle
                      v-if="item.status === 'loading'"
                      class="ac-thought-chain__dot-icon is-spinning"
                      :size="10"
                    />
                    <component
                      :is="resolveStatusIcon(item)"
                      v-else
                      class="ac-thought-chain__dot-icon"
                      :size="10"
                    />
                  </span>
                </div>
                <div class="ac-thought-chain__body">
                  <div v-if="!item.isCanExpand" class="ac-thought-chain__row">
                    <component
                      :is="resolveItemIcon(item)"
                      class="ac-thought-chain__kind-icon"
                      :size="13"
                      :data-icon-key="resolveItemIconKey(item)"
                    />
                    <span class="ac-thought-chain__title" :title="item.thinkTitle">{{
                      truncateText(item.thinkTitle)
                    }}</span>
                    <span
                      v-if="resolveItemAction(item)"
                      class="ac-thought-chain__action"
                      :title="resolveItemAction(item)"
                      >{{ truncateText(resolveItemAction(item), 120) }}</span
                    >
                  </div>
                  <div v-else class="ac-thought-chain__expandable">
                    <button
                      type="button"
                      class="ac-thought-chain__toggle"
                      :aria-expanded="activeNames.includes(item.id)"
                      @click="toggleNode(item.id)"
                    >
                      <component
                        :is="resolveItemIcon(item)"
                        class="ac-thought-chain__kind-icon"
                        :size="13"
                        :data-icon-key="resolveItemIconKey(item)"
                      />
                      <span class="ac-thought-chain__title" :title="item.thinkTitle">{{
                        truncateText(item.thinkTitle)
                      }}</span>
                      <span
                        v-if="resolveItemAction(item)"
                        class="ac-thought-chain__action"
                        :title="resolveItemAction(item)"
                        >{{ truncateText(resolveItemAction(item), 120) }}</span
                      >
                      <ChevronUp
                        v-if="activeNames.includes(item.id)"
                        class="ac-thought-chain__arrow"
                        :size="12"
                      />
                      <ChevronDown v-else class="ac-thought-chain__arrow" :size="12" />
                    </button>
                    <div v-if="activeNames.includes(item.id)" class="ac-thought-chain__content">
                      {{ item.thinkContent }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </slot>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Thinking 触发器与内容区（session 页专用，沿用既有视觉令牌） */
.ac-thinking {
  font-family: var(--font-sans);
  margin: 0;
}
.ac-thinking__trigger {
  display: flex;
  align-items: center;
  height: 100%;
  gap: 8px;
  width: fit-content;
  padding: 5px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  cursor: pointer;
  margin-bottom: 0;
  color: var(--text-strong);
  font-size: var(--text-xs);
  max-width: 100%;
  transition:
    background-color 0.15s,
    border-color 0.15s,
    color 0.15s;
}
.ac-thinking__trigger:hover {
  background: var(--bg-hover);
  border-color: var(--line);
}
.ac-thinking__trigger:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
.ac-thinking__trigger:disabled {
  cursor: not-allowed;
  opacity: 1;
}
.ac-thinking__trigger--disabled {
  cursor: not-allowed;
}
.ac-thinking__icon-center {
  flex: 0 0 auto;
  display: block;
}
.ac-thinking__status-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
}
.ac-thinking__start-color {
  color: var(--warning);
}
.ac-thinking__end-color {
  color: var(--success);
}
.is-loading {
  color: var(--brand);
}
.is-spinning {
  animation: ac-thinking-spin 1s linear infinite;
}
@media (prefers-reduced-motion: reduce) {
  .is-spinning {
    animation: none;
  }
  .ac-thinking__arrow,
  .ac-thought-chain__arrow {
    transition: none;
  }
}
.ac-thinking__error-color {
  color: var(--danger);
}
.ac-thinking__status-icon {
  font-size: 1.2em;
}
.ac-thinking__label {
  color: var(--text-strong);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ac-thinking__arrow {
  margin-left: auto;
  flex: 0 0 auto;
  color: var(--text-faint);
}
.ac-thinking__content-wrapper {
  box-sizing: border-box;
  min-width: 0;
}
.ac-thinking__content {
  /* 会话流观感：思考正文裸展示，不用边框/背景盒子包起来 */
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.ac-thinking__thought-text {
  font-family: var(--font-sans);
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-muted);
  white-space: pre-wrap;
}

/* ACP 工具调用时间线：仪表台「运行轨迹」——细轨道 + 状态点 + 类型图标（lucide） */
.ac-thought-chain {
  font-family: var(--font-sans);
  padding: 2px 0 0;
}
.ac-thought-chain__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ac-thought-chain__item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
/* 轨道列：状态点固定 16px，竖线贯穿相邻节点 */
.ac-thought-chain__rail {
  position: relative;
  flex: 0 0 16px;
  width: 16px;
  display: flex;
  justify-content: center;
  align-self: stretch;
  padding-top: 4px;
}
.ac-thought-chain__rail::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--line-subtle);
}
.ac-thought-chain__item:first-child .ac-thought-chain__rail::before {
  top: 12px;
}
.ac-thought-chain__item:last-child .ac-thought-chain__rail::before {
  bottom: calc(100% - 12px);
}
.ac-thought-chain__item:only-child .ac-thought-chain__rail::before {
  display: none;
}
.ac-thought-chain__item-dot {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: var(--bg-surface);
  border: 1px solid var(--dot-color);
  color: var(--dot-color);
}
.ac-thought-chain__dot-icon {
  display: block;
  flex-shrink: 0;
}
.ac-thought-chain__body {
  flex: 1 1 auto;
  min-width: 0;
  padding: 1px 0;
}
.ac-thought-chain__row,
.ac-thought-chain__toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  font-size: var(--text-sm);
  line-height: 1.5;
  color: var(--text);
}
.ac-thought-chain__toggle {
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  border-radius: var(--radius-xs);
}
.ac-thought-chain__toggle:hover {
  color: var(--text-strong);
}
.ac-thought-chain__toggle:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
/* 工具类型图标：统一的 13px 线框图标，用元信息色区分于状态点 */
.ac-thought-chain__kind-icon {
  flex: 0 0 auto;
  color: var(--text-muted);
}
.ac-thought-chain__title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
/* 执行内容摘要：紧跟节点名称之后，次级语气，超长省略 */
.ac-thought-chain__action {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
}
.ac-thought-chain__arrow {
  flex: 0 0 auto;
  color: var(--text-faint);
}
/* 展开详情：裸文字块，去掉边框与背景盒 */
.ac-thought-chain__content {
  margin-top: 2px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--text-muted);
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
}

@keyframes ac-thinking-spin {
  from {
    transform: rotate(0);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
