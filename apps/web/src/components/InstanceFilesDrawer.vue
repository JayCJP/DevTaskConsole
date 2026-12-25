<script setup lang="ts">
/**
 * 实例文件树抽屉（只读）。
 * 左 32% 为逐层懒加载的实例文件树，右 68% 为文件预览；
 * 仅调用 useInstanceFiles 暴露的只读操作，不提供任何写能力。
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { Document, Folder, Refresh, Search } from '@element-plus/icons-vue'
import {
  useInstanceFiles,
  type InstanceFileNode,
  type InstanceSearchHit,
} from '../composables/useInstanceFiles'
import { escapeHtml, highlightCode } from '../utils/shiki-highlight'
import { renderMarkdown } from '../utils/markdown'

const props = defineProps({
  /** 抽屉显隐 */
  modelValue: { type: Boolean, default: false },
  /** 当前实例（Story）标识 */
  storyId: { type: String, required: true },
  /** 当前实例工作目录绝对路径，用于抽屉顶部展示 */
  cwd: { type: String, default: '' },
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
}>()

// 解构保持 ref 绑定，避免整个 composable 对象被 Vue 代理解包导致 .value 失效
const {
  treeNodes,
  loading: treeLoading,
  error: treeErrorText,
  selectedFile,
  previewLoading,
  previewType,
  previewText,
  previewBlobUrl,
  previewError: previewErrorText,
  formatSize,
  open: openFiles,
  close: closeFiles,
  loadChildren,
  markNodeExpanded,
  markNodeCollapsed,
  expandedPaths,
  selectNode,
  refresh: refreshFiles,
  downloadSelected,
  searchActive,
  searchResults,
  searchLoading,
  searchError: searchErrorText,
  searchFiles,
  clearSearch,
} = useInstanceFiles(() => props.storyId)

/** el-tree 字段名映射：相对路径作为唯一 node-key */
const treeProps = {
  label: 'name',
  children: 'children',
  isLeaf: (data: InstanceFileNode) => data.type !== 'directory',
}

/** 当前目录路径：优先展示实例工作目录 */
const currentDirectory = computed(() => props.cwd || '实例工作目录')

/** 选中文件的展示类型文案 */
const selectedTypeLabel = computed(() => {
  const name = selectedFile.value?.name ?? ''
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot + 1) : ''
  if (ext) return `${ext.toUpperCase()} 文件`
  return selectedFile.value?.type === 'directory' ? '目录' : '文件'
})

/** 选中文件类型与预览模式的综合标签 */
const previewBadge = computed(() => {
  switch (previewType.value) {
    case 'image':
      return '图片预览'
    case 'text':
      return showRenderedMarkdown.value
        ? 'Markdown 渲染'
        : highlightLang.value === 'text'
          ? '文本预览'
          : `${highlightLang.value.toUpperCase()} 高亮`
    case 'binary':
      return '二进制文件'
    case 'oversize':
      return '超出预览上限'
    case 'error':
      return '读取失败'
    default:
      return selectedTypeLabel.value
  }
})

/** 顶部文件树错误信息是否可见 */
const showTreeError = computed(() => Boolean(treeErrorText.value))

/** 是否需要展示下载按钮（超大 / 二进制 / 错误态均提供本地保存入口） */
const showDownloadButton = computed(() => {
  if (!selectedFile.value) return false
  return ['oversize', 'binary', 'error'].includes(previewType.value)
})

/** 是否显示选中文件的空态 */
const showEmptyPreview = computed(
  () => !selectedFile.value && previewType.value === 'empty' && !previewLoading.value,
)

/** 是否显示加载态 */
const showPreviewLoading = computed(() => previewLoading.value)

/** 是否显示图片预览 */
const showImagePreview = computed(
  () => previewType.value === 'image' && Boolean(previewBlobUrl.value),
)

/** 是否显示文本预览 */
const showTextPreview = computed(() => previewType.value === 'text' && !previewLoading.value)

/** 是否显示提示类预览（错误 / 超大 / 二进制） */
const showNoticePreview = computed(() =>
  ['oversize', 'binary', 'error'].includes(previewType.value),
)

/** 提示面板的标题，按预览类型给出明确文案 */
const noticeTitle = computed(() => {
  switch (previewType.value) {
    case 'oversize':
      return '文件过大，无法内联预览'
    case 'binary':
      return '不支持内联预览'
    case 'error':
      return '无法读取文件'
    default:
      return ''
  }
})

/** Shiki 高亮后的源码 HTML，先同步给出转义纯文本，再异步替换为语法高亮结果 */
const highlightHtml = ref('')

/** 当前命中的 Shiki 语言 ID，未识别时为 text */
const highlightLang = ref('text')

/** Markdown 预览模式：源码高亮或渲染后的阅读视图 */
const markdownView = ref<'source' | 'rendered'>('source')

/** 当前选中文件是否为 Markdown */
const isMarkdownFile = computed(() => /\.(md|markdown)$/i.test(selectedFile.value?.name ?? ''))

/** 是否展示 Markdown 的「源码 / 渲染」切换 */
const showMarkdownViewSwitch = computed(() => isMarkdownFile.value && showTextPreview.value)

/** 是否展示 Shiki 高亮源码 */
const showShikiSource = computed(
  () => showTextPreview.value && !(isMarkdownFile.value && markdownView.value === 'rendered'),
)

/** 是否展示 Markdown 渲染视图 */
const showRenderedMarkdown = computed(
  () => showTextPreview.value && isMarkdownFile.value && markdownView.value === 'rendered',
)

/** Markdown 渲染视图 HTML（markdown-it 已禁用原始 HTML） */
const renderedMarkdownHtml = computed(() =>
  showRenderedMarkdown.value ? renderMarkdown(previewText.value) : '',
)

/** 递增高亮代次，用于丢弃切换文件后的过期异步高亮结果 */
let highlightGeneration = 0

watch(
  [previewText, selectedFile, showTextPreview],
  async () => {
    const generation = ++highlightGeneration
    if (!showTextPreview.value) {
      highlightHtml.value = ''
      highlightLang.value = 'text'
      return
    }
    // 同步先展示转义纯文本，避免 Shiki 语法按需加载期间预览空白
    highlightHtml.value = escapeHtml(previewText.value)
    try {
      const result = await highlightCode(previewText.value, selectedFile.value?.name ?? '')
      if (generation !== highlightGeneration) return
      highlightHtml.value = result.html
      highlightLang.value = result.lang
    } catch {
      if (generation !== highlightGeneration) return
      highlightHtml.value = escapeHtml(previewText.value)
      highlightLang.value = 'text'
    }
  },
  { immediate: true },
)

onUnmounted(() => {
  highlightGeneration += 1
})

/** el-tree 树节点最小结构，避免耦合 Element Plus 内部类型 */
interface LazyTreeNode {
  level: number
  data: InstanceFileNode
}

/** el-tree 重建代次：刷新或重新打开时强制重新触发根层懒加载 */
const treeVersion = ref(0)

/** 刷新期间屏蔽旧树实例在卸载/重建时发出的展开或收起事件 */
const isRefreshing = ref(false)

/** 当前 el-tree 实例，仅用于刷新后显式回填已展开目录 */
interface TreeStoreHandle {
  setDefaultExpandedKeys: (keys: string[]) => void
}
interface TreeInstanceHandle {
  store?: TreeStoreHandle
}
const treeRef = ref<TreeInstanceHandle | null>(null)

/** 根层待回填的 resolve 及其所属树代次，避免旧树回调回填到新树实例 */
let pendingRootResolve: {
  generation: number
  resolve: (data: InstanceFileNode[]) => void
} | null = null

/** 清空根层挂起回调，递增树代次前调用 */
function clearRootResolve(): void {
  pendingRootResolve = null
}

/** 根层数据到达后仅回填当前树代次的 el-tree 懒加载回调 */
function flushRootNodes(): void {
  if (
    pendingRootResolve &&
    pendingRootResolve.generation === treeVersion.value &&
    treeNodes.value.length > 0
  ) {
    const resolve = pendingRootResolve.resolve
    clearRootResolve()
    resolve(treeNodes.value)
  }
}

watch(treeNodes, flushRootNodes)

/**
 * el-tree 懒加载回调：根节点等待 open() 的结果，目录节点逐层请求 fs-list。
 * @param node 当前展开的树节点
 * @param resolve el-tree 的子节点回填回调
 * @returns Promise<void>
 */
async function loadTreeChildren(
  node: LazyTreeNode,
  resolve: (data: InstanceFileNode[]) => void,
): Promise<void> {
  try {
    if (node.level === 0) {
      if (treeNodes.value.length > 0) resolve(treeNodes.value)
      else {
        // 同一树代次仅保留最后一次根层回调，避免旧回调误回填
        pendingRootResolve = { generation: treeVersion.value, resolve }
      }
      return
    }
    const data = node.data
    await loadChildren(data)
    resolve(data.children)
  } catch {
    // 错误信息由 composable 的 error / node.loadError 承载
    resolve([])
  }
}

/**
 * 点击树节点：仅文件节点触发预览，目录由 el-tree 自行展开/收起且保持右侧预览不变。
 * @param data 被点击的节点数据
 * @returns Promise<void>
 */
async function handleNodeClick(data: InstanceFileNode): Promise<void> {
  if (data.type !== 'file') return
  try {
    await selectNode(data)
  } catch {
    // 错误信息由 composable 的 previewError 承载
  }
}

/**
 * 节点 tooltip 文案：绝对路径与修改时间。
 * @param data 树节点数据
 * @returns 多行提示文本
 */
function tooltipOf(data: InstanceFileNode): string {
  const modified = data.modifiedTime ? `修改时间：${data.modifiedTime}` : ''
  return [data.path, modified].filter(Boolean).join('\n')
}

/**
 * 文件节点旁的格式化大小。
 * @param data 树节点数据
 * @returns 目录为空串，文件为可读大小
 */
function sizeOf(data: InstanceFileNode): string {
  return data.type === 'file' ? formatSize(data.size) : ''
}

/** 打开抽屉时加载根层；关闭时调用 close 清空树与预览，防止切换实例串台 */
watch(
  () => props.modelValue,
  async (visible) => {
    try {
      if (visible) {
        clearRootResolve()
        treeVersion.value += 1
        await openFiles()
        flushRootNodes()
      } else {
        clearRootResolve()
        cancelPendingSearch()
        searchInput.value = ''
        closeFiles()
      }
    } catch {
      // 加载失败由 treeErrorText 展示
    }
  },
  { immediate: true },
)

/**
 * el-drawer 请求更新显隐：关闭时立即清空状态并同步父组件。
 * @param value 抽屉目标显隐值
 */
function handleModelValueUpdate(value: boolean): void {
  if (!value) {
    clearRootResolve()
    cancelPendingSearch()
    searchInput.value = ''
    closeFiles()
  }
  emit('update:modelValue', value)
}

/**
 * 抽屉关闭（含遮罩与 ESC）：同步显隐并清空状态。
 */
function handleDrawerClose(): void {
  clearRootResolve()
  cancelPendingSearch()
  searchInput.value = ''
  closeFiles()
  emit('update:modelValue', false)
}

/** 向父组件暴露 close，便于切换实例或服务离线时强制清空树与预览 */
defineExpose({ close: closeFiles })

/**
 * 手动刷新：先完成数据刷新，再重建树视图并显式回填已展开目录与当前预览。
 * el-tree 仅在节点创建时读取 default-expanded-keys，若先重建树再清空/恢复
 * expandedPaths，新树节点创建时拿到的将是空展开列表，导致已展开目录全部收起。
 * @returns Promise<void>
 */
async function handleRefresh(): Promise<void> {
  if (isRefreshing.value) return
  isRefreshing.value = true
  clearRootResolve()
  try {
    await refreshFiles()
    clearRootResolve()
    treeVersion.value += 1
    await nextTick()
    // 新树挂载后显式触发一次展开回填，规避 props.data / default-expanded-keys 的 watcher 顺序竞争
    treeRef.value?.store?.setDefaultExpandedKeys([...expandedPaths.value])
    flushRootNodes()
  } catch {
    // 刷新失败由 treeErrorText 展示
  } finally {
    isRefreshing.value = false
  }
}

/**
 * 目录节点展开时幂等记录展开路径，不影响右侧预览。
 * el-tree 的 node-expand 事件签名为 (data, node, instance)，首参即节点数据。
 * @param data 被展开的目录节点数据
 */
function handleNodeExpand(data: InstanceFileNode): void {
  if (isRefreshing.value) return
  markNodeExpanded(data)
}

/**
 * 目录节点收起时幂等移除展开路径，不影响右侧预览。
 * @param data 被收起的目录节点数据
 */
function handleNodeCollapse(data: InstanceFileNode): void {
  if (isRefreshing.value) return
  markNodeCollapsed(data)
}

/** 搜索框输入值 */
const searchInput = ref('')
/** 输入防抖计时器 */
let searchTimer: ReturnType<typeof setTimeout> | null = null

/** 取消尚未触发的搜索防抖 */
function cancelPendingSearch(): void {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
}

/** 是否展示搜索结果面板 */
const showSearchResults = computed(() => searchActive.value)
/** 是否展示「无匹配文件」提示 */
const showSearchEmpty = computed(
  () =>
    showSearchResults.value &&
    !searchLoading.value &&
    !searchErrorText.value &&
    searchResults.value.length === 0,
)

/** 输入变化后防抖触发只读搜索 */
watch(searchInput, (value) => {
  cancelPendingSearch()
  searchTimer = setTimeout(() => {
    void runSearch(value)
  }, 250)
})

/** 切换实例时清空搜索输入与待触发请求 */
watch(
  () => props.storyId,
  () => {
    cancelPendingSearch()
    searchInput.value = ''
  },
)

onUnmounted(() => {
  cancelPendingSearch()
})

/**
 * 执行搜索，错误由 composable 的 searchError 承载。
 * @param value 搜索关键字
 * @returns Promise<void>
 */
async function runSearch(value: string): Promise<void> {
  try {
    await searchFiles(value)
  } catch {
    // 搜索异常已在 searchFiles 内转换为 searchError 文案
  }
}

/** 清空搜索框与搜索结果，恢复文件树 */
function handleSearchClear(): void {
  cancelPendingSearch()
  searchInput.value = ''
  clearSearch()
}

/**
 * 点击搜索结果：复用树节点的预览流程，保持右侧内容同步。
 * @param hit 搜索命中条目
 * @returns Promise<void>
 */
async function handleSearchHitClick(hit: InstanceSearchHit): Promise<void> {
  try {
    await selectNode(hit)
  } catch {
    // 错误信息由 composable 的 previewError 承载
  }
}
</script>

<template>
  <el-drawer
    class="instance-files-drawer"
    :model-value="props.modelValue"
    size="min(1080px, 96vw)"
    :close-on-click-modal="true"
    :close-on-press-escape="true"
    @update:model-value="handleModelValueUpdate"
    @close="handleDrawerClose"
  >
    <template #header>
      <div class="ifd-header">
        <div class="ifd-header-main">
          <span class="ifd-header-title">实例文件树</span>
          <code class="ifd-cwd" :title="currentDirectory">{{ currentDirectory }}</code>
          <span v-if="treeLoading" class="ifd-loading-tag">加载中…</span>
        </div>
        <el-button size="small" :icon="Refresh" :loading="treeLoading" @click="handleRefresh"
          >刷新</el-button
        >
      </div>
    </template>

    <div class="ifd-shell">
      <p v-if="showTreeError" class="ifd-tree-error" role="alert">{{ treeErrorText }}</p>

      <div class="ifd-body">
        <section class="ifd-tree-pane" aria-label="实例文件树">
          <div class="ifd-search-bar">
            <el-input
              v-model="searchInput"
              class="ifd-search-input"
              :prefix-icon="Search"
              clearable
              placeholder="搜索文件名或路径"
              aria-label="搜索实例文件"
              @clear="handleSearchClear"
            />
          </div>

          <div
            v-if="showSearchResults"
            class="ifd-search-results"
            role="listbox"
            aria-label="搜索结果"
          >
            <p v-if="searchLoading" class="ifd-search-state">搜索中…</p>
            <p v-else-if="searchErrorText" class="ifd-search-state ifd-search-error" role="alert">
              {{ searchErrorText }}
            </p>
            <p v-else-if="showSearchEmpty" class="ifd-search-state">没有匹配的文件</p>
            <template v-else>
              <button
                v-for="hit in searchResults"
                :key="hit.relativePath"
                type="button"
                class="ifd-search-hit"
                :title="hit.displayPath"
                @click="handleSearchHitClick(hit)"
              >
                <el-icon class="ifd-node-icon"><Document /></el-icon>
                <span class="ifd-search-hit-name">{{ hit.name }}</span>
                <span class="ifd-search-hit-path">{{ hit.displayPath }}</span>
              </button>
            </template>
          </div>

          <el-tree
            v-else
            ref="treeRef"
            :key="treeVersion"
            class="ifd-tree"
            :data="treeNodes"
            :props="treeProps"
            node-key="relativePath"
            lazy
            :load="loadTreeChildren"
            :default-expanded-keys="expandedPaths"
            :expand-on-click-node="false"
            highlight-current
            @node-click="handleNodeClick"
            @node-expand="handleNodeExpand"
            @node-collapse="handleNodeCollapse"
          >
            <template #default="{ data }">
              <el-tooltip
                :content="tooltipOf(data as InstanceFileNode)"
                placement="right"
                :show-after="300"
              >
                <div class="ifd-node">
                  <el-icon class="ifd-node-icon">
                    <Folder v-if="(data as InstanceFileNode).type === 'directory'" />
                    <Document v-else />
                  </el-icon>
                  <span class="ifd-node-name">{{ (data as InstanceFileNode).name }}</span>
                  <span class="ifd-node-size">{{ sizeOf(data as InstanceFileNode) }}</span>
                </div>
              </el-tooltip>
            </template>
          </el-tree>
        </section>

        <section class="ifd-preview-pane" aria-label="实例文件预览">
          <header class="ifd-preview-header">
            <code class="ifd-preview-path" :title="selectedFile?.path || ''">
              {{ selectedFile?.relativePath || '未选择文件' }}
            </code>
            <div
              v-if="showMarkdownViewSwitch"
              class="ifd-view-switch"
              role="group"
              aria-label="Markdown 视图"
            >
              <button
                type="button"
                class="ifd-view-btn"
                :class="{ 'is-active': markdownView === 'source' }"
                @click="markdownView = 'source'"
              >
                源码
              </button>
              <button
                type="button"
                class="ifd-view-btn"
                :class="{ 'is-active': markdownView === 'rendered' }"
                @click="markdownView = 'rendered'"
              >
                渲染
              </button>
            </div>
            <span class="ifd-preview-badge">{{ previewBadge }}</span>
          </header>

          <div class="ifd-preview-content">
            <div v-if="showPreviewLoading" class="ifd-state" role="status">加载中…</div>
            <div v-else-if="showEmptyPreview" class="ifd-state">
              <p class="ifd-state-title">尚未选择文件</p>
              <p class="ifd-state-desc">点击左侧文件节点查看内容；目录仅展开，不清除当前预览。</p>
            </div>
            <div v-else-if="showImagePreview" class="ifd-image-wrap">
              <img class="ifd-image" :src="previewBlobUrl" :alt="selectedFile?.name || ''" />
            </div>
            <div v-else-if="showShikiSource" class="ifd-code-wrap">
              <!-- Shiki 输出仅含带内联样式的 span 与转义文本，不存在 XSS 注入面 -->
              <!-- eslint-disable-next-line vue/no-v-html -->
              <pre class="ifd-code" v-html="highlightHtml" />
            </div>
            <div v-else-if="showRenderedMarkdown" class="ifd-markdown-wrap">
              <!-- markdown-it 已关闭原始 HTML，仅渲染安全标签 -->
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div class="ifd-markdown" v-html="renderedMarkdownHtml" />
            </div>
            <div v-else-if="showNoticePreview" class="ifd-state ifd-state-warn" role="alert">
              <p class="ifd-state-title">{{ noticeTitle }}</p>
              <p class="ifd-state-desc">{{ previewErrorText }}</p>
              <el-button
                v-if="showDownloadButton"
                class="ifd-download-btn"
                size="small"
                type="primary"
                plain
                @click="downloadSelected()"
              >
                下载文件
              </el-button>
            </div>
            <div v-else class="ifd-state">
              <p class="ifd-state-title">暂无可预览内容</p>
            </div>
          </div>
        </section>
      </div>
    </div>
  </el-drawer>
</template>

<style scoped>
.ifd-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  gap: 10px;
}
.ifd-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line-subtle);
}
.ifd-header-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.ifd-header-title {
  font-weight: 600;
  font-size: var(--text-base, 14px);
  color: var(--text-strong);
  white-space: nowrap;
}
.ifd-cwd {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: var(--text-xs, 12px);
}
.ifd-loading-tag {
  color: var(--text-muted);
  font-size: var(--text-2xs, 11px);
  white-space: nowrap;
}
.ifd-tree-error {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--radius-sm, 6px);
  background: var(--danger-soft, rgba(220, 38, 38, 0.08));
  color: var(--danger, #dc2626);
  font-size: var(--text-xs, 12px);
}
.ifd-body {
  display: flex;
  flex: 1;
  min-height: 0;
  gap: 12px;
}
.ifd-tree-pane {
  width: 32%;
  flex: 0 0 32%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-right: 1px solid var(--line-subtle);
  padding-right: 8px;
}
.ifd-search-bar {
  flex-shrink: 0;
  padding-bottom: 8px;
}
.ifd-tree {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.ifd-search-results {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ifd-search-state {
  margin: 12px 0;
  text-align: center;
  color: var(--text-muted);
  font-size: var(--text-xs, 12px);
}
.ifd-search-error {
  color: var(--danger, #dc2626);
}
.ifd-search-hit {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ifd-search-hit:hover {
  background: var(--bg-hover, rgba(127, 127, 127, 0.1));
}
.ifd-search-hit-name {
  flex-shrink: 0;
  font-size: var(--text-xs, 12px);
}
.ifd-search-hit-path {
  min-width: 0;
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: var(--text-2xs, 11px);
}
.ifd-preview-pane {
  width: 68%;
  flex: 0 0 68%;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.ifd-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line-subtle);
}
.ifd-preview-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-strong);
  font-size: var(--text-xs, 12px);
}
.ifd-preview-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-inset);
  color: var(--text-muted);
  font-size: var(--text-2xs, 11px);
}
.ifd-preview-content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding-top: 10px;
}
.ifd-node {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  width: 100%;
}
.ifd-node-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}
.ifd-node-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ifd-node-size {
  margin-left: auto;
  padding-left: 8px;
  color: var(--text-muted);
  font-size: var(--text-2xs, 11px);
  white-space: nowrap;
}
.ifd-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 200px;
  text-align: center;
  color: var(--text-muted);
  font-size: var(--text-xs, 12px);
}
.ifd-state-warn {
  color: var(--text-strong);
}
.ifd-state-title {
  margin: 0;
  font-size: var(--text-sm, 13px);
  font-weight: 600;
}
.ifd-state-desc {
  margin: 0;
  max-width: 520px;
  color: var(--text-muted);
  line-height: 1.6;
}
.ifd-code-wrap {
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-inset);
  overflow: auto;
}
.ifd-code {
  margin: 0;
  padding: 12px 14px;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--text-xs, 12px);
  line-height: 1.65;
  white-space: pre;
  tab-size: 2;
}
.ifd-view-switch {
  display: flex;
  flex-shrink: 0;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-inset);
}
.ifd-view-btn {
  border: 0;
  border-radius: calc(var(--radius-sm, 6px) - 1px);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-2xs, 11px);
  padding: 2px 8px;
  cursor: pointer;
}
.ifd-view-btn.is-active {
  background: var(--bg-hover, rgba(127, 127, 127, 0.16));
  color: var(--text-strong);
}
.ifd-markdown-wrap {
  border: 1px solid var(--line-subtle);
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-inset);
  padding: 12px 16px;
}
.ifd-markdown {
  color: var(--text-strong);
  font-size: var(--text-xs, 12px);
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.ifd-markdown :first-child {
  margin-top: 0;
}
.ifd-markdown h1,
.ifd-markdown h2,
.ifd-markdown h3 {
  margin: 1em 0 0.5em;
  line-height: 1.35;
}
.ifd-markdown pre {
  padding: 10px 12px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-hover, rgba(127, 127, 127, 0.1));
  overflow: auto;
}
.ifd-markdown code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.ifd-markdown table {
  border-collapse: collapse;
}
.ifd-markdown th,
.ifd-markdown td {
  border: 1px solid var(--line-subtle);
  padding: 4px 8px;
}
.ifd-markdown a {
  color: var(--accent, #60a5fa);
}
.ifd-image-wrap {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 8px;
  min-height: 200px;
}
.ifd-image {
  max-width: 100%;
  max-height: 70vh;
  object-fit: contain;
}
</style>
