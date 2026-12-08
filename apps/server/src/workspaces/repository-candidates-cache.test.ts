import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REPOSITORY_CANDIDATES_CACHE_VERSION, type RepositoryCandidate } from '@devtask/shared'
import { resetDatabaseForTests, getDatabase } from '../storage/database.js'
import {
  candidateCacheKey,
  createCachedCandidateProvider,
  RepositoryCandidatesCache,
} from './repository-candidates-cache.js'

let directory: string
const candidates: RepositoryCandidate[] = [
  { name: 'project-a', path: 'D:\\repos\\project-a' },
  { name: 'project-b', path: 'D:\\repos\\project-b' },
]

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'devtask-candidate-cache-'))
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(directory, { recursive: true, force: true })
})

describe('candidateCacheKey', () => {
  it('normalizes trailing separators and whitespace', () => {
    expect(candidateCacheKey('  D:\\repos\\  ')).toBe('D:\\repos')
    expect(candidateCacheKey('D:/repos')).toBe('D:/repos')
  })
})

describe('RepositoryCandidatesCache (database-backed)', () => {
  it('returns undefined when nothing has been cached', () => {
    expect(new RepositoryCandidatesCache(directory).read('D:\\repos')).toBeUndefined()
  })

  it('round-trips entries and keeps different keys isolated', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    await cache.write('D:\\repos', candidates)
    await cache.write('D:\\other', [])

    expect(cache.read('D:\\repos')).toEqual(candidates)
    expect(cache.read('D:\\other')).toEqual([])
    expect(cache.read('D:\\missing')).toBeUndefined()
  })

  it('persists across cache instances sharing the data directory', async () => {
    await new RepositoryCandidatesCache(directory).write('D:\\repos', candidates)
    expect(new RepositoryCandidatesCache(directory).read('D:\\repos')).toEqual(candidates)
  })

  it('discards a malformed stored value', () => {
    getDatabase(directory)
      .prepare(
        `INSERT INTO cache_entries (namespace, key, value_json, version, updated_at)
         VALUES ('candidates', ?, '{ not json', ?, ?)`,
      )
      .run('D:\\repos', String(REPOSITORY_CANDIDATES_CACHE_VERSION), new Date().toISOString())
    expect(new RepositoryCandidatesCache(directory).read('D:\\repos')).toBeUndefined()
  })

  it('discards entries with a mismatched version', () => {
    getDatabase(directory)
      .prepare(
        `INSERT INTO cache_entries (namespace, key, value_json, version, updated_at)
         VALUES ('candidates', ?, ?, ?, ?)`,
      )
      .run(
        'D:\\repos',
        JSON.stringify({ candidates }),
        String(REPOSITORY_CANDIDATES_CACHE_VERSION + 1),
        new Date().toISOString(),
      )
    expect(new RepositoryCandidatesCache(directory).read('D:\\repos')).toBeUndefined()
  })

  it('discards values that fail schema validation', () => {
    getDatabase(directory)
      .prepare(
        `INSERT INTO cache_entries (namespace, key, value_json, version, updated_at)
         VALUES ('candidates', ?, ?, ?, ?)`,
      )
      .run(
        'D:\\repos',
        JSON.stringify({ candidates: [{ bad: true }] }),
        String(REPOSITORY_CANDIDATES_CACHE_VERSION),
        new Date().toISOString(),
      )
    expect(new RepositoryCandidatesCache(directory).read('D:\\repos')).toBeUndefined()
  })

  it('does not leave a cache JSON file behind after a write', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    await cache.write('D:\\repos', candidates)

    expect(await readdir(directory)).not.toContain('repository-candidates-cache.json')
  })
})

describe('createCachedCandidateProvider', () => {
  it('serves cache hits without scanning', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    await cache.write('D:\\repos', candidates)
    const scan = vi.fn(async () => [])

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos')).resolves.toEqual(candidates)
    expect(scan).not.toHaveBeenCalled()
  })

  it('scans and writes on a cache miss', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    const scan = vi.fn(async () => candidates)

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos')).resolves.toEqual(candidates)
    expect(scan).toHaveBeenCalledOnce()
    expect(cache.read('D:\\repos')).toEqual(candidates)
  })

  it('bypasses the cache on force', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    await cache.write('D:\\repos', candidates)
    const scan = vi.fn(async () => [candidates[0]!])

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos', true)).resolves.toEqual([candidates[0]])
    expect(scan).toHaveBeenCalledOnce()
    expect(cache.read('D:\\repos')).toEqual([candidates[0]])
  })

  it('serves the cache when force is explicitly false', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    await cache.write('D:\\repos', candidates)
    const scan = vi.fn(async () => [candidates[0]!])

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos', false)).resolves.toEqual(candidates)
    expect(scan).not.toHaveBeenCalled()
  })

  it('treats a cached empty array as a hit (same as the pre-refactor truthy check)', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    // 生产写入被 shouldCache 拦住，不会产生空数组；但缓存文件里可能已存在（历史文件/手工写入）。
    // 重构前 `if (hit) return hit` 中空数组为真值，也是命中，这里锁定等价语义。
    await cache.write('D:\\repos', [])
    const scan = vi.fn(async () => candidates)

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos')).resolves.toEqual([])
    expect(scan).not.toHaveBeenCalled()
  })

  it('does not cache empty results so transient misses are not persisted', async () => {
    const cache = new RepositoryCandidatesCache(directory)
    const scan = vi.fn(async () => [])

    const provider = createCachedCandidateProvider({ cache, scan })
    await expect(provider('D:\\repos')).resolves.toEqual([])
    expect(cache.read('D:\\repos')).toBeUndefined()
    // 下一次仍会回源，而不是命中空缓存
    await provider('D:\\repos')
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('degrades gracefully when cache write fails', async () => {
    const scan = vi.fn(async () => candidates)
    const logError = vi.fn()
    const brokenCache = {
      read: () => undefined,
      write: vi.fn(async () => {
        throw new Error('disk full')
      }),
    }

    const provider = createCachedCandidateProvider({ cache: brokenCache, scan, logError })
    await expect(provider('D:\\repos')).resolves.toEqual(candidates)
    expect(logError).toHaveBeenCalledOnce()
  })
})
