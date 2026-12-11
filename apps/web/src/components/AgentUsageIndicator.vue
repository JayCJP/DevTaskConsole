<script setup lang="ts">
/**
 * 会话顶栏右侧的上下文容量与积分消耗指示胶囊 + 详情浮层。
 * 展示当前上下文占用（环图 + 数值 + 5 类目拆解）与会话累计积分/计费 Token。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { AgentModelCapability, AgentSessionUsage } from '@devtask/shared'
import {
  formatAgentTimestamp,
  formatModelDisplayName,
  type AgentModelOption,
} from '../utils/agent-cards'
import {
  buildUsageCategorySegments,
  computeContextLevel,
  formatCompactTokenCount,
  formatCreditsValue,
  resolveEffectiveContextWindow,
  sumBilledTokens,
} from '../utils/agent-usage'

const RING_RADIUS = 5.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const props = defineProps<{
  usage?: AgentSessionUsage
  activeModel: string
  modelCapabilities: readonly AgentModelCapability[]
  modelOptions: readonly AgentModelOption[]
  busy?: boolean
  canCompact?: boolean
  canClear?: boolean
}>()

const emit = defineEmits<{
  (e: 'compact'): void
  (e: 'clear'): void
}>()

const open = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)

const contextUsed = computed(() => props.usage?.contextUsed ?? 0)
const contextWindow = computed(() =>
  resolveEffectiveContextWindow(props.usage, props.activeModel, props.modelCapabilities),
)

const contextRatio = computed<number | undefined>(() => {
  if (!contextWindow.value || contextWindow.value <= 0) return undefined
  return Math.min(1, Math.max(0, contextUsed.value / contextWindow.value))
})

const contextPercent = computed<number | undefined>(() => {
  if (contextRatio.value === undefined) return undefined
  return Math.round(contextRatio.value * 100)
})

const contextPercentPrecise = computed<string | undefined>(() => {
  if (!contextWindow.value || contextWindow.value <= 0) return undefined
  const pct = (contextUsed.value / contextWindow.value) * 100
  return pct >= 100 ? '100' : pct.toFixed(1).replace(/\.0$/, '')
})

const thresholdLevel = computed(() => computeContextLevel(contextRatio.value))

const ringDashOffset = computed(() => {
  if (contextRatio.value === undefined) return RING_CIRCUMFERENCE
  return RING_CIRCUMFERENCE * (1 - contextRatio.value)
})

const compactUsedText = computed(() => formatCompactTokenCount(contextUsed.value))
const compactWindowText = computed(() =>
  contextWindow.value ? formatCompactTokenCount(contextWindow.value) : '',
)

const totalBilledTokens = computed(() => sumBilledTokens(props.usage))
const categorySegments = computed(() => buildUsageCategorySegments(props.usage))

const effectiveModelId = computed(() => props.usage?.lastModelId || props.activeModel)
const effectiveModelLabel = computed(() =>
  formatModelDisplayName(effectiveModelId.value, props.modelOptions),
)
const matchedCapability = computed(() => {
  const id = effectiveModelId.value?.trim()
  if (!id || id === 'auto') return undefined
  return props.modelCapabilities.find((item) => item.id === id)
})

const pillCostLabel = computed(() => {
  const u = props.usage
  if (!u || u.modelCalls === 0) {
    if (matchedCapability.value?.credits) return matchedCapability.value.credits
    return '0 积分'
  }
  if (u.creditStatus === 'known' && u.credits !== undefined) {
    return `${formatCreditsValue(u.credits)} 积分`
  }
  if (u.creditStatus === 'partial' && u.credits !== undefined) {
    return `~${formatCreditsValue(u.credits)} 积分`
  }
  if (totalBilledTokens.value > 0) {
    return `${formatCompactTokenCount(totalBilledTokens.value)} tok`
  }
  return '--'
})

const pillAriaLabel = computed(() => {
  const ctxText = contextWindow.value
    ? `上下文 ${contextUsed.value} / ${contextWindow.value} tokens (${contextPercent.value ?? 0}%)`
    : `上下文 ${contextUsed.value} tokens`
  return `${ctxText}，${pillCostLabel.value}，点击查看明细`
})

function togglePopover(): void {
  open.value = !open.value
}

function closePopover(): void {
  open.value = false
}

function triggerAction(action: 'compact' | 'clear'): void {
  closePopover()
  if (action === 'compact') {
    emit('compact')
  } else {
    emit('clear')
  }
}

function onDocumentPointerDown(event: MouseEvent): void {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && rootRef.value && !rootRef.value.contains(target)) {
    closePopover()
  }
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    closePopover()
    triggerRef.value?.focus()
  }
}

watch(open, (isOpen) => {
  if (isOpen) {
    void nextTick(() => {
      document.addEventListener('mousedown', onDocumentPointerDown)
      document.addEventListener('keydown', onDocumentKeydown)
    })
  } else {
    document.removeEventListener('mousedown', onDocumentPointerDown)
    document.removeEventListener('keydown', onDocumentKeydown)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentPointerDown)
  document.removeEventListener('keydown', onDocumentKeydown)
})
</script>

<template>
  <div ref="rootRef" class="va-usage-wrap">
    <button
      ref="triggerRef"
      type="button"
      class="va-usage-pill"
      :class="[
        `is-${thresholdLevel}`,
        { 'is-compacting': Boolean(usage?.compacting), 'is-open': open },
      ]"
      :aria-expanded="open"
      :aria-label="pillAriaLabel"
      title="查看当前上下文容量与积分 / Token 消耗明细"
      @click="togglePopover"
    >
      <svg class="va-usage-ring" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <circle class="va-usage-ring-track" cx="8" cy="8" :r="RING_RADIUS" />
        <circle
          class="va-usage-ring-fill"
          cx="8"
          cy="8"
          :r="RING_RADIUS"
          :stroke-dasharray="RING_CIRCUMFERENCE"
          :stroke-dashoffset="ringDashOffset"
        />
      </svg>

      <template v-if="usage?.compacting">
        <span class="va-usage-compacting">压缩中…</span>
      </template>
      <template v-else-if="usage?.compactedPending">
        <span class="va-usage-pct">已压缩</span>
        <span class="va-usage-ratio">待下轮刷新</span>
      </template>
      <template v-else-if="contextWindow">
        <span class="va-usage-pct mono tabular">{{ contextPercent }}%</span>
        <span class="va-usage-ratio mono tabular"
          >{{ compactUsedText }}/{{ compactWindowText }}</span
        >
      </template>
      <template v-else>
        <span class="va-usage-ratio mono tabular">{{ compactUsedText }} tok</span>
      </template>

      <span class="va-usage-sep" aria-hidden="true">·</span>
      <span class="va-usage-cost mono tabular">{{ pillCostLabel }}</span>
    </button>

    <div v-if="open" class="va-usage-popover" role="dialog" aria-label="上下文容量与消耗明细">
      <div class="va-usage-pop-section">
        <div class="va-usage-pop-head">
          <span class="va-usage-pop-title">上下文容量</span>
          <span class="mono tabular va-usage-pop-val" :class="`is-${thresholdLevel}`">
            <template v-if="contextWindow">
              {{ contextUsed.toLocaleString() }} / {{ contextWindow.toLocaleString() }} ({{
                contextPercentPrecise
              }}%)
            </template>
            <template v-else> {{ contextUsed.toLocaleString() }} tokens </template>
          </span>
        </div>

        <div v-if="contextWindow" class="va-usage-bar-track">
          <div
            class="va-usage-bar-fill"
            :class="`is-${thresholdLevel}`"
            :style="{ width: `${Math.min(100, (contextRatio ?? 0) * 100)}%` }"
          />
        </div>
        <div v-if="usage?.compactedPending" class="va-usage-pop-hint">
          已完成压缩（压缩前 {{ contextUsed.toLocaleString() }} tokens），最新占用将在下轮对话刷新
        </div>
        <div v-else-if="contextWindow" class="va-usage-pop-hint">
          达到 60% 将自动触发压缩，也可手动执行 /compact
        </div>
        <div v-else class="va-usage-pop-hint">
          首轮响应或模型目录加载后显示窗口上限（达到 60% 将自动压缩）
        </div>

        <template v-if="categorySegments.length > 0">
          <div class="va-usage-cat-bar" aria-label="上下文构成占比">
            <span
              v-for="seg in categorySegments"
              :key="seg.key"
              class="va-usage-cat-seg"
              :style="{ width: `${seg.percent}%`, background: seg.colorVar }"
              :title="`${seg.label}：${seg.tokens.toLocaleString()} (${seg.percent}%)`"
            />
          </div>
          <div class="va-usage-cat-legend">
            <div v-for="seg in categorySegments" :key="seg.key" class="va-usage-cat-item">
              <span class="va-usage-cat-dot" :style="{ background: seg.colorVar }" />
              <span class="va-usage-cat-name">{{ seg.label }}</span>
              <span class="va-usage-cat-num mono tabular">
                {{ formatCompactTokenCount(seg.tokens) }}
              </span>
            </div>
          </div>
        </template>
      </div>

      <div class="va-usage-pop-divider" />

      <div class="va-usage-pop-section">
        <div class="va-usage-pop-head">
          <span class="va-usage-pop-title">会话消耗统计</span>
          <span v-if="usage?.modelCalls" class="va-usage-pop-calls mono tabular">
            {{ usage.modelCalls }} 次调用
          </span>
        </div>

        <div class="va-usage-grid">
          <div class="va-usage-metric">
            <span class="va-usage-metric-label">累计积分</span>
            <span class="va-usage-metric-value mono tabular">
              <template v-if="!usage || usage.modelCalls === 0">0</template>
              <template v-else-if="usage.creditStatus === 'known' && usage.credits !== undefined">
                {{ formatCreditsValue(usage.credits) }}
              </template>
              <template v-else-if="usage.creditStatus === 'partial' && usage.credits !== undefined">
                ~{{ formatCreditsValue(usage.credits) }} (部分)
              </template>
              <template v-else>未上报</template>
            </span>
          </div>
          <div class="va-usage-metric">
            <span class="va-usage-metric-label">最近一轮</span>
            <span class="va-usage-metric-value mono tabular">
              <template v-if="usage?.lastTurnCredits !== undefined">
                {{ formatCreditsValue(usage.lastTurnCredits) }} 积分
              </template>
              <template v-else>--</template>
            </span>
          </div>
          <div class="va-usage-metric">
            <span class="va-usage-metric-label">输入 / 输出</span>
            <span class="va-usage-metric-value mono tabular">
              {{ formatCompactTokenCount(usage?.billedTokens.inputTokens ?? 0) }} /
              {{ formatCompactTokenCount(usage?.billedTokens.outputTokens ?? 0) }}
            </span>
          </div>
          <div class="va-usage-metric">
            <span class="va-usage-metric-label">缓存读 / 写</span>
            <span class="va-usage-metric-value mono tabular">
              {{ formatCompactTokenCount(usage?.billedTokens.cacheReadInputTokens ?? 0) }} /
              {{ formatCompactTokenCount(usage?.billedTokens.cacheCreationInputTokens ?? 0) }}
            </span>
          </div>
        </div>
      </div>

      <div class="va-usage-pop-foot">
        <span class="va-usage-pop-model">
          模型：{{ effectiveModelLabel }}
          <template v-if="matchedCapability?.credits"> ({{ matchedCapability.credits }}) </template>
        </span>
        <span v-if="usage?.updatedAt" class="va-usage-pop-time mono tabular">
          {{ formatAgentTimestamp(usage.updatedAt) }}
        </span>
      </div>

      <div class="va-usage-pop-actions">
        <button
          type="button"
          class="va-usage-action-btn"
          :disabled="busy || usage?.compacting || !canCompact"
          title="对当前会话历史执行摘要压缩（等价于在输入框发送 /compact）"
          @click="triggerAction('compact')"
        >
          压缩上下文 (/compact)
        </button>
        <button
          type="button"
          class="va-usage-action-btn is-danger"
          :disabled="busy || !canClear"
          title="清空对话消息并重置底层上下文（等价于在输入框发送 /clear）"
          @click="triggerAction('clear')"
        >
          清空上下文 (/clear)
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.va-usage-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.va-usage-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-subtle);
  background: var(--bg-raised);
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;
}

.va-usage-pill:hover,
.va-usage-pill.is-open {
  border-color: var(--line-strong);
  background: var(--bg-hover);
  color: var(--text);
}

.va-usage-pill.is-warn {
  border-color: color-mix(in oklch, var(--warning) 45%, transparent);
}

.va-usage-pill.is-danger {
  border-color: color-mix(in oklch, var(--danger) 55%, transparent);
}

.va-usage-ring {
  flex-shrink: 0;
  transform: rotate(-90deg);
}

.va-usage-ring-track {
  fill: none;
  stroke: var(--line);
  stroke-width: 2;
}

.va-usage-ring-fill {
  fill: none;
  stroke: var(--brand);
  stroke-width: 2;
  stroke-linecap: round;
  transition: stroke-dashoffset 0.25s ease;
}

.va-usage-pill.is-warn .va-usage-ring-fill,
.va-usage-pill.is-warn .va-usage-pct {
  stroke: var(--warning);
  color: var(--warning);
}

.va-usage-pill.is-danger .va-usage-ring-fill,
.va-usage-pill.is-danger .va-usage-pct {
  stroke: var(--danger);
  color: var(--danger);
}

.va-usage-pill.is-compacting .va-usage-ring-fill {
  stroke: var(--info);
}

.va-usage-pct {
  font-weight: 600;
  color: var(--text);
}

.va-usage-ratio {
  color: var(--text-faint);
}

.va-usage-sep {
  color: var(--text-faint);
}

.va-usage-cost {
  color: var(--text);
}

.va-usage-compacting {
  color: var(--info);
  font-weight: 500;
}

.va-usage-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 304px;
  max-width: calc(100vw - 24px);
  padding: 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md);
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.va-usage-pop-section {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.va-usage-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.va-usage-pop-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
}

.va-usage-pop-val {
  font-size: 11px;
  color: var(--text);
}

.va-usage-pop-val.is-warn {
  color: var(--warning);
}

.va-usage-pop-val.is-danger {
  color: var(--danger);
}

.va-usage-pop-calls {
  font-size: 10.5px;
  color: var(--text-faint);
}

.va-usage-bar-track {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-inset);
  overflow: hidden;
}

.va-usage-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--brand);
  transition: width 0.25s ease;
}

.va-usage-bar-fill.is-warn {
  background: var(--warning);
}

.va-usage-bar-fill.is-danger {
  background: var(--danger);
}

.va-usage-pop-hint {
  font-size: 11px;
  color: var(--text-faint);
}

.va-usage-cat-bar {
  display: flex;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--bg-inset);
  gap: 1px;
}

.va-usage-cat-seg {
  height: 100%;
  min-width: 2px;
}

.va-usage-cat-legend {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 10px;
}

.va-usage-cat-item {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  min-width: 0;
}

.va-usage-cat-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.va-usage-cat-name {
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-usage-cat-num {
  margin-left: auto;
  color: var(--text);
  font-size: 10.5px;
}

.va-usage-pop-divider {
  height: 1px;
  background: var(--line-subtle);
}

.va-usage-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.va-usage-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
}

.va-usage-metric-label {
  font-size: 10.5px;
  color: var(--text-faint);
}

.va-usage-metric-value {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-strong);
}

.va-usage-pop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--line-subtle);
  font-size: 10.5px;
  color: var(--text-faint);
}

.va-usage-pop-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.va-usage-pop-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--line-subtle);
}

.va-usage-action-btn {
  flex: 1;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line);
  background: var(--bg-surface);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.va-usage-action-btn:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--text-strong);
  background: var(--brand-soft);
}
.va-usage-action-btn.is-danger:hover:not(:disabled) {
  border-color: var(--danger);
  color: var(--danger);
  background: var(--danger-soft);
}
.va-usage-action-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mono {
  font-family: var(--font-mono);
}

.tabular {
  font-variant-numeric: tabular-nums;
}

@media (max-width: 768px) {
  .va-usage-ratio {
    display: none;
  }
}
</style>
