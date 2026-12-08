import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'
import {
  deleteCacheNamespace,
  readCacheEntry,
  writeCacheEntry,
  type CacheEntryRow,
} from './db-cache.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建隔离的临时数据目录，用例结束后清理。
 * @returns 临时目录绝对路径
 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-db-cache-'))
  dataDirectories.push(directory)
  return directory
}

/**
 * 构造一个合法的缓存行。
 * @param overrides 覆盖字段
 * @returns 缓存行
 */
function makeRow(overrides: Partial<CacheEntryRow> = {}): CacheEntryRow {
  return {
    value: { hello: 'world' },
    version: '1',
    workspaceRoot: undefined,
    generation: undefined,
    ...overrides,
  }
}

describe('database-backed cache entries', () => {
  it('round-trips a value by namespace and key', async () => {
    const directory = await createDataDirectory()
    const row = makeRow({ version: '2', workspaceRoot: 'D:\\ws' })

    await writeCacheEntry(directory, 'snapshot', 'k1', row)
    expect(readCacheEntry(directory, 'snapshot', 'k1')).toEqual(row)
    // 不同 namespace / key 互不可见
    expect(readCacheEntry(directory, 'board', 'k1')).toBeUndefined()
    expect(readCacheEntry(directory, 'snapshot', 'k2')).toBeUndefined()
  })

  it('overwrites an existing key and keeps other keys', async () => {
    const directory = await createDataDirectory()
    await writeCacheEntry(directory, 'board', 'a', makeRow({ generation: '1' }))
    await writeCacheEntry(directory, 'board', 'b', makeRow({ generation: '2' }))
    await writeCacheEntry(directory, 'board', 'a', makeRow({ generation: '3' }))

    expect(readCacheEntry(directory, 'board', 'a')?.generation).toBe('3')
    expect(readCacheEntry(directory, 'board', 'b')?.generation).toBe('2')
  })

  it('deletes a whole namespace in one operation without touching others', async () => {
    const directory = await createDataDirectory()
    await writeCacheEntry(directory, 'board', 'a', makeRow())
    await writeCacheEntry(directory, 'board', 'b', makeRow())
    await writeCacheEntry(directory, 'candidates', 'a', makeRow())

    deleteCacheNamespace(directory, 'board')

    expect(readCacheEntry(directory, 'board', 'a')).toBeUndefined()
    expect(readCacheEntry(directory, 'board', 'b')).toBeUndefined()
    expect(readCacheEntry(directory, 'candidates', 'a')).toEqual(makeRow())
  })

  it('stores rows in the cache_entries table of the shared database', async () => {
    const directory = await createDataDirectory()
    await writeCacheEntry(directory, 'snapshot', 'k', makeRow({ version: '9' }))

    const db = getDatabase(directory)
    const stored = db
      .prepare('SELECT namespace, key, version, workspace_root, generation FROM cache_entries')
      .all()
    expect(stored).toEqual([
      {
        namespace: 'snapshot',
        key: 'k',
        version: '9',
        workspace_root: null,
        generation: null,
      },
    ])
  })

  it('treats a malformed value_json row as a miss instead of throwing', async () => {
    const directory = await createDataDirectory()
    const db = getDatabase(directory)
    db.exec(
      "INSERT INTO cache_entries (namespace, key, value_json, version, updated_at) VALUES ('board', 'bad', '{oops', NULL, '2026-01-01T00:00:00.000Z')",
    )
    expect(readCacheEntry(directory, 'board', 'bad')).toBeUndefined()
  })
})
