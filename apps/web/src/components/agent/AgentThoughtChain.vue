<script setup lang="ts">
/**
 * 小熊 Agent 思考链适配层：把业务侧的 AgentThinkingSummary / AgentThoughtChainItem
 * 归一化为通用思考链组件所需的 props，自身不再实现渲染逻辑。
 *
 * 通用实现位于 `components/chat/ThoughtChain.vue`，单需求实例页也直接复用它，
 * 本文件仅为保持 AgentView.vue 既有调用签名而保留。
 */
import { computed } from 'vue'
import ThoughtChain, { type ThoughtDotColors } from '../chat/ThoughtChain.vue'
import type { AgentThoughtChainItem, AgentThinkingSummary } from '../../utils/agent-elx'
import type { ThoughtItem, ThoughtSummary } from '../../utils/chat-view-model'

const props = withDefaults(
  defineProps<{
    /** 过程总览（业务类型） */
    summary: AgentThinkingSummary | null
    /** 时间线节点列表（业务类型） */
    items: readonly AgentThoughtChainItem[]
    /** 节点圆点颜色映射 */
    dotColors: ThoughtDotColors
    /** 是否是不可交互的 loading 占位 */
    loading?: boolean
    /** 根节点附加样式类名 */
    variantClass?: string
  }>(),
  { loading: false, variantClass: 'va-thinking-summary' },
)

/** 业务摘要适配为通用摘要（字段同构，仅做类型收敛） */
const genericSummary = computed<ThoughtSummary | null>(() => props.summary)
/** 业务节点适配为通用节点（字段同构，丢弃业务专属的 toolCall 字段；透传 icon/action/durationMs/riskTag） */
const genericItems = computed<ThoughtItem[]>(() =>
  props.items.map((item) => ({
    id: item.id,
    title: item.title,
    thinkTitle: item.thinkTitle,
    thinkContent: item.thinkContent,
    status: item.status,
    isCanExpand: item.isCanExpand,
    isDefaultExpand: item.isDefaultExpand,
    ...(item.icon ? { icon: item.icon } : {}),
    ...(item.action ? { action: item.action } : {}),
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...(item.riskTag ? { riskTag: item.riskTag } : {}),
  })),
)
</script>

<template>
  <ThoughtChain
    :summary="genericSummary"
    :items="genericItems"
    :dot-colors="dotColors"
    :loading="loading"
    :variant-class="variantClass"
  >
    <template #label="slotProps"><slot name="label" v-bind="slotProps" /></template>
    <template #content="slotProps"><slot name="content" v-bind="slotProps" /></template>
  </ThoughtChain>
</template>
