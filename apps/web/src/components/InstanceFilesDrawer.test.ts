import { ref, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import InstanceFilesDrawer from './InstanceFilesDrawer.vue'

const mocks = vi.hoisted(() => ({
  apiRequest: vi.fn(),
  fetch: vi.fn(),
  close: vi.fn(),
  open: vi.fn(),
  loadChildren: vi.fn(),
  selectNode: vi.fn(),
  markNodeExpanded: vi.fn(),
  markNodeCollapsed: vi.fn(),
  refresh: vi.fn(),
  downloadSelected: vi.fn(),
  searchFiles: vi.fn(),
  clearSearch: vi.fn(),
}))

/** 以真实 Vue ref 构造受控实例状态替身，驱动抽屉且聚焦渲染与交互 */
interface MockState {
  treeNodes: Ref<Array<Record<string, unknown>>>
  isOpen: Ref<boolean>
  loading: Ref<boolean>
  error: Ref<string>
  expandedPaths: Ref<string[]>
  selectedFile: Ref<Record<string, unknown> | null>
  previewLoading: Ref<boolean>
  previewType: Ref<string>
  previewText: Ref<string>
  previewBlobUrl: Ref<string>
  previewError: Ref<string>
  previewMimeType: Ref<string>
  searchQuery: Ref<string>
  searchResults: Ref<Array<Record<string, unknown>>>
  searchLoading: Ref<boolean>
  searchError: Ref<string>
  searchActive: Ref<boolean>
}

let state: MockState

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiRequest: mocks.apiRequest,
}))

vi.mock('../composables/useInstanceFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../composables/useInstanceFiles')>()),
  // 函数体在测试用例 mount 时执行，此时 state 已由 beforeEach 初始化为真实 ref 集合
  useInstanceFiles: () => ({
    ...state,
    rootCache: state.treeNodes,
    maxPreviewSize: 2 * 1024 * 1024,
    formatSize: (bytes: number) => `${bytes} B`,
    currentStoryId: ref('story-1'),
    open: mocks.open,
    close: mocks.close,
    loadChildren: mocks.loadChildren,
    selectNode: mocks.selectNode,
    markNodeExpanded: mocks.markNodeExpanded,
    markNodeCollapsed: mocks.markNodeCollapsed,
    refresh: mocks.refresh,
    downloadSelected: mocks.downloadSelected,
    searchFiles: mocks.searchFiles,
    clearSearch: mocks.clearSearch,
  }),
}))

const mountOptions = { global: { plugins: [ElementPlus] } }

/** 构造树节点 */
function node(
  name: string,
  type: 'file' | 'directory',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    type,
    path: `D:\\instance\\${name}`,
    relativePath: name,
    size: type === 'file' ? 128 : 0,
    modifiedTime: '2026-12-24T10:00:00.000Z',
    loaded: false,
    loading: false,
    loadError: '',
    children: [],
    ...overrides,
  }
}

/** 挂载可见的抽屉（Element Plus 抽屉内容挂在 body 上，用 attachTo 便于查询） */
function mountDrawer() {
  return mount(InstanceFilesDrawer, {
    props: { modelValue: true, storyId: 'story-1', cwd: 'D:\\instance' },
    attachTo: document.body,
    ...mountOptions,
  })
}

afterEach(() => {
  document.body.innerHTML = ''
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.selectNode.mockImplementation(async (data: Record<string, unknown>) => {
    state.selectedFile.value = data
  })
  mocks.markNodeExpanded.mockImplementation((data: Record<string, unknown>) => {
    const path = String(data.relativePath)
    if (!state.expandedPaths.value.includes(path)) {
      state.expandedPaths.value = [...state.expandedPaths.value, path]
    }
  })
  mocks.markNodeCollapsed.mockImplementation((data: Record<string, unknown>) => {
    state.expandedPaths.value = state.expandedPaths.value.filter(
      (item) => item !== String(data.relativePath),
    )
  })
  state = {
    treeNodes: ref([]),
    isOpen: ref(false),
    loading: ref(false),
    error: ref(''),
    expandedPaths: ref([]),
    selectedFile: ref(null),
    previewLoading: ref(false),
    previewType: ref('empty'),
    previewText: ref(''),
    previewBlobUrl: ref(''),
    previewError: ref(''),
    previewMimeType: ref(''),
    searchQuery: ref(''),
    searchResults: ref([]),
    searchLoading: ref(false),
    searchError: ref(''),
    searchActive: ref(false),
  }
})

describe('InstanceFilesDrawer', () => {
  it('左右结构 32%/68%，顶部展示当前目录路径与刷新按钮，严格只读无任何写操作', async () => {
    state.isOpen.value = true
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const drawer = document.querySelector('.instance-files-drawer') as HTMLElement
    expect(drawer).toBeTruthy()
    expect(drawer.querySelector('.ifd-tree-pane')).toBeTruthy()
    expect(drawer.querySelector('.ifd-preview-pane')).toBeTruthy()
    expect(drawer.textContent).toContain('D:\\instance')
    expect(drawer.textContent).toContain('刷新')
    expect(drawer.textContent).toContain('实例文件树')
    expect(drawer.textContent).not.toMatch(/新建|删除|重命名|上传|mkdir|upload/)
    wrapper.unmount()
  })

  it('未选文件时右侧显示空态，加载中显示加载态，错误态显示明确提示与下载按钮', async () => {
    state.isOpen.value = true
    state.previewType.value = 'empty'
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(document.querySelector('.instance-files-drawer')?.textContent).toContain('选择文件')

    state.previewLoading.value = true
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.instance-files-drawer')?.textContent).toContain('加载中')

    state.previewLoading.value = false
    state.previewType.value = 'error'
    state.previewError.value = '文件不存在或已被删除'
    state.selectedFile.value = node('gone.txt', 'file')
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.instance-files-drawer')?.textContent).toContain(
      '文件不存在或已被删除',
    )
    expect(document.querySelector('.ifd-download-btn')).toBeTruthy()
    wrapper.unmount()
  })

  it('超大与二进制文件显示提示与下载按钮，文本高亮且转义 HTML 防 XSS', async () => {
    state.isOpen.value = true
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()

    state.previewType.value = 'oversize'
    state.previewError.value = '文件超过 2.0 MB，无法预览，请下载后查看。'
    state.selectedFile.value = node('huge.bin', 'file', { size: 3 * 1024 * 1024 })
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.instance-files-drawer')?.textContent).toContain('超过')
    expect(document.querySelector('.ifd-download-btn')).toBeTruthy()

    state.previewType.value = 'binary'
    state.previewError.value = '该文件类型不支持内联预览，请下载后查看。'
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.instance-files-drawer')?.textContent).toContain(
      '不支持内联预览',
    )

    state.previewType.value = 'text'
    state.selectedFile.value = node('index.html', 'file')
    state.previewText.value = '<script>alert(1)</script> const a = 1'
    await wrapper.vm.$nextTick()
    const code = document.querySelector('.ifd-code') as HTMLElement
    expect(code.textContent).toContain('<script>alert(1)</script>')
    expect(code.querySelector('script')).toBeNull()
    expect(code.innerHTML).toContain('&lt;script&gt;')
    await vi.waitFor(() => {
      expect(document.querySelector('.ifd-code span[style*="color:"]')).toBeTruthy()
    })
    wrapper.unmount()
  })

  it('图片使用 blob URL 内联渲染，并展示选中文件路径与类型', async () => {
    state.isOpen.value = true
    state.previewType.value = 'image'
    state.previewBlobUrl.value = 'blob:preview-image'
    state.previewMimeType.value = 'image/png'
    state.selectedFile.value = node('logo.png', 'file', { relativePath: 'assets/logo.png' })
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const drawer = document.querySelector('.instance-files-drawer') as HTMLElement
    expect(drawer.querySelector('.ifd-image')?.getAttribute('src')).toBe('blob:preview-image')
    expect(drawer.textContent).toContain('assets/logo.png')
    expect(drawer.textContent).toContain('图片')
    wrapper.unmount()
  })

  it('关闭抽屉时调用 close，树节点展示绝对路径、修改时间与文件大小', async () => {
    state.isOpen.value = true
    state.treeNodes.value = [node('.gitignore', 'file', { size: 64 }), node('src', 'directory')]
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const tree = document.querySelector('.ifd-tree') as HTMLElement
    expect(tree).toBeTruthy()
    expect(tree.textContent).toContain('.gitignore')
    expect(tree.textContent).toContain('64 B')
    expect(tree.textContent).toContain('src')

    // 父组件将 v-model 置为 false 时应清空树与预览（受控组件的标准交互）
    await wrapper.setProps({ modelValue: false })
    expect(mocks.close).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('el-tree 懒加载透传 loadChildren，目录点击不预览、文件点击触发 selectNode', async () => {
    state.isOpen.value = true
    const dir = node('src', 'directory')
    const file = node('README.md', 'file', { size: 12 })
    state.treeNodes.value = [dir, file]
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const tree = wrapper.findComponent({ name: 'ElTree' })
    expect(tree.props('lazy')).toBe(true)
    expect(tree.props('expandOnClickNode')).toBe(false)

    const load = tree.props('load') as (
      node: { level: number; data: Record<string, unknown> },
      resolve: (data: unknown[]) => void,
    ) => Promise<void>
    const resolve = vi.fn()
    await load({ level: 0, data: {} }, resolve)
    expect(resolve).toHaveBeenCalledWith([dir, file])
    expect(mocks.open).toHaveBeenCalled()

    await load({ level: 1, data: dir }, resolve)
    expect(mocks.loadChildren).toHaveBeenCalledWith(dir)
    expect(resolve).toHaveBeenCalledWith([])

    const nodes = document.querySelectorAll('.ifd-node') as NodeListOf<HTMLElement>
    expect(nodes).toHaveLength(2)
    // 目录节点点击：不调用 selectNode，右侧预览保持不变
    nodes[0]!.click()
    await wrapper.vm.$nextTick()
    expect(mocks.selectNode).not.toHaveBeenCalled()
    expect(document.querySelector('.ifd-preview-path')?.textContent).toContain('未选择文件')

    // 文件节点点击：触发 selectNode 且展示文件路径与大小
    nodes[1]!.click()
    await wrapper.vm.$nextTick()
    expect(mocks.selectNode).toHaveBeenCalledWith(file)
    expect(document.querySelector('.ifd-preview-path')?.textContent).toContain('README.md')
    const sizes = document.querySelectorAll('.ifd-node-size')
    expect(sizes[0]?.textContent).toBe('')
    expect(sizes[1]?.textContent).toContain('B')
    wrapper.unmount()
  })

  it('刷新后根层重新加载且保持展开目录与预览，旧树代次回调不会回填新树', async () => {
    state.isOpen.value = true
    const dir = node('src', 'directory')
    const refreshedFile = node('README.md', 'file')
    state.expandedPaths.value = ['src']
    state.selectedFile.value = refreshedFile
    state.previewType.value = 'text'
    state.previewText.value = 'hello'
    mocks.refresh.mockImplementation(async () => {
      state.treeNodes.value = [dir, refreshedFile]
    })
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    // 旧树代次的根层 resolve 仍挂起：刷新递增 treeVersion 后不得被新根层数据回填
    const tree = wrapper.findComponent({ name: 'ElTree' })
    const load = tree.props('load') as (
      node: { level: number; data: Record<string, unknown> },
      resolve: (data: unknown[]) => void,
    ) => Promise<void>
    const staleResolve = vi.fn()
    await load({ level: 0, data: {} }, staleResolve)
    expect(staleResolve).not.toHaveBeenCalled()

    const refreshBtn = Array.from(document.querySelectorAll('.ifd-header button')).find((btn) =>
      btn.textContent?.includes('刷新'),
    ) as HTMLButtonElement
    refreshBtn.click()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(staleResolve).not.toHaveBeenCalled()
    expect(document.querySelector('.ifd-tree')?.textContent).toContain('README.md')
    const newTree = wrapper.findComponent({ name: 'ElTree' })
    expect(newTree.props('defaultExpandedKeys')).toEqual(['src'])
    const newResolve = vi.fn()
    await (newTree.props('load') as typeof load)({ level: 0, data: {} }, newResolve)
    expect(newResolve).toHaveBeenCalledWith([dir, refreshedFile])
    expect(document.querySelector('.ifd-preview-path')?.textContent).toContain('README.md')
    expect(document.querySelector('.ifd-code')?.textContent).toContain('hello')
    wrapper.unmount()
  })

  it('刷新后已展开目录在真实 el-tree 中保持展开并展示子目录（BUG-01 回归）', async () => {
    state.isOpen.value = true
    const child = node('rules', 'directory', { relativePath: 'src/rules' })
    const dir = node('src', 'directory', { loaded: true, children: [child] })
    const file = node('README.md', 'file')
    state.treeNodes.value = [dir, file]
    state.expandedPaths.value = ['src']
    state.selectedFile.value = file
    state.previewType.value = 'text'
    state.previewText.value = 'keep'
    const refreshedFile = node('README.md', 'file', { size: 256 })
    // 模拟 useInstanceFiles.refresh 的真实时序：先清空缓存与展开路径，再异步回填新根层与展开路径
    mocks.refresh.mockImplementation(async () => {
      state.expandedPaths.value = []
      state.treeNodes.value = []
      await Promise.resolve()
      state.treeNodes.value = [dir, refreshedFile]
      state.expandedPaths.value = ['src']
    })
    mocks.loadChildren.mockResolvedValue(undefined)
    const wrapper = mountDrawer()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(document.querySelector('.ifd-tree')?.textContent).toContain('rules')
    expect(document.querySelectorAll('.el-tree-node.is-expanded').length).toBeGreaterThan(0)

    const refreshBtn = Array.from(document.querySelectorAll('.ifd-header button')).find((btn) =>
      btn.textContent?.includes('刷新'),
    ) as HTMLButtonElement
    refreshBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(document.querySelectorAll('.el-tree-node.is-expanded').length).toBeGreaterThan(0)
    expect(document.querySelector('.ifd-tree')?.textContent).toContain('rules')
    expect(document.querySelector('.ifd-code')?.textContent).toContain('keep')
    wrapper.unmount()
  })

  it('展开/收起目录时幂等同步展开路径，且不清除右侧预览', async () => {
    state.isOpen.value = true
    const dir = node('src', 'directory')
    const file = node('README.md', 'file')
    state.treeNodes.value = [dir, file]
    state.selectedFile.value = file
    state.previewType.value = 'text'
    state.previewText.value = 'keep preview'
    state.expandedPaths.value = []
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const tree = wrapper.findComponent({ name: 'ElTree' })
    // el-tree 事件签名：(data, node, instance)
    tree.vm.$emit('node-expand', dir, { level: 1, data: dir })
    tree.vm.$emit('node-expand', dir, { level: 1, data: dir })
    await wrapper.vm.$nextTick()
    expect(mocks.markNodeExpanded).toHaveBeenCalledWith(dir)
    expect(state.expandedPaths.value).toEqual(['src'])
    expect(tree.props('defaultExpandedKeys')).toEqual(['src'])

    tree.vm.$emit('node-collapse', dir, { level: 1, data: dir })
    await wrapper.vm.$nextTick()
    expect(mocks.markNodeCollapsed).toHaveBeenCalledWith(dir)
    expect(state.expandedPaths.value).toEqual([])
    expect(mocks.selectNode).not.toHaveBeenCalled()
    expect(document.querySelector('.ifd-code')?.textContent).toContain('keep preview')
    wrapper.unmount()
  })

  it('Shiki 按语言 grammar 高亮：CSS #id 为选择器，Python # comment 为注释', async () => {
    state.isOpen.value = true
    state.previewType.value = 'text'
    state.selectedFile.value = node('theme.css', 'file')
    state.previewText.value = '#id { color: red; }'
    const wrapper = mountDrawer()
    await vi.waitFor(() => {
      expect(document.querySelector('.ifd-code')?.innerHTML).toContain('color:#B392F0">#id')
    })
    expect(document.querySelector('.ifd-preview-badge')?.textContent).toContain('CSS 高亮')

    state.selectedFile.value = node('script.py', 'file')
    state.previewText.value = '# comment\nprint(1)'
    await vi.waitFor(() => {
      expect(document.querySelector('.ifd-code')?.innerHTML).toContain('color:#6A737D"># comment')
    })
    expect(document.querySelector('.ifd-preview-badge')?.textContent).toContain('PYTHON 高亮')
    wrapper.unmount()
  })

  it('Vue SFC 与 Markdown 支持 Shiki 高亮，Markdown 可切换安全渲染视图', async () => {
    state.isOpen.value = true
    state.previewType.value = 'text'
    state.selectedFile.value = node('App.vue', 'file')
    state.previewText.value = '<template><div>{{ msg }}</div></template>'
    const wrapper = mountDrawer()
    await vi.waitFor(() => {
      expect(document.querySelector('.ifd-code span[style*="color:"]')).toBeTruthy()
    })
    expect(document.querySelector('.ifd-preview-badge')?.textContent).toContain('VUE 高亮')
    expect(document.querySelector('.ifd-view-switch')).toBeNull()

    state.selectedFile.value = node('README.md', 'file')
    state.previewText.value = '# 标题\n\n<script>alert(1)</script>\n\n- 列表'
    await vi.waitFor(() => {
      expect(document.querySelector('.ifd-preview-badge')?.textContent).toContain('MARKDOWN 高亮')
    })
    expect(document.querySelector('.ifd-view-switch')).toBeTruthy()

    const buttons = Array.from(document.querySelectorAll('.ifd-view-btn')) as HTMLButtonElement[]
    const renderBtn = buttons.find((btn) => btn.textContent?.includes('渲染'))!
    renderBtn.click()
    await wrapper.vm.$nextTick()
    const markdown = document.querySelector('.ifd-markdown') as HTMLElement
    expect(markdown.textContent).toContain('标题')
    expect(markdown.textContent).toContain('列表')
    expect(markdown.querySelector('script')).toBeNull()
    expect(document.querySelector('.ifd-preview-badge')?.textContent).toContain('Markdown 渲染')
    expect(document.querySelector('.ifd-code')).toBeNull()

    const sourceBtn = buttons.find((btn) => btn.textContent?.includes('源码'))!
    sourceBtn.click()
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.ifd-code')).toBeTruthy()
    expect(document.querySelector('.ifd-markdown')).toBeNull()
    wrapper.unmount()
  })

  it('左侧搜索框按关键字查询并点击结果预览，清空后恢复文件树', async () => {
    state.isOpen.value = true
    const file = node('README.md', 'file')
    state.treeNodes.value = [file]
    const hit = node('empty.png', 'file', {
      relativePath: 'src/assets/img/empty.png',
      displayPath: 'src/assets/img/empty.png',
    })
    mocks.searchFiles.mockImplementation(async (query: string) => {
      state.searchQuery.value = query
      state.searchActive.value = Boolean(query.trim())
      state.searchResults.value = query.trim() ? [hit] : []
    })
    mocks.clearSearch.mockImplementation(() => {
      state.searchQuery.value = ''
      state.searchActive.value = false
      state.searchResults.value = []
      state.searchError.value = ''
    })
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.ifd-tree')).toBeTruthy()

    const input = wrapper.find('.ifd-search-input input')
    expect(input.exists()).toBe(true)
    await input.setValue('empty.png')
    await new Promise((resolve) => setTimeout(resolve, 320))
    await wrapper.vm.$nextTick()
    expect(mocks.searchFiles).toHaveBeenCalledWith('empty.png')
    expect(document.querySelector('.ifd-tree')).toBeNull()
    const hitBtn = document.querySelector('.ifd-search-hit') as HTMLButtonElement
    expect(hitBtn?.textContent).toContain('src/assets/img/empty.png')
    hitBtn.click()
    await wrapper.vm.$nextTick()
    expect(mocks.selectNode).toHaveBeenCalledWith(hit)

    await input.setValue('')
    await new Promise((resolve) => setTimeout(resolve, 320))
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.ifd-tree')).toBeTruthy()
    expect(document.querySelectorAll('.ifd-search-hit')).toHaveLength(0)
    wrapper.unmount()
  })

  it('搜索无结果与失败时均显示明确提示', async () => {
    state.isOpen.value = true
    state.searchActive.value = true
    state.searchResults.value = []
    const wrapper = mountDrawer()
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.ifd-search-results')?.textContent).toContain('没有匹配的文件')

    state.searchError.value = '搜索失败：上游服务不可用'
    await wrapper.vm.$nextTick()
    expect(document.querySelector('.ifd-search-results')?.textContent).toContain('上游服务不可用')
    wrapper.unmount()
  })
})
