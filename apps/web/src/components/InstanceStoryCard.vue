<script setup lang="ts">
import { computed } from 'vue'
import type { StoryServiceInfo } from '../composables/useServiceLifecycle'

const props = defineProps<{
  /** Story 标识 */
  storyId: string
  /** Story 标题 */
  title: string
  /** 所属工作区名称；与 Story 标题相同时上层已展示，这里去重 */
  workspaceName?: string
  /** 工作区相对路径，仅作悬停提示，不占列表空间 */
  workspacePath?: string
  /** 服务登记；未登记时缺省 */
  service?: StoryServiceInfo
  /** 该 Story 下的会话数量 */
  sessionCount: number
  /** 是否正在查看该 Story 的主会话 */
  active: boolean
  /** 是否正在查看该 Story 下的某个会话 */
  containsActive?: boolean
  /** 最近一次服务操作的失败原因 */
  error?: string
}>()

const emit = defineEmits<{
  /** 把该 Story 设为右侧当前关注对象 */
  focus: []
}>()

/** 状态点样式 */
const dotClass = computed(() => {
  const status = props.service?.status
  if (status === 'running') return 'is-active'
  if (status === 'failed') return 'is-error'
  return ''
})

/** 状态中文文案 */
const statusLabel = computed(() => {
  const status = props.service?.status
  if (status === 'running') return '运行中'
  if (status === 'starting') return '启动中'
  if (status === 'failed') return '异常'
  if (status === 'stopped') return '已停止'
  return '未启动'
})

/** 状态徽标样式 */
const statusClass = computed(() => {
  const status = props.service?.status
  if (status === 'running') return 'tag-success'
  if (status === 'failed') return 'tag-danger'
  if (status === 'stopped') return ''
  return 'tag-warning'
})

/** 是否运行中：用于给当前可操作实例加焦点态（非运行中保持弱化） */
const isRunning = computed(() => props.service?.status === 'running')

/**
 * 展示标题：Story 标题与工作区名重复时留空，避免同一字符串在层级里读两遍。
 * 此时用 Story ID 作为区分线索，工作区名由上层分组标题承担。
 */
const displayTitle = computed(() =>
  props.workspaceName && props.title === props.workspaceName ? '' : props.title,
)

/** 副标题：仅端口；会话数为 0 时不再重复显示「0 会话」噪声 */
const subtitle = computed(() => (props.service?.port ? `端口 ${props.service.port}` : '端口未分配'))

/** 悬停提示：人类可读标题优先，补全 Story ID 与工作区路径（标题被省略时可 recovery） */
const tooltip = computed(() =>
  [props.title, props.storyId, props.workspacePath].filter(Boolean).join(' · '),
)
</script>

<template>
  <article
    class="instance-story"
    :class="{
      'is-current': props.active,
      'has-current-child': props.containsActive,
      'has-sessions': props.sessionCount > 0,
      'is-running': isRunning,
    }"
  >
    <button
      type="button"
      class="instance-story-button"
      :aria-pressed="props.active"
      :aria-label="`打开主会话：${props.title}`"
      :title="tooltip"
      @click="emit('focus')"
    >
      <span class="status-dot" :class="dotClass" :aria-label="`服务状态：${statusLabel}`" />
      <span class="instance-story-text">
        <span class="instance-story-title">
          <strong v-if="displayTitle">{{ displayTitle }}</strong>
          <code v-else class="instance-story-storyshort" :title="props.storyId">{{
            props.storyId
          }}</code>
          <span class="session-kind">主会话</span>
        </span>
      </span>
      <span class="tag" :class="statusClass">{{ statusLabel }}</span>
      <small class="instance-story-subtitle">{{ subtitle }}</small>
    </button>
    <p v-if="props.error" class="mapping-error" role="alert">{{ props.error }}</p>
  </article>
</template>
