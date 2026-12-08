import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOARD_CACHE_VERSION } from '@devtask/shared'
import { resetDatabaseForTests, getDatabase } from '../storage/database.js'
import { BoardCache, createCachedBoardProvider } from './board-cache.js'
import { FIXTURE_AT, FIXTURE_KEY, makeBoardResponse } from './board-cache.fixture.js'

/** 测试用的数据目录（缓存数据写入同目录的共享 DB） */
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'devtask-board-cache-'))
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(directory, { recursive: true, force: true })
})

/**
 * 直接向 cache_entries 插入原始行，用于构造版本/校验不合法的存储数据。
 * @param value 缓存值
 * @param version 版本号字符串
 */
function insertRawEntry(value: unknown, version: string | null): void {
  getDatabase(directory)
    .prepare(
      `INSERT INTO cache_entries (namespace, key, value_json, version, generation, updated_at)
       VALUES ('board', ?, ?, ?, '0', ?)
       ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version`,
    )
    .run(FIXTURE_KEY, JSON.stringify(value), version, new Date().toISOString())
}

describe('BoardCache (database-backed)', () => {
  it('returns undefined when nothing has been cached', () => {
    const cache = new BoardCache(directory)
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
  })

  it('round-trips a valid entry and matches by key', async () => {
    const cache = new BoardCache(directory)
    const response = makeBoardResponse()
    await cache.write(FIXTURE_KEY, response, cache.currentGeneration())

    expect(cache.read(FIXTURE_KEY)?.response).toEqual(response)
    // 不同 key 视为 miss
    expect(cache.read('其他人|0')).toBeUndefined()
  })

  it('hits an old entry regardless of age (no TTL)', async () => {
    const cache = new BoardCache(directory)
    // 写入一个很久以前抓取的响应；无 TTL 语义下仍应命中
    await cache.write(
      FIXTURE_KEY,
      makeBoardResponse({ at: '2020-01-01T00:00:00.000Z' }),
      cache.currentGeneration(),
    )

    expect(cache.read(FIXTURE_KEY)?.response).toEqual(
      makeBoardResponse({ at: '2020-01-01T00:00:00.000Z' }),
    )
  })

  it('discards a malformed stored value', () => {
    getDatabase(directory)
      .prepare(
        `INSERT INTO cache_entries (namespace, key, value_json, version, generation, updated_at)
         VALUES ('board', ?, '{ not json', ?, '0', ?)`,
      )
      .run(FIXTURE_KEY, String(BOARD_CACHE_VERSION), new Date().toISOString())
    const cache = new BoardCache(directory)
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
  })

  it('discards entries with a mismatched version', () => {
    const cache = new BoardCache(directory)
    insertRawEntry(
      { version: 999, fetchedAt: FIXTURE_AT, generation: 0, response: makeBoardResponse() },
      '999',
    )
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
  })

  it('discards entries that fail schema validation', () => {
    const cache = new BoardCache(directory)
    insertRawEntry(
      {
        version: BOARD_CACHE_VERSION,
        fetchedAt: FIXTURE_AT,
        generation: 0,
        response: { ...makeBoardResponse(), hiddenReleased: -1 },
      },
      String(BOARD_CACHE_VERSION),
    )
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
  })

  it('keeps other keys when writing one key', async () => {
    const cache = new BoardCache(directory)
    const first = makeBoardResponse({ storyId: '1001' })
    const second = makeBoardResponse({ storyId: '1002' })
    await cache.write(FIXTURE_KEY, first, cache.currentGeneration())
    await cache.write('蔡杰鹏|1', second, cache.currentGeneration())

    expect(cache.read(FIXTURE_KEY)?.response).toEqual(first)
    expect(cache.read('蔡杰鹏|1')?.response).toEqual(second)
  })

  it('does not leave a cache JSON file behind after a write', async () => {
    const cache = new BoardCache(directory)
    await cache.write(FIXTURE_KEY, makeBoardResponse(), cache.currentGeneration())

    expect(await readdir(directory)).not.toContain('board-cache.json')
  })

  it('invalidates all old entries without deleting the stored rows', async () => {
    const cache = new BoardCache(directory)
    await cache.write(
      FIXTURE_KEY,
      makeBoardResponse({ storyId: '1001' }),
      cache.currentGeneration(),
    )
    await cache.write('其他人|0', makeBoardResponse({ storyId: '1002' }), cache.currentGeneration())

    await cache.invalidate()

    // 两个 key 都过期；条目保留（不删 namespace，避免无谓全量重建）
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
    expect(cache.read('其他人|0')).toBeUndefined()
    // 两条原始条目仍在（失效只推进代数标记，不删条目）
    expect(
      getDatabase(directory)
        .prepare(
          "SELECT COUNT(*) AS total FROM cache_entries WHERE namespace = 'board' AND key != '__generation__'",
        )
        .get(),
    ).toEqual({ total: 2 })
  })

  it('persists an invalidation across cache instances', async () => {
    const first = new BoardCache(directory)
    await first.write(FIXTURE_KEY, makeBoardResponse(), first.currentGeneration())
    await first.invalidate()

    const second = new BoardCache(directory)
    expect(second.read(FIXTURE_KEY)).toBeUndefined()
    expect(second.currentGeneration()).toBe(first.currentGeneration())
  })

  it('rejects a write whose generation changed during the build', async () => {
    const cache = new BoardCache(directory)
    const staleGeneration = cache.currentGeneration()
    // 模拟：构建开始后、写回前发生绑定失效
    await cache.invalidate()

    await cache.write(FIXTURE_KEY, makeBoardResponse({ storyId: 'stale' }), staleGeneration)

    // 旧构建结果不得被写入；当前代数为失效后的值
    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
    expect(cache.currentGeneration()).toBe(staleGeneration + 1)
  })
})

describe('createCachedBoardProvider', () => {
  it('serves cache hits without rebuilding', async () => {
    const cache = new BoardCache(directory)
    const cached = makeBoardResponse()
    await cache.write(FIXTURE_KEY, cached, cache.currentGeneration())
    const build = vi.fn(async () => makeBoardResponse({ storyId: '9999' }))

    const provider = createCachedBoardProvider({ cache, build })
    await expect(provider('蔡杰鹏', false)).resolves.toEqual(cached)
    expect(build).not.toHaveBeenCalled()
  })

  it('bypasses the cache on force and rewrites the entry', async () => {
    const cache = new BoardCache(directory)
    await cache.write(
      FIXTURE_KEY,
      makeBoardResponse({ storyId: '1001' }),
      cache.currentGeneration(),
    )
    const rebuilt = makeBoardResponse({ storyId: '1002' })
    const build = vi.fn(async () => rebuilt)

    const provider = createCachedBoardProvider({ cache, build })
    await expect(provider('蔡杰鹏', false, true)).resolves.toEqual(rebuilt)
    expect(build).toHaveBeenCalledOnce()
    expect(cache.read(FIXTURE_KEY)?.response).toEqual(rebuilt)
  })

  it('does not cache a failed board so the previous entry survives', async () => {
    const cache = new BoardCache(directory)
    await cache.write(
      FIXTURE_KEY,
      makeBoardResponse({ storyId: '1001' }),
      cache.currentGeneration(),
    )
    const failed = { ...makeBoardResponse({ storyId: '1002' }), ok: false, error: 'tapd down' }
    const build = vi.fn(async () => failed)

    const provider = createCachedBoardProvider({ cache, build })
    await expect(provider('蔡杰鹏', false, true)).resolves.toEqual(failed)
    // 失败结果不写盘，旧缓存保留
    expect(cache.read(FIXTURE_KEY)?.response).toEqual(makeBoardResponse({ storyId: '1001' }))
  })

  it('returns the board and logs when the cache write fails', async () => {
    const response = makeBoardResponse()
    const logError = vi.fn()
    const brokenCache = {
      currentGeneration: () => 0,
      read: () => undefined,
      write: vi.fn(async () => {
        throw new Error('disk full')
      }),
    }

    const provider = createCachedBoardProvider({
      cache: brokenCache,
      build: async () => response,
      logError,
    })
    await expect(provider('蔡杰鹏', false)).resolves.toEqual(response)
    expect(logError).toHaveBeenCalledOnce()
  })

  it('does not let a stale build write back after invalidation', async () => {
    const cache = new BoardCache(directory)
    const response = makeBoardResponse({ storyId: 'stale' })
    const build = vi.fn(async () => response)
    const provider = createCachedBoardProvider({ cache, build })

    // 让 build 进行中发生失效：构建结果带的是失效前的代数，写回应被拒绝
    const invalidateDuringBuild = vi.fn(async () => {
      await cache.invalidate()
      return response
    })
    const racingProvider = createCachedBoardProvider({
      cache,
      build: invalidateDuringBuild,
    })
    await racingProvider('蔡杰鹏', false)

    expect(cache.read(FIXTURE_KEY)).toBeUndefined()
    await expect(provider('蔡杰鹏', false)).resolves.toEqual(response)
    // 新的构建在失效后的代数下正常写入
    expect(cache.read(FIXTURE_KEY)?.response).toEqual(response)
  })
})
