import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTests } from '../storage/database.js'
import { BoardCache } from '../aggregator/board-cache.js'
import { makeBoardResponse } from '../aggregator/board-cache.fixture.js'
import { SnapshotCache } from '../aggregator/snapshot-cache.js'
import { makeCacheEntry } from '../aggregator/snapshot-cache.fixture.js'

let dataDirectory: string

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-cache-dir-'))
})

afterEach(async () => {
  resetDatabaseForTests()
  await rm(dataDirectory, { recursive: true, force: true })
})

/**
 * 验证缓存实例把数据写进注入数据目录的共享数据库，且不再产生缓存 JSON 文件。
 */
describe('cache classes use the shared database in the data directory', () => {
  it('BoardCache persists into the injected data directory', async () => {
    const cache = new BoardCache(dataDirectory)
    await cache.write('蔡杰鹏|0', makeBoardResponse(), cache.currentGeneration())

    expect(cache.read('蔡杰鹏|0')?.response).toEqual(makeBoardResponse())
    expect(existsSync(join(dataDirectory, 'devtask.db'))).toBe(true)
    expect(existsSync(join(dataDirectory, 'board-cache.json'))).toBe(false)
  })

  it('SnapshotCache persists into the injected data directory', async () => {
    const cache = new SnapshotCache(dataDirectory)
    const entry = makeCacheEntry()
    await cache.write(entry)

    expect(cache.read(entry.workspacesRoot)).toEqual(entry)
    expect(existsSync(join(dataDirectory, 'devtask.db'))).toBe(true)
    expect(existsSync(join(dataDirectory, 'snapshot-cache.json'))).toBe(false)
  })
})
