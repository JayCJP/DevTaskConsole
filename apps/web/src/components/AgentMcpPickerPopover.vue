<script setup lang="ts">
/**
 * MCP 工具快捷引用弹层（`#` 或点击「MCP 工具」按钮唤起）。
 * 支持 7 大领域分类 Tab、中英文关键词检索、键盘 ↑/↓/Enter/Esc 选择与点击外部关闭，
 * 选中后将「中文名 (toolName)」插入到提示词光标处。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Close, Refresh, Search } from '@element-plus/icons-vue'
import type { AgentToolCatalogItem, AgentToolCategory } from '@devtask/shared'
import { AGENT_TOOL_CATEGORY_ORDER, filterMcpTools, toolRiskLabel } from '../utils/agent-catalog'

const props = defineProps<{
  open: boolean
  tools: readonly AgentToolCatalogItem[]
  loading?: boolean
  error?: string
}>()

const emit = defineEmits<{
  (e: 'select', tool: AgentToolCatalogItem): void
  (e: 'close'): void
  (e: 'retry'): void
}>()

const query = ref('')
const activeCategory = ref<AgentToolCategory | 'all'>('all')
const highlightedIndex = ref(0)
const popRef = ref<HTMLElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)

const filteredTools = computed(() => filterMcpTools(props.tools, activeCategory.value, query.value))

const categoryCounts = computed(() => {
  const counts: Record<string, number> = { all: props.tools.length }
  for (const tool of props.tools) {
    counts[tool.category] = (counts[tool.category] ?? 0) + 1
  }
  return counts
})

/** 仅保留非空领域分组 +「全部」，避免 0 计数空分组挤走高频 GitLab / DevOps 入口 */
const visibleCategories = computed(() =>
  AGENT_TOOL_CATEGORY_ORDER.filter(
    (cat) => cat.key === 'all' || (categoryCounts.value[cat.key] ?? 0) > 0,
  ),
)

function onTablistKeydown(event: KeyboardEvent): void {
  const cats = visibleCategories.value
  if (cats.length === 0) return
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
  event.preventDefault()
  const idx = cats.findIndex((c) => c.key === activeCategory.value)
  const delta = event.key === 'ArrowRight' ? 1 : -1
  const next = cats[(idx + delta + cats.length) % cats.length]
  if (next) activeCategory.value = next.key
}

function riskTitle(tool: AgentToolCatalogItem): string {
  if (tool.risk === 'read_auto') return '只读查询，自动放行无需人工审批'
  if (tool.risk === 'local_low') return '本地低风险动作，自动放行无需人工审批'
  return '外部或写操作，执行前会暂停等待人工确认'
}

function onDocumentPointerDown(event: MouseEvent): void {
  if (!props.open) return
  const target = event.target as Node | null
  if (target && popRef.value && !popRef.value.contains(target)) {
    emit('close')
  }
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      query.value = ''
      activeCategory.value = 'all'
      highlightedIndex.value = 0
      void nextTick(() => {
        searchInputRef.value?.focus()
        document.addEventListener('mousedown', onDocumentPointerDown)
        document.addEventListener('keydown', onDocumentKeydown)
      })
    } else {
      document.removeEventListener('mousedown', onDocumentPointerDown)
      document.removeEventListener('keydown', onDocumentKeydown)
    }
  },
)

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentPointerDown)
  document.removeEventListener('keydown', onDocumentKeydown)
})

watch([query, activeCategory], () => {
  highlightedIndex.value = 0
})

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>('.mcp-tool-item.highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onSearchKeydown(event: KeyboardEvent): void {
  const list = filteredTools.value
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (list.length === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value + 1) % list.length
    scrollHighlightedIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value - 1 + list.length) % list.length
    scrollHighlightedIntoView()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const picked = list[highlightedIndex.value] ?? list[0]
    if (picked) emit('select', picked)
  }
}

function riskClass(tool: AgentToolCatalogItem): string {
  if (tool.risk === 'read_auto') return 'is-ok'
  if (tool.risk === 'local_low') return 'is-brand'
  return 'is-warn'
}
</script>

<template>
  <div v-if="open" ref="popRef" class="mcp-pop" role="dialog" aria-label="快捷引用 MCP 工具">
    <div class="mcp-pop-head">
      <el-icon class="mcp-search-icon"><Search /></el-icon>
      <input
        ref="searchInputRef"
        v-model="query"
        type="text"
        class="mcp-search-input"
        aria-label="检索 MCP 工具"
        placeholder="按中文名、工具名或作用检索（↑↓ 选择，Enter 插入光标处）…"
        @keydown="onSearchKeydown"
      />
      <span class="mcp-total mono tabular">{{ filteredTools.length }}/{{ tools.length }}</span>
      <button
        type="button"
        class="mcp-close-btn"
        aria-label="关闭 MCP 工具目录"
        @click="emit('close')"
      >
        <el-icon><Close /></el-icon>
      </button>
    </div>

    <div
      class="mcp-cat-tabs"
      role="tablist"
      aria-label="MCP 工具领域分类"
      @keydown="onTablistKeydown"
    >
      <button
        v-for="cat in visibleCategories"
        :key="cat.key"
        type="button"
        role="tab"
        class="mcp-cat-tab"
        :class="{ active: activeCategory === cat.key }"
        :aria-selected="activeCategory === cat.key"
        @click="activeCategory = cat.key"
      >
        <span>{{ cat.label }}</span>
        <span class="mono tabular mcp-cat-count">{{ categoryCounts[cat.key] ?? 0 }}</span>
      </button>
    </div>

    <div ref="listRef" class="mcp-tool-list">
      <div v-if="loading && tools.length === 0" class="mcp-skeleton-list" aria-busy="true">
        <div v-for="n in 4" :key="n" class="mcp-skeleton-row" />
      </div>
      <div v-else-if="error && tools.length === 0" class="mcp-error-box" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="mcp-retry-btn" @click="emit('retry')">
          <el-icon><Refresh /></el-icon>重试加载
        </button>
      </div>
      <div v-else-if="filteredTools.length === 0" class="mcp-empty">
        没有匹配的 MCP 工具，试试切换「全部」或更换关键词。
      </div>
      <button
        v-for="(tool, idx) in filteredTools"
        :key="tool.name"
        type="button"
        class="mcp-tool-item"
        :class="{ highlighted: idx === highlightedIndex }"
        @mouseenter="highlightedIndex = idx"
        @click="emit('select', tool)"
      >
        <div class="mcp-tool-top">
          <strong class="mcp-tool-zh">{{ tool.labelZh }}</strong>
          <code class="mono mcp-tool-name">{{ tool.name }}</code>
          <span class="mcp-badge" :class="riskClass(tool)" :title="riskTitle(tool)">
            {{ toolRiskLabel(tool.risk) }}
          </span>
        </div>
        <p class="mcp-tool-desc">{{ tool.description }}</p>
        <p v-if="tool.paramHint" class="mcp-tool-params">{{ tool.paramHint }}</p>
      </button>
    </div>
  </div>
</template>

<style scoped>
.mcp-pop {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% + 6px);
  z-index: 25;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.mcp-pop-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.mcp-search-icon {
  color: var(--text-faint);
  flex-shrink: 0;
}

.mcp-search-input {
  flex: 1;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-strong);
  font-size: var(--text-sm);
}
.mcp-search-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.mcp-total {
  font-size: var(--text-xs);
  color: var(--text-faint);
  flex-shrink: 0;
}

.mcp-close-btn {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-grid;
  place-items: center;
}
.mcp-close-btn:hover {
  background: var(--bg-hover);
  color: var(--text-strong);
}

.mcp-cat-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  overflow-x: auto;
  scrollbar-width: none;
}
.mcp-cat-tabs::-webkit-scrollbar {
  display: none;
}

.mcp-cat-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
  cursor: pointer;
}
.mcp-cat-tab:hover {
  background: var(--bg-hover);
  color: var(--text-strong);
}
.mcp-cat-tab.active {
  border-color: var(--brand);
  background: var(--brand-soft);
  color: var(--text-strong);
  font-weight: 600;
}

.mcp-cat-count {
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.mcp-cat-tab.active .mcp-cat-count {
  color: var(--text);
}

.mcp-tool-list {
  max-height: 290px;
  overflow-y: auto;
}

.mcp-skeleton-list {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.mcp-skeleton-row {
  height: 36px;
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
}

.mcp-error-box {
  padding: 14px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--text-sm);
  color: var(--danger);
}

.mcp-retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
  cursor: pointer;
}
.mcp-retry-btn:hover {
  border-color: var(--brand);
}

.mcp-empty {
  padding: 16px 12px;
  color: var(--text-muted);
  font-size: var(--text-sm);
  text-align: center;
}

.mcp-tool-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.mcp-tool-item:last-child {
  border-bottom: 0;
}
.mcp-tool-item.highlighted,
.mcp-tool-item:hover {
  background: var(--bg-hover);
}

.mcp-tool-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
}

.mcp-tool-zh {
  font-size: var(--text-sm);
  color: var(--text-strong);
  white-space: nowrap;
  flex-shrink: 0;
}

.mcp-tool-name {
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mcp-badge {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.mcp-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.mcp-badge.is-ok {
  background: var(--success-soft);
  color: var(--success);
  border-color: color-mix(in oklch, var(--success) 38%, transparent);
}
.mcp-badge.is-brand {
  background: var(--brand-soft);
  color: var(--brand);
  border-color: color-mix(in oklch, var(--brand) 38%, transparent);
}
.mcp-badge.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
}

.mcp-tool-desc {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-muted);
}
.mcp-tool-item.highlighted .mcp-tool-desc,
.mcp-tool-item:hover .mcp-tool-desc {
  color: var(--text);
}

.mcp-tool-params {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.mcp-tool-item.highlighted .mcp-tool-params,
.mcp-tool-item:hover .mcp-tool-params {
  color: var(--text-muted);
}

.mono {
  font-family: var(--font-mono);
}
.tabular {
  font-variant-numeric: tabular-nums;
}
</style>
