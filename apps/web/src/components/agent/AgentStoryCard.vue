<script setup lang="ts">
/**
 * 小熊 Agent 需求上下文卡：一个组件三处复用，杜绝样式漂移。
 *
 * - `inline`：消息内固化的需求卡摘要，可展开/折叠并打开实时详情抽屉。
 * - `picker`：`@` 选择器中的候选项，展示状态信息并标记是否已附着。
 * - `staged`：输入台已附着区的需求 chip，可聚焦检视或移除引用。
 */
import { computed } from 'vue'
import { Close } from '@element-plus/icons-vue'
import type { DisplayableContextCard } from '../../utils/agent-cards'
import {
  cardKindLabel,
  cardShortId,
  cardTitle,
  formatAgentTimestamp,
} from '../../utils/agent-cards'

/** 需求实例状态中文名 */
function formatInstanceStatus(status: string): string {
  if (status === 'running') return '运行中'
  if (status === 'error') return '异常'
  return '已停止'
}

const props = defineProps<{
  /** 要展示的需求上下文卡 */
  card: DisplayableContextCard
  /** 渲染形态：inline（消息内）/ picker（@ 选择器）/ staged（已附着区） */
  variant: 'inline' | 'picker' | 'staged'
  /** inline：卡片在消息内的唯一键（用于展开状态与 aria） */
  cardKey?: string
  /** inline：当前是否展开 */
  expanded?: boolean
  /** picker：是否已附着 */
  staged?: boolean
  /** picker：是否为键盘高亮项 */
  highlighted?: boolean
}>()

const emit = defineEmits<{
  /** inline：切换展开/折叠 */
  (e: 'toggle', key: string): void
  /** inline：打开右侧实时详情抽屉 */
  (e: 'open-detail', card: DisplayableContextCard): void
  /** picker：选中该卡 */
  (e: 'pick', card: DisplayableContextCard): void
  /** picker：鼠标移入（同步键盘高亮） */
  (e: 'hover', indexHint: 'enter'): void
  /** staged：聚焦右侧检视 */
  (e: 'focus', uid: string): void
  /** staged：移除引用 */
  (e: 'remove', uid: string): void
}>()

/** 消息内展示时使用的键 */
const inlineKey = computed(() => props.cardKey ?? props.card.cardId)
/** 卡片短标题 */
const shortId = computed(() => cardShortId(props.card))
/** 卡片中文标题 */
const title = computed(() => cardTitle(props.card))
/** 卡片类型标签 */
const kindLabel = computed(() => cardKindLabel(props.card.kind))
/** 快照时间展示文本 */
const snapshotTime = computed(() => formatAgentTimestamp(props.card.snapshotAt))
/** 已附着 chip 的唯一标识 */
const stagedUid = computed(() => inlineKey.value)

/** template 中超过两个条件的分支收敛为计算属性 */
const showInstancePill = computed(() => Boolean(props.card.instance))
const instanceText = computed(() => {
  const instance = props.card.instance
  if (!instance) return ''
  if (instance.status === 'running') return instance.port ? `:${instance.port}` : '运行中'
  return formatInstanceStatus(instance.status)
})
const isInstanceRunning = computed(() => props.card.instance?.status === 'running')
</script>

<template>
  <!-- inline：消息内需求卡 -->
  <div v-if="variant === 'inline'" class="va-inline-card">
    <button
      type="button"
      class="va-inline-card-head"
      :aria-expanded="Boolean(expanded)"
      @click="emit('toggle', inlineKey)"
    >
      <span class="mono va-card-id">{{ shortId }}</span>
      <span class="va-card-title">{{ title }}</span>
      <span class="va-meta-chip">{{ kindLabel }}</span>
      <span
        v-if="showInstancePill"
        class="va-pill tabular"
        :class="isInstanceRunning ? 'va-pill-live' : 'va-pill-muted'"
      >
        实例 {{ instanceText }}
      </span>
      <span class="va-snap-time tabular">快照 {{ snapshotTime }}</span>
    </button>

    <div v-if="expanded" class="va-inline-card-body">
      <div class="va-kv">
        <span>工作区</span>
        <code v-if="card.workspace" class="mono">{{ card.workspace.localPath }}</code>
        <em v-else>未创建 / 未绑定</em>
      </div>
      <div class="va-kv">
        <span>需求阶段</span>
        <span class="tabular">
          {{
            card.story
              ? `${card.story.mode} · Phase ${card.story.phase}${card.story.harnessActive ? '（Harness 活跃）' : ''}`
              : '无 story-info.json'
          }}
        </span>
      </div>
      <div class="va-kv">
        <span>定时巡检</span>
        <span class="tabular">
          {{ card.crons.length }} 条（启用 {{ card.crons.filter((c) => c.enabled).length }}）
        </span>
      </div>
      <div class="va-inline-actions">
        <button type="button" class="va-link-btn" @click="emit('open-detail', card)">
          打开实时详情抽屉 →
        </button>
      </div>
    </div>
  </div>

  <!-- picker：@ 选择器候选项 -->
  <button
    v-else-if="variant === 'picker'"
    type="button"
    class="va-picker-item"
    :class="{ 'is-staged': staged, 'is-highlighted': highlighted }"
    @mouseenter="emit('hover', 'enter')"
    @click="emit('pick', card)"
  >
    <div class="va-picker-title-row">
      <span class="mono va-card-id">{{ shortId }}</span>
      <strong class="va-picker-card-title">{{ title }}</strong>
      <span v-if="staged" class="va-pill va-pill-brand">已附着</span>
    </div>
    <div class="va-picker-sub tabular">
      <span>{{ kindLabel }}</span>
      <span v-if="card.workspace">{{ card.workspace.name }}</span>
      <span v-if="card.story">Phase {{ card.story.phase }}</span>
      <span v-if="card.instance">实例 {{ formatInstanceStatus(card.instance.status) }}</span>
    </div>
  </button>

  <!-- staged：输入台已附着 chip -->
  <div v-else class="va-staged-card-inner">
    <button
      type="button"
      class="va-chip-main"
      :title="`在右侧检视 ${title}`"
      @click="emit('focus', stagedUid)"
    >
      <span class="mono va-chip-id">{{ shortId }}</span>
      <span class="va-chip-text">{{ title }}</span>
    </button>
    <button
      type="button"
      class="va-chip-x"
      :aria-label="`移除引用 ${title}`"
      @click="emit('remove', stagedUid)"
    >
      <el-icon><Close /></el-icon>
    </button>
  </div>
</template>

<style scoped>
/* inline 形态 */
.va-inline-card {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  overflow: hidden;
}
.va-inline-card-head {
  width: 100%;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px 7px 2px;
  cursor: pointer;
  font-size: var(--text-sm);
  text-align: left;
  color: inherit;
}
.va-inline-card-head:hover {
  background: var(--bg-hover);
}
.va-card-id {
  color: var(--text-muted);
  font-size: var(--text-xs);
  flex-shrink: 0;
}
.va-card-title {
  font-weight: 500;
  color: var(--text-strong);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-snap-time {
  color: var(--text-faint);
  font-size: var(--text-xs);
  flex-shrink: 0;
}
.va-inline-card-body {
  padding: 8px 10px;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--text-sm);
}
.va-inline-actions {
  margin-top: 4px;
}

/* picker 形态 */
.va-picker-item {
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
.va-picker-item:last-child {
  border-bottom: 0;
}
.va-picker-item:hover,
.va-picker-item.is-highlighted {
  background: var(--bg-hover);
}
.va-picker-item.is-staged {
  background: var(--brand-soft);
}
.va-picker-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.va-picker-card-title {
  color: var(--text-strong);
  font-size: var(--text-sm);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-picker-sub {
  display: flex;
  gap: 10px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

/* staged 形态 */
.va-staged-card-inner {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.va-staged-card-icon {
  font-size: 13px;
  color: var(--brand);
  flex-shrink: 0;
}
.va-chip-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: inherit;
  cursor: pointer;
}
.va-chip-id {
  color: var(--text-muted);
  flex-shrink: 0;
}
.va-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.va-chip-x {
  width: 24px;
  height: 24px;
  border: 0;
  background: transparent;
  padding: 0;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  color: var(--text-muted);
  flex-shrink: 0;
}
.va-chip-x:hover {
  color: var(--danger);
}
</style>
