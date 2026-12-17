<script setup lang="ts">
/**
 * 小熊 Agent 结构化内容块：用 @openuidev/vue-lang 的 Renderer 把 OpenUI Lang 流式渲染为受控组件。
 *
 * - 仅负责渲染与转发组件动作，不持有业务状态；
 * - `isStreaming` 在 SSE 流关闭前为 true，用于禁用流式期间的交互；
 * - `action` 事件上抛给父级（AgentView），由父级复用既有审批决策链路。
 */
import { Renderer } from '@openuidev/vue-lang'
import type { ActionEvent } from '@openuidev/vue-lang'
import { openuiLibrary } from '../../lib/openui/library'

const props = defineProps<{
  /** 后端下发的 OpenUI Lang 片段（按 blockId 累积后的完整文本） */
  text: string
  /** SSE 流是否仍在推送；流式期间禁用交互 */
  isStreaming: boolean
}>()

const emit = defineEmits<{
  /** 组件触发的动作（如审批卡确认/拒绝），交由父级走既有链路 */
  (e: 'action', event: ActionEvent): void
}>()

/**
 * 转发 Renderer 组件动作给父级。
 * @param event Renderer 抛出的动作事件
 * @returns 无返回值
 */
function handleAction(event: ActionEvent): void {
  emit('action', event)
}
</script>

<template>
  <div class="va-openui-block">
    <Renderer
      :response="props.text"
      :library="openuiLibrary"
      :is-streaming="props.isStreaming"
      @action="handleAction"
    />
  </div>
</template>

<style scoped>
.va-openui-block {
  margin: 6px 0;
  text-align: left;
  min-width: 0;
  max-width: 100%;
}

/* Renderer 生成的节点不在本组件 scope 内，用 deep 选择器约束宽度：
   表格/长文本在窄屏下必须能被父级压缩并换行，否则会把气泡撑出横向滚动条。 */
.va-openui-block :deep(.openui-stack) {
  min-width: 0;
  max-width: 100%;
}
.va-openui-block :deep(.openui-text) {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.va-openui-block :deep(.openui-table) {
  width: 100%;
  max-width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.va-openui-block :deep(.openui-table th),
.va-openui-block :deep(.openui-table td) {
  padding: 6px 9px;
  border: 1px solid var(--line-subtle);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.va-openui-block :deep(.openui-table th) {
  background: var(--bg-inset);
  color: var(--text-strong);
  font-weight: 600;
}
.va-openui-block :deep(.openui-story-card),
.va-openui-block :deep(.openui-approval-card),
.va-openui-block :deep(.openui-metric) {
  min-width: 0;
  max-width: 100%;
}
</style>
