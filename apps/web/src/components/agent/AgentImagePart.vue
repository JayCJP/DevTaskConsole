<script setup lang="ts">
/**
 * 小熊 Agent 图片片段：缩略图卡片（最大高 180px，圆角 --radius-sm，边框 --line-subtle）。
 * - `loading="lazy"` 延迟加载；`onerror` 时切换为占位文案，避免破图。
 * - 点击缩略图打开原图预览（Escape 或点击遮罩关闭）。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AgentImagePart } from '@devtask/shared'

const props = defineProps<{
  /** 图片片段（url 或 base64 来源） */
  part: AgentImagePart
}>()

/** 图片加载失败标记 */
const loadFailed = ref(false)
/** 是否处于放大预览态 */
const previewOpen = ref(false)

/** 解析图片地址：url 直接使用，base64 拼装 data URL */
const imageSrc = computed<string>(() => {
  const source = props.part.source
  if (source.type === 'url') return source.url
  return `data:${props.part.mediaType};base64,${source.data}`
})

/** 缩略图 alt 文案 */
const altText = computed(
  () => `图片（${props.part.mediaType.replace('image/', '').toUpperCase()}）`,
)

/** 切换预览态；加载失败时不打开 */
function openPreview(): void {
  if (loadFailed.value) return
  previewOpen.value = true
}

/** 关闭预览 */
function closePreview(): void {
  previewOpen.value = false
}

/** 图片加载失败回调 */
function onImageError(): void {
  loadFailed.value = true
  previewOpen.value = false
}

/** 全局按键监听：预览态下 Escape 关闭 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && previewOpen.value) closePreview()
}

// 图片片段来源变化时重置失败标记
watch(
  () => props.part.id,
  () => {
    loadFailed.value = false
    previewOpen.value = false
  },
)

watch(previewOpen, (open) => {
  if (open) document.addEventListener('keydown', onKeydown)
  else document.removeEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <figure class="va-image-part" :class="{ 'is-failed': loadFailed }">
    <div v-if="loadFailed" class="va-image-part__placeholder" role="img" :aria-label="altText">
      <span>图片加载失败</span>
    </div>
    <button
      v-else
      type="button"
      class="va-image-part__thumb-btn"
      :title="`${altText}，点击查看大图`"
      :aria-label="`${altText}，点击查看大图`"
      @click="openPreview"
    >
      <img
        class="va-image-part__thumb"
        :src="imageSrc"
        :alt="altText"
        loading="lazy"
        decoding="async"
        @error="onImageError"
      />
    </button>

    <div
      v-if="previewOpen"
      class="va-image-part__lightbox"
      role="dialog"
      aria-modal="true"
      :aria-label="`${altText}大图预览`"
      @click.self="closePreview"
    >
      <button
        type="button"
        class="va-image-part__close"
        aria-label="关闭大图预览"
        @click="closePreview"
      >
        ×
      </button>
      <img class="va-image-part__full" :src="imageSrc" :alt="altText" />
    </div>
  </figure>
</template>

<style scoped>
.va-image-part {
  margin: 6px 0;
  min-width: 0;
  max-width: 100%;
}
.va-image-part__thumb-btn {
  display: inline-flex;
  padding: 0;
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  cursor: zoom-in;
  overflow: hidden;
  line-height: 0;
  max-width: 100%;
}
.va-image-part__thumb-btn:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
.va-image-part__thumb {
  display: block;
  max-width: 100%;
  max-height: 180px;
  height: auto;
  object-fit: contain;
}
.va-image-part__placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 160px;
  min-height: 72px;
  padding: 12px 16px;
  border: 1px dashed var(--line-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.va-image-part__lightbox {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(0, 0, 0, 0.72);
}
.va-image-part__full {
  max-width: 92vw;
  max-height: 88vh;
  object-fit: contain;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
}
.va-image-part__close {
  position: absolute;
  top: 16px;
  right: 20px;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.va-image-part__close:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
</style>
