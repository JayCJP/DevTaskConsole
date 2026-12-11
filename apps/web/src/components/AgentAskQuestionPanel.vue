<script setup lang="ts">
/**
 * `AskUserQuestion` 工具的专属问答交互与历史回显面板。
 * 待答复状态下渲染单选/多选选项与自定义补充输入，提交时组装 `answers`（`Record<string, string>`）
 * 经审批接口回填给 SDK `canUseTool` 的 `updatedInput.answers`，避免底层工具因缺失答案挂起等待。
 */
import { computed, ref, watch } from 'vue'
import { Check } from '@element-plus/icons-vue'
import type { AgentAskAnswers, AgentAskQuestion, ToolCallStatus } from '@devtask/shared'

const props = defineProps<{
  approvalId: string
  questions: readonly AgentAskQuestion[]
  status: ToolCallStatus
  submittedAnswers?: AgentAskAnswers
  expired?: boolean
  submitting?: boolean
  submittingDecision?: 'approve' | 'reject'
}>()

const emit = defineEmits<{
  (e: 'submit', answers: AgentAskAnswers): void
  (e: 'reject', reason?: string): void
}>()

const selectedByIndex = ref<Record<number, string[]>>({})
const customTextByIndex = ref<Record<number, string>>({})
const fallbackAnswer = ref('')
const rejectReason = ref('')

watch(
  () => props.approvalId,
  () => {
    selectedByIndex.value = {}
    customTextByIndex.value = {}
    fallbackAnswer.value = ''
    rejectReason.value = ''
  },
)

const isInteractive = computed(
  () => props.status === 'awaiting_approval' && Boolean(props.approvalId),
)

function isOptionSelected(questionIdx: number, label: string): boolean {
  return (selectedByIndex.value[questionIdx] ?? []).includes(label)
}

function toggleOption(questionIdx: number, q: AgentAskQuestion, label: string): void {
  if (props.expired || props.submitting) return
  const current = selectedByIndex.value[questionIdx] ?? []
  if (q.multiSelect) {
    const next = current.includes(label)
      ? current.filter((item) => item !== label)
      : [...current, label]
    selectedByIndex.value = { ...selectedByIndex.value, [questionIdx]: next }
    return
  }
  const next = current.includes(label) ? [] : [label]
  selectedByIndex.value = { ...selectedByIndex.value, [questionIdx]: next }
}

function resolveQuestionAnswer(questionIdx: number, q: AgentAskQuestion): string {
  const selected = selectedByIndex.value[questionIdx] ?? []
  const custom = (customTextByIndex.value[questionIdx] ?? '').trim()
  if (q.multiSelect) {
    const parts = custom ? [...selected, custom] : selected
    return parts.join(', ')
  }
  if (selected.length > 0 && custom) {
    return `${selected[0]}（${custom}）`
  }
  if (selected.length > 0) return selected[0]!
  return custom
}

const builtAnswers = computed<AgentAskAnswers>(() => {
  if (props.questions.length === 0) {
    const text = fallbackAnswer.value.trim()
    return text ? { 答复: text } : {}
  }
  const result: AgentAskAnswers = {}
  for (let idx = 0; idx < props.questions.length; idx += 1) {
    const q = props.questions[idx]!
    const answer = resolveQuestionAnswer(idx, q)
    if (answer) {
      result[q.question] = answer
    }
  }
  return result
})

const canSubmit = computed(() => {
  if (props.expired || props.submitting) return false
  if (props.questions.length === 0) {
    return fallbackAnswer.value.trim().length > 0
  }
  return props.questions.every((_, idx) =>
    Boolean(builtAnswers.value[props.questions[idx]!.question]),
  )
})

const submitButtonLabel = computed(() => {
  if (props.submitting && props.submittingDecision === 'approve') return '提交中…'
  if (props.submitting) return '处理中…'
  return '提交答复'
})

const rejectButtonLabel = computed(() => {
  if (props.submitting && props.submittingDecision === 'reject') return '处理中…'
  if (props.submitting) return '处理中…'
  return '跳过 / 拒绝回答'
})

const submittedEntries = computed(() => {
  const answers = props.submittedAnswers
  if (!answers) return []
  return Object.entries(answers).filter(([key, value]) => !key.startsWith('_') && Boolean(value))
})

function handleSubmit(): void {
  if (!canSubmit.value) return
  emit('submit', { ...builtAnswers.value })
}

function handleReject(): void {
  if (props.expired || props.submitting) return
  const reason = rejectReason.value.trim()
  emit('reject', reason || undefined)
}
</script>

<template>
  <div v-if="isInteractive" class="ask-panel">
    <p class="ask-notice">
      智能体向你发起提问确认，请选择或填写答复后提交，以继续当前对话（超时未答复将自动取消）。
    </p>

    <div v-if="questions.length > 0" class="ask-questions">
      <div v-for="(q, idx) in questions" :key="`${idx}-${q.question}`" class="ask-q-block">
        <div class="ask-q-head">
          <span v-if="q.header" class="ask-q-header-tag">{{ q.header }}</span>
          <span class="ask-q-text">{{ q.question }}</span>
          <span class="ask-q-mode">{{ q.multiSelect ? '多选' : '单选' }}</span>
        </div>

        <div v-if="q.options.length > 0" class="ask-options">
          <button
            v-for="opt in q.options"
            :key="opt.label"
            type="button"
            class="ask-option-btn"
            :class="{ 'is-selected': isOptionSelected(idx, opt.label) }"
            :aria-pressed="isOptionSelected(idx, opt.label)"
            :disabled="expired || submitting"
            @click="toggleOption(idx, q, opt.label)"
          >
            <span
              class="ask-option-check"
              :class="{ 'is-multi': q.multiSelect }"
              aria-hidden="true"
            >
              <el-icon v-if="isOptionSelected(idx, opt.label)"><Check /></el-icon>
            </span>
            <span class="ask-option-body">
              <span class="ask-option-label">{{ opt.label }}</span>
              <span v-if="opt.description" class="ask-option-desc">{{ opt.description }}</span>
            </span>
          </button>
        </div>

        <input
          v-model="customTextByIndex[idx]"
          type="text"
          class="ask-custom-input"
          :aria-label="`${q.header || q.question} 自定义回答`"
          :placeholder="
            q.options.length > 0 ? '可选：输入自定义回答或补充说明…' : '请输入你的回答…'
          "
          :disabled="expired || submitting"
          @keydown.enter.prevent="canSubmit && handleSubmit()"
        />
      </div>
    </div>

    <div v-else class="ask-q-block">
      <input
        v-model="fallbackAnswer"
        type="text"
        class="ask-custom-input"
        aria-label="输入你的答复"
        placeholder="请输入你的答复…"
        :disabled="expired || submitting"
        @keydown.enter.prevent="canSubmit && handleSubmit()"
      />
    </div>

    <input
      v-model="rejectReason"
      type="text"
      class="ask-reject-input"
      aria-label="可选跳过或拒绝原因"
      placeholder="可选：跳过或拒绝时填写补充说明（例如：先不用构建）"
      :disabled="expired || submitting"
    />

    <div class="ask-actions">
      <button type="button" class="ask-btn-submit" :disabled="!canSubmit" @click="handleSubmit">
        {{ submitButtonLabel }}
      </button>
      <button
        type="button"
        class="ask-btn-reject"
        :disabled="expired || submitting"
        @click="handleReject"
      >
        {{ rejectButtonLabel }}
      </button>
    </div>
  </div>

  <div v-else-if="submittedEntries.length > 0" class="ask-summary">
    <div class="ask-summary-label">已提交答复</div>
    <ul class="ask-summary-list">
      <li v-for="[question, answer] in submittedEntries" :key="question" class="ask-summary-item">
        <span class="ask-summary-q">{{ question }}</span>
        <span class="ask-summary-a">{{ answer }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.ask-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ask-notice {
  margin: 0;
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in oklch, var(--brand) 35%, transparent);
  background: var(--brand-soft);
  color: var(--text-strong);
  font-size: var(--text-xs);
  line-height: 1.5;
}

.ask-questions {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ask-q-block {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
}

.ask-q-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.ask-q-header-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--text-2xs);
  font-weight: 600;
  flex-shrink: 0;
}

.ask-q-text {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-strong);
  flex: 1;
  min-width: 0;
}

.ask-q-mode {
  font-size: var(--text-2xs);
  color: var(--text-muted);
  flex-shrink: 0;
}

.ask-options {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ask-option-btn {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--bg-surface);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.12s,
    background 0.12s;
}
.ask-option-btn:hover:not(:disabled) {
  border-color: var(--brand);
  background: var(--bg-hover);
}
.ask-option-btn.is-selected {
  border-color: var(--brand);
  background: var(--brand-soft);
}
.ask-option-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ask-option-check {
  width: 16px;
  height: 16px;
  margin-top: 1px;
  border-radius: 50%;
  border: 1px solid var(--line-strong);
  background: var(--bg-surface);
  color: var(--text-inverse);
  display: inline-grid;
  place-items: center;
  font-size: 11px;
  flex-shrink: 0;
}
.ask-option-check.is-multi {
  border-radius: var(--radius-xs);
}
.ask-option-btn.is-selected .ask-option-check {
  border-color: var(--brand);
  background: var(--brand);
}

.ask-option-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ask-option-label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-strong);
}

.ask-option-desc {
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.4;
}

.ask-custom-input,
.ask-reject-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
  box-sizing: border-box;
}
.ask-custom-input::placeholder,
.ask-reject-input::placeholder {
  color: var(--text-faint);
  opacity: 1;
}
.ask-custom-input:focus-visible,
.ask-reject-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}
.ask-custom-input:disabled,
.ask-reject-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ask-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ask-btn-submit {
  height: 30px;
  min-width: 96px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--brand);
  color: var(--text-inverse);
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
}
.ask-btn-submit:hover:not(:disabled) {
  background: var(--brand-hover);
}
.ask-btn-submit:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ask-btn-reject {
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--danger);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
}
.ask-btn-reject:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ask-summary {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
}

.ask-summary-label {
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-muted);
}

.ask-summary-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ask-summary-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: var(--text-xs);
}

.ask-summary-q {
  color: var(--text-muted);
}

.ask-summary-a {
  color: var(--text-strong);
  font-weight: 600;
}
</style>
