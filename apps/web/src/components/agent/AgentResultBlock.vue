<script setup lang="ts">
/**
 * 小熊 Agent 助手正文块：把 Markdown 正文渲染为只读 HTML。
 *
 * 组件本身不改动内容，仅承载 `renderMarkdown` 的结果与安全样式，
 * 作为对话流"结果片段"的公共渲染单元（后续 OpenUI Lang 分流时叙述段仍走这里）。
 * 特例：若正文是模型把工具结果原文回显出来的「工具名 + JSON」列表，则改走凹陷区
 * 折叠渲染，避免数万字符的无空白 JSON 把气泡撑出横向滚动条。
 */
import { computed } from 'vue'
import { renderMarkdown } from '../../utils/markdown'
import { isToolResultDump, parseToolResultDump } from '../../utils/tool-result-dump'

const props = defineProps<{
  /** 助手回复的原始 Markdown 文本 */
  content: string
}>()

/** 正文是否为工具结果原文回显 */
const showToolDump = computed(() => isToolResultDump(props.content))
/** 回显拆分为「工具名 + JSON」条目 */
const toolDumpEntries = computed(() =>
  showToolDump.value ? parseToolResultDump(props.content) : [],
)
</script>

<template>
  <!-- 工具结果原文回显：折叠的凹陷区，避免长 JSON 撑破气泡 -->
  <div v-if="showToolDump" class="va-tool-dump">
    <p class="va-tool-dump__hint">以下是本轮工具返回的原始数据（已折叠，可展开查看）：</p>
    <details
      v-for="(entry, index) in toolDumpEntries"
      :key="`${entry.toolName}-${index}`"
      class="va-tool-dump__item"
    >
      <summary class="va-tool-dump__summary">
        <span class="va-tool-dump__name">{{ entry.toolName }}</span>
        <span class="va-tool-dump__size">{{ entry.raw.length.toLocaleString() }} 字符</span>
      </summary>
      <pre class="va-tool-dump__raw">{{ entry.raw }}</pre>
    </details>
  </div>
  <!-- eslint-disable-next-line vue/no-v-html -->
  <div v-else-if="props.content" class="va-msg-markdown" v-html="renderMarkdown(props.content)" />
</template>

<style scoped>
/* 工具结果回显：凹陷的只读数据区，长 JSON 在内部横向滚动，不撑破气泡 */
.va-tool-dump {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.va-tool-dump__hint {
  margin: 0 0 2px;
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.55;
}
.va-tool-dump__item {
  min-width: 0;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
}
.va-tool-dump__summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  cursor: pointer;
  list-style: none;
  font-size: var(--text-xs);
  color: var(--text-body);
}
.va-tool-dump__summary::-webkit-details-marker {
  display: none;
}
.va-tool-dump__summary::before {
  content: '▸';
  color: var(--text-muted);
  font-size: var(--text-sm);
  line-height: 1;
}
.va-tool-dump__item[open] > .va-tool-dump__summary::before {
  content: '▾';
}
.va-tool-dump__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  color: var(--text-strong);
}
.va-tool-dump__size {
  flex: none;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.va-tool-dump__raw {
  margin: 0;
  padding: 8px 10px 10px;
  max-height: 240px;
  overflow: auto;
  border-top: 1px solid var(--line-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--text-body);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-all;
}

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
