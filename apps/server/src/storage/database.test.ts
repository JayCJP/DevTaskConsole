import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  backupLegacyJsonFiles,
  getDatabase,
  initializeStorage,
  isUniqueConstraintError,
  resetDatabaseForTests,
  withTransaction,
} from './database.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建隔离的临时数据目录，并在用例结束后清理。
 * @returns 临时目录绝对路径
 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-db-'))
  dataDirectories.push(directory)
  return directory
}

describe('database adapter', () => {
  it('creates the database and full schema in the injected directory', async () => {
    const first = await createDataDirectory()
    const second = await createDataDirectory()

    const firstDb = getDatabase(first)
    const secondDb = getDatabase(second)
    expect(firstDb).not.toBe(secondDb)
    expect(existsSync(join(first, 'devtask.db'))).toBe(true)
    expect(existsSync(join(second, 'devtask.db'))).toBe(true)

    // 两张核心表与缓存表都应建好；跨库写入互不干扰
    firstDb.exec("INSERT INTO meta (key, value) VALUES ('marker', 'first')")
    expect(secondDb.prepare('SELECT value FROM meta WHERE key = ?').get('marker')).toBeUndefined()
    for (const table of [
      'audit_entries',
      'workspace_jobs',
      'workspace_job_logs',
      'cron_mappings',
      'cron_dispatches',
      'workspace_bindings',
      'application_mappings',
      'story_services',
      'cache_entries',
      'meta',
    ]) {
      expect(() => firstDb.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), table).not.toThrow()
    }
  })

  it('enables WAL and a busy timeout', async () => {
    const directory = await createDataDirectory()
    const db = getDatabase(directory)
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
  })

  it('is idempotent: reopening preserves rows without throwing', async () => {
    const directory = await createDataDirectory()
    const db = getDatabase(directory)
    db.exec("INSERT INTO meta (key, value) VALUES ('k', 'v')")

    resetDatabaseForTests()
    const reopened = getDatabase(directory)
    expect(reopened.prepare('SELECT value FROM meta WHERE key = ?').get('k')).toEqual({
      value: 'v',
    })
    expect(() => reopened.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT)')).not.toThrow()
  })

  it('rolls back the whole transaction when the callback throws', async () => {
    const directory = await createDataDirectory()
    const db = getDatabase(directory)

    expect(() =>
      withTransaction((txDb) => {
        txDb.exec("INSERT INTO meta (key, value) VALUES ('a', '1')")
        throw new Error('boom')
      }, directory),
    ).toThrow('boom')
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([])

    const result = withTransaction((txDb) => {
      txDb.exec("INSERT INTO meta (key, value) VALUES ('b', '2')")
      return 'committed'
    }, directory)
    expect(result).toBe('committed')
    expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('b')).toEqual({ value: '2' })
  })

  it('backs up legacy JSON files into a timestamped directory and renames originals', async () => {
    const directory = await createDataDirectory()
    await mkdir(join(directory, 'backup'), { recursive: true })
    await writeFile(join(directory, 'audit-log.json'), '[]', 'utf8')
    await writeFile(join(directory, 'console-settings.json'), '{"tapdOwner":"张三"}', 'utf8')

    const result = backupLegacyJsonFiles(directory)

    expect(result.files).toEqual(expect.arrayContaining(['audit-log.json']))
    expect(result.files).not.toContain('console-settings.json')
    expect(result.files).not.toContain('control-panel-token')
    expect(result.backupDirectory).toMatch(/backup[\\/]\d{4}-/)
    expect(await readFile(join(result.backupDirectory, 'audit-log.json'), 'utf8')).toBe('[]')
    expect(existsSync(join(directory, 'audit-log.json'))).toBe(false)
    expect(existsSync(join(directory, 'audit-log.json.switched'))).toBe(true)
    expect(existsSync(join(directory, 'console-settings.json'))).toBe(true)
    expect(existsSync(join(directory, 'devtask.db'))).toBe(false)
  })

  it('backup is a no-op when no legacy files exist', async () => {
    const directory = await createDataDirectory()
    const result = backupLegacyJsonFiles(directory)
    expect(result.files).toEqual([])
    expect(await readdir(directory)).toEqual([])
  })

  it('initializeStorage backs up legacy files before opening the database, idempotently', async () => {
    const directory = await createDataDirectory()
    await writeFile(join(directory, 'audit-log.json'), '[{"id":"a1"}]', 'utf8')
    await writeFile(join(directory, 'board-cache.json'), '{"version":"v1"}', 'utf8')
    await writeFile(join(directory, 'console-settings.json'), '{}', 'utf8')

    const first = initializeStorage(directory)

    expect(first.backup.files).toEqual(
      expect.arrayContaining(['audit-log.json', 'board-cache.json']),
    )
    expect(first.backup.files).not.toContain('console-settings.json')
    expect(await readFile(join(first.backup.backupDirectory, 'audit-log.json'), 'utf8')).toBe(
      '[{"id":"a1"}]',
    )
    expect(existsSync(join(directory, 'audit-log.json.switched'))).toBe(true)
    expect(existsSync(join(directory, 'devtask.db'))).toBe(true)
    expect(await readdir(directory)).toContain('devtask.db')
    expect(() => first.database.prepare('SELECT 1 FROM cache_entries LIMIT 1').get()).not.toThrow()

    // 重复启动不重复备份：旧文件已改名，第二次没有任何文件进入备份
    const second = initializeStorage(directory)
    expect(second.backup.files).toEqual([])
    expect(second.database).toBe(first.database)
    expect(await readdir(join(directory, 'backup'))).toHaveLength(1)
  })
})

describe('isUniqueConstraintError', () => {
  /**
   * 构造一个带 errcode 的 SQLite 风格错误。
   * @param message 错误消息
   * @param errcode SQLite 错误码，缺省 2067
   * @returns 错误对象
   */
  function sqliteError(message: string, errcode = 2067): Error & { errcode?: number } {
    return Object.assign(new Error(message), { errcode })
  }

  it('recognizes the shared errcode and every table-specific message shape', () => {
    expect(isUniqueConstraintError(sqliteError('any message'))).toBe(true)
    expect(
      isUniqueConstraintError(
        new Error('UNIQUE constraint failed: workspace_bindings.workspace_name'),
      ),
    ).toBe(true)
    expect(
      isUniqueConstraintError(new Error('UNIQUE constraint failed: cron_dispatches.round_id')),
    ).toBe(true)
    expect(
      isUniqueConstraintError(new Error('UNIQUE constraint failed: story_services.port')),
    ).toBe(true)
    expect(
      isUniqueConstraintError(new Error('UNIQUE constraint failed: workspace_jobs.workspace_name')),
    ).toBe(true)
    expect(isUniqueConstraintError(new Error('constraint failed: uq_ws_active'))).toBe(true)
  })

  it('rejects non-unique errors and non-Error values', () => {
    expect(isUniqueConstraintError(new Error('some other failure'))).toBe(false)
    expect(isUniqueConstraintError(sqliteError('other constraint', 19))).toBe(false)
    expect(isUniqueConstraintError('UNIQUE constraint failed: story_services.port')).toBe(false)
  })
})
