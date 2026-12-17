<script setup lang="ts">
/**
 * `@` 文件引用候选弹层（纯展示 + 键盘选择）：
 * 由调用方根据输入框光标前的 `@token` 发起搜索并把候选传入，
 * 组件负责列表渲染、↑/↓ 高亮、Enter/Tab 确认、Esc 关闭。
 * 交互与 SlashCommandMenu 保持一致，选中后由调用方插入纯路径。
 */
import { computed, nextTick, ref, watch } from 'vue'
import type { FileSearchHit } from '../../utils/file-mention'

const props = withDefaults(
  defineProps<{
    /** 过滤后的候选文件 */
    files: readonly FileSearchHit[]
    /** 当前 `@` 之后的查询文本 */
    query: string
    /** 是否展示弹层 */
    open: boolean
    /** 搜索进行中 */
    loading?: boolean
    /** 外部禁用（如正在发送消息） */
    disabled?: boolean
  }>(),
  { loading: false, disabled: false },
)

const emit = defineEmits<{
  /** 选中某个文件（补全到输入框） */
  (e: 'select', file: FileSearchHit): void
  /** 请求关闭弹层（Esc 或点击外部） */
  (e: 'close'): void
}>()

const listRef = ref<HTMLElement | null>(null)
const highlightedIndex = ref(0)
const rootRef = ref<HTMLElement | null>(null)

/** 弹层是否实际展示：已打开且未禁用（允许无候选时展示加载/空态） */
const visible = computed(() => props.open && !props.disabled)
/** 是否展示状态提示（加载中或无候选），用计算属性统一模板分支判断 */
const showState = computed(() => props.loading || props.files.length === 0)
/** 状态提示文案 */
const stateText = computed(() =>
  props.loading ? '搜索中…' : props.query ? '未找到匹配文件' : '继续输入文件名以搜索',
)

// 仅在查询文本变化时把高亮重置回第一项，避免 ↑/↓ 后紧跟的 keyup 把高亮打回第一项
watch(
  () => props.query,
  () => {
    highlightedIndex.value = 0
  },
)

// 候选数量缩减导致高亮越界时钳制到末尾合法项
watch(
  () => props.files.length,
  (length) => {
    if (length === 0) {
      highlightedIndex.value = 0
      return
    }
    if (highlightedIndex.value >= length) highlightedIndex.value = length - 1
  },
)

/** 点击弹层外部关闭 */
function onWindowPointerDown(event: MouseEvent): void {
  if (!props.open) return
  const target = event.target as Node | null
  if (target && rootRef.value && !rootRef.value.contains(target)) emit('close')
}

watch(
  visible,
  (isVisible, _prev, onCleanup) => {
    if (!isVisible) return
    highlightedIndex.value = 0
    window.addEventListener('mousedown', onWindowPointerDown, true)
    onCleanup(() => window.removeEventListener('mousedown', onWindowPointerDown, true))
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
    const el = listRef.value?.querySelector<HTMLElement>('.file-item.highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function moveHighlight(delta: number): void {
  const total = props.files.length
  if (total === 0) return
  highlightedIndex.value = (highlightedIndex.value + delta + total) % total
  scrollHighlightedIntoView()
}

function selectAt(index: number): void {
  const file = props.files[index]
  if (!file) return
  emit('select', file)
}

/**
 * 处理输入框转发的按键：弹层打开且存在候选时拦截 ↑/↓/Enter/Tab/Esc。
 * @param event 原生键盘事件
 * @returns 是否已被弹层消费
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
    if (event.isComposing || props.files.length === 0) return false
    const file = props.files[highlightedIndex.value] ?? props.files[0]
    if (!file) return false
    event.preventDefault()
    emit('select', file)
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
  <div v-if="visible" ref="rootRef" class="file-menu" role="listbox" aria-label="文件引用候选">
    <div class="file-menu-head">
      <span class="file-menu-title">引用文件</span>
      <span class="file-menu-hint">↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
    </div>
    <div ref="listRef" class="file-menu-list">
      <div v-if="showState" class="file-menu-state">{{ stateText }}</div>
      <button
        v-for="(item, idx) in files"
        v-else
        :key="item.displayPath"
        type="button"
        class="file-item"
        :class="{ highlighted: idx === highlightedIndex }"
        role="option"
        :aria-selected="idx === highlightedIndex"
        @mouseenter="highlightedIndex = idx"
        @mousedown.prevent
        @click="selectAt(idx)"
      >
        <span class="file-item-icon mono">{{ item.type === 'directory' ? 'DIR' : 'TXT' }}</span>
        <span class="file-item-path mono">{{ item.displayPath }}</span>
      </button>
    </div>
    <div class="file-menu-foot">选中后插入纯路径，发送时由服务端解析文件内容</div>
  </div>
</template>

<style scoped>
.file-menu {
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

.file-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.file-menu-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
}

.file-menu-hint {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  white-space: nowrap;
}

.file-menu-list {
  max-height: 300px;
  overflow-y: auto;
}

.file-menu-state {
  padding: 12px;
  font-size: var(--text-xs);
  color: var(--text-muted);
  text-align: center;
}

.file-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border: 0;
  border-bottom: 1px solid var(--line-subtle);
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.file-item:last-child {
  border-bottom: 0;
}

.file-item.highlighted,
.file-item:hover {
  background: var(--bg-hover);
}

.file-item-icon {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: var(--radius-xs);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-2xs);
}

.file-item-path {
  font-size: var(--text-sm);
  color: var(--text-strong);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-menu-foot {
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
