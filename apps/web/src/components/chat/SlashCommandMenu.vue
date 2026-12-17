<script setup lang="ts">
/**
 * 斜杠命令候选弹层（纯展示 + 键盘选择）：
 * 由调用方根据输入框光标前的 `/token` 计算过滤后的候选列表并传入，
 * 组件只负责列表渲染、↑/↓ 高亮、Enter/Tab 确认、Esc 关闭。
 * 兼容命令名含连字符、冒号与中文（ACP 下发的 Skill 名称）。
 */
import { computed, nextTick, ref, watch } from 'vue'
import type { AcpAvailableCommand } from '../../utils/acp-events'
import { splitCommandHighlight, type SlashCommandMatch } from '../../utils/slash-command'

const props = withDefaults(
  defineProps<{
    /** 过滤后的候选命令 */
    matches: readonly SlashCommandMatch[]
    /** 当前 `/` 之后的查询文本，用于高亮匹配前缀 */
    query: string
    /** 是否展示弹层 */
    open: boolean
    /** 外部禁用（如正在发送消息） */
    disabled?: boolean
  }>(),
  { disabled: false },
)

const emit = defineEmits<{
  /** 选中某个命令（补全到输入框） */
  (e: 'select', command: AcpAvailableCommand): void
  /** 请求关闭弹层（Esc 或点击外部） */
  (e: 'close'): void
}>()

const listRef = ref<HTMLElement | null>(null)
const highlightedIndex = ref(0)
const rootRef = ref<HTMLElement | null>(null)

/** 弹层是否实际展示：有候选且未禁用 */
const visible = computed(() => props.open && !props.disabled && props.matches.length > 0)

// 仅在查询文本变化（用户继续输入）时把高亮重置回第一项。
// 候选列表因父组件 keyup/光标移动重新计算而生成新数组时，保留当前高亮，
// 否则按 ↑/↓ 后紧跟的 keyup 会把高亮打回第一项，表现为「上下键无法移动」。
watch(
  () => props.query,
  () => {
    highlightedIndex.value = 0
  },
)

// 候选数量缩减导致当前高亮越界时钳制到末尾合法项
watch(
  () => props.matches.length,
  (length) => {
    if (length === 0) {
      highlightedIndex.value = 0
      return
    }
    if (highlightedIndex.value >= length) {
      highlightedIndex.value = length - 1
    }
  },
)

/** 点击弹层外部关闭 */
function onWindowPointerDown(event: MouseEvent): void {
  if (!props.open) return
  const target = event.target as Node | null
  if (target && rootRef.value && !rootRef.value.contains(target)) {
    emit('close')
  }
}

// 仅在弹层实际打开时监听全局点击；关闭或卸载时移除监听
watch(
  visible,
  (isVisible, _prev, onCleanup) => {
    if (!isVisible) return
    highlightedIndex.value = 0
    window.addEventListener('mousedown', onWindowPointerDown, true)
    onCleanup(() => {
      window.removeEventListener('mousedown', onWindowPointerDown, true)
    })
  },
  { immediate: true },
)

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled && props.open) emit('close')
  },
)

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>('.slash-item.highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function moveHighlight(delta: number): void {
  const total = props.matches.length
  if (total === 0) return
  highlightedIndex.value = (highlightedIndex.value + delta + total) % total
  scrollHighlightedIntoView()
}

function selectAt(index: number): void {
  const matched = props.matches[index]
  if (!matched) return
  emit('select', matched.command)
}

/**
 * 处理输入框转发的按键：弹层打开时拦截 ↑/↓/Enter/Tab/Esc。
 * @param event 原生键盘事件
 * @returns 是否已被弹层消费（消费后调用方不应再触发发送等默认行为）
 */
function handleKeydown(event: KeyboardEvent): boolean {
  if (!visible.value) return false
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveHighlight(1)
    return true
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveHighlight(-1)
    return true
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    if (event.isComposing) return false
    const matched = props.matches[highlightedIndex.value] ?? props.matches[0]
    if (!matched) return false
    event.preventDefault()
    emit('select', matched.command)
    return true
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return true
  }
  return false
}

defineExpose({ handleKeydown })
</script>

<template>
  <div v-if="visible" ref="rootRef" class="slash-menu" role="listbox" aria-label="可用斜杠命令">
    <div class="slash-menu-head">
      <span class="slash-menu-title">斜杠命令与技能</span>
      <span class="slash-menu-hint">↑↓ 选择 · Enter / Tab 补全 · Esc 关闭</span>
    </div>
    <div ref="listRef" class="slash-menu-list">
      <button
        v-for="(item, idx) in matches"
        :key="item.command.name"
        type="button"
        class="slash-item"
        :class="{ highlighted: idx === highlightedIndex }"
        role="option"
        :aria-selected="idx === highlightedIndex"
        @mouseenter="highlightedIndex = idx"
        @mousedown.prevent
        @click="selectAt(idx)"
      >
        <span class="slash-item-name">
          <span class="mono slash-command-prefix">/</span
          ><span v-if="splitCommandHighlight(item.command.name, query).matched" class="mono"
            ><span class="slash-item-match">{{
              splitCommandHighlight(item.command.name, query).prefix
            }}</span
            >{{ splitCommandHighlight(item.command.name, query).rest }}</span
          ><span v-else class="mono">{{ item.command.name }}</span>
        </span>
        <span v-if="item.command.inputHint" class="slash-item-hint">{{
          item.command.inputHint
        }}</span>
        <span v-if="item.command.description" class="slash-item-desc">{{
          item.command.description
        }}</span>
      </button>
    </div>
    <div class="slash-menu-foot">命令由当前 ACP 会话下发，选中后回车发送给服务端执行</div>
  </div>
</template>

<style scoped>
.slash-menu {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: 30;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}

.slash-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.slash-menu-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
}

.slash-menu-hint {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  white-space: nowrap;
}

.slash-menu-list {
  max-height: 300px;
  overflow-y: auto;
}

.slash-item {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 8px;
  padding: 7px 12px;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.slash-item:last-child {
  border-bottom: 0;
}

.slash-item.highlighted,
.slash-item:hover {
  background: var(--bg-hover);
}

.slash-item-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
  white-space: nowrap;
}

.slash-command-prefix {
  color: var(--brand);
}

.slash-item-match {
  color: var(--brand);
}

.slash-item-hint {
  padding: 0 5px;
  border-radius: var(--radius-xs);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-2xs);
  white-space: nowrap;
}

.slash-item-desc {
  flex: 1 1 160px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.slash-item.highlighted .slash-item-desc,
.slash-item:hover .slash-item-desc {
  color: var(--text);
}

.slash-menu-foot {
  padding: 6px 12px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.mono {
  font-family: var(--font-mono);
}
</style>
