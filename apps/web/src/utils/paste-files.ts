/**
 * 剪贴板粘贴文件提取工具。
 *
 * 浏览器粘贴文件时，`ClipboardEvent.clipboardData` 里既有 `files` 也有 `items`：
 * 截图/拖动图片通常只在 `items` 中提供 `kind: 'file'`，而 `files` 可能为空或滞后。
 * 本模块统一从 `items` 提取 `getAsFile()` 结果，并对某些浏览器回退到 `files`，
 * 供输入框 `@paste` 事件判断是否需要拦截默认文本粘贴并上传附件。
 */

/**
 * 从剪贴板事件中提取粘贴的文件。
 *
 * 优先遍历 `clipboardData.items`（过滤 `kind === 'file'`），空结果时回退 `files`（类数组）。
 * 同名文件不去重，交由调用方决定；返回顺序即剪贴板中的顺序。
 *
 * @param clipboardData 剪贴板数据对象（来自 ClipboardEvent.clipboardData）
 * @returns 粘贴的文件数组；无文件时返回空数组
 */
export function extractPastedFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return []
  const files: File[] = []

  // items 覆盖截图等场景：这些文件不一定出现在 files 里
  const items = Array.from(clipboardData.items ?? [])
  for (const item of items) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  if (files.length > 0) return files

  // 回退：部分浏览器/粘贴源只在 files 里提供
  return Array.from(clipboardData.files ?? [])
}
