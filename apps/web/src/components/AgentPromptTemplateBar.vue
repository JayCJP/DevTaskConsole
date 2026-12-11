<script setup lang="ts">
/**
 * 预设提示词模板快捷栏与全部模板弹层（输入 `/` 或点击「全部模板」唤起）。
 * 根据当前输入框已附着的需求上下文卡动态排前最贴合的 3 个快捷项，
 * 右侧固定「全部模板」入口避免窄屏裁切，支持 ↑/↓/Enter/Esc 与点击外部关闭。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Close, DocumentCopy, Search } from '@element-plus/icons-vue'
import type { AgentPromptTemplate, StoryContextCard } from '@devtask/shared'
import { rankPromptTemplates } from '../utils/agent-catalog'

const props = defineProps<{
  templates: readonly AgentPromptTemplate[]
  stagedCards: readonly StoryContextCard[]
  open: boolean
  disabled?: boolean
  hideQuickStrip?: boolean
}>()

const emit = defineEmits<{
  (e: 'apply', template: AgentPromptTemplate): void
  (e: 'toggle-open'): void
  (e: 'close'): void
}>()

const query = ref('')
const highlightedIndex = ref(0)
const popRef = ref<HTMLElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)

const rankedTemplates = computed(() => rankPromptTemplates(props.templates, props.stagedCards))

/** 单行最多呈现 3 个高相关快捷模板，确保 1280px 下与「全部模板」同屏可见不拥挤 */
const quickTemplates = computed(() => rankedTemplates.value.slice(0, 3))

const filteredTemplates = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return rankedTemplates.value
  return rankedTemplates.value.filter(
    (tpl) =>
      tpl.title.toLowerCase().includes(q) ||
      tpl.summary.toLowerCase().includes(q) ||
      tpl.category.toLowerCase().includes(q) ||
      tpl.toolNames.some((name) => name.toLowerCase().includes(q)),
  )
})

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

watch(query, () => {
  highlightedIndex.value = 0
})

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>('.tpl-item.highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onSearchKeydown(event: KeyboardEvent): void {
  const list = filteredTemplates.value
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
    if (picked) emit('apply', picked)
  }
}
</script>

<template>
  <div v-if="templates.length > 0" class="tpl-wrap">
    <!-- 全部模板弹层 -->
    <div v-if="open" ref="popRef" class="tpl-pop" role="dialog" aria-label="快捷提示词模板库">
      <div class="tpl-pop-head">
        <el-icon class="tpl-search-icon"><Search /></el-icon>
        <input
          ref="searchInputRef"
          v-model="query"
          type="text"
          class="tpl-search-input"
          aria-label="搜索提示词模板"
          placeholder="搜索模板名称、领域或工具名（↑↓ 选择，Enter 预填）…"
          @keydown="onSearchKeydown"
        />
        <button type="button" class="tpl-close-btn" aria-label="关闭模板库" @click="emit('close')">
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <div ref="listRef" class="tpl-list">
        <div v-if="filteredTemplates.length === 0" class="tpl-empty">未找到匹配的提示词模板。</div>
        <button
          v-for="(tpl, idx) in filteredTemplates"
          :key="tpl.id"
          type="button"
          class="tpl-item"
          :class="{ highlighted: idx === highlightedIndex }"
          :disabled="disabled"
          @mouseenter="highlightedIndex = idx"
          @click="emit('apply', tpl)"
        >
          <div class="tpl-item-head">
            <strong>{{ tpl.title }}</strong>
            <span class="tpl-cat">{{ tpl.category }}</span>
            <span class="tpl-risk" :class="tpl.requiresApproval ? 'is-warn' : 'is-ok'">
              {{ tpl.requiresApproval ? '含审批动作' : '纯只读 / 自动' }}
            </span>
          </div>
          <p class="tpl-summary">{{ tpl.summary }}</p>
          <div class="tpl-tools-row">
            <code v-for="tName in tpl.toolNames" :key="tName" class="mono tpl-tool-tag">{{
              tName
            }}</code>
          </div>
        </button>
      </div>

      <div class="tpl-pop-foot">点击后预填至输入框并自动选中首个 [占位符]，支持改写后再发送</div>
    </div>

    <!-- 输入框上方单行快捷模板条：空会话时隐藏重复胶囊（仅留「全部模板 (/)」） -->
    <div class="tpl-bar" :class="{ 'is-compact': hideQuickStrip }" aria-label="常用提示词模板">
      <div v-if="!hideQuickStrip" class="tpl-strip">
        <span class="tpl-strip-label">快捷模板</span>
        <button
          v-for="tpl in quickTemplates"
          :key="tpl.id"
          type="button"
          class="tpl-pill"
          :disabled="disabled"
          :title="`${tpl.summary}（${tpl.requiresApproval ? '含审批动作' : '纯只读/自动'} · 点击预填到输入框）`"
          @click="emit('apply', tpl)"
        >
          <span
            class="tpl-dot"
            :class="tpl.requiresApproval ? 'is-warn' : 'is-ok'"
            aria-hidden="true"
          />
          <span class="tpl-pill-title">{{ tpl.title }}</span>
          <span class="sr-only">{{ tpl.requiresApproval ? '（含审批动作）' : '（纯只读）' }}</span>
        </button>
      </div>
      <span v-else class="tpl-strip-hint">点击上方推荐模板或键入 / 打开完整模板库</span>

      <button
        type="button"
        class="tpl-more-btn"
        :class="{ active: open }"
        :disabled="disabled"
        title="查看全部提示词模板（在输入框键入 / 也可唤起）"
        @mousedown.stop
        @click="emit('toggle-open')"
      >
        <el-icon><DocumentCopy /></el-icon>
        <span>全部模板 (/)</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.tpl-wrap {
  position: relative;
}

.tpl-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tpl-strip {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;
}
.tpl-strip::-webkit-scrollbar {
  display: none;
}

.tpl-strip-label,
.tpl-strip-hint {
  font-size: var(--text-xs);
  color: var(--text-faint);
  white-space: nowrap;
  flex-shrink: 0;
}
.tpl-strip-hint {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tpl-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text);
  font-size: var(--text-xs);
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    border-color 0.12s,
    color 0.12s,
    background 0.12s;
}
.tpl-pill:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--bg-hover);
}
.tpl-pill:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tpl-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  flex-shrink: 0;
}
.tpl-dot.is-ok {
  background: var(--success);
}
.tpl-dot.is-warn {
  background: var(--warning);
}

.tpl-more-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}
.tpl-more-btn:hover:not(:disabled),
.tpl-more-btn.active {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--brand-soft);
}
.tpl-more-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tpl-pop {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: 26;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}

.tpl-pop-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.tpl-search-icon {
  color: var(--text-faint);
}

.tpl-search-input {
  flex: 1;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-strong);
  font-size: var(--text-sm);
}
.tpl-search-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.tpl-close-btn {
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
.tpl-close-btn:hover {
  background: var(--bg-hover);
  color: var(--text-strong);
}

.tpl-list {
  max-height: 280px;
  overflow-y: auto;
}

.tpl-empty {
  padding: 16px 12px;
  color: var(--text-muted);
  font-size: var(--text-sm);
  text-align: center;
}

.tpl-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tpl-item:last-child {
  border-bottom: 0;
}
.tpl-item.highlighted,
.tpl-item:hover:not(:disabled) {
  background: var(--bg-hover);
}

.tpl-item-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tpl-item-head strong {
  color: var(--text-strong);
  font-size: var(--text-sm);
}

.tpl-cat {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.tpl-risk {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: var(--text-xs);
  font-weight: 500;
}
.tpl-risk::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.tpl-risk.is-ok {
  background: var(--success-soft);
  color: var(--success);
  border-color: color-mix(in oklch, var(--success) 38%, transparent);
}
.tpl-risk.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in oklch, var(--warning) 40%, transparent);
}

.tpl-summary {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.tpl-item.highlighted .tpl-summary,
.tpl-item:hover .tpl-summary {
  color: var(--text);
}

.tpl-tools-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tpl-tool-tag {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.tpl-pop-foot {
  padding: 6px 12px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.mono {
  font-family: var(--font-mono);
}
</style>
