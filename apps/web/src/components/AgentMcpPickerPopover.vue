<script setup lang="ts">
/**
 * MCP 工具快捷引用弹层（`#` 或点击「MCP 工具」按钮唤起）。
 * 支持 7 大领域分类 Tab、中英文关键词检索、键盘 ↑/↓/Enter/Esc 选择，
 * 选中后将「中文名 (toolName)」插入到提示词光标处。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { Close, Search } from '@element-plus/icons-vue'
import type { AgentToolCatalogItem, AgentToolCategory } from '@devtask/shared'
import { AGENT_TOOL_CATEGORY_ORDER, filterMcpTools, toolRiskLabel } from '../utils/agent-catalog'

const props = defineProps<{
  open: boolean
  tools: readonly AgentToolCatalogItem[]
  loading?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', tool: AgentToolCatalogItem): void
  (e: 'close'): void
}>()

const query = ref('')
const activeCategory = ref<AgentToolCategory | 'all'>('all')
const highlightedIndex = ref(0)
const searchInputRef = ref<HTMLInputElement | null>(null)

const filteredTools = computed(() => filterMcpTools(props.tools, activeCategory.value, query.value))

const categoryCounts = computed(() => {
  const counts: Record<string, number> = { all: props.tools.length }
  for (const tool of props.tools) {
    counts[tool.category] = (counts[tool.category] ?? 0) + 1
  }
  return counts
})

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      query.value = ''
      activeCategory.value = 'all'
      highlightedIndex.value = 0
      void nextTick(() => searchInputRef.value?.focus())
    }
  },
)

watch([query, activeCategory], () => {
  highlightedIndex.value = 0
})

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
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value - 1 + list.length) % list.length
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
  <div v-if="open" class="mcp-pop" role="dialog" aria-label="快捷引用 MCP 工具">
    <div class="mcp-pop-head">
      <el-icon class="mcp-search-icon"><Search /></el-icon>
      <input
        ref="searchInputRef"
        v-model="query"
        type="text"
        class="mcp-search-input"
        placeholder="按中文名、工具名或作用检索 MCP 工具（↑↓ 选择，Enter 插入光标处）…"
        @keydown="onSearchKeydown"
      />
      <span class="mcp-total mono">{{ filteredTools.length }}/{{ tools.length }}</span>
      <button
        type="button"
        class="mcp-close-btn"
        aria-label="关闭 MCP 工具目录"
        @click="emit('close')"
      >
        <el-icon><Close /></el-icon>
      </button>
    </div>

    <div class="mcp-cat-tabs" role="tablist" aria-label="MCP 工具领域分类">
      <button
        v-for="cat in AGENT_TOOL_CATEGORY_ORDER"
        :key="cat.key"
        type="button"
        role="tab"
        class="mcp-cat-tab"
        :class="{ active: activeCategory === cat.key }"
        :aria-selected="activeCategory === cat.key"
        @click="activeCategory = cat.key"
      >
        <span>{{ cat.label }}</span>
        <span class="mono mcp-cat-count">{{ categoryCounts[cat.key] ?? 0 }}</span>
      </button>
    </div>

    <div class="mcp-tool-list">
      <div v-if="loading && tools.length === 0" class="mcp-empty">正在加载 MCP 工具目录…</div>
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
          <span class="mcp-badge" :class="riskClass(tool)">{{ toolRiskLabel(tool.risk) }}</span>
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
  border-radius: var(--radius-md);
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
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-subtle);
}

.mcp-search-icon {
  color: var(--text-faint);
  flex-shrink: 0;
}

.mcp-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-strong);
  font-size: 12.5px;
}

.mcp-total {
  font-size: 11px;
  color: var(--text-faint);
  flex-shrink: 0;
}

.mcp-close-btn {
  border: 0;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  padding: 2px;
  display: inline-grid;
  place-items: center;
}
.mcp-close-btn:hover {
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
}

.mcp-cat-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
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
  color: var(--brand);
  font-weight: 600;
}

.mcp-cat-count {
  font-size: 10px;
  opacity: 0.78;
}

.mcp-tool-list {
  max-height: 290px;
  overflow-y: auto;
}

.mcp-empty {
  padding: 16px 12px;
  color: var(--text-faint);
  font-size: 12px;
  text-align: center;
}

.mcp-tool-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  padding: 8px 12px;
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
  flex-wrap: wrap;
}

.mcp-tool-zh {
  font-size: 12.5px;
  color: var(--text-strong);
}

.mcp-tool-name {
  font-size: 11px;
  color: var(--brand);
  padding: 0 4px;
  border-radius: 4px;
  background: var(--bg-inset);
}

.mcp-badge {
  margin-left: auto;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 600;
}
.mcp-badge.is-ok {
  background: var(--success-soft);
  color: var(--success);
}
.mcp-badge.is-brand {
  background: var(--brand-soft);
  color: var(--brand);
}
.mcp-badge.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
}

.mcp-tool-desc {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-muted);
}

.mcp-tool-params {
  margin: 0;
  font-size: 11px;
  color: var(--text-faint);
}

.mono {
  font-family: var(--font-mono);
}
</style>
