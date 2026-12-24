/** 批量在浏览器中打开链接的结果统计 */
export interface OpenUrlsResult {
  total: number
  opened: number
  blocked: number
}

/**
 * 判断字符串是否为可安全打开的 HTTP/HTTPS 链接。
 * 拒绝 javascript: 等非网页协议或非法 URL。
 */
function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 从带有可选 webUrl 的结果项中收集可打开的 HTTP(S) 链接，去重并保留原顺序。
 * @param items 结果项清单
 * @returns 去重后的合法链接数组
 */
export function collectOpenableUrls(items: ReadonlyArray<{ webUrl?: string }>): string[] {
  const seen = new Set<string>()
  const urls: string[] = []
  for (const item of items) {
    const url = item.webUrl?.trim()
    if (!url || !isSafeHttpUrl(url) || seen.has(url)) continue
    seen.add(url)
    urls.push(url)
  }
  return urls
}

/**
 * 在浏览器新标签页中逐一打开指定链接列表。
 * 不使用 windowFeatures 的 noopener 字符串，以便通过返回值检测浏览器弹窗拦截，
 * 打开成功后再显式置空 win.opener 保持安全性。
 * @param urls 待打开的链接列表
 * @returns 打开与被拦截数量统计
 */
export function openUrlsInBrowser(urls: readonly string[]): OpenUrlsResult {
  let opened = 0
  let blocked = 0
  for (const url of urls) {
    try {
      const win = window.open(url, '_blank')
      if (win && !win.closed) {
        try {
          win.opener = null
        } catch {
          // 跨域窗口策略下可能不允许写 opener，忽略即可
        }
        opened += 1
      } else {
        blocked += 1
      }
    } catch {
      blocked += 1
    }
  }
  return { total: urls.length, opened, blocked }
}
