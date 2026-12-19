<script setup lang="ts">
/**
 * 小熊 Agent 任务片段（后台 / 子代理任务 card）：
 * 细条卡片：状态图标 + 标题 + 状态文案；存在 `detail` 时可展开查看详情。
 */
import { computed, ref } from 'vue'
import { Check, ChevronDown, ChevronUp, CircleX, LoaderCircle, MinusCircle } from '@lucide/vue'
import type { AgentTaskPart, AgentTaskPartStatus } from '@devtask/shared'

const props = defineProps<{
  /** 任务片段 */
  part: AgentTaskPart
}>()

/** 任务状态 → 展示文案 */
const STATUS_LABEL: Record<AgentTaskPartStatus, string> = {
  pending: '等待中',
  running: '运行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  killed: '已终止',
}

/** 是否展开详情 */
const expanded = ref(false)

/** 状态图标类型 */
const statusIcon = computed<'loading' | 'success' | 'error' | 'idle'>(() => {
  const status = props.part.status
  if (status === 'running' || status === 'pending') return 'loading'
  if (status === 'completed') return 'success'
  if (status === 'failed' || status === 'killed') return 'error'
  return 'idle'
})

/** 状态文案 */
const statusLabel = computed(() => STATUS_LABEL[props.part.status] ?? props.part.status)

/** 标题：空标题时回退 taskId */
const titleText = computed(() => props.part.title.trim() || `任务 ${props.part.taskId}`)

/** 是否有可展开的详情 */
const hasDetail = computed(() => Boolean(props.part.detail && props.part.detail.trim()))

/** 切换详情展开态 */
function toggleDetail(): void {
  if (!hasDetail.value) return
  expanded.value = !expanded.value
}
</script>

<template>
  <div class="va-task-part" :class="[`is-${part.status}`]">
    <button
      type="button"
      class="va-task-part__head"
      :class="{ 'is-static': !hasDetail }"
      :disabled="!hasDetail"
      :aria-expanded="hasDetail ? expanded : undefined"
      @click="toggleDetail"
    >
      <LoaderCircle
        v-if="statusIcon === 'loading'"
        class="va-task-part__icon is-spinning"
        :size="14"
        aria-hidden="true"
      />
      <Check
        v-else-if="statusIcon === 'success'"
        class="va-task-part__icon va-task-part__icon--success"
        :size="14"
        aria-hidden="true"
      />
      <CircleX
        v-else-if="statusIcon === 'error'"
        class="va-task-part__icon va-task-part__icon--error"
        :size="14"
        aria-hidden="true"
      />
      <MinusCircle v-else class="va-task-part__icon" :size="14" aria-hidden="true" />
      <span class="va-task-part__title" :title="titleText">{{ titleText }}</span>
      <span class="va-task-part__status">{{ statusLabel }}</span>
      <span v-if="hasDetail" class="va-task-part__toggle" aria-hidden="true">
        <ChevronUp v-if="expanded" :size="12" />
        <ChevronDown v-else :size="12" />
      </span>
    </button>
    <div v-if="hasDetail && expanded" class="va-task-part__detail">{{ part.detail }}</div>
  </div>
</template>

<style scoped>
.va-task-part {
  margin: 4px 0;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  min-width: 0;
  max-width: 100%;
}
.va-task-part__head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 9px;
  border: 0;
  background: transparent;
  color: var(--text-strong);
  font-family: var(--font-sans);
  font-size: var(--text-xs);
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}
.va-task-part__head.is-static,
.va-task-part__head:disabled {
  cursor: default;
}
.va-task-part__head:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.va-task-part__icon {
  flex: 0 0 auto;
  display: block;
  color: var(--text-muted);
}
.va-task-part__icon--success {
  color: var(--success);
}
.va-task-part__icon--error {
  color: var(--danger);
}
.is-running .va-task-part__icon.is-spinning {
  color: var(--brand);
}
.va-task-part__title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-task-part__status {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: var(--text-2xs);
  white-space: nowrap;
}
.va-task-part__toggle {
  flex: 0 0 auto;
  display: inline-flex;
  color: var(--text-faint);
}
.va-task-part__detail {
  padding: 6px 9px 8px 29px;
  border-top: 1px solid var(--line-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow: auto;
}
.is-spinning {
  animation: va-task-spin 1s linear infinite;
}
@keyframes va-task-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .is-spinning {
    animation: none;
  }
}
</style>
