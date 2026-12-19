<script setup lang="ts">
/**
 * 小熊 Agent 提示片段行（上下文压缩、系统状态、信息提示等非工具类提示）：
 * 低强调提示行；`compacting` 且运行中展示 spinner，完成后保持一行淡显文案。
 */
import { computed } from 'vue'
import { Check, Info, LoaderCircle, TriangleAlert } from '@lucide/vue'
import type { AgentNoticePart } from '@devtask/shared'

const props = defineProps<{
  /** 提示片段 */
  part: AgentNoticePart
}>()

/** 是否进行中（运行中或未带状态） */
const isPending = computed(() => {
  if (props.part.status) return props.part.status === 'pending' || props.part.status === 'running'
  return props.part.kind === 'compacting'
})

/** 是否错误态 */
const isError = computed(() => props.part.status === 'error')

/** 展示文案：空文本时按 kind 给出兜底 */
const text = computed(() => {
  const raw = props.part.text.trim()
  if (raw) return raw
  if (props.part.kind === 'compacting') return '正在压缩上下文…'
  if (props.part.kind === 'status') return '状态更新'
  return '提示'
})
</script>

<template>
  <div
    class="va-notice-row"
    :class="[`is-${part.kind}`, { 'is-pending': isPending, 'is-error': isError }]"
    role="status"
  >
    <LoaderCircle
      v-if="isPending"
      class="va-notice-row__icon is-spinning"
      :size="13"
      aria-hidden="true"
    />
    <TriangleAlert
      v-else-if="isError"
      class="va-notice-row__icon va-notice-row__icon--error"
      :size="13"
      aria-hidden="true"
    />
    <Check
      v-else-if="part.status === 'done'"
      class="va-notice-row__icon"
      :size="13"
      aria-hidden="true"
    />
    <Info v-else class="va-notice-row__icon" :size="13" aria-hidden="true" />
    <span class="va-notice-row__text">{{ text }}</span>
  </div>
</template>

<style scoped>
.va-notice-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 0;
  padding: 2px 0;
  color: var(--text-muted);
  font-family: var(--font-sans);
  font-size: var(--text-xs);
  line-height: 1.5;
  min-width: 0;
}
.va-notice-row__icon {
  flex: 0 0 auto;
  display: block;
  color: var(--text-faint);
}
.va-notice-row.is-pending .va-notice-row__icon {
  color: var(--brand);
}
.va-notice-row__icon--error {
  color: var(--danger);
}
.va-notice-row__text {
  min-width: 0;
  overflow-wrap: anywhere;
}
.is-spinning {
  animation: va-notice-spin 1s linear infinite;
}
@keyframes va-notice-spin {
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
