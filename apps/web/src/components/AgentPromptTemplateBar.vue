<script setup lang="ts">
/**
 * 预设提示词模板快捷栏与全部模板弹层（输入 `/` 或点击「全部模板」唤起）。
 * 根据当前输入框已附着的需求上下文卡动态排前最贴合的 3 个快捷项，
 * 右侧固定「全部模板」入口避免窄屏裁切，支持 ↑/↓/Enter/Esc 与点击外部关闭。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Close, DocumentCopy, Search } from '@element-plus/icons-vue'
import type { AgentPromptTemplate, StoryContextCard } from '@devtask/shared'
import {
  AGENT_SLASH_COMMANDS,
  rankPromptTemplates,
  type AgentSlashCommandItem,
} from '../utils/agent-catalog'

const props = defineProps<{
  templates: readonly AgentPromptTemplate[]
  stagedCards: readonly StoryContextCard[]
  open: boolean
  disabled?: boolean
  busy?: boolean
  canCompact?: boolean
  canClear?: boolean
  hideQuickStrip?: boolean
}>()

const emit = defineEmits<{
  (e: 'apply', template: AgentPromptTemplate): void
  (e: 'run-command', commandId: AgentSlashCommandItem['id']): void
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

const filteredCommands = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return AGENT_SLASH_COMMANDS
  return AGENT_SLASH_COMMANDS.filter(
    (cmd) =>
      cmd.command.toLowerCase().includes(q) ||
      cmd.aliases.some((alias) => alias.toLowerCase().includes(q)) ||
      cmd.labelZh.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q),
  )
})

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

function isCommandDisabled(cmd: AgentSlashCommandItem): boolean {
  if (props.disabled || props.busy) return true
  if (cmd.id === 'compact') return props.canCompact === false
  if (cmd.id === 'clear') return props.canClear === false
  return false
}

const totalSelectableItems = computed(
  () => filteredCommands.value.length + filteredTemplates.value.length,
)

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
  const total = totalSelectableItems.value
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (total === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value + 1) % total
    scrollHighlightedIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value - 1 + total) % total
    scrollHighlightedIntoView()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const cmdCount = filteredCommands.value.length
    if (highlightedIndex.value < cmdCount) {
      const cmd = filteredCommands.value[highlightedIndex.value]
      if (cmd && !isCommandDisabled(cmd)) emit('run-command', cmd.id)
      return
    }
    const picked =
      filteredTemplates.value[highlightedIndex.value - cmdCount] ?? filteredTemplates.value[0]
    if (picked) emit('apply', picked)
  }
}
</script>

<template>
  <div class="tpl-wrap">
    <!-- 全部指令与模板弹层 -->
    <div v-if="open" ref="popRef" class="tpl-pop" role="dialog" aria-label="会话指令与提示词模板库">
      <div class="tpl-pop-head">
        <el-icon class="tpl-search-icon"><Search /></el-icon>
        <input
          ref="searchInputRef"
          v-model="query"
          type="text"
          class="tpl-search-input"
          aria-label="搜索会话指令或提示词模板"
          placeholder="搜索 /clear、/compact 或提示词模板（↑↓ 选择，Enter 执行或预填）…"
          @keydown="onSearchKeydown"
        />
        <button
          type="button"
          class="tpl-close-btn"
          aria-label="关闭指令与模板库"
          @click="emit('close')"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <div ref="listRef" class="tpl-list">
        <template v-if="filteredCommands.length > 0">
          <div class="tpl-section-label">会话控制指令</div>
          <button
            v-for="(cmd, idx) in filteredCommands"
            :key="cmd.id"
            type="button"
            class="tpl-item tpl-cmd-item"
            :class="{ highlighted: idx === highlightedIndex }"
            :disabled="isCommandDisabled(cmd)"
            @mouseenter="highlightedIndex = idx"
            @click="!isCommandDisabled(cmd) && emit('run-command', cmd.id)"
          >
            <div class="tpl-item-head">
              <code class="mono tpl-cmd-code">{{ cmd.command }}</code>
              <strong>{{ cmd.labelZh }}</strong>
              <span v-if="cmd.argumentHint" class="tpl-cat">{{ cmd.argumentHint }}</span>
              <span class="tpl-risk is-cmd">本地指令</span>
            </div>
            <p class="tpl-summary">{{ cmd.description }}</p>
          </button>
        </template>

        <div v-if="filteredTemplates.length > 0" class="tpl-section-label">快捷提示词模板</div>
        <div v-if="totalSelectableItems === 0" class="tpl-empty">
          未找到匹配的指令或提示词模板。
        </div>
        <button
          v-for="(tpl, idx) in filteredTemplates"
          :key="tpl.id"
          type="button"
          class="tpl-item"
          :class="{ highlighted: filteredCommands.length + idx === highlightedIndex }"
          :disabled="disabled"
          @mouseenter="highlightedIndex = filteredCommands.length + idx"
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

      <div class="tpl-pop-foot">
        可直接输入 /clear 清空或 /compact 压缩上下文；模板点击后预填至输入框
      </div>
    </div>

    <!-- 输入框上方单行快捷模板条：空会话时隐藏重复胶囊（仅留「指令 / 模板 (/)」） -->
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
      <span v-else class="tpl-strip-hint"
        >支持 /clear 清空、/compact 压缩，或键入 / 打开指令与模板库</span
      >

      <button
        type="button"
        class="tpl-more-btn"
        :class="{ active: open }"
        :disabled="disabled"
        title="查看会话指令 (/clear, /compact) 与提示词模板（在输入框键入 / 也可唤起）"
        @mousedown.stop
        @click="emit('toggle-open')"
      >
        <el-icon><DocumentCopy /></el-icon>
        <span>指令 / 模板 (/)</span>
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
.tpl-risk.is-cmd {
  background: var(--brand-soft);
  color: var(--brand);
  border-color: color-mix(in oklch, var(--brand) 38%, transparent);
}

.tpl-section-label {
  padding: 6px 12px 4px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-faint);
  background: var(--bg-raised);
  border-bottom: 1px solid var(--line-subtle);
}

.tpl-cmd-code {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-xs);
  font-weight: 600;
}

.tpl-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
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
