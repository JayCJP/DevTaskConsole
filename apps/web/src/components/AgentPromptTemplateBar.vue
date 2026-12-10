<script setup lang="ts">
/**
 * 预设提示词模板快捷栏与全部模板弹层（`/` 或点击「全部模板」唤起）。
 * 根据当前输入框已附着的需求上下文卡动态排前最贴合的 4 个快捷胶囊，
 * 点击后预填至输入框并由父组件自动高亮首个 `[占位符]`，不盲发。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { Close, DocumentCopy, Search } from '@element-plus/icons-vue'
import type { AgentPromptTemplate, StoryContextCard } from '@devtask/shared'
import { rankPromptTemplates } from '../utils/agent-catalog'

const props = defineProps<{
  templates: readonly AgentPromptTemplate[]
  stagedCards: readonly StoryContextCard[]
  open: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'apply', template: AgentPromptTemplate): void
  (e: 'toggle-open'): void
  (e: 'close'): void
}>()

const query = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)

const rankedTemplates = computed(() => rankPromptTemplates(props.templates, props.stagedCards))

const quickTemplates = computed(() => rankedTemplates.value.slice(0, 4))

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

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      query.value = ''
      void nextTick(() => searchInputRef.value?.focus())
    }
  },
)

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (event.key === 'Enter' && filteredTemplates.value.length > 0) {
    event.preventDefault()
    emit('apply', filteredTemplates.value[0]!)
  }
}
</script>

<template>
  <div v-if="templates.length > 0" class="tpl-wrap">
    <!-- 全部模板弹层 -->
    <div v-if="open" class="tpl-pop" role="dialog" aria-label="快捷提示词模板库">
      <div class="tpl-pop-head">
        <el-icon class="tpl-search-icon"><Search /></el-icon>
        <input
          ref="searchInputRef"
          v-model="query"
          type="text"
          class="tpl-search-input"
          placeholder="搜索常见运维/研发模板（点击预填到输入框，可改写 [占位符] 后再发送）…"
          @keydown="onSearchKeydown"
        />
        <button type="button" class="tpl-close-btn" aria-label="关闭模板库" @click="emit('close')">
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <div class="tpl-list">
        <div v-if="filteredTemplates.length === 0" class="tpl-empty">未找到匹配的提示词模板。</div>
        <button
          v-for="tpl in filteredTemplates"
          :key="tpl.id"
          type="button"
          class="tpl-item"
          :disabled="disabled"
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
    </div>

    <!-- 输入框上方单行动态推荐胶囊条 -->
    <div class="tpl-strip" aria-label="常用提示词模板">
      <span class="tpl-strip-label">快捷模板</span>
      <button
        v-for="tpl in quickTemplates"
        :key="tpl.id"
        type="button"
        class="tpl-pill"
        :disabled="disabled"
        :title="`${tpl.summary}（点击预填到输入框）`"
        @click="emit('apply', tpl)"
      >
        <span class="tpl-dot" :class="tpl.requiresApproval ? 'is-warn' : 'is-ok'" />
        <span>{{ tpl.title }}</span>
      </button>

      <button
        type="button"
        class="tpl-more-btn"
        :class="{ active: open }"
        :disabled="disabled"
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

.tpl-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
}

.tpl-strip-label {
  font-size: 11px;
  color: var(--text-faint);
  white-space: nowrap;
  flex-shrink: 0;
}

.tpl-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--bg-surface);
  color: var(--text);
  font-size: 11.5px;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    border-color 0.12s,
    color 0.12s;
}
.tpl-pill:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
}
.tpl-pill:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tpl-dot {
  width: 6px;
  height: 6px;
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
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px dashed var(--line-strong);
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}
.tpl-more-btn:hover:not(:disabled),
.tpl-more-btn.active {
  border-color: var(--brand);
  color: var(--brand);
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
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}

.tpl-pop-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-subtle);
}

.tpl-search-icon {
  color: var(--text-faint);
}

.tpl-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-strong);
  font-size: 12.5px;
}

.tpl-close-btn {
  border: 0;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  padding: 2px;
  display: inline-grid;
  place-items: center;
}
.tpl-close-btn:hover {
  color: var(--text-strong);
}

.tpl-list {
  max-height: 300px;
  overflow-y: auto;
}

.tpl-empty {
  padding: 16px 12px;
  color: var(--text-faint);
  font-size: 12px;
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
  font-size: 12.5px;
}

.tpl-cat {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: 10.5px;
}

.tpl-risk {
  margin-left: auto;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 600;
}
.tpl-risk.is-ok {
  background: var(--success-soft);
  color: var(--success);
}
.tpl-risk.is-warn {
  background: var(--warning-soft);
  color: var(--warning);
}

.tpl-summary {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-muted);
}

.tpl-tools-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tpl-tool-tag {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-inset);
  color: var(--brand);
  font-size: 10.5px;
}

.mono {
  font-family: var(--font-mono);
}
</style>
