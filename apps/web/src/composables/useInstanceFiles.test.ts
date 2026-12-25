import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  apiRequest: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiRequest: mocks.apiRequest,
}))

vi.stubGlobal('fetch', mocks.fetch)

import { useInstanceFiles } from './useInstanceFiles'

/** 构造一条后端归一化的目录条目 */
function entry(
  name: string,
  type: 'file' | 'directory',
  size = 0,
  relativePath = name,
): { name: string; type: 'file' | 'directory'; path: string; size: number; modifiedTime: string } {
  return {
    name,
    type,
    path: `D:\\instance\\${relativePath.replace(/\//g, '\\')}`,
    size,
    modifiedTime: '2026-12-24T10:00:00.000Z',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.apiRequest.mockReset()
  mocks.fetch.mockReset()
})

describe('useInstanceFiles', () => {
  it('打开抽屉时加载根层条目并暴露相对路径', async () => {
    mocks.apiRequest.mockResolvedValueOnce({
      entries: [entry('src', 'directory'), entry('README.md', 'file', 128)],
    })
    const storyId = ref('story-a')
    const ctx = useInstanceFiles(storyId)

    await ctx.open()

    expect(mocks.apiRequest).toHaveBeenCalledWith('/api/v1/stories/story-a/fs-list')
    expect(ctx.treeNodes.value.map((node) => node.name)).toEqual(['src', 'README.md'])
    expect(ctx.treeNodes.value[0]?.relativePath).toBe('src')
    expect(ctx.treeNodes.value[1]?.relativePath).toBe('README.md')
    expect(ctx.loading.value).toBe(false)
    expect(ctx.error.value).toBe('')
  })

  it('按节点相对路径逐层懒加载目录，缓存命中时不重复请求', async () => {
    mocks.apiRequest
      .mockResolvedValueOnce({ entries: [entry('src', 'directory')] })
      .mockResolvedValueOnce({ entries: [entry('components', 'directory', 0, 'src/components')] })
      .mockResolvedValueOnce({
        entries: [entry('App.vue', 'file', 40, 'src/components/App.vue')],
      })
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    const src = ctx.treeNodes.value[0]!
    await ctx.loadChildren(src)
    expect(mocks.apiRequest).toHaveBeenNthCalledWith(2, '/api/v1/stories/story-a/fs-list?path=src')
    expect(src.children.map((node) => node.name)).toEqual(['components'])
    expect(src.children[0]?.relativePath).toBe('src/components')

    const components = src.children[0]!
    await ctx.loadChildren(components)
    expect(mocks.apiRequest).toHaveBeenNthCalledWith(
      3,
      '/api/v1/stories/story-a/fs-list?path=src%2Fcomponents',
    )
    expect(components.children[0]?.relativePath).toBe('src/components/App.vue')

    const before = mocks.apiRequest.mock.calls.length
    await ctx.loadChildren(src)
    await ctx.loadChildren(components)
    expect(mocks.apiRequest).toHaveBeenCalledTimes(before)
  })

  it('文件节点点击触发内容预览，目录节点点击只展开且不更新选中文件', async () => {
    mocks.apiRequest.mockResolvedValueOnce({
      entries: [entry('src', 'directory'), entry('README.md', 'file', 12)],
    })
    const fetchResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      blob: vi.fn(async () => new Blob(['hello world'], { type: 'text/plain' })),
    }
    mocks.fetch.mockResolvedValueOnce(fetchResponse)
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    const dir = ctx.treeNodes.value[0]!
    const file = ctx.treeNodes.value[1]!

    await ctx.selectNode(dir)
    expect(ctx.selectedFile.value).toBeNull()
    expect(ctx.previewType.value).toBe('empty')
    expect(mocks.fetch).not.toHaveBeenCalled()

    await ctx.selectNode(file)
    expect(ctx.selectedFile.value?.relativePath).toBe('README.md')
    expect(mocks.fetch).toHaveBeenCalledWith(
      '/api/v1/stories/story-a/fs-file?path=README.md',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(ctx.previewType.value).toBe('text')
    expect(ctx.previewText.value).toBe('hello world')
    expect(ctx.previewError.value).toBe('')

    // 已选文件预览时点击目录，只展开，不清除选中文件与预览内容
    expect(ctx.expandedPaths.value).toContain('src')
    mocks.apiRequest.mockResolvedValueOnce({ entries: [] })
    await ctx.selectNode(dir)
    expect(ctx.selectedFile.value?.relativePath).toBe('README.md')
    expect(ctx.previewText.value).toBe('hello world')
    expect(ctx.expandedPaths.value).toContain('src')
    ctx.markNodeCollapsed(dir)
    expect(ctx.expandedPaths.value).not.toContain('src')
    expect(ctx.previewText.value).toBe('hello world')
  })

  it('刷新时清空缓存并重新拉取已展开目录与当前选中文件预览', async () => {
    mocks.apiRequest
      .mockResolvedValueOnce({ entries: [entry('src', 'directory'), entry('a.txt', 'file', 4)] })
      .mockResolvedValueOnce({ entries: [entry('b.txt', 'file', 4, 'src/b.txt')] })
      .mockResolvedValueOnce({ entries: [entry('src', 'directory'), entry('a.txt', 'file', 4)] })
      .mockResolvedValueOnce({ entries: [entry('c.txt', 'file', 4, 'src/c.txt')] })
    const fileBlob = () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      blob: async () => new Blob(['first'], { type: 'text/plain' }),
    })
    mocks.fetch.mockImplementation(fileBlob)
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    ctx.markNodeExpanded(ctx.treeNodes.value[0]!)
    await ctx.loadChildren(ctx.treeNodes.value[0]!)
    await ctx.selectNode(ctx.treeNodes.value[1]!)
    expect(ctx.previewText.value).toBe('first')

    const before = mocks.apiRequest.mock.calls.length
    await ctx.refresh()

    expect(mocks.apiRequest.mock.calls.length).toBeGreaterThan(before)
    expect(mocks.apiRequest).toHaveBeenCalledWith('/api/v1/stories/story-a/fs-list')
    expect(mocks.apiRequest).toHaveBeenCalledWith('/api/v1/stories/story-a/fs-list?path=src')
    expect(ctx.error.value).toBe('')
    expect(ctx.treeNodes.value[0]?.children.map((node) => node.name)).toEqual(['c.txt'])
    expect(ctx.expandedPaths.value).toEqual(['src'])
    expect(ctx.selectedFile.value?.relativePath).toBe('a.txt')
    expect(ctx.previewType.value).toBe('text')
  })

  it('根层缓存命中时清空旧错误，不重复请求根层', async () => {
    mocks.apiRequest.mockResolvedValueOnce({ entries: [entry('README.md', 'file', 12)] })
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    ctx.error.value = '目录加载失败。'
    await ctx.open()
    expect(ctx.error.value).toBe('')
    expect(mocks.apiRequest).toHaveBeenCalledTimes(1)
  })

  it('切换 storyId 或关闭抽屉时清空树、缓存与预览，并忽略过期异步响应', async () => {
    const storyId = ref('story-a')
    let resolveOldRoot!: (value: unknown) => void
    mocks.apiRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldRoot = resolve
        }),
    )
    mocks.apiRequest.mockResolvedValueOnce({ entries: [entry('new.txt', 'file', 4)] })
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      blob: async () => new Blob(['new content'], { type: 'text/plain' }),
    })
    const ctx = useInstanceFiles(storyId)

    const pendingOpen = ctx.open()
    storyId.value = 'story-b'
    // 旧实例的在途响应返回后不得污染新实例状态
    resolveOldRoot({ entries: [entry('stale.txt', 'file', 4)] })
    await pendingOpen
    await vi.waitFor(() => {
      expect(ctx.treeNodes.value.map((node) => node.name)).toEqual(['new.txt'])
    })
    expect(ctx.rootCache.value.map((node) => node.name)).toEqual(['new.txt'])
    expect(mocks.apiRequest).toHaveBeenCalledWith('/api/v1/stories/story-b/fs-list')

    await ctx.selectNode(ctx.treeNodes.value[0]!)
    expect(ctx.previewText.value).toBe('new content')
    ctx.close()
    expect(ctx.treeNodes.value).toEqual([])
    expect(ctx.rootCache.value).toEqual([])
    expect(ctx.selectedFile.value).toBeNull()
    expect(ctx.previewType.value).toBe('empty')
    expect(ctx.previewText.value).toBe('')
    expect(ctx.previewBlobUrl.value).toBe('')
  })

  it('图片生成 Blob URL 内联预览，二进制与超大文件不拉取正文', async () => {
    const createObjectURL = vi.fn(() => 'blob:instance-preview')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    mocks.apiRequest.mockResolvedValueOnce({
      entries: [
        entry('logo.png', 'file', 200),
        entry('app.bin', 'file', 32),
        entry('huge.txt', 'file', 2 * 1024 * 1024 + 1),
      ],
    })
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    })
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    const [image, binary, oversize] = ctx.treeNodes.value

    await ctx.selectNode(image!)
    expect(ctx.previewType.value).toBe('image')
    expect(ctx.previewBlobUrl.value).toBe('blob:instance-preview')
    expect(ctx.previewMimeType.value).toBe('image/png')

    await ctx.selectNode(binary!)
    expect(ctx.previewType.value).toBe('binary')
    expect(ctx.previewError.value).toContain('下载')

    await ctx.selectNode(oversize!)
    expect(ctx.previewType.value).toBe('oversize')
    expect(ctx.maxPreviewSize).toBe(2 * 1024 * 1024)
    expect(ctx.formatSize(1536)).toBe('1.5 KB')
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:instance-preview')
  })

  it('404/403/网络错误设置明确预览错误并可在刷新后恢复', async () => {
    mocks.apiRequest.mockResolvedValue({
      entries: [entry('gone.txt', 'file', 10)],
    })
    mocks.fetch
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({ error: { message: 'ENOENT' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        json: async () => ({ error: { message: 'EACCES' } }),
      })
      .mockRejectedValueOnce(new Error('network down'))
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    const file = ctx.treeNodes.value[0]!

    await ctx.selectNode(file)
    expect(ctx.previewType.value).toBe('error')
    expect(ctx.previewError.value).toContain('不存在')

    await ctx.selectNode(file)
    expect(ctx.previewType.value).toBe('error')
    expect(ctx.previewError.value).toContain('权限')

    await ctx.selectNode(file)
    expect(ctx.previewType.value).toBe('error')
    expect(ctx.previewError.value).toContain('network down')

    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      blob: async () => new Blob(['recovered'], { type: 'text/plain' }),
    })
    await ctx.selectNode(file)
    expect(ctx.previewType.value).toBe('text')
    expect(ctx.previewText.value).toBe('recovered')
  })

  it('下载选中文件走 fs-file 的 blob 响应，不调用 intent=download', async () => {
    mocks.apiRequest.mockResolvedValueOnce({ entries: [entry('report.pdf', 'file', 64)] })
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/pdf' }),
      blob: async () => new Blob(['pdf-bytes'], { type: 'application/pdf' }),
    })
    const createObjectURL = vi.fn(() => 'blob:download')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const ctx = useInstanceFiles('story-a')

    await ctx.open()
    await ctx.selectNode(ctx.treeNodes.value[0]!)
    await ctx.downloadSelected()

    expect(mocks.fetch).toHaveBeenCalledWith(
      '/api/v1/stories/story-a/fs-file?path=report.pdf',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(mocks.fetch.mock.calls.every(([url]) => !String(url).includes('intent=download'))).toBe(
      true,
    )
    expect(mocks.apiRequest).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledOnce()
    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:download')
  })

  it('搜索通过只读 fs-search 端点按实例查询，并可点击结果节点预览', async () => {
    mocks.apiRequest
      .mockResolvedValueOnce({ entries: [entry('README.md', 'file', 12)] })
      .mockResolvedValueOnce({
        files: [
          {
            displayPath: 'src/assets/img/empty.png',
            path: 'D:/instance/src/assets/img/empty.png',
            type: 'file',
          },
        ],
      })
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob(['img'], { type: 'image/png' }),
    })
    const ctx = useInstanceFiles('story-a')
    await ctx.open()

    await ctx.searchFiles('empty.png')

    expect(mocks.apiRequest).toHaveBeenLastCalledWith(
      '/api/v1/stories/story-a/fs-search?query=empty.png&limit=100',
    )
    expect(ctx.searchResults.value).toHaveLength(1)
    const hit = ctx.searchResults.value[0]!
    expect(hit.displayPath).toBe('src/assets/img/empty.png')
    expect(hit.relativePath).toBe('src/assets/img/empty.png')

    await ctx.selectNode(hit)
    expect(ctx.selectedFile.value?.relativePath).toBe('src/assets/img/empty.png')
    expect(ctx.previewType.value).toBe('image')
    expect(mocks.fetch).toHaveBeenCalledWith(
      '/api/v1/stories/story-a/fs-file?path=src%2Fassets%2Fimg%2Fempty.png',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('清空搜索与切换实例时丢弃搜索结果与过期搜索响应', async () => {
    let resolvePending: ((value: unknown) => void) | undefined
    mocks.apiRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve
        }),
    )
    const storyId = ref('story-a')
    const ctx = useInstanceFiles(storyId)
    const pending = ctx.searchFiles('stale')

    storyId.value = 'story-b'
    resolvePending?.({ files: [{ displayPath: 'stale.txt', type: 'file' }] })
    await pending
    expect(ctx.searchResults.value).toEqual([])

    mocks.apiRequest.mockResolvedValueOnce({
      files: [{ displayPath: 'fresh.txt', type: 'file' }],
    })
    await ctx.searchFiles('fresh')
    expect(ctx.searchResults.value).toHaveLength(1)
    ctx.clearSearch()
    expect(ctx.searchResults.value).toEqual([])
    expect(ctx.searchError.value).toBe('')
    expect(ctx.searchLoading.value).toBe(false)
  })

  it('搜索失败时设置可读错误且不抛出', async () => {
    mocks.apiRequest.mockRejectedValueOnce(new Error('上游服务不可用'))
    const ctx = useInstanceFiles('story-a')
    await ctx.searchFiles('boom')
    expect(ctx.searchResults.value).toEqual([])
    expect(ctx.searchError.value).toContain('上游服务不可用')
    expect(ctx.searchLoading.value).toBe(false)
  })
})
