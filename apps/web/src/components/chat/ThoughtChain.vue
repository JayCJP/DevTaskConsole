<script setup lang="ts">
/**
 * 通用思考链组件：小熊 Agent 与单需求实例页共用的「Thinking + ThoughtChain」原生实现。
 *
 * - Thinking 部分：状态触发器（图标随状态变化、可展开/折叠、结束时按 autoCollapse 收起）
 *   加一个内容区，内容区承载 ThoughtChain 时间线。
 * - ThoughtChain 部分：零 Element UI 的原生时间线（细轨道 + 状态点 + 可折叠工具节点），
 *   视觉与交互对齐 SessionThoughtChain.vue。节点圆点颜色由 dotColors 映射，
 *   支持 loading/success/error 三种状态。
 *   v2 增强：每个节点可选展示语义图标（icon）、动作摘要（action）、耗时（durationMs）与风险标签（riskTag），
 *   均为新增子元素，不替换既有 DOM 结构 / 类名。
 * - `loading` 变体用于消息为空时的占位（不可点击）。
 *
 * 本组件只接收通用结构化 props，不绑定任何页面的业务类型，供两个页面直接复用。
 */
import { computed, ref, watch } from 'vue'
import { Check, ChevronDown, ChevronUp, CircleX, LoaderCircle, type LucideIcon } from '@lucide/vue'
import {
  resolveThinkingStatusVisual,
  resolveThoughtStatusVisual,
  type ThoughtDotStatus,
  type ThoughtItem,
  type ThoughtSummary,
} from '../../utils/chat-view-model'
import { resolveToolIconComponent, type AgentToolIconKey } from '../../utils/agent-tool-icon'
import { formatDuration } from '../../utils/format-time'

/** 图标键 → lucide 组件（未知键由 resolveToolIconComponent 兜底 Wrench） */
function iconOf(item: ThoughtItem) {
  return resolveToolIconComponent(item.icon as AgentToolIconKey | undefined)
}

/**
 * 节点耗时文案：仅非运行中且有有效耗时（>= 0）时展示，运行中不显示。
 * @param item 时间线节点
 * @returns 时长文案；不展示时返回空串
 */
function durationOf(item: ThoughtItem): string {
  if (item.status === 'loading') return ''
  if (item.durationMs === undefined || item.durationMs === null) return ''
  if (!Number.isFinite(item.durationMs) || item.durationMs < 0) return ''
  return formatDuration(item.durationMs)
}

/** 圆点颜色映射：键为节点状态，值为 CSS 颜色 */
export interface ThoughtDotColors {
  loading: string
  success: string
  error: string
}

const props = withDefaults(
  defineProps<{
    /** 过程总览（为 null 时不渲染；loading 变体可传一个 thinking 态摘要） */
    summary: ThoughtSummary | null
    /** 时间线节点列表 */
    items: readonly ThoughtItem[]
    /** 节点圆点颜色映射 */
    dotColors: ThoughtDotColors
    /** 是否是不可交互的 loading 占位 */
    loading?: boolean
    /** 是否仅渲染时间线（等价于原 ThoughtChain，无 Thinking 触发器） */
    bare?: boolean
    /** 根节点附加样式类名（承载外部定位，如 va-thinking-loading / va-thinking-summary） */
    variantClass?: string
  }>(),
  { loading: false, bare: false, variantClass: 'va-thinking-summary' },
)

/** 触发器缺省文案（外部 slot 会覆盖） */
const visual = computed(() => resolveThinkingStatusVisual(props.summary?.status ?? 'start'))
/** 触发器默认展示文案：优先使用业务传入的 `summary.label`（如「正在执行：读取文件」「已执行 2 项工具 · 4 秒」），空串回退状态默认文案 */
const triggerLabel = computed(() => props.summary?.label?.trim() || visual.value.defaultLabel)
/** 错误态用固定文案替代正文，复刻 Thinking 的 displayedContent 行为 */
const displayedContent = computed(() =>
  props.summary?.status === 'error' ? '思考过程中出现错误' : (props.summary?.content ?? ''),
)
/** 展开状态（由 summary.defaultExpanded 初始化并同步） */
const isExpanded = ref(Boolean(props.summary?.defaultExpanded))
watch(
  () => props.summary?.defaultExpanded,
  (value) => {
    isExpanded.value = Boolean(value)
  },
)
/** status 变为 end 且 autoCollapse 时自动收起 */
watch(
  () => props.summary?.status,
  (status) => {
    if (status === 'end' && props.summary?.autoCollapse) isExpanded.value = false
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
 * 将节点状态归一化到圆点颜色键。
 * @param item 时间线节点
 * @returns 圆点颜色键
 */
function dotStatus(item: ThoughtItem): ThoughtDotStatus {
  return resolveThoughtStatusVisual(item.status)
}

/**
 * 取节点圆点的背景色。
 * @param item 时间线节点
 * @returns CSS 颜色字符串
 */
function dotColor(item: ThoughtItem): string {
  return props.dotColors[dotStatus(item)]
}

/**
 * 节点状态图标：加载中转圈 / 成功对勾 / 失败叉号。
 * @param item 思考链节点
 * @returns lucide 图标组件
 */
function statusIconOf(item: ThoughtItem): LucideIcon {
  return dotStatus(item) === 'error' ? CircleX : Check
}

/**
 * 切换单个可展开节点的展开态。
 * @param id 节点 id
 */
function toggleNode(id: string): void {
  const index = activeNames.value.indexOf(id)
  if (index >= 0) activeNames.value.splice(index, 1)
  else activeNames.value.push(id)
}

/** 默认展开节点的 name 集合（复刻 ThoughtChain 的 isDefaultExpand） */
const defaultActiveNames = computed(() =>
  props.items.filter((item) => item.isCanExpand && item.isDefaultExpand).map((item) => item.id),
)
const activeNames = ref<string[]>([...defaultActiveNames.value])
watch(defaultActiveNames, (names) => {
  activeNames.value = [...names]
})

/** 根样式：注入 button-width / animation-duration / 内容宽度，对齐 Thinking 的 CSS 变量 */
const rootStyle = computed(() => ({
  '--elx-thinking-button-width': 'fit-content',
  '--elx-thinking-animation-duration': '0.2s',
  '--elx-thinking-content-wrapper-width': '100%',
  '--elx-thinking-content-wrapper-background-color': 'var(--bg-inset)',
  '--elx-thinking-content-wrapper-color': 'var(--text)',
}))
</script>

<template>
  <div
    v-if="bare || summary"
    :class="[bare ? 'elx-thought-chain-root' : 'elx-thinking', variantClass]"
    :style="bare ? undefined : rootStyle"
  >
    <button
      v-if="!bare"
      type="button"
      class="elx-thinking__trigger"
      :class="[
        `elx-thinking__trigger--${summary?.status}`,
        loading ? 'elx-thinking__trigger--disabled' : '',
      ]"
      :disabled="loading"
      @click="toggleExpand"
    >
      <span class="elx-thinking__status-icon">
        <LoaderCircle
          v-if="visual.icon === 'loading'"
          class="elx-thinking__icon-center is-loading"
          :class="{ 'is-spinning': visual.spinning }"
          :size="14"
        />
        <Check
          v-else-if="visual.icon === 'success'"
          class="elx-thinking__icon-center elx-thinking__end-color"
          :size="14"
        />
        <CircleX
          v-else-if="visual.icon === 'error'"
          class="elx-thinking__icon-center elx-thinking__error-color"
          :size="14"
        />
        <span v-else class="elx-thinking__icon-center elx-thinking__start-color" aria-hidden="true">
          ●
        </span>
      </span>
      <span class="elx-thinking__label">
        <slot name="label" :status="summary?.status">{{ triggerLabel }}</slot>
      </span>
      <ChevronUp
        v-if="!loading && isExpanded"
        class="elx-thinking__arrow elx-thinking__icon-center"
        :size="12"
      />
      <ChevronDown
        v-else-if="!loading"
        class="elx-thinking__arrow elx-thinking__icon-center"
        :size="12"
      />
    </button>

    <div v-if="showContent" :class="bare ? undefined : 'elx-thinking__content-wrapper'">
      <div :class="bare ? undefined : 'elx-thinking__content'">
        <slot name="content">
          <div class="elx-thought-chain">
            <div class="elx-thought-chain__list">
              <div v-for="item in items" :key="item.id" class="elx-thought-chain__item">
                <div class="elx-thought-chain__rail" aria-hidden="true">
                  <span
                    class="elx-thought-chain__item-dot"
                    :style="{ '--dot-color': dotColor(item) }"
                  >
                    <LoaderCircle
                      v-if="item.status === 'loading'"
                      class="elx-thought-chain__dot-icon is-spinning"
                      :size="10"
                    />
                    <component
                      :is="statusIconOf(item)"
                      v-else
                      class="elx-thought-chain__dot-icon"
                      :size="10"
                    />
                  </span>
                </div>
                <div class="elx-thought-chain__body">
                  <div class="elx-thought-chain__timestamp">{{ item.title }}</div>
                  <div
                    v-if="!item.isCanExpand"
                    class="elx-thought-chain__content elx-thought-chain__content--row"
                  >
                    <component
                      :is="iconOf(item)"
                      class="elx-thought-chain__kind-icon"
                      :size="13"
                      aria-hidden="true"
                    />
                    <span class="elx-thought-chain__main-text">{{ item.thinkTitle }}</span>
                    <span
                      v-if="item.action"
                      class="elx-thought-chain__action"
                      :title="item.action"
                      >{{ item.action }}</span
                    >
                    <span v-if="item.riskTag" class="elx-thought-chain__risk-tag">{{
                      item.riskTag
                    }}</span>
                    <span v-if="durationOf(item)" class="elx-thought-chain__duration tabular">{{
                      durationOf(item)
                    }}</span>
                  </div>
                  <div v-else class="elx-thought-chain__expandable">
                    <button
                      type="button"
                      class="elx-thought-chain__toggle"
                      :aria-expanded="activeNames.includes(item.id)"
                      @click="toggleNode(item.id)"
                    >
                      <span class="elx-thought-chain__header">
                        <component
                          :is="iconOf(item)"
                          class="elx-thought-chain__kind-icon"
                          :size="13"
                          aria-hidden="true"
                        />
                        <span class="elx-thought-chain__main-text">{{ item.thinkTitle }}</span>
                        <span
                          v-if="item.action"
                          class="elx-thought-chain__action"
                          :title="item.action"
                          >{{ item.action }}</span
                        >
                        <span v-if="item.riskTag" class="elx-thought-chain__risk-tag">{{
                          item.riskTag
                        }}</span>
                        <span v-if="durationOf(item)" class="elx-thought-chain__duration tabular">{{
                          durationOf(item)
                        }}</span>
                      </span>
                      <ChevronUp
                        v-if="activeNames.includes(item.id)"
                        class="elx-thought-chain__arrow"
                        :size="12"
                      />
                      <ChevronDown v-else class="elx-thought-chain__arrow" :size="12" />
                    </button>
                    <div v-if="activeNames.includes(item.id)" class="elx-thought-chain__content">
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
/* Thinking 触发器与内容区（复刻 elx-thinking 基础样式 + 外部 va-thinking 覆盖） */
.elx-thinking {
  font-family: var(--font-sans);
  margin: 0;
}
.elx-thinking__trigger {
  display: flex;
  align-items: center;
  height: 100%;
  gap: 8px;
  width: var(--elx-thinking-button-width);
  padding: 5px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  cursor: pointer;
  margin-bottom: 0;
  color: var(--text-strong);
  font-size: var(--text-xs);
  max-width: 100%;
}
.elx-thinking__trigger:hover {
  background: var(--bg-hover);
}
.elx-thinking__trigger:disabled {
  cursor: not-allowed;
  opacity: 1;
}
.elx-thinking__trigger--disabled {
  cursor: not-allowed;
}
.elx-thinking__icon-center {
  flex: 0 0 auto;
  display: block;
}
.elx-thinking__start-color {
  color: var(--warning);
}
.elx-thinking__end-color {
  color: var(--success);
}
.is-loading {
  color: var(--brand);
}
.is-spinning {
  animation: va-thinking-spin 1s linear infinite;
}
.elx-thinking__error-color {
  color: var(--danger);
}
.elx-thinking__status-icon {
  font-size: 1.2em;
}
.elx-thinking__label {
  color: var(--text-strong);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.elx-thinking__arrow {
  margin-left: auto;
  color: var(--text-faint);
  transition: transform 0.2s;
}
.elx-thinking__content-wrapper {
  box-sizing: border-box;
  min-width: 0;
}
.elx-thinking__content {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
}

/* ThoughtChain 时间线：细轨道 + 状态点 + 类型图标（原生实现，对齐 SessionThoughtChain） */
.elx-thought-chain {
  font-family: var(--font-sans);
  padding: 2px 0 0;
}
.elx-thought-chain__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.elx-thought-chain__item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
/* 轨道列：状态点固定 16px，竖线贯穿相邻节点 */
.elx-thought-chain__rail {
  position: relative;
  flex: 0 0 16px;
  width: 16px;
  display: flex;
  justify-content: center;
  align-self: stretch;
  padding-top: 4px;
}
.elx-thought-chain__rail::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--line-subtle);
}
.elx-thought-chain__item:first-child .elx-thought-chain__rail::before {
  top: 12px;
}
.elx-thought-chain__item:last-child .elx-thought-chain__rail::before {
  bottom: calc(100% - 12px);
}
.elx-thought-chain__item:only-child .elx-thought-chain__rail::before {
  display: none;
}
.elx-thought-chain__item-dot {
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
.elx-thought-chain__dot-icon {
  display: block;
  flex-shrink: 0;
}
.elx-thought-chain__body {
  flex: 1 1 auto;
  min-width: 0;
  padding: 1px 0;
}
/* 时间戳保留为节点正文上方的次级小字 */
.elx-thought-chain__timestamp {
  font-size: var(--text-xs);
  color: var(--text-faint);
  line-height: 1.45;
  margin-bottom: 2px;
}
/* 节点标题行（图标 + 标题 + 动作摘要 + 风险标签）：自有类名，不依赖 el-* 覆盖 */
.elx-thought-chain__header {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  flex: 1 1 auto;
  padding-right: 8px;
}
.elx-thought-chain__content--row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-family: var(--font-sans);
  line-height: 1.5;
  max-height: none;
  overflow: visible;
  white-space: normal;
}
.elx-thought-chain__kind-icon {
  flex: 0 0 auto;
  display: block;
  color: var(--text-muted);
}
.elx-thought-chain__main-text {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.elx-thought-chain__action {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
}
.elx-thought-chain__risk-tag {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--warning);
  color: var(--warning);
  font-size: var(--text-2xs);
  line-height: 1.4;
  white-space: nowrap;
}
.elx-thought-chain__duration {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  white-space: nowrap;
}
/* 可展开节点：原生 button 触发器 + 裸文字详情，去掉 collapse 边框与背景盒 */
.elx-thought-chain__expandable {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  max-width: 100%;
}
.elx-thought-chain__toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: auto;
  min-width: 0;
  min-height: 22px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  font-size: var(--text-sm);
  line-height: 1.5;
  color: var(--text);
  border-radius: var(--radius-xs);
}
.elx-thought-chain__toggle:hover {
  color: var(--text-strong);
}
.elx-thought-chain__toggle:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
.elx-thought-chain__arrow {
  flex: 0 0 auto;
  color: var(--text-faint);
}
@media (prefers-reduced-motion: reduce) {
  .is-spinning {
    animation: none;
  }
  .elx-thinking__arrow {
    transition: none;
  }
}
.elx-thought-chain__content {
  margin-top: 4px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text);
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
  flex: 1 1 100%;
}

@keyframes va-thinking-spin {
  from {
    transform: rotate(0);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
