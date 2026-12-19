<script setup lang="ts">
/**
 * 通用深度思考块：流式展开展示思考正文，完成 / 错误 / 中断后自动折叠成一行并可重新展开。
 *
 * - 状态机：`streaming` 默认展开；`streaming → 非 stream` 时按 `autoCollapse` 自动折叠，
 *   仅在单边沿触发；用户手动切换过后不再自动折叠（`userToggled` 守卫）。
 * - 加密思考（`redacted`）不渲染正文与展开箭头，仅提示不可查看（可带耗时）。
 * - 无障碍：触发器为 button + `aria-expanded` / `aria-controls`，内容区 `role="region"`；
 *   scoped 样式内单独声明 `prefers-reduced-motion` 关闭旋转。
 * - 内容区内部维护滚动锚定：用户未上翻时流式自动贴底（与外层会话滚动相互独立）。
 */
import { computed, nextTick, ref, useId, watch } from 'vue'
import { Check, ChevronDown, ChevronUp, CircleX, LoaderCircle } from '@lucide/vue'
import { formatDuration } from '../../utils/format-time'

const props = withDefaults(
  defineProps<{
    /** 思考状态 */
    status: 'streaming' | 'done' | 'error' | 'aborted'
    /** 思考正文（redacted 时为空） */
    content?: string
    /** 是否加密不可展示 */
    redacted?: boolean
    /** 完成耗时（毫秒）；无耗时不传或传 undefined */
    durationMs?: number | undefined
    /** 是否默认展开（缺省：仅 streaming 默认展开、其余折叠；显式 true 时默认展开） */
    defaultExpanded?: boolean
    /** 完成时是否自动折叠 */
    autoCollapse?: boolean
  }>(),
  {
    content: '',
    redacted: false,
    durationMs: undefined,
    defaultExpanded: false,
    autoCollapse: true,
  },
)

/** 无障碍关联 id：同一页面可能存在多块，使用组件实例唯一 id */
const contentId = `reasoning-${useId()}`

/**
 * 初始展开态：仅 `streaming` 默认展开；`done` / `error` / `aborted` 默认折叠。
 * Vue 布尔 prop 缺省会用 false 填充，因此「未传 defaultExpanded」等价于 false，
 * 显式要求历史完成块默认展开时传 `defaultExpanded: true`（如 `status` 在挂载后由外部切换则不受影响）。
 */
const isExpanded = ref<boolean>(props.defaultExpanded || props.status === 'streaming')
/** 用户是否手动切换过展开态（切换后禁止自动折叠，避免覆盖用户意图） */
const userToggled = ref(false)
/** 内容区滚动容器，用于流式贴底 */
const contentRef = ref<HTMLElement | null>(null)
/** 用户是否停留在内容底部附近（上翻后暂停自动滚动） */
const stickToBottom = ref(true)

/** 是否可展开：加密不可查看（始终）或 error/aborted 无正文时不可展开 */
const canExpand = computed(() => {
  if (props.redacted) return false
  if (props.status === 'streaming') return true
  return Boolean(props.content)
})

/** 内容区是否可见（模板直接用 v-if 渲染，避免 v-show 常驻空节点） */
const showContent = computed(() => canExpand.value && isExpanded.value)

/** 触发器状态图标类型 */
const statusIcon = computed<'loading' | 'success' | 'error'>(() => {
  if (props.status === 'streaming') return 'loading'
  if (props.status === 'done') return 'success'
  return 'error'
})

/** 耗时文案（无有效耗时返回空串） */
const durationLabel = computed(() => {
  if (props.durationMs === undefined || props.durationMs === null) return ''
  if (!Number.isFinite(props.durationMs) || props.durationMs < 0) return ''
  if (props.status === 'streaming') return ''
  return formatDuration(props.durationMs)
})

/** 触发器主文案（按「status × redacted」对照表生成） */
const triggerLabel = computed(() => {
  if (props.status === 'streaming') return '深度思考中…'
  if (props.redacted) return '深度思考（内容已加密，不可查看）'
  if (props.status === 'done') {
    const label = durationLabel.value
    return label ? `已深度思考 ${label}` : '已完成深度思考'
  }
  return '思考中断'
})

/**
 * 切换展开 / 折叠；不可展开时忽略。
 */
function toggleExpand(): void {
  if (!canExpand.value) return
  userToggled.value = true
  isExpanded.value = !isExpanded.value
  if (isExpanded.value) {
    stickToBottom.value = true
    void nextTick(scrollToBottom)
  }
}

/** 仅在用户未上翻时，将内容区滚动到底部 */
function scrollToBottom(): void {
  const el = contentRef.value
  if (!el || !stickToBottom.value) return
  el.scrollTop = el.scrollHeight
}

/** 监听用户滚动：贴近底部 24px 内视为跟随 */
function onContentScroll(): void {
  const el = contentRef.value
  if (!el) return
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
}

// 仅在 streaming → 非 streaming 这一条边沿触发自动折叠（done / error / aborted 均适用）
watch(
  () => props.status,
  (next, prev) => {
    if (prev === 'streaming' && next !== 'streaming' && props.autoCollapse && !userToggled.value) {
      isExpanded.value = false
    }
  },
)

// 流式增量到达时跟随到底（用户上翻后暂停）
watch(
  () => props.content,
  () => {
    if (props.status !== 'streaming' || !showContent.value) return
    void nextTick(scrollToBottom)
  },
)
</script>

<template>
  <div
    class="va-reasoning"
    :class="[`is-${status}`, { 'is-redacted': redacted, 'is-expanded': showContent }]"
  >
    <button
      type="button"
      class="va-reasoning__trigger"
      :class="{ 'is-static': !canExpand }"
      :disabled="!canExpand"
      :aria-expanded="canExpand ? showContent : undefined"
      :aria-controls="canExpand ? contentId : undefined"
      @click="toggleExpand"
    >
      <LoaderCircle
        v-if="statusIcon === 'loading'"
        class="va-reasoning__icon is-spinning"
        :size="14"
        aria-hidden="true"
      />
      <Check
        v-else-if="statusIcon === 'success'"
        class="va-reasoning__icon va-reasoning__icon--success"
        :size="14"
        aria-hidden="true"
      />
      <CircleX
        v-else
        class="va-reasoning__icon va-reasoning__icon--error"
        :size="14"
        aria-hidden="true"
      />
      <span class="va-reasoning__label">{{ triggerLabel }}</span>
      <span v-if="redacted && durationLabel" class="va-reasoning__duration tabular">{{
        durationLabel
      }}</span>
      <span v-if="canExpand" class="va-reasoning__toggle-icon" aria-hidden="true">
        <ChevronUp v-if="showContent" :size="12" />
        <ChevronDown v-else :size="12" />
      </span>
    </button>

    <div
      v-if="showContent"
      :id="contentId"
      ref="contentRef"
      class="va-reasoning__content"
      role="region"
      aria-label="深度思考内容"
      tabindex="0"
      @scroll.passive="onContentScroll"
    >
      <div class="va-reasoning__content-track">
        <div class="va-reasoning__text">{{ content }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.va-reasoning {
  font-family: var(--font-sans);
  margin: 4px 0;
  min-width: 0;
  max-width: 100%;
}
.va-reasoning__trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 8px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-family: inherit;
  font-size: var(--text-xs);
  line-height: 1.5;
  cursor: pointer;
}
.va-reasoning__trigger:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-strong);
}
.va-reasoning__trigger:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
.va-reasoning__trigger:disabled,
.va-reasoning__trigger.is-static {
  cursor: default;
}
.va-reasoning__trigger.is-static:hover {
  background: var(--bg-surface);
  color: var(--text-muted);
}
.va-reasoning__icon {
  flex: 0 0 auto;
  display: block;
}
.va-reasoning__icon--success {
  color: var(--success);
}
.va-reasoning__icon--error {
  color: var(--danger);
}
.is-streaming .va-reasoning__icon--loading,
.is-streaming .va-reasoning__icon.is-spinning {
  color: var(--brand);
}
.va-reasoning__label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-muted);
}
.va-reasoning.is-done .va-reasoning__label,
.va-reasoning.is-streaming .va-reasoning__label {
  color: var(--text-strong);
}
.va-reasoning__duration {
  margin-left: auto;
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.va-reasoning__toggle-icon {
  display: inline-flex;
  align-items: center;
  color: var(--text-faint);
  flex: 0 0 auto;
}
.va-reasoning__content {
  margin-top: 6px;
  max-height: 240px;
  overflow: auto;
  border-left: 2px solid var(--line-subtle);
  padding: 2px 0 2px 10px;
  outline: none;
}
.va-reasoning__content:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}
.va-reasoning__text {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-sans);
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--text-muted);
}
.is-spinning {
  animation: va-reasoning-spin 1s linear infinite;
}
@keyframes va-reasoning-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .va-reasoning__icon.is-spinning {
    animation: none;
  }
  .va-reasoning__trigger,
  .va-reasoning__toggle-icon {
    transition: none;
  }
}
</style>
