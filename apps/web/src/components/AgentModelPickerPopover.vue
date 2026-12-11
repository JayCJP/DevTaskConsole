<script setup lang="ts">
/**
 * 中间会话模型选择向上弹层（位于输入台工具栏右侧）。
 * 采用与 @ / # / / 一致的仪表台弹层规范：3 分组（通道默认 / 常用预设 / 自定义模型 ID）、
 * 一句话场景说明、忙态预约下一轮生效提示、最近自定义模型记忆与完整 ↑/↓/Enter/Esc 键盘流。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Check, Close, Cpu } from '@element-plus/icons-vue'
import { defaultAgentModel } from '@devtask/shared'
import { formatModelDisplayName, type AgentModelOption } from '../utils/agent-cards'

const CUSTOM_MODELS_STORAGE_KEY = 'devtask-agent-custom-models'
const MAX_RECENT_CUSTOM_MODELS = 3

const props = defineProps<{
  open: boolean
  models: readonly AgentModelOption[]
  activeModel: string
  pendingModel?: string
  busy?: boolean
  switching?: boolean
  error?: string
  channelSourceHint?: string
}>()

const emit = defineEmits<{
  (e: 'select', modelId: string): void
  (e: 'close'): void
}>()

const popRef = ref<HTMLElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const customModelDraft = ref('')
const highlightedIndex = ref(0)
const recentCustomModels = ref<string[]>(loadRecentCustomModels())

function loadRecentCustomModels(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(CUSTOM_MODELS_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      .slice(0, MAX_RECENT_CUSTOM_MODELS)
  } catch {
    return []
  }
}

function saveRecentCustomModel(modelId: string): void {
  const trimmed = modelId.trim()
  if (!trimmed) return
  const next = [trimmed, ...recentCustomModels.value.filter((id) => id !== trimmed)].slice(
    0,
    MAX_RECENT_CUSTOM_MODELS,
  )
  recentCustomModels.value = next
  try {
    globalThis.localStorage?.setItem(CUSTOM_MODELS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 隐私模式下静默忽略存储异常
  }
}

function removeRecentCustomModel(modelId: string): void {
  const next = recentCustomModels.value.filter((id) => id !== modelId)
  recentCustomModels.value = next
  try {
    globalThis.localStorage?.setItem(CUSTOM_MODELS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 忽略存储异常
  }
}

const defaultOptions = computed(() => props.models.filter((m) => m.group === 'default'))
const presetOptions = computed(() => props.models.filter((m) => m.group === 'preset'))

const customOptions = computed<AgentModelOption[]>(() => {
  const knownIds = new Set(props.models.filter((m) => m.group !== 'custom').map((m) => m.id))
  const mergedIds = new Set<string>()
  for (const m of props.models) {
    if (m.group === 'custom' && !knownIds.has(m.id)) mergedIds.add(m.id)
  }
  for (const id of recentCustomModels.value) {
    if (!knownIds.has(id)) mergedIds.add(id)
  }
  return [...mergedIds].map((id) => ({
    id,
    label: id,
    badge: '自定义',
    description: '手动指定的模型 ID',
    group: 'custom',
  }))
})

const flatOptions = computed<AgentModelOption[]>(() => [
  ...defaultOptions.value,
  ...presetOptions.value,
  ...customOptions.value,
])

const selectedTargetId = computed(
  () => props.pendingModel || props.activeModel || defaultAgentModel,
)
const activeModelLabel = computed(() => formatModelDisplayName(props.activeModel, props.models))
const pendingModelLabel = computed(() =>
  props.pendingModel ? formatModelDisplayName(props.pendingModel, props.models) : '',
)

function optionIndexOf(modelId: string): number {
  return flatOptions.value.findIndex((item) => item.id === modelId)
}

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>('.mdl-item.highlighted')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function pickModel(modelId: string, isCustom = false): void {
  const trimmed = modelId.trim()
  if (!trimmed || props.switching) return
  if (isCustom && !props.models.some((m) => m.group !== 'custom' && m.id === trimmed)) {
    saveRecentCustomModel(trimmed)
  }
  customModelDraft.value = ''
  emit('select', trimmed)
}

function submitCustomModel(): void {
  const trimmed = customModelDraft.value.trim()
  if (!trimmed) return
  pickModel(trimmed, true)
}

function onDocumentPointerDown(event: MouseEvent): void {
  if (!props.open) return
  const target = event.target as Node | null
  if (target && popRef.value && !popRef.value.contains(target)) {
    emit('close')
  }
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  const activeTag = document.activeElement?.tagName
  if (activeTag === 'INPUT') return
  const list = flatOptions.value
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
    const picked = list[highlightedIndex.value]
    if (picked) pickModel(picked.id)
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      const idx = flatOptions.value.findIndex((m) => m.id === selectedTargetId.value)
      highlightedIndex.value = idx >= 0 ? idx : 0
      void nextTick(() => {
        popRef.value?.focus()
        scrollHighlightedIntoView()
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
</script>

<template>
  <div
    v-if="open"
    ref="popRef"
    class="mdl-pop"
    role="dialog"
    aria-label="选择会话模型"
    tabindex="-1"
  >
    <div class="mdl-head">
      <div class="mdl-head-left">
        <el-icon class="mdl-head-icon" aria-hidden="true"><Cpu /></el-icon>
        <strong class="mdl-head-title">会话模型</strong>
        <span v-if="switching" class="mdl-head-meta">切换中…</span>
      </div>
      <button
        type="button"
        class="mdl-close-btn"
        aria-label="关闭模型选择弹层"
        @click="emit('close')"
      >
        <el-icon><Close /></el-icon>
      </button>
    </div>

    <!-- 忙态 / 待审批预约切换提示：说明本轮模型与下一轮生效语义 -->
    <div v-if="busy" class="mdl-busy-note" role="status">
      <span v-if="pendingModel">
        本轮执行中（{{ activeModelLabel }}），已预约下轮切换为
        <strong>{{ pendingModelLabel }}</strong>
      </span>
      <span v-else>
        本轮正在使用 <strong>{{ activeModelLabel }}</strong> 执行，此刻选择将在下一轮生效
      </span>
    </div>

    <div v-if="error" class="mdl-err-note" role="alert">
      {{ error }}
    </div>

    <div ref="listRef" class="mdl-list">
      <!-- 分组 1：通道默认 -->
      <div class="mdl-group-label">通道默认</div>
      <button
        v-for="opt in defaultOptions"
        :key="opt.id"
        type="button"
        class="mdl-item"
        :class="{
          highlighted: optionIndexOf(opt.id) === highlightedIndex,
          'is-selected': selectedTargetId === opt.id,
        }"
        :disabled="switching"
        @mouseenter="highlightedIndex = optionIndexOf(opt.id)"
        @click="pickModel(opt.id)"
      >
        <div class="mdl-item-top">
          <strong class="mdl-item-label">{{ opt.label }}</strong>
          <span v-if="opt.badge" class="mdl-tag">{{ opt.badge }}</span>
          <span v-if="pendingModel === opt.id && busy" class="mdl-pill mdl-pill-brand">
            下轮生效
          </span>
          <el-icon v-else-if="selectedTargetId === opt.id" class="mdl-check" aria-hidden="true">
            <Check />
          </el-icon>
        </div>
        <p class="mdl-item-desc">
          {{ channelSourceHint ? `当前通道：${channelSourceHint}` : opt.description }}
        </p>
      </button>

      <!-- 分组 2：常用预设 -->
      <div class="mdl-group-label">常用预设</div>
      <button
        v-for="opt in presetOptions"
        :key="opt.id"
        type="button"
        class="mdl-item"
        :class="{
          highlighted: optionIndexOf(opt.id) === highlightedIndex,
          'is-selected': selectedTargetId === opt.id,
        }"
        :disabled="switching"
        @mouseenter="highlightedIndex = optionIndexOf(opt.id)"
        @click="pickModel(opt.id)"
      >
        <div class="mdl-item-top">
          <strong class="mdl-item-label">{{ opt.label }}</strong>
          <code class="mono mdl-item-id">{{ opt.id }}</code>
          <span v-if="opt.badge" class="mdl-tag" :class="{ 'is-rec': opt.badge === '综合推荐' }">
            {{ opt.badge }}
          </span>
          <span v-if="pendingModel === opt.id && busy" class="mdl-pill mdl-pill-brand">
            下轮生效
          </span>
          <el-icon v-else-if="selectedTargetId === opt.id" class="mdl-check" aria-hidden="true">
            <Check />
          </el-icon>
        </div>
        <p v-if="opt.description" class="mdl-item-desc">{{ opt.description }}</p>
      </button>

      <!-- 分组 3：自定义模型（存在最近自定义或当前会话自定义时显示） -->
      <template v-if="customOptions.length > 0">
        <div class="mdl-group-label">最近自定义</div>
        <div
          v-for="opt in customOptions"
          :key="opt.id"
          class="mdl-custom-row"
          :class="{
            highlighted: optionIndexOf(opt.id) === highlightedIndex,
            'is-selected': selectedTargetId === opt.id,
          }"
        >
          <button
            type="button"
            class="mdl-custom-pick"
            :disabled="switching"
            @mouseenter="highlightedIndex = optionIndexOf(opt.id)"
            @click="pickModel(opt.id, true)"
          >
            <code class="mono mdl-item-id">{{ opt.id }}</code>
            <span class="mdl-tag">{{ opt.badge }}</span>
            <span v-if="pendingModel === opt.id && busy" class="mdl-pill mdl-pill-brand">
              下轮生效
            </span>
            <el-icon v-else-if="selectedTargetId === opt.id" class="mdl-check" aria-hidden="true">
              <Check />
            </el-icon>
          </button>
          <button
            v-if="recentCustomModels.includes(opt.id)"
            type="button"
            class="mdl-custom-del"
            :aria-label="`移除自定义模型 ${opt.id}`"
            title="从最近列表移除"
            @click="removeRecentCustomModel(opt.id)"
          >
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </template>
    </div>

    <!-- 底部自定义模型 ID 输入区 -->
    <form class="mdl-custom-form" @submit.prevent="submitCustomModel">
      <input
        v-model="customModelDraft"
        type="text"
        class="mdl-custom-input mono"
        aria-label="输入自定义模型 ID"
        placeholder="输入自定义模型 ID（如 claude-sonnet-4）…"
        :disabled="switching"
        @keydown.escape.prevent="emit('close')"
      />
      <button type="submit" class="mdl-apply-btn" :disabled="switching || !customModelDraft.trim()">
        应用
      </button>
    </form>
  </div>
</template>

<style scoped>
.mdl-pop {
  position: absolute;
  right: 14px;
  bottom: calc(100% + 6px);
  width: min(376px, calc(100% - 28px));
  z-index: 26;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  outline: none;
}

.mdl-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-subtle);
}

.mdl-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mdl-head-icon {
  color: var(--brand);
}

.mdl-head-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
}

.mdl-head-meta {
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.mdl-close-btn {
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
.mdl-close-btn:hover {
  background: var(--bg-hover);
  color: var(--text-strong);
}

.mdl-busy-note {
  padding: 7px 12px;
  border-bottom: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-muted);
}
.mdl-busy-note strong {
  color: var(--text-strong);
}

.mdl-err-note {
  padding: 7px 12px;
  border-bottom: 1px solid var(--line-subtle);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-xs);
}

.mdl-list {
  max-height: 300px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}

.mdl-group-label {
  padding: 7px 12px 4px;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-faint);
  background: var(--bg-raised);
  border-bottom: 1px solid var(--line-subtle);
}

.mdl-item {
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
.mdl-item:hover:not(:disabled),
.mdl-item.highlighted {
  background: var(--bg-hover);
}
.mdl-item.is-selected {
  background: var(--brand-soft);
}
.mdl-item:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.mdl-item-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mdl-item-label {
  font-size: var(--text-sm);
  color: var(--text-strong);
  white-space: nowrap;
  flex-shrink: 0;
}

.mdl-item-id {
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

.mdl-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
  flex-shrink: 0;
}
.mdl-tag.is-rec {
  background: var(--brand-soft);
  color: var(--brand);
  border-color: color-mix(in oklch, var(--brand) 38%, transparent);
}

.mdl-pill {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid color-mix(in oklch, var(--brand) 38%, transparent);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.mdl-check {
  margin-left: auto;
  color: var(--brand);
  flex-shrink: 0;
}

.mdl-item-desc {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-muted);
}
.mdl-item.is-selected .mdl-item-desc,
.mdl-item.highlighted .mdl-item-desc,
.mdl-item:hover .mdl-item-desc {
  color: var(--text);
}

.mdl-custom-row {
  display: flex;
  align-items: center;
  border-bottom: 1px solid var(--line-subtle);
}
.mdl-custom-row.highlighted,
.mdl-custom-row:hover {
  background: var(--bg-hover);
}
.mdl-custom-row.is-selected {
  background: var(--brand-soft);
}

.mdl-custom-pick {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 8px 8px 12px;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.mdl-custom-del {
  width: 28px;
  height: 28px;
  margin-right: 6px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
}
.mdl-custom-del:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.mdl-custom-form {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-top: 1px solid var(--line-subtle);
  background: var(--bg-raised);
}

.mdl-custom-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
}
.mdl-custom-input::placeholder {
  color: var(--text-faint);
  opacity: 1;
}
.mdl-custom-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}

.mdl-apply-btn {
  height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--brand);
  color: var(--text-inverse);
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.mdl-apply-btn:disabled {
  background: var(--bg-surface);
  color: var(--text-faint);
  border-color: var(--line-subtle);
  cursor: not-allowed;
}

.mono {
  font-family: var(--font-mono);
}
</style>
