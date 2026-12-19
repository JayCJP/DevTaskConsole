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
  line-height: 1.7;
  font-size: var(--text-base);
  color: var(--text);
  text-align: left;
}
/* Text 组件按 Markdown 渲染：补齐标题 / 列表 / 加粗 / 表格 / 代码块样式（对齐正文 Markdown 气泡） */
.va-openui-block :deep(.openui-text p) {
  margin: 0 0 10px;
}
.va-openui-block :deep(.openui-text p:last-child) {
  margin-bottom: 0;
}
.va-openui-block :deep(.openui-text h1),
.va-openui-block :deep(.openui-text h2),
.va-openui-block :deep(.openui-text h3),
.va-openui-block :deep(.openui-text h4) {
  margin: 14px 0 6px;
  font-size: var(--text-md);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-strong);
}
.va-openui-block :deep(.openui-text h1:first-child),
.va-openui-block :deep(.openui-text h2:first-child),
.va-openui-block :deep(.openui-text h3:first-child) {
  margin-top: 0;
}
.va-openui-block :deep(.openui-text h3),
.va-openui-block :deep(.openui-text h4) {
  font-size: var(--text-base);
}
.va-openui-block :deep(.openui-text ul),
.va-openui-block :deep(.openui-text ol) {
  margin: 6px 0 10px;
  padding-left: 20px;
}
.va-openui-block :deep(.openui-text li) {
  margin: 3px 0;
}
.va-openui-block :deep(.openui-text strong) {
  color: var(--text-strong);
  font-weight: 600;
}
.va-openui-block :deep(.openui-text blockquote) {
  margin: 8px 0;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-surface);
  color: var(--text-muted);
}
.va-openui-block :deep(.openui-text table) {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: var(--text-sm);
}
.va-openui-block :deep(.openui-text th),
.va-openui-block :deep(.openui-text td) {
  padding: 6px 8px;
  border: 1px solid var(--line-subtle);
  text-align: left;
}
.va-openui-block :deep(.openui-text th) {
  background: var(--bg-surface);
  color: var(--text-strong);
  font-weight: 600;
}
.va-openui-block :deep(.openui-text a) {
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.va-openui-block :deep(.openui-text pre) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  overflow-x: auto;
  font-size: var(--text-sm);
  line-height: 1.55;
}
.va-openui-block :deep(.openui-text code) {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  font-size: var(--text-xs);
}
.va-openui-block :deep(.openui-text pre code) {
  padding: 0;
  border: 0;
  background: transparent;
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

/* 需求上下文卡（StoryCard）：头部 ID / 标题 / 状态 + 元信息行 */
.va-openui-block :deep(.openui-story-card) {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  text-align: left;
}
.va-openui-block :deep(.openui-story-card__head) {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.va-openui-block :deep(.openui-story-card__id) {
  flex: 0 0 auto;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.va-openui-block :deep(.openui-story-card__title) {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
}
.va-openui-block :deep(.openui-story-card__status) {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.va-openui-block :deep(.openui-story-card__meta) {
  display: flex;
  flex-wrap: wrap;
  gap: 5px 8px;
}
.va-openui-block :deep(.openui-story-card__meta-item) {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 指标（Metric） */
.va-openui-block :deep(.openui-metric) {
  min-width: 0;
  max-width: 100%;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  align-self: flex-start;
}
.va-openui-block :deep(.openui-metric__label) {
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.va-openui-block :deep(.openui-metric__value) {
  color: var(--text-strong);
  font-size: var(--text-md);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.va-openui-block :deep(.openui-metric__hint) {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/* 权限确认卡（ApprovalCard）：头部 / 说明 / 风险色 / 操作按钮 */
.va-openui-block :deep(.openui-approval-card) {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  text-align: left;
}
.va-openui-block :deep(.openui-approval-card__head) {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.va-openui-block :deep(.openui-approval-card__title) {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
}
.va-openui-block :deep(.openui-approval-card__risk) {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  font-size: var(--text-xs);
  text-transform: uppercase;
}
.va-openui-block :deep(.openui-approval-card__risk.is-high) {
  border-color: var(--danger);
  color: var(--danger);
}
.va-openui-block :deep(.openui-approval-card__risk.is-medium) {
  border-color: var(--warning);
  color: var(--warning);
}
.va-openui-block :deep(.openui-approval-card__risk.is-low) {
  border-color: var(--success);
  color: var(--success);
}
.va-openui-block :deep(.openui-approval-card__desc) {
  margin: 0;
  color: var(--text);
  font-size: var(--text-sm);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.va-openui-block :deep(.openui-approval-card__actions) {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
.va-openui-block :deep(.openui-approval-card__btn) {
  padding: 4px 12px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  color: var(--text);
  font-size: var(--text-xs);
  cursor: pointer;
}
.va-openui-block :deep(.openui-approval-card__btn:disabled) {
  opacity: 0.5;
  cursor: not-allowed;
}
.va-openui-block :deep(.openui-approval-card__btn.is-approve) {
  border-color: var(--brand);
  background: var(--brand-soft);
  color: var(--text-strong);
}
.va-openui-block :deep(.openui-approval-card__btn.is-reject:hover) {
  border-color: var(--danger);
  color: var(--danger);
}
</style>
