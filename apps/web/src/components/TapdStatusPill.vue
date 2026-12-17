<script setup lang="ts">
import { computed } from 'vue'
import { resolveTapdStatus, tapdStatusGroupLabel, type TapdStatusKind } from '../utils/tapd-status'

/**
 * 统一渲染 TAPD 需求 / 缺陷状态的语义色药丸。
 * 复用全局 .tag / .tag-* 样式，不在组件内重复定义颜色，保证跨页面视觉一致。
 */
const props = defineProps<{
  /** TAPD 原始状态码，如 status_9 / developing / reopened */
  code?: string
  /** TAPD 工作流返回的中文状态名（可选，优先展示） */
  label?: string
  /** 状态类别，默认 story */
  kind?: TapdStatusKind
  /** 是否在药丸上追加阶段分组中文名（如「· 发布」） */
  showGroup?: boolean
}>()

/** 解析后的展示元信息 */
const status = computed(() => resolveTapdStatus(props.code, props.label, props.kind ?? 'story'))
/** 药丸语义色类，对应全局 .tag-info/.tag-success/.tag-warning/.tag-danger/.tag-neutral */
const toneClass = computed(() => `tag-${status.value.tone}`)
/** 阶段分组中文名 */
const groupLabel = computed(() => tapdStatusGroupLabel(status.value.group))
</script>

<template>
  <span class="tag" :class="toneClass" :title="code">
    {{ status.text }}<template v-if="showGroup"> · {{ groupLabel }}</template>
  </span>
</template>
