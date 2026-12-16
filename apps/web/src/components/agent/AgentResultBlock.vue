<script setup lang="ts">
/**
 * 小熊 Agent 助手正文块：把 Markdown 正文渲染为只读 HTML。
 *
 * 组件本身不改动内容，仅承载 `renderMarkdown` 的结果与安全样式，
 * 作为对话流"结果片段"的公共渲染单元（后续 OpenUI Lang 分流时叙述段仍走这里）。
 */
import { renderMarkdown } from '../../utils/markdown'

const props = defineProps<{
  /** 助手回复的原始 Markdown 文本 */
  content: string
}>()
</script>

<template>
  <!-- eslint-disable vue/no-v-html -->
  <div v-if="props.content" class="va-msg-markdown" v-html="renderMarkdown(props.content)" />
  <!-- eslint-enable vue/no-v-html -->
</template>

<style scoped>
.va-msg-markdown {
  line-height: 1.7;
  font-size: var(--text-base);
  color: var(--text);
  word-break: break-word;
  text-align: left;
}

.va-msg-markdown :deep(p) {
  margin: 0 0 10px;
}
.va-msg-markdown :deep(p:last-child) {
  margin-bottom: 0;
}
.va-msg-markdown :deep(h1),
.va-msg-markdown :deep(h2),
.va-msg-markdown :deep(h3),
.va-msg-markdown :deep(h4) {
  margin: 14px 0 6px;
  font-size: var(--text-md);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-strong);
}
.va-msg-markdown :deep(h3),
.va-msg-markdown :deep(h4) {
  font-size: var(--text-base);
}
.va-msg-markdown :deep(ul),
.va-msg-markdown :deep(ol) {
  margin: 6px 0 10px;
  padding-left: 20px;
}
.va-msg-markdown :deep(li) {
  margin: 3px 0;
}
.va-msg-markdown :deep(blockquote) {
  margin: 8px 0;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-surface);
  color: var(--text-muted);
}
.va-msg-markdown :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
}
.va-msg-markdown :deep(th),
.va-msg-markdown :deep(td) {
  padding: 6px 8px;
  border: 1px solid var(--line-subtle);
  text-align: left;
}
.va-msg-markdown :deep(th) {
  background: var(--bg-surface);
  color: var(--text-strong);
  font-weight: 600;
}
.va-msg-markdown :deep(a) {
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.va-msg-markdown :deep(pre) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  overflow-x: auto;
  font-size: var(--text-sm);
  line-height: 1.55;
}
.va-msg-markdown :deep(code) {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  font-size: var(--text-xs);
}
.va-msg-markdown :deep(pre code) {
  padding: 0;
  border: 0;
  background: transparent;
}
</style>
