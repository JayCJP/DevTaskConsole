import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTests } from '../storage/database.js'
import { SnapshotCache, type SnapshotCacheFile } from './snapshot-cache.js'
import { FIXTURE_ROOT as root, makeCacheEntry as makeEntry } from './snapshot-cache.fixture.js'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'devtask-snapshot-cache-'))
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(directory, { recursive: true, force: true })
})

describe('SnapshotCache (database-backed)', () => {
  it('returns undefined when nothing has been cached', () => {
    const cache = new SnapshotCache(directory)
    expect(cache.read(root)).toBeUndefined()
  })

  it('round-trips a valid entry and matches by workspacesRoot', async () => {
    const cache = new SnapshotCache(directory)
    await cache.write(makeEntry())

    expect(cache.read(root)).toEqual(makeEntry())
    // 根目录不匹配视为 miss，防止缓存串味
    expect(cache.read('D:\\somewhere-else')).toBeUndefined()
  })

  it('persists across cache instances sharing the data directory', async () => {
    await new SnapshotCache(directory).write(makeEntry())
    expect(new SnapshotCache(directory).read(root)).toEqual(makeEntry())
  })

  it('discards entries with a mismatched version', async () => {
    const cache = new SnapshotCache(directory)
    await cache.write(makeEntry({ overrides: { version: 999 as SnapshotCacheFile['version'] } }))
    expect(cache.read(root)).toBeUndefined()
  })

  it('discards entries that fail schema validation', async () => {
    const cache = new SnapshotCache(directory)
    const broken = makeEntry()
    // 绕过类型系统写入一份 requirements 形状非法的缓存值
    const invalid = {
      ...broken,
      segments: {
        ...broken.segments,
        local: { ...broken.segments.local, requirements: [{ bad: true }] },
      },
    }
    await cache.write(invalid as unknown as SnapshotCacheFile)
    expect(cache.read(root)).toBeUndefined()
  })

  it('does not leave a cache JSON file in the data directory', async () => {
    const cache = new SnapshotCache(directory)
    await cache.write(makeEntry())

    expect(await readdir(directory)).not.toContain('snapshot-cache.json')
  })
})
