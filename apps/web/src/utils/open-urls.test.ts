import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectOpenableUrls, openUrlsInBrowser } from './open-urls'

describe('collectOpenableUrls', () => {
  it('收集合法的 http/https 链接，过滤空值与非网页协议并去重保序', () => {
    const urls = collectOpenableUrls([
      { webUrl: ' https://gitlab.example.com/a/-/merge_requests/1 ' },
      { webUrl: undefined },
      { webUrl: '' },
      { webUrl: 'javascript:alert(1)' },
      { webUrl: 'http://gitlab.example.com/b/-/merge_requests/2' },
      { webUrl: 'https://gitlab.example.com/a/-/merge_requests/1' },
      { webUrl: 'not-a-url' },
    ])
    expect(urls).toEqual([
      'https://gitlab.example.com/a/-/merge_requests/1',
      'http://gitlab.example.com/b/-/merge_requests/2',
    ])
  })
})

describe('openUrlsInBrowser', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('打开成功时统计 opened 并置空 opener', () => {
    const fakeWin1 = { closed: false, opener: window } as unknown as Window
    const fakeWin2 = { closed: false, opener: window } as unknown as Window
    const openSpy = vi
      .spyOn(window, 'open')
      .mockReturnValueOnce(fakeWin1)
      .mockReturnValueOnce(fakeWin2)

    const result = openUrlsInBrowser(['https://example.com/1', 'https://example.com/2'])

    expect(openSpy).toHaveBeenNthCalledWith(1, 'https://example.com/1', '_blank')
    expect(openSpy).toHaveBeenNthCalledWith(2, 'https://example.com/2', '_blank')
    expect(fakeWin1.opener).toBeNull()
    expect(fakeWin2.opener).toBeNull()
    expect(result).toEqual({ total: 2, opened: 2, blocked: 0 })
  })

  it('被浏览器弹窗拦截（返回 null 或已关闭窗口）时统计 blocked', () => {
    const openSpy = vi
      .spyOn(window, 'open')
      .mockReturnValueOnce({ closed: false, opener: window } as unknown as Window)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ closed: true } as unknown as Window)

    const result = openUrlsInBrowser([
      'https://example.com/1',
      'https://example.com/2',
      'https://example.com/3',
    ])

    expect(openSpy).toHaveBeenCalledTimes(3)
    expect(result).toEqual({ total: 3, opened: 1, blocked: 2 })
  })
})
