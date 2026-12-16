<script setup lang="ts">
/**
 * 小熊 Agent 思考链：原生复刻 vue-element-plus-x 的 `Thinking` + `ThoughtChain`。
 *
 * - Thinking 部分：状态触发器（图标随状态变化、可展开/折叠、结束时按 autoCollapse 收起）
 *   加一个内容区，内容区承载 ThoughtChain 时间线。
 * - ThoughtChain 部分：基于 element-plus 的 Timeline/Collapse 展示可折叠的工具调用步骤，
 *   节点圆点颜色由 dotColors 映射，支持 loading/success/error 三种状态。
 * - `loading` 变体用于消息为空时的占位（不可点击）。
 */
import { computed, ref, watch } from 'vue'
import {
  ArrowUpBold,
  Check,
  CircleCloseFilled,
  Close,
  Loading,
  Opportunity,
  SuccessFilled,
} from '@element-plus/icons-vue'
import {
  ElButton,
  ElCollapse,
  ElCollapseItem,
  ElIcon,
  ElTimeline,
  ElTimelineItem,
} from 'element-plus'
import type {
  AgentThoughtChainItem,
  AgentThinkingSummary,
  ThoughtDotStatus,
} from '../../utils/agent-elx'
import { resolveThinkingStatusVisual, resolveThoughtStatusVisual } from '../../utils/agent-elx'

/** 圆点颜色映射：键为节点状态，值为 CSS 颜色 */
export interface ThoughtDotColors {
  loading: string
  success: string
  error: string
}

const props = withDefaults(
  defineProps<{
    /** 过程总览（为 null 时不渲染；loading 变体可传一个 thinking 态摘要） */
    summary: AgentThinkingSummary | null
    /** 时间线节点列表 */
    items: readonly AgentThoughtChainItem[]
    /** 节点圆点颜色映射 */
    dotColors: ThoughtDotColors
    /** 是否是不可交互的 loading 占位 */
    loading?: boolean
    /** 根节点附加样式类名（承载外部定位，如 va-thinking-loading / va-thinking-summary） */
    variantClass?: string
  }>(),
  { loading: false, variantClass: 'va-thinking-summary' },
)

/** 触发器缺省文案（外部 slot 会覆盖） */
const visual = computed(() => resolveThinkingStatusVisual(props.summary?.status ?? 'start'))
/** 错误态用固定文案替代正文，复刻 Thinking 的 displayedContent 行为 */
const displayedContent = computed(() =>
  props.summary?.status === 'error' ? '思考过程中出现错误' : (props.summary?.content ?? ''),
)

/** 展开状态（由 modelValue 初始化并同步） */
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
function dotStatus(item: AgentThoughtChainItem): ThoughtDotStatus {
  return resolveThoughtStatusVisual(item.status)
}

/**
 * 取节点圆点的背景色。
 * @param item 时间线节点
 * @returns CSS 颜色字符串
 */
function dotColor(item: AgentThoughtChainItem): string {
  return props.dotColors[dotStatus(item)]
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
  <div v-if="summary" :class="['elx-thinking', variantClass]" :style="rootStyle">
    <button
      type="button"
      class="elx-thinking__trigger"
      :class="[
        `elx-thinking__trigger--${summary.status}`,
        loading ? 'elx-thinking__trigger--disabled' : '',
      ]"
      :disabled="loading"
      @click="toggleExpand"
    >
      <span class="elx-thinking__status-icon">
        <el-icon
          v-if="visual.icon === 'loading'"
          class="elx-thinking__icon-center is-loading"
          :class="{ 'is-spinning': visual.spinning }"
        >
          <Loading />
        </el-icon>
        <el-icon
          v-else-if="visual.icon === 'success'"
          class="elx-thinking__icon-center elx-thinking__end-color"
        >
          <SuccessFilled />
        </el-icon>
        <el-icon
          v-else-if="visual.icon === 'error'"
          class="elx-thinking__icon-center elx-thinking__error-color"
        >
          <CircleCloseFilled />
        </el-icon>
        <el-icon v-else class="elx-thinking__icon-center elx-thinking__start-color">
          <Opportunity />
        </el-icon>
      </span>
      <span class="elx-thinking__label">
        <slot name="label" :status="summary.status">{{ visual.defaultLabel }}</slot>
      </span>
      <el-icon
        v-if="!loading"
        class="elx-thinking__arrow elx-thinking__icon-center"
        :class="{ 'elx-thinking__arrow--expanded': isExpanded }"
      >
        <ArrowUpBold />
      </el-icon>
    </button>

    <div v-show="isExpanded && displayedContent" class="elx-thinking__content-wrapper">
      <div class="elx-thinking__content">
        <slot name="content">
          <div class="elx-thought-chain">
            <el-timeline class="va-thought-chain-timeline">
              <el-timeline-item
                v-for="item in items"
                :key="item.id"
                :timestamp="item.title"
                placement="top"
              >
                <template #dot>
                  <div class="elx-thought-chain__item-dot">
                    <el-button
                      class="va-thought-dot"
                      circle
                      size="small"
                      :loading="item.status === 'loading'"
                      :style="{
                        backgroundColor: dotColor(item),
                        borderColor: dotColor(item),
                        '--custom-background-color': dotColor(item),
                        '--custom-border-color': dotColor(item),
                      }"
                    >
                      <template #icon>
                        <el-icon v-if="item.status !== 'loading'">
                          <Close v-if="item.status === 'error'" />
                          <Check v-else />
                        </el-icon>
                      </template>
                    </el-button>
                  </div>
                </template>
                <div v-if="!item.isCanExpand" class="elx-thought-chain__content">
                  {{ item.thinkTitle }}
                </div>
                <el-collapse v-else v-model="activeNames">
                  <el-collapse-item :title="item.thinkTitle" :name="item.id">
                    <div class="elx-thought-chain__content">{{ item.thinkContent }}</div>
                  </el-collapse-item>
                </el-collapse>
              </el-timeline-item>
            </el-timeline>
          </div>
        </slot>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Thinking 触发器与内容区（复刻 elx-thinking 基础样式 + AgentView 的 va-thinking 覆盖） */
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
  height: 100%;
  display: flex;
  align-items: center;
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
  transition: transform 0.2s;
}
.elx-thinking__arrow--expanded {
  transform: rotate(180deg);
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

/* ThoughtChain 时间线（复刻 elx-thought-chain 基础样式 + AgentView 覆盖） */
.elx-thought-chain {
  font-family: var(--font-sans);
}
.elx-thought-chain__item-dot {
  margin: -4px 0 0 -7px;
  position: relative;
}
.elx-thought-chain__item-dot :deep(.el-button) {
  cursor: default;
}
.elx-thought-chain__item-dot :deep(.el-button:active),
.elx-thought-chain__item-dot :deep(.el-button:hover) {
  background-color: var(--custom-background-color) !important;
  border-color: var(--custom-border-color) !important;
}
.elx-thought-chain__item-dot :deep(.el-button .el-icon svg path) {
  fill: #fff;
}
.elx-thought-chain :deep(.el-collapse .el-collapse-item__content) {
  color: var(--text-muted);
  padding: 0;
}
.va-thought-chain-timeline {
  padding: 4px 0 0 6px;
}
.va-thought-chain-timeline :deep(.el-timeline-item) {
  padding-bottom: 10px;
}
.va-thought-chain-timeline :deep(.el-timeline-item:last-child) {
  padding-bottom: 0;
}
.va-thought-chain-timeline :deep(.el-timeline-item__tail) {
  border-left-color: var(--line);
}
.va-thought-chain-timeline :deep(.el-timeline-item__timestamp) {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
  margin-bottom: 3px;
}
.va-thought-chain-timeline :deep(.el-collapse-item__header) {
  height: auto;
  min-height: 24px;
  line-height: 1.45;
  font-size: var(--text-xs);
  color: var(--text-muted);
  text-align: left;
  white-space: normal;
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
