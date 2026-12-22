<script setup lang="ts">
/**
 * 左侧会话列表的后台进度条：汇总所有已跟踪会话的「执行中 / 待审批 / 等待回答 / 结果待确认」标记。
 * - 只展示标记（不展示消息正文），后台更新不抢焦点、不滚动当前对话；
 * - 点击某条标记回到对应会话（由宿主决定切换当前视图，不中断原轮次）。
 */
interface BackgroundSessionMark {
  /** 需求 ID */
  storyId: string
  /** 会话 ID */
  sessionId: string
  /** 会话显示名（无名称时用短 ID） */
  name: string
  /** 标记类型 */
  kind: 'running' | 'permission' | 'answer' | 'unconfirmed'
  /** 中文标签 */
  label: string
  /** 是否当前正在查看的会话 */
  active: boolean
}

defineProps<{
  /** 需要展示的后台会话标记列表 */
  marks: BackgroundSessionMark[]
}>()

const emit = defineEmits<{
  /** 点击会话标记：回到对应会话 */
  select: [storyId: string, sessionId: string]
}>()
</script>

<template>
  <div v-if="marks.length" class="ac-session-rail" role="status" aria-label="会话执行状态">
    <p class="ac-session-rail-title">后台会话进度</p>
    <ul class="ac-session-rail-list">
      <li v-for="mark in marks" :key="`${mark.storyId}:${mark.sessionId}`">
        <button
          type="button"
          class="ac-session-rail-item"
          :class="{ 'is-active': mark.active }"
          :title="`${mark.storyId} · ${mark.name}：${mark.label}`"
          @click="emit('select', mark.storyId, mark.sessionId)"
        >
          <span class="ac-session-exec-mark" :class="`ac-session-exec-mark--${mark.kind}`">{{
            mark.label
          }}</span>
          <span class="ac-session-rail-name">{{ mark.name }}</span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.ac-session-rail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line-subtle);
}
.ac-session-rail-title {
  margin: 0;
  font-size: var(--text-2xs);
  color: var(--muted);
}
.ac-session-rail-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ac-session-rail-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  text-align: left;
}
.ac-session-rail-item.is-active {
  background: var(--brand-soft);
}
.ac-session-rail-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
