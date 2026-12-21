import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PageKind } from './aggregator/snapshot.js'
import {
  createPageDataCache as createPageTtlCache,
  PAGE_CACHEABLE_PAGES,
} from './aggregator/page-data-cache.js'
import { buildServer } from './server.js'
import { resetDatabaseForTests } from './storage/database.js'

describe('createPageTtlCache 页面级短缓存（SWR）', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('非 force 请求在 TTL 内命中缓存，只构建一次', async () => {
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => ({ n: 1 }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    const a = await cached('inbox')
    const b = await cached('inbox')
    expect(provider).toHaveBeenCalledTimes(1)
    expect(a).toBe(b)
  })

  it('force=1 穿透缓存并回写新值', async () => {
    let n = 0
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => ({ n: ++n }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    const first = await cached('inbox')
    const forced = await cached('inbox', true)
    const after = await cached('inbox')

    expect(provider).toHaveBeenCalledTimes(2)
    expect(first.n).toBe(1)
    expect(forced.n).toBe(2)
    expect(after.n).toBe(2)
  })

  it('detail 与 release-gate 不命中缓存，每次实时构建', async () => {
    const provider = vi.fn(async (page: PageKind, _force?: boolean) => ({ page }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    await cached('detail')
    await cached('detail')
    await cached('release-gate')
    await cached('release-gate')
    expect(provider).toHaveBeenCalledTimes(4)
  })

  it('过期后先返回旧值并后台重建（不阻塞本次请求）', async () => {
    vi.useFakeTimers()
    let n = 0
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => ({ n: ++n }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 1_000,
    })

    const first = await cached('inbox')
    vi.advanceTimersByTime(1_500)
    // 过期：立即返回旧值
    const stale = await cached('inbox')
    expect(stale.n).toBe(1)
    await vi.runAllTimersAsync()
    // 后台重建写入新值后，下次命中新值
    const fresh = await cached('inbox')
    expect(fresh.n).toBe(2)
    expect(first.n).toBe(1)
  })

  it('后台重建失败保留旧值并继续命中旧值', async () => {
    vi.useFakeTimers()
    let call = 0
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => {
      call += 1
      if (call === 2) throw new Error('boom')
      return { n: call === 1 ? 1 : 3 }
    })
    const onError = vi.fn()
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 1_000,
      onError,
    })

    await cached('inbox')
    vi.advanceTimersByTime(1_500)
    // 过期：返回旧值并后台重建（失败保留旧值）
    const stale = await cached('inbox')
    await vi.runAllTimersAsync()
    expect(stale.n).toBe(1)
    expect(onError).toHaveBeenCalledTimes(1)
    // 缓存仍保留旧值（未被清空，也未写入失败值）
    expect(await cached('inbox')).toEqual({ n: 1 })
    // 再次过期后重建成功：写入新值
    vi.advanceTimersByTime(1_500)
    await cached('inbox')
    await vi.runAllTimersAsync()
    expect(await cached('inbox')).toEqual({ n: 3 })
  })

  it('重建期间到达 force=1，旧 in-flight 结果不覆盖新结果', async () => {
    let resolveFirst: ((value: { n: number }) => void) | undefined
    const provider = vi
      .fn<(page: PageKind, force?: boolean) => Promise<{ n: number }>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({ n: 2 })
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    const first = cached('inbox')
    const forced = cached('inbox', true)
    await forced
    expect(await forced).toEqual({ n: 2 })
    // 旧的第一次请求晚到：不得覆盖强制刷新的结果
    resolveFirst?.({ n: 1 })
    await first
    expect(await cached('inbox')).toEqual({ n: 2 })
  })

  it('invalidate(page) 清掉缓存并让后续非 force 请求重新构建', async () => {
    let n = 0
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => ({ n: ++n }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    expect(await cached('inbox')).toEqual({ n: 1 })
    cached.invalidate('inbox')
    expect(await cached('inbox')).toEqual({ n: 2 })
    // 其它页面缓存不受影响
    expect(await cached('crons')).toEqual({ n: 3 })
    cached.invalidate('inbox')
    expect(await cached('crons')).toEqual({ n: 3 })
  })

  it('invalidate 不传参数时失效全部可缓存页面', async () => {
    let n = 0
    const provider = vi.fn(async (_page: PageKind, _force?: boolean) => ({ n: ++n }))
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    await cached('inbox')
    await cached('crons')
    await cached('instances')
    cached.invalidate()
    await cached('inbox')
    await cached('crons')
    await cached('instances')
    expect(provider).toHaveBeenCalledTimes(6)
  })

  it('invalidate 后旧 in-flight 不被非 force 请求复用（返回新构建值）', async () => {
    let resolveStale: ((value: { n: number }) => void) | undefined
    const provider = vi
      .fn<(page: PageKind, force?: boolean) => Promise<{ n: number }>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve
          }),
      )
      .mockResolvedValueOnce({ n: 2 })
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    // 写前启动的重建（旧版本、未 settle）
    const stale = cached('inbox')
    // 写操作触发失效
    cached.invalidate('inbox')
    // 失效后的普通请求必须重新构建新值，而不是复用写前的 in-flight
    expect(await cached('inbox')).toEqual({ n: 2 })
    resolveStale?.({ n: 1 })
    await stale
    // 旧任务晚到也不得写回覆盖新值
    expect(await cached('inbox')).toEqual({ n: 2 })
  })

  it('失效后的并发普通读取共享一次重建，失败时共同报错并可重试', async () => {
    let resolveRebuild: ((value: { n: number }) => void) | undefined
    const provider = vi
      .fn<(page: PageKind, force?: boolean) => Promise<{ n: number }>>()
      .mockResolvedValueOnce({ n: 1 })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRebuild = resolve
          }),
      )
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    expect(await cached('inbox')).toEqual({ n: 1 })
    cached.invalidate('inbox')
    const first = cached('inbox')
    const second = cached('inbox')
    expect(provider).toHaveBeenCalledTimes(2)
    resolveRebuild?.({ n: 2 })
    expect(await first).toEqual({ n: 2 })
    expect(await second).toEqual({ n: 2 })

    // 失效后再失败：等待读取都收到错误，下一次读取重试且不复活旧值
    let rejectRebuild: ((error: Error) => void) | undefined
    provider.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRebuild = reject
        }),
    )
    cached.invalidate('inbox')
    const failA = cached('inbox')
    const failB = cached('inbox')
    rejectRebuild?.(new Error('rebuild failed'))
    await expect(failA).rejects.toThrow('rebuild failed')
    await expect(failB).rejects.toThrow('rebuild failed')
    provider.mockResolvedValueOnce({ n: 3 })
    expect(await cached('inbox')).toEqual({ n: 3 })
  })

  it('未失效时强刷失败返回旧缓存，失效后无缓存时强刷失败返回错误', async () => {
    let call = 0
    const provider = vi.fn(async (page: PageKind, force?: boolean) => {
      call += 1
      if (force && call === 2) throw new Error('force failed')
      if (force && call === 3) throw new Error('force failed again')
      if (page !== 'inbox') return { n: -1 }
      return { n: call }
    })
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    const first = await cached('inbox')
    expect(first).toEqual({ n: 1 })
    // 未失效：强刷失败降级返回旧值
    expect(await cached('inbox', true)).toEqual({ n: 1 })
    // 主动失效后强刷失败：没有有效缓存，按原错误契约返回
    cached.invalidate('inbox')
    await expect(cached('inbox', true)).rejects.toThrow('force failed again')
  })

  it('过期后台重建进行中到达强刷时，旧后台结果不覆盖强刷结果', async () => {
    vi.useFakeTimers()
    let resolveBackground: ((value: { n: number }) => void) | undefined
    let call = 0
    const provider = vi.fn(async (_page: PageKind) => {
      call += 1
      if (call === 1) return { n: 1 }
      if (call === 2) {
        return new Promise<{ n: number }>((resolve) => {
          resolveBackground = resolve
        })
      }
      return { n: 3 }
    })
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 1_000,
    })

    expect(await cached('inbox')).toEqual({ n: 1 })
    vi.advanceTimersByTime(1_500)
    // 过期返回旧值并触发后台重建（挂起）
    expect(await cached('inbox')).toEqual({ n: 1 })
    expect(provider).toHaveBeenCalledTimes(2)
    // 强刷穿透并完成
    expect(await cached('inbox', true)).toEqual({ n: 3 })
    // 旧后台重建晚到：不得覆盖强刷结果
    resolveBackground?.({ n: 2 })
    await vi.runAllTimersAsync()
    expect(await cached('inbox')).toEqual({ n: 3 })
  })

  it('不可缓存页面按上下文合并同参在途请求且不跨上下文共享', async () => {
    let resolveFirst: ((value: { page: PageKind }) => void) | undefined
    const provider = vi
      .fn<
        (
          page: PageKind,
          force?: boolean,
          context?: { storyId?: string },
        ) => Promise<{ page: PageKind }>
      >()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({ page: 'detail' })
      .mockResolvedValueOnce({ page: 'detail' })
    const cached = createPageTtlCache(provider, {
      cacheablePages: PAGE_CACHEABLE_PAGES,
      ttlMs: 60_000,
    })

    const storyA1 = cached('detail', false, { storyId: 'A' })
    const storyA2 = cached('detail', false, { storyId: 'A' })
    const storyB = cached('detail', false, { storyId: 'B' })
    expect(provider).toHaveBeenCalledTimes(2)
    resolveFirst?.({ page: 'detail' })
    await expect(storyA1).resolves.toEqual({ page: 'detail' })
    await expect(storyA2).resolves.toEqual({ page: 'detail' })
    await expect(storyB).resolves.toEqual({ page: 'detail' })
  })
})

describe('refresh=1 通道重探测策略', () => {
  const token = 'd'.repeat(64)

  afterEach(() => {
    resetDatabaseForTests()
  })

  it('inbox/crons/instances 的 refresh=1 不重测通道（false），release-gate 的 refresh=1 仍重测（true）', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-page-cache-channel-'))
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-page-cache-ws-'))
    const channelProvider = vi.fn(async (_force?: boolean) => ({
      channels: {
        devops: { fetchedAt: null, ok: true, stale: false },
        tapd: { fetchedAt: null, ok: true, stale: false },
        gitlab: { fetchedAt: null, ok: true, stale: false },
        codebuddy: { fetchedAt: null, ok: true, stale: false },
        crons: { fetchedAt: null, ok: true, stale: false },
        localHarness: { fetchedAt: null, ok: true, stale: false },
      },
      fetchedAt: '2026-01-01T00:00:00.000Z',
      stale: true,
    }))
    const server = buildServer({
      token,
      logger: false,
      workspacesRoot,
      dataDirectory,
      channelStatusProvider: channelProvider as never,
    })
    try {
      const headers = { 'x-devtask-token': token }
      for (const page of ['inbox', 'crons', 'instances']) {
        const res = await server.inject({
          method: 'GET',
          url: `/api/v1/pages/${page}?refresh=1`,
          headers,
        })
        expect(res.statusCode).toBe(200)
      }
      const inboxCalls = channelProvider.mock.calls.map(([force]) => force)
      expect(inboxCalls.every((force) => force === false)).toBe(true)

      await server.inject({
        method: 'GET',
        url: '/api/v1/pages/release-gate?refresh=1',
        headers,
      })
      // 最后一个调用来自 release-gate 的强制刷新：仍重测通道
      expect(channelProvider.mock.calls.at(-1)?.[0]).toBe(true)
    } finally {
      await server.close()
      resetDatabaseForTests()
      await rm(dataDirectory, { recursive: true, force: true })
      await rm(workspacesRoot, { recursive: true, force: true })
    }
  })
})
