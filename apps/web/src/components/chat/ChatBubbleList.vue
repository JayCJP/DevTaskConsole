<script setup lang="ts" generic="T extends ChatBubbleItem">
/**
 * 自有气泡列表组件：替代 vue-element-plus-x 的 BubbleList，供单需求实例页对话流使用。
 *
 * - 保留原 elx-bubble 系列类名，沿用项目 style.css 中既有的角色样式与滚动条样式，确保视觉无回归。
 * - 保留 autoScroll：流式内容增长时若用户在底部附近则自动滚底；首屏强制滚底。
 * - 通过插槽暴露 avatar / header / content / loading，业务区自行渲染消息细节。
 * - 通过 defineExpose 暴露 scrollToBottom，供外部主动滚动（如发送消息后）。
 */
import { nextTick, onMounted, ref, watch } from 'vue'
import type { ChatBubbleItem } from '../../utils/chat-view-model'

const props = withDefaults(
  defineProps<{
    /** 气泡条目列表 */
    items: readonly T[]
    /** 是否在底部附近时自动跟随滚动 */
    autoScroll?: boolean
    /** 是否显示「回到底部」按钮 */
    showBackButton?: boolean
    /** 判定「底部附近」的像素阈值 */
    backButtonThreshold?: number
    /** 列表最大高度（透传到根节点样式） */
    maxHeight?: string
    /** 用户上翻阅读期间累计的新内容条数（0 不提示；>0 在回到底部按钮上提示「N 条新内容」） */
    unseenCount?: number
  }>(),
  {
    autoScroll: true,
    showBackButton: true,
    backButtonThreshold: 64,
    maxHeight: '100%',
    unseenCount: 0,
  },
)

/** 滚动位置事件：供宿主记录当前会话视图是否在底部（不抢焦点、不自动滚底） */
const emit = defineEmits<{
  (event: 'scroll-state', state: { atBottom: boolean }): void
}>()

/** 实际滚动列表（内层） */
const listRef = ref<HTMLElement | null>(null)
/** 当前是否处于底部附近（控制回到底部按钮显隐与 autoScroll 跟随） */
const isAtBottom = ref(true)

/**
 * 判断当前滚动位置是否接近底部。
 * @returns 距离底部不超过阈值时为 true；容器不存在时视为 true
 */
function checkNearBottom(): boolean {
  const el = listRef.value
  if (!el) return true
  return el.scrollHeight - el.scrollTop - el.clientHeight <= props.backButtonThreshold
}

/** 容器滚动时同步底部状态 */
function onScroll(): void {
  const next = checkNearBottom()
  if (next !== isAtBottom.value) {
    isAtBottom.value = next
    emit('scroll-state', { atBottom: next })
  }
}

/**
 * 滚动到底部。
 * @param smooth 是否使用平滑滚动；默认 false（与旧 BubbleList.scrollToBottom(false) 行为一致）
 */
function scrollToBottom(smooth = false): void {
  const el = listRef.value
  if (!el) return
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  isAtBottom.value = true
}

/** 首屏强制滚底 */
onMounted(() => {
  void nextTick(() => scrollToBottom(false))
})

/**
 * 内容变化时自动跟随：仅当开启 autoScroll 且用户在底部附近时滚底。
 * 观察源 = 正文拼接 + 条目数，正文逐字增长时触发；不观察深层结构，避免工具/思考高频增长引发抖动。
 */
watch(
  () => props.items.map((item) => item.content).join('\u0000') + `|${props.items.length}`,
  () => {
    if (!props.autoScroll) return
    void nextTick(() => {
      if (isAtBottom.value) scrollToBottom(false)
    })
  },
)

/**
 * 思考链/工具调用数量变化时也补一次跟随（不带正文的流式阶段，例如只新增工具步骤）。
 * 比较摘要字符串，只有数量真正变化才触发。
 */
watch(
  () =>
    props.items
      .map((item) => {
        const extra = item as ChatBubbleItem & {
          toolCallCount?: number
          hasThought?: boolean
        }
        return `${extra.hasThought ? 1 : 0}:${extra.toolCallCount ?? 0}`
      })
      .join('|'),
  () => {
    if (!props.autoScroll) return
    void nextTick(() => {
      if (isAtBottom.value) scrollToBottom(false)
    })
  },
)

defineExpose({ scrollToBottom })
</script>

<template>
  <div class="elx-bubble-list" :style="{ maxHeight }">
    <div ref="listRef" class="elx-bubble-list__list" @scroll.passive="onScroll">
      <div
        v-for="item in items"
        :key="item.key"
        class="elx-bubble"
        :class="[
          `elx-bubble--${item.placement}`,
          item.variant === 'filled' ? 'elx-bubble--filled' : 'elx-bubble--borderless',
        ]"
        :style="{ '--elx-bubble-content-max-width': item.maxWidth }"
      >
        <div class="elx-bubble__avatar">
          <slot name="avatar" :item="item" />
        </div>
        <div class="elx-bubble__content" :class="`elx-bubble__content--${item.shape}`">
          <div class="elx-bubble__header"><slot name="header" :item="item" /></div>
          <div v-if="item.loading" class="elx-bubble__loading-wrap">
            <slot name="loading" :item="item" />
          </div>
          <slot v-else name="content" :item="item" />
        </div>
      </div>
    </div>
    <button
      v-if="showBackButton && !isAtBottom"
      type="button"
      class="job-output-scroll-bottom-btn"
      @click="scrollToBottom(true)"
    >
      <template v-if="unseenCount > 0">有 {{ unseenCount }} 条新内容</template>
      <template v-else>回到底部</template>
    </button>
  </div>
</template>

<style scoped>
.elx-bubble-list {
  position: relative;
  overflow: hidden;
}
.elx-bubble-list__list {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  height: 100%;
}
.elx-bubble {
  display: flex;
}
.elx-bubble--end {
  flex-direction: row-reverse;
}
.elx-bubble__content {
  min-width: 0;
}
.elx-bubble__loading-wrap {
  min-height: 24px;
}
</style>
