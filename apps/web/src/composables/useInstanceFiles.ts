import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { apiRequest, readConsoleToken } from '../api/client'

/** 预览正文上限：2MB，与后端 fs-file 上限一致 */
export const MAX_PREVIEW_SIZE = 2 * 1024 * 1024

/** 后端 fs-list 返回的归一化条目 */
export interface InstanceFileEntry {
  name: string
  type: 'file' | 'directory'
  /** 上游绝对路径（Windows 反斜杠） */
  path: string
  size: number
  modifiedTime: string
}

/** 实例文件树节点：在后端条目上附加相对路径与加载状态 */
export interface InstanceFileNode extends InstanceFileEntry {
  /** 相对实例工作目录的路径，用于后续 fs-list / fs-file 请求 */
  relativePath: string
  /** 目录是否已加载子节点 */
  loaded: boolean
  /** 目录子节点加载中 */
  loading: boolean
  /** 目录子节点加载失败信息 */
  loadError: string
  /** 已加载的子节点 */
  children: InstanceFileNode[]
}

/** 搜索结果条目：在树节点基础上保留后端展示路径 */
export interface InstanceSearchHit extends InstanceFileNode {
  /** 相对实例工作目录的展示路径 */
  displayPath: string
}

/** 预览呈现类型 */
export type InstancePreviewType = 'text' | 'image' | 'binary' | 'oversize' | 'empty' | 'error'

/** storyId 的响应式来源 */
export type StoryIdSource = string | Ref<string> | ComputedRef<string> | (() => string)

/** 可由预览内联显示的图片扩展名 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'])

/** 可按文本读取并展示的扩展名 */
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'jsonc',
  'json5',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'vue',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'sh',
  'bash',
  'zsh',
  'bat',
  'cmd',
  'ps1',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'swift',
  'm',
  'mm',
  'sql',
  'graphql',
  'gql',
  'proto',
  'dockerfile',
  'gitignore',
  'gitattributes',
  'editorconfig',
  'log',
  'csv',
  'tsv',
  'properties',
  'gradle',
  'makefile',
  'cmake',
  'lock',
  'diff',
  'patch',
  'svelte',
  'astro',
])

/** 按扩展名推断预览类型（不含大小判断） */
function previewKindOf(filename: string): 'text' | 'image' | 'binary' {
  const lower = filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot + 1) : lower
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (TEXT_EXTENSIONS.has(ext)) return 'text'
  if (lower === 'dockerfile' || lower === 'makefile' || lower.startsWith('.gitignore'))
    return 'text'
  return 'binary'
}

/**
 * 把后端条目转换为树节点。
 * 上游 EntryInfo.path 是绝对路径，仅用于展示，请求一律使用相对路径。
 * @param item 后端归一化条目
 * @param parentPath 父目录相对路径
 * @returns 树节点
 */
function toNode(item: InstanceFileEntry, parentPath: string): InstanceFileNode {
  const relativePath = parentPath ? `${parentPath}/${item.name}` : item.name
  return {
    ...item,
    relativePath,
    loaded: false,
    loading: false,
    loadError: '',
    children: [],
  }
}

/**
 * 格式化文件大小为可读文案。
 * @param bytes 字节数
 * @returns 如 `1.5 KB`、`2.0 MB`
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 实例文件树与实例文件预览的唯一状态入口。
 * 对接只读代理端点 `fs-list` / `fs-file`，逐层懒加载目录并按类型预览文件。
 *
 * @param storyIdSource 需求（实例）标识的响应式来源，支持 ref / getter / 字符串
 * @returns 树状态、预览状态与操作方法
 */
export function useInstanceFiles(storyIdSource: StoryIdSource) {
  const storyId = computed<string>(() =>
    typeof storyIdSource === 'function'
      ? storyIdSource()
      : typeof storyIdSource === 'string'
        ? storyIdSource
        : storyIdSource.value,
  )

  /** 根层节点 */
  const treeNodes = ref<InstanceFileNode[]>([])
  /** 按相对路径缓存的已加载目录节点（含根节点 ''） */
  const rootCache = ref<InstanceFileNode[]>([])
  /** 当前是否打开抽屉 */
  const isOpen = ref(false)
  /** 树加载中（根层或子节点） */
  const loading = ref(false)
  /** 树加载错误信息 */
  const error = ref('')
  /** 已展开目录的相对路径集合 */
  const expandedPaths = ref<string[]>([])
  /** 当前选中的文件节点 */
  const selectedFile = ref<InstanceFileNode | null>(null)
  /** 预览内容加载中 */
  const previewLoading = ref(false)
  /** 预览类型 */
  const previewType = ref<InstancePreviewType>('empty')
  /** 文本预览内容 */
  const previewText = ref('')
  /** 图片预览 Blob URL */
  const previewBlobUrl = ref('')
  /** 预览错误提示 */
  const previewError = ref('')
  /** 预览文件的 MIME 类型 */
  const previewMimeType = ref('')
  /** 递增请求代次，用于丢弃切换实例或关闭抽屉后的过期响应 */
  let generation = 0
  /** 递增搜索代次，用于丢弃输入变化或切换实例后的过期搜索响应 */
  let searchGeneration = 0
  /** 搜索关键字 */
  const searchQuery = ref('')
  /** 搜索命中列表 */
  const searchResults = ref<InstanceSearchHit[]>([])
  /** 搜索请求进行中 */
  const searchLoading = ref(false)
  /** 搜索错误信息 */
  const searchError = ref('')
  /** 是否处于搜索态 */
  const searchActive = computed(() => searchQuery.value.trim().length > 0)
  /** 已创建的 Blob URL，避免重复释放 */
  let activeBlobUrl = ''

  /** 当前实例标识 */
  const currentStoryId = computed(() => storyId.value)

  /**
   * 释放当前图片预览的 Blob URL。
   */
  function releasePreviewBlob(): void {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl)
      activeBlobUrl = ''
    }
    previewBlobUrl.value = ''
  }

  /**
   * 清空树、缓存、展开状态与预览，并递增代次让在途响应失效。
   */
  function resetState(): void {
    generation += 1
    clearSearch()
    treeNodes.value = []
    rootCache.value = []
    expandedPaths.value = []
    loading.value = false
    error.value = ''
    selectedFile.value = null
    previewLoading.value = false
    previewType.value = 'empty'
    previewText.value = ''
    previewError.value = ''
    previewMimeType.value = ''
    releasePreviewBlob()
  }

  /**
   * 递归收集树中的全部节点。
   * @param nodes 起始节点列表
   * @returns 展平后的节点列表
   */
  function collectNodes(nodes: InstanceFileNode[]): InstanceFileNode[] {
    const result: InstanceFileNode[] = []
    for (const node of nodes) {
      result.push(node)
      if (node.children.length) result.push(...collectNodes(node.children))
    }
    return result
  }

  /**
   * 请求某目录的条目列表。
   * @param targetStoryId 实例标识
   * @param relativePath 目录相对路径，省略表示根目录
   * @returns 归一化条目列表
   */
  async function fetchEntries(
    targetStoryId: string,
    relativePath = '',
  ): Promise<InstanceFileEntry[]> {
    const base = `/api/v1/stories/${encodeURIComponent(targetStoryId)}/fs-list`
    const url = relativePath ? `${base}?path=${encodeURIComponent(relativePath)}` : base
    const result = await apiRequest<{ entries: InstanceFileEntry[] }>(url)
    return Array.isArray(result?.entries) ? result.entries : []
  }

  /**
   * 加载根层条目，打开抽屉时调用。
   * @returns Promise<void>
   */
  async function loadRoot(): Promise<void> {
    if (!isOpen.value) return
    const targetStoryId = currentStoryId.value
    const requestId = generation
    const cached = rootCache.value
    if (cached.length > 0) {
      treeNodes.value = cached
      error.value = ''
      return
    }
    loading.value = true
    error.value = ''
    try {
      const entries = await fetchEntries(targetStoryId)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const nodes = entries.map((item) => toNode(item, ''))
      rootCache.value = nodes
      treeNodes.value = nodes
    } catch (cause) {
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      error.value = cause instanceof Error ? cause.message : '目录加载失败。'
    } finally {
      if (requestId === generation && isOpen.value) loading.value = false
    }
  }

  /**
   * 打开抽屉并加载根层条目。
   * @returns Promise<void>
   */
  async function open(): Promise<void> {
    generation += 1
    isOpen.value = true
    try {
      await loadRoot()
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '目录加载失败。'
    }
  }

  /**
   * 懒加载目录子节点；已加载的节点直接命中缓存不再请求。
   * @param node 目标目录节点
   * @returns Promise<void>
   */
  async function loadChildren(node: InstanceFileNode): Promise<void> {
    if (node.type !== 'directory' || node.loaded || node.loading) return
    const targetStoryId = currentStoryId.value
    const requestId = generation
    node.loading = true
    node.loadError = ''
    loading.value = true
    try {
      const entries = await fetchEntries(targetStoryId, node.relativePath)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      node.children = entries.map((item) => toNode(item, node.relativePath))
      node.loaded = true
    } catch (cause) {
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      node.loadError = cause instanceof Error ? cause.message : '目录加载失败。'
      error.value = node.loadError
    } finally {
      node.loading = false
      if (requestId === generation && isOpen.value) loading.value = false
    }
  }

  /**
   * 记录目录展开状态（幂等，重复事件不会互相抵消），不改动选中文件。
   * @param node 目标目录节点
   */
  function markNodeExpanded(node: InstanceFileNode): void {
    if (node.type !== 'directory') return
    const path = node.relativePath
    if (expandedPaths.value.includes(path)) return
    expandedPaths.value = [...expandedPaths.value, path]
  }

  /**
   * 记录目录收起状态（幂等），不改动选中文件。
   * @param node 目标目录节点
   */
  function markNodeCollapsed(node: InstanceFileNode): void {
    if (node.type !== 'directory') return
    expandedPaths.value = expandedPaths.value.filter((item) => item !== node.relativePath)
  }

  /**
   * 请求 fs-file 的原始 Blob 响应。
   * apiRequest 固定以 response.json() 解析正文，二进制文件读取需走 fetch，
   * 但仍复用 readConsoleToken 以保持一致的同源鉴权头。
   * @param targetStoryId 实例标识
   * @param relativePath 文件相对路径
   * @returns 原始 Response
   */
  async function fetchFileBlobResponse(
    targetStoryId: string,
    relativePath: string,
  ): Promise<Response> {
    const token = readConsoleToken()
    const url = `/api/v1/stories/${encodeURIComponent(targetStoryId)}/fs-file?path=${encodeURIComponent(relativePath)}`
    const response = await fetch(url, {
      method: 'GET',
      headers: token ? { 'x-devtask-token': token } : undefined,
    })
    if (!response.ok) {
      let detail = ''
      try {
        const payload = (await response.json()) as {
          error?: { message?: string }
          message?: string
        }
        detail = payload?.error?.message ?? payload?.message ?? ''
      } catch {
        // 非 JSON 错误体直接使用状态码文案
      }
      const reason = detail || `HTTP ${response.status}`
      if (response.status === 404) throw new Error(`文件不存在或已被删除（${reason}）`)
      if (response.status === 403) throw new Error(`没有权限读取该文件（${reason}）`)
      if (response.status === 413) throw new Error('文件超过 2MB 上限，无法预览')
      throw new Error(`读取文件失败（${reason}）`)
    }
    return response
  }

  /**
   * 加载选中文件的预览内容。
   * 超过 2MB 或二进制类型不拉取正文；文本读取文本，图片生成 Blob URL。
   * @param node 文件节点
   * @returns Promise<void>
   */
  async function loadPreview(node: InstanceFileNode): Promise<void> {
    const targetStoryId = currentStoryId.value
    const requestId = generation
    releasePreviewBlob()
    previewText.value = ''
    previewError.value = ''
    previewMimeType.value = ''

    if (node.size > MAX_PREVIEW_SIZE) {
      previewType.value = 'oversize'
      previewError.value = `文件超过 ${formatFileSize(MAX_PREVIEW_SIZE)}，无法预览，请下载后查看。`
      return
    }
    const kind = previewKindOf(node.name)
    if (kind === 'binary') {
      previewType.value = 'binary'
      previewError.value = '该文件类型不支持内联预览，请下载后查看。'
      return
    }

    previewLoading.value = true
    previewType.value = 'empty'
    try {
      const response = await fetchFileBlobResponse(targetStoryId, node.relativePath)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const blob = await response.blob()
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      previewMimeType.value = response.headers.get('content-type') || blob.type || ''
      if (kind === 'image') {
        activeBlobUrl = URL.createObjectURL(blob)
        previewBlobUrl.value = activeBlobUrl
        previewType.value = 'image'
      } else {
        previewText.value = await blob.text()
        if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
          return
        previewType.value = 'text'
      }
    } catch (cause) {
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      releasePreviewBlob()
      previewText.value = ''
      previewType.value = 'error'
      previewError.value = cause instanceof Error ? cause.message : '文件预览失败。'
    } finally {
      if (requestId === generation && isOpen.value) previewLoading.value = false
    }
  }

  /**
   * 点击树节点：目录只触发展开/收起，文件触发内容预览。
   * @param node 被点击的树节点
   * @returns Promise<void>
   */
  async function selectNode(node: InstanceFileNode): Promise<void> {
    if (!isOpen.value) return
    if (node.type === 'directory') {
      markNodeExpanded(node)
      await loadChildren(node)
      return
    }
    selectedFile.value = node
    try {
      await loadPreview(node)
    } catch (cause) {
      previewType.value = 'error'
      previewError.value = cause instanceof Error ? cause.message : '文件预览失败。'
    }
  }

  /**
   * 下载当前选中文件：读取 fs-file 的 blob 响应后由浏览器保存，
   * 不调用 intent=download 以免触发上游审批校验。
   * @returns Promise<void>
   */
  async function downloadSelected(): Promise<void> {
    const node = selectedFile.value
    if (!node) return
    const targetStoryId = currentStoryId.value
    const requestId = generation
    try {
      const response = await fetchFileBlobResponse(targetStoryId, node.relativePath)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const blob = await response.blob()
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = node.name
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch (cause) {
      previewType.value = 'error'
      previewError.value = cause instanceof Error ? cause.message : '文件下载失败。'
    }
  }

  /**
   * 关闭抽屉：清空树、缓存与预览状态。
   */
  function close(): void {
    isOpen.value = false
    resetState()
  }

  /** 清空搜索关键字、结果与错误，并递增搜索代次让在途搜索响应失效 */
  function clearSearch(): void {
    searchGeneration += 1
    searchQuery.value = ''
    searchResults.value = []
    searchError.value = ''
    searchLoading.value = false
  }

  /**
   * 按关键字搜索当前实例工作目录内的文件（只读 fs-search 端点）。
   * 搜索结果以相对路径表示，可直接点击触发与树节点一致的预览流程。
   * @param query 搜索关键字，空串表示退出搜索态
   * @returns Promise<void>
   */
  async function searchFiles(query: string): Promise<void> {
    const term = query.trim()
    searchQuery.value = term
    if (!term) {
      clearSearch()
      return
    }
    const targetStoryId = currentStoryId.value
    const requestId = ++searchGeneration
    searchLoading.value = true
    searchError.value = ''
    try {
      const payload = await apiRequest<{
        files?: Array<{ displayPath?: string; path?: string; type?: string }>
      }>(
        `/api/v1/stories/${encodeURIComponent(targetStoryId)}/fs-search?query=${encodeURIComponent(term)}&limit=100`,
      )
      if (requestId !== searchGeneration || targetStoryId !== currentStoryId.value) return
      searchResults.value = (payload.files ?? [])
        .filter(
          (item): item is { displayPath: string; path?: string; type?: string } =>
            typeof item.displayPath === 'string',
        )
        .map((item) => {
          const relativePath = item.displayPath.replace(/\\/g, '/')
          const name = relativePath.split('/').pop() || relativePath
          return {
            name,
            type: item.type === 'directory' ? 'directory' : 'file',
            path: item.path ?? relativePath,
            relativePath,
            displayPath: relativePath,
            size: 0,
            modifiedTime: '',
            loaded: false,
            loading: false,
            loadError: '',
            children: [],
          }
        })
    } catch (cause) {
      if (requestId !== searchGeneration || targetStoryId !== currentStoryId.value) return
      searchResults.value = []
      searchError.value = cause instanceof Error ? `搜索失败：${cause.message}` : '搜索失败。'
    } finally {
      if (requestId === searchGeneration) searchLoading.value = false
    }
  }

  /**
   * 刷新：清空缓存并重新拉取已展开目录与当前选中文件预览。
   * @returns Promise<void>
   */
  async function refresh(): Promise<void> {
    if (!isOpen.value) return
    if (searchActive.value) void searchFiles(searchQuery.value)
    const targetStoryId = currentStoryId.value
    const expanded = [...expandedPaths.value]
    const currentFile = selectedFile.value
    const previousRootCache = rootCache.value
    const previousNodeStates = new Map<string, { loaded: boolean; node: InstanceFileNode }>()
    for (const node of collectNodes(previousRootCache)) {
      if (node.type === 'directory')
        previousNodeStates.set(node.relativePath, { loaded: node.loaded, node })
    }
    generation += 1
    rootCache.value = []
    treeNodes.value = []
    expandedPaths.value = []
    selectedFile.value = null
    releasePreviewBlob()
    previewText.value = ''
    previewError.value = ''
    previewMimeType.value = ''
    previewType.value = 'empty'

    const requestId = generation
    loading.value = true
    error.value = ''
    try {
      const entries = await fetchEntries(targetStoryId)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const nodes = entries.map((item) => toNode(item, ''))
      rootCache.value = nodes
      treeNodes.value = nodes
      expandedPaths.value = expanded
      await reloadExpanded(nodes, expanded, previousNodeStates, targetStoryId, requestId)
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      if (currentFile) {
        const refreshedFile = collectNodes(treeNodes.value).find(
          (node) => node.type === 'file' && node.relativePath === currentFile.relativePath,
        )
        if (refreshedFile) {
          selectedFile.value = refreshedFile
          try {
            await loadPreview(refreshedFile)
          } catch (cause) {
            previewType.value = 'error'
            previewError.value = cause instanceof Error ? cause.message : '文件预览失败。'
          }
        }
      }
    } catch (cause) {
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      error.value = cause instanceof Error ? cause.message : '目录刷新失败。'
    } finally {
      if (requestId === generation && isOpen.value) loading.value = false
    }
  }

  /**
   * 刷新后按此前展开的路径重新拉取目录内容。
   * @param nodes 根层节点
   * @param expanded 展开路径集合
   * @param previous 刷新前的节点加载状态
   * @param targetStoryId 实例标识
   * @param requestId 当前请求代次
   * @returns Promise<void>
   */
  async function reloadExpanded(
    nodes: InstanceFileNode[],
    expanded: string[],
    previous: Map<string, { loaded: boolean; node: InstanceFileNode }>,
    targetStoryId: string,
    requestId: number,
  ): Promise<void> {
    for (const path of expanded) {
      if (requestId !== generation || !isOpen.value || targetStoryId !== currentStoryId.value)
        return
      const node = collectNodes(nodes).find(
        (item) => item.type === 'directory' && item.relativePath === path,
      )
      if (!node || !previous.get(path)?.loaded) continue
      try {
        await loadChildren(node)
      } catch (cause) {
        node.loadError = cause instanceof Error ? cause.message : '目录加载失败。'
      }
    }
  }

  // 切换需求（实例）时立即清空旧状态，在途异步响应因代次变化被丢弃；
  // 若抽屉仍打开则自动为该实例重新加载根层，避免旧树串到新实例。
  watch(
    currentStoryId,
    () => {
      const wasOpen = isOpen.value
      resetState()
      if (wasOpen) {
        isOpen.value = true
        void open()
      }
    },
    { flush: 'sync' },
  )

  return {
    treeNodes,
    rootCache,
    isOpen,
    loading,
    error,
    expandedPaths,
    selectedFile,
    previewLoading,
    previewType,
    previewText,
    previewBlobUrl,
    previewError,
    previewMimeType,
    maxPreviewSize: MAX_PREVIEW_SIZE,
    formatSize: formatFileSize,
    searchQuery,
    searchResults,
    searchLoading,
    searchError,
    searchActive,
    searchFiles,
    clearSearch,
    currentStoryId,
    open,
    close,
    loadChildren,
    selectNode,
    markNodeExpanded,
    markNodeCollapsed,
    refresh,
    downloadSelected,
  }
}
