<script setup lang="ts">
/**
 * 小熊 Agent 拼接链路消息体：按 `parts` 顺序渲染非审批片段。
 *
 * - `renderItems` 由 computed 生成（`buildRenderItems`），模板只按 `item.kind` 分发；
 * - `text` 片段的 OpenUI Lang 兜底判定在 computed 内一次性完成，底层走模块级有界 memo
 *   （`Map<id:length, boolean>`，FIFO 淘汰，上限 128 条），不在模板调用函数；
 * - 仅 emit `openui-action`，审批类工具不在此渲染（由 `AgentView` 以 `AgentApprovalCard` 渲染）。
 */
import { computed } from 'vue'
import type { ActionEvent } from '@openuidev/vue-lang'
import type {
  AgentMessage,
  AgentTextPart,
  AgentToolCall,
  AgentToolCatalogItem,
} from '@devtask/shared'
import AgentOpenUiBlock from './AgentOpenUiBlock.vue'
import AgentResultBlock from './AgentResultBlock.vue'
import AgentThoughtChain from './AgentThoughtChain.vue'
import AgentImagePart from './AgentImagePart.vue'
import AgentTaskPart from './AgentTaskPart.vue'
import AgentNoticeRow from './AgentNoticeRow.vue'
import ReasoningBlock from '../chat/ReasoningBlock.vue'
import { buildRenderItems, type AgentRenderItem } from '../../utils/agent-parts'
import { buildThinkingSummary, mapToolCallsToThoughtItems } from '../../utils/agent-elx'
import { looksLikeOpenUiLangProgram } from '../../utils/openui-result'

const props = defineProps<{
  /** 助手消息（按 parts 顺序渲染） */
  message: AgentMessage
  /** 对话流是否仍在推送（用于 OpenUI 片段禁用交互） */
  isStreaming: boolean
  /** MCP 工具目录（用于工具节点中文名展示） */
  catalogTools?: readonly AgentToolCatalogItem[]
}>()

const emit = defineEmits<{
  /** OpenUI Renderer 抛出的组件动作（审批类由父级 AgentView 解析处理） */
  (e: 'openui-action', event: ActionEvent): void
}>()

/** OpenUI 兜底判定有界 memo 上限（FIFO 淘汰） */
const OPENUI_MEMO_LIMIT = 128

/** 模块级有界 memo：key = `${part.id}:${part.text.length}` → 是否为完整 OpenUI Lang 程序 */
const openUiFallbackMemo = new Map<string, boolean>()

/**
 * 带 memo 的 text 片段 OpenUI Lang 兜底判定（同步有界缓存，流式逐字增长时仅当长度变化才重新解析）。
 * @param part 文本片段
 * @returns 是完整 OpenUI Lang 程序返回 true
 */
function isOpenUiTextPart(part: AgentTextPart): boolean {
  const key = `${part.id}:${part.text.length}`
  const cached = openUiFallbackMemo.get(key)
  if (cached !== undefined) return cached
  const result = looksLikeOpenUiLangProgram(part.text)
  if (openUiFallbackMemo.size >= OPENUI_MEMO_LIMIT) {
    const oldestKey = openUiFallbackMemo.keys().next().value
    if (oldestKey !== undefined) openUiFallbackMemo.delete(oldestKey)
  }
  openUiFallbackMemo.set(key, result)
  return result
}

/** 时间线节点圆点颜色（沿用既有 AgentView token 色值） */
const thoughtDotColors = {
  loading: '#409eff',
  success: '#67c23a',
  error: '#f56c6c',
} as const

/** 工具目录（父级未传时按空目录处理） */
const catalogTools = computed<readonly AgentToolCatalogItem[]>(() => props.catalogTools ?? [])

/**
 * 工具状态文案（供时间线节点标题展示）。
 * @param tc 工具调用
 * @returns 中文状态标签
 */
function toolStatusLabel(tc: AgentToolCall): string {
  switch (tc.status) {
    case 'running':
      return '执行中'
    case 'done':
      return '已完成'
    case 'awaiting_approval':
      return '待审批'
    case 'approved':
      return '已批准'
    case 'rejected':
      return '已拒绝'
    case 'aborted':
      return '已中断'
    default:
      return tc.status
  }
}

/**
 * 将单个渲染项适配为模板直接可用的展示数据（在 computed 内完成，不在模板调用函数）：
 * - `tools` 组补充 `toolsView`（总览摘要 + 时间线节点）；
 * - 其它渲染项原样透传。
 */
type AgentRenderViewItem = AgentRenderItem & {
  toolsView?: {
    summary: ReturnType<typeof buildThinkingSummary>
    items: ReturnType<typeof mapToolCallsToThoughtItems>
  }
}

/** 渲染项（含 text 片段 OpenUI 兜底判定与工具组视图） */
const renderViewItems = computed<AgentRenderViewItem[]>(() => {
  const baseItems = buildRenderItems(props.message.parts, isOpenUiTextPart)
  return baseItems.map((item) => {
    if (item.kind !== 'tools') return item
    return {
      ...item,
      toolsView: {
        summary: buildThinkingSummary(item.toolCalls, props.message.status, catalogTools.value),
        items: mapToolCallsToThoughtItems(item.toolCalls, catalogTools.value, toolStatusLabel),
      },
    }
  })
})

/**
 * 判断渲染项中是否带可用工具视图（模板中替代多条件判断）。
 * @param item 渲染项
 * @returns 含总览摘要时返回 true
 */
function hasToolsView(item: AgentRenderViewItem): boolean {
  return item.kind === 'tools' && Boolean(item.toolsView?.summary)
}

/**
 * 取渲染项工具组的总览摘要。
 * @param item 渲染项
 * @returns 过程总览（无则返回真实值供模板使用）
 */
function toolsSummaryOf(item: AgentRenderViewItem) {
  return item.toolsView?.summary ?? null
}

/**
 * 取渲染项工具组的时间线节点。
 * @param item 渲染项
 * @returns 时间线节点数组
 */
function toolsItemsOf(item: AgentRenderViewItem) {
  return item.toolsView?.items ?? []
}

/**
 * 将 OpenUI 片段动作上抛给父级。
 * @param event Renderer 动作事件
 */
function emitOpenUiAction(event: ActionEvent): void {
  emit('openui-action', event)
}
</script>

<template>
  <div class="va-msg-parts">
    <template v-for="item in renderViewItems" :key="item.key">
      <ReasoningBlock
        v-if="item.kind === 'reasoning'"
        :status="item.part.status"
        :content="item.part.text"
        :redacted="Boolean(item.part.redacted)"
        :duration-ms="item.part.durationMs"
      />

      <AgentOpenUiBlock
        v-else-if="item.kind === 'text' && item.fallbackOpenUi"
        :text="item.part.text"
        :is-streaming="false"
        @action="emitOpenUiAction"
      />
      <AgentResultBlock
        v-else-if="item.kind === 'text' && Boolean(item.part.text)"
        :content="item.part.text"
      />

      <AgentOpenUiBlock
        v-else-if="item.kind === 'openui'"
        :text="item.part.text"
        :is-streaming="isStreaming && item.part.status === 'streaming'"
        @action="emitOpenUiAction"
      />

      <AgentThoughtChain
        v-else-if="hasToolsView(item)"
        :summary="toolsSummaryOf(item)"
        :items="toolsItemsOf(item)"
        :dot-colors="thoughtDotColors"
        variant-class="va-thinking-summary"
      />

      <AgentImagePart v-else-if="item.kind === 'image'" :part="item.part" />
      <AgentTaskPart v-else-if="item.kind === 'task'" :part="item.part" />
      <AgentNoticeRow v-else-if="item.kind === 'notice'" :part="item.part" />
    </template>
  </div>
</template>

<style scoped>
.va-msg-parts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  max-width: 100%;
}
.va-msg-parts :deep(.elx-thinking) {
  margin: 4px 0;
}
</style>
