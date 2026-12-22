<script setup lang="ts">
/**
 * 小熊 Agent 工具卡 + 高风险审批决策区。
 *
 * 承载工具调用头（名称、来源、状态、内联摘要）、可折叠详情（调用参数 / 返回结果 / 错误）
 * 以及 AskUserQuestion 问答面板与批准/拒绝操作。交互通过事件上抛给 AgentView，
 * 审批决策仍走既有 `submitApprovalDecision` → `resolveApproval` 链路（后端零改动）。
 */
import { computed } from 'vue'
import {
  ArrowDown,
  ArrowRight,
  Check,
  Close,
  CopyDocument,
  WarningFilled,
} from '@element-plus/icons-vue'
import type { AgentAskAnswers, AgentAskQuestion, AgentToolCall } from '@devtask/shared'
import AgentAskQuestionPanel from '../AgentAskQuestionPanel.vue'
import { formatToolParamsDisplay, isEmptyToolParams } from '../../utils/agent-catalog'

/** 展示用工具名 */
export interface ToolDisplay {
  labelZh: string
  shortName: string
}
/** 工具结果展示 */
export interface ToolResultView {
  summary: string
  formatted: string
}

const props = defineProps<{
  /** 工具调用数据 */
  toolCall: AgentToolCall
  /** 是否展开详情 */
  expanded: boolean
  /** 是否临近审批超时（红色紧急态） */
  urgent: boolean
  /** 工具展示名 */
  display: ToolDisplay
  /** 工具结果展示 */
  resultView: ToolResultView
  /** 状态胶囊文案 */
  statusLabel: string
  /** 状态胶囊样式类 */
  statusPillClass: string
  /** 审批 id（无审批时为空） */
  approvalId: string
  /** 是否已超时 */
  expired: boolean
  /** 是否正在提交当前审批 */
  submitting: boolean
  /** 当前正在提交的决策 */
  submittingDecision?: 'approve' | 'reject'
  /** 批准按钮文案 */
  approveLabel: string
  /** 拒绝按钮文案 */
  rejectLabel: string
  /** 风险提示文案 */
  riskNotice: string
  /** 拒绝理由输入值（v-model） */
  rejectReason: string
  /** AskUserQuestion 问答项 */
  askQuestions: readonly AgentAskQuestion[]
  /** 当前已复制的 key（用于按钮文案切换） */
  copiedKey: string
}>()

const emit = defineEmits<{
  /** 切换工具卡展开/折叠 */
  (e: 'toggle'): void
  /** 复制文本 */
  (e: 'copy', key: string, text: string): void
  /** 提交审批决策 */
  (
    e: 'submit-decision',
    decision: 'approve' | 'reject',
    answers?: AgentAskAnswers,
    reason?: string,
  ): void
  /** 更新拒绝理由 */
  (e: 'update:reject-reason', value: string): void
}>()

/** 是否为 AskUserQuestion 交互工具 */
const isAskTool = computed(() => props.toolCall.toolName === 'AskUserQuestion')
/** 是否为待审批状态 */
const isAwaitingApproval = computed(() => props.toolCall.status === 'awaiting_approval')
/** 待审批时头部不可点击（避免与决策区冲突） */
const headIsButton = computed(() => !isAwaitingApproval.value)
/** 是否展示拒绝理由与批准/拒绝按钮（收敛三条件分支） */
const showApprovalPanel = computed(
  () => !isAskTool.value && isAwaitingApproval.value && Boolean(props.approvalId),
)
/** 决策按钮是否禁用 */
const decisionDisabled = computed(() => props.expired || props.submitting)
/** 折叠态下是否展示结果摘要（复刻原模板的三段分支） */
const showResultSummary = computed(() => !props.expanded && Boolean(props.toolCall.resultPreview))
/** 折叠态下是否展示调用摘要 */
const showToolSummary = computed(
  () => !props.expanded && !showResultSummary.value && Boolean(props.toolCall.summary),
)
</script>

<template>
  <div
    class="va-tool-card"
    :class="[
      `is-${toolCall.status}`,
      { 'is-expanded': expanded, 'is-urgent': isAwaitingApproval && urgent },
    ]"
    :data-approval-card="isAwaitingApproval ? approvalId || toolCall.id : undefined"
  >
    <component
      :is="headIsButton ? 'button' : 'div'"
      :type="headIsButton ? 'button' : undefined"
      class="va-tool-head"
      :class="{ 'is-clickable': headIsButton }"
      :aria-expanded="headIsButton ? expanded : undefined"
      @click="headIsButton ? emit('toggle') : undefined"
    >
      <el-icon v-if="headIsButton" class="va-chevron" aria-hidden="true">
        <ArrowDown v-if="expanded" />
        <ArrowRight v-else />
      </el-icon>
      <el-icon v-else class="va-approval-warn-icon" aria-hidden="true">
        <WarningFilled />
      </el-icon>

      <span class="va-tool-zh">{{ display.labelZh }}</span>
      <code class="mono va-tool-short">{{ display.shortName }}</code>
      <span class="va-meta-chip" :class="{ 'is-native': toolCall.source === 'native' }">
        {{ toolCall.source === 'native' ? '原生工具' : '控制台 MCP' }}
      </span>

      <span v-if="showResultSummary" class="va-tool-inline-summary" :title="resultView.summary">
        {{ resultView.summary }}
      </span>
      <span v-else-if="showToolSummary" class="va-tool-inline-summary" :title="toolCall.summary">
        {{ toolCall.summary }}
      </span>
      <span
        v-else-if="toolCall.targetLabel"
        class="va-tool-target mono"
        :title="toolCall.targetLabel"
      >
        {{ toolCall.targetLabel }}
      </span>

      <span class="va-pill tabular va-tool-status-pill" :class="statusPillClass" aria-live="off">
        {{ statusLabel }}
      </span>
    </component>

    <div v-if="expanded" class="va-tool-body">
      <template v-if="isAskTool">
        <AgentAskQuestionPanel
          :approval-id="approvalId"
          :questions="askQuestions"
          :status="toolCall.status"
          :submitted-answers="toolCall.approval?.answers"
          :expired="expired"
          :submitting="submitting"
          :submitting-decision="submittingDecision"
          @submit="(answers) => emit('submit-decision', 'approve', answers)"
          @reject="(reason) => emit('submit-decision', 'reject', undefined, reason)"
        />
      </template>

      <template v-else>
        <p v-if="isAwaitingApproval" class="va-approval-risk-note">{{ riskNotice }}</p>
        <p v-if="toolCall.summary" class="va-tool-summary">{{ toolCall.summary }}</p>

        <div v-if="!isEmptyToolParams(toolCall.paramsPreview)" class="va-tool-inset-group">
          <div class="va-inset-head">
            <span class="va-inset-label">调用参数</span>
            <button
              type="button"
              class="va-copy-mini"
              @click="
                emit(
                  'copy',
                  `params-${toolCall.id}`,
                  formatToolParamsDisplay(toolCall.paramsPreview),
                )
              "
            >
              <el-icon>
                <Check v-if="copiedKey === `params-${toolCall.id}`" />
                <CopyDocument v-else />
              </el-icon>
              <span>{{ copiedKey === `params-${toolCall.id}` ? '已复制' : '复制' }}</span>
            </button>
          </div>
          <pre class="va-tool-pre mono">{{ formatToolParamsDisplay(toolCall.paramsPreview) }}</pre>
        </div>
      </template>

      <div v-if="toolCall.resultPreview" class="va-tool-inset-group">
        <div class="va-inset-head">
          <span class="va-inset-label">返回结果 · {{ resultView.summary }}</span>
          <button
            type="button"
            class="va-copy-mini"
            @click="emit('copy', `result-${toolCall.id}`, resultView.formatted)"
          >
            <el-icon>
              <Check v-if="copiedKey === `result-${toolCall.id}`" />
              <CopyDocument v-else />
            </el-icon>
            <span>{{ copiedKey === `result-${toolCall.id}` ? '已复制' : '复制' }}</span>
          </button>
        </div>
        <pre class="va-tool-result-pre mono">{{ resultView.formatted }}</pre>
      </div>

      <p v-if="toolCall.error" class="va-tool-error">{{ toolCall.error }}</p>
      <p v-else-if="toolCall.approval?.reason && !isAwaitingApproval" class="va-muted">
        审批备注：{{ toolCall.approval.reason }}
      </p>

      <!-- 高风险审批决策区：支持可选拒绝原因，超时归零后禁用按钮 -->
      <div v-if="showApprovalPanel" class="va-approval-panel">
        <input
          :value="rejectReason"
          type="text"
          class="va-reject-input"
          aria-label="可选拒绝理由"
          placeholder="可选：拒绝原因或修改意见（例如：只要两个仓库、两个应用；模型会据此调整后重试）"
          :disabled="decisionDisabled"
          @input="emit('update:reject-reason', ($event.target as HTMLInputElement).value)"
        />
        <div class="va-approval-bar">
          <button
            type="button"
            class="va-btn-approve"
            :class="toolCall.source === 'native' ? 'is-native' : 'is-mcp'"
            :disabled="decisionDisabled"
            @click="emit('submit-decision', 'approve')"
          >
            <el-icon aria-hidden="true"><Check /></el-icon>
            <span>{{ approveLabel }}</span>
          </button>
          <button
            type="button"
            class="va-btn-reject"
            :disabled="decisionDisabled"
            @click="emit('submit-decision', 'reject')"
          >
            <el-icon aria-hidden="true"><Close /></el-icon>
            <span>{{ rejectLabel }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.va-tool-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  overflow: hidden;
}
.va-tool-card.is-awaiting_approval {
  border-color: var(--warning);
  background: var(--warning-soft);
}
.va-tool-card.is-awaiting_approval.is-urgent {
  border-color: var(--danger);
  background: var(--danger-soft);
}
.va-tool-card.is-rejected,
.va-tool-card.is-aborted {
  border-color: var(--line-strong);
}
.va-tool-head {
  width: 100%;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: nowrap;
  min-width: 0;
  padding: 8px 10px;
  font-size: var(--text-sm);
  text-align: left;
  color: inherit;
}
.va-tool-head.is-clickable {
  cursor: pointer;
}
.va-tool-head.is-clickable:hover {
  background: var(--bg-hover);
}
.va-chevron {
  color: var(--text-faint);
  flex-shrink: 0;
  font-size: var(--text-xs);
}
.va-approval-warn-icon {
  color: var(--warning);
  flex-shrink: 0;
}
.va-tool-card.is-urgent .va-approval-warn-icon {
  color: var(--danger);
}
.va-tool-zh {
  font-weight: 600;
  color: var(--text-strong);
  white-space: nowrap;
  flex-shrink: 0;
}
.va-tool-short {
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--line-subtle);
  background: var(--bg-inset);
  white-space: nowrap;
  flex-shrink: 0;
}
.va-tool-inline-summary,
.va-tool-target {
  flex: 1;
  min-width: 60px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.va-tool-status-pill {
  margin-left: auto;
  flex-shrink: 0;
}
.va-tool-body {
  padding: 0 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.va-approval-risk-note {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-strong);
}
.va-tool-summary {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text);
}
.va-tool-inset-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.va-inset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.va-inset-label {
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.va-copy-mini {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  cursor: pointer;
}
.va-copy-mini:hover {
  border-color: var(--line);
  background: var(--bg-hover);
  color: var(--text-strong);
}
.va-tool-pre,
.va-tool-result-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text);
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.va-tool-error {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}
.va-approval-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--line-subtle);
}
.va-reject-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-strong);
  font-size: var(--text-xs);
}
.va-reject-input::placeholder {
  color: var(--text-faint);
  opacity: 1;
}
.va-reject-input:focus-visible {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 24%, transparent);
}
.va-approval-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 2px;
}

/* 审批主按钮：确认操作用醒目实心（原生工具琥珀、MCP 写操作品牌蓝），带图标与 hover 反馈 */
.va-btn-approve {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 34px;
  min-width: 104px;
  padding: 0 16px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--brand);
  color: var(--text-inverse);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.15s ease;
}
.va-btn-approve .el-icon {
  font-size: 15px;
}
.va-btn-approve.is-native {
  background: var(--warning-strong);
}
.va-btn-approve:not(:disabled):hover {
  filter: brightness(1.1);
  box-shadow: 0 2px 10px color-mix(in oklch, var(--brand) 45%, transparent);
}
.va-btn-approve:not(:disabled):active {
  transform: translateY(1px);
}

/* 审批次按钮：拒绝为明确描边危险色，避免被误认为次要弱化操作 */
.va-btn-reject {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 34px;
  min-width: 96px;
  padding: 0 16px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.15s ease;
}
.va-btn-reject .el-icon {
  font-size: 15px;
}
.va-btn-reject:not(:disabled):hover {
  background: color-mix(in oklch, var(--danger) 18%, var(--bg-surface));
  box-shadow: 0 2px 10px color-mix(in oklch, var(--danger) 32%, transparent);
}
.va-btn-reject:not(:disabled):active {
  transform: translateY(1px);
}

.va-btn-approve:disabled,
.va-btn-reject:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.va-btn-approve:focus-visible,
.va-btn-reject:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--brand) 35%, transparent);
}
.va-btn-reject:focus-visible {
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--danger) 35%, transparent);
}
</style>
