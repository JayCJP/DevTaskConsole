import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  backupLegacyJsonFiles,
  ensureTapdSourceBugsColumn,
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

    // 全部新表都应建好；跨库写入互不干扰
    firstDb.exec("INSERT INTO meta (key, value) VALUES ('marker', 'first')")
    expect(secondDb.prepare('SELECT value FROM meta WHERE key = ?').get('marker')).toBeUndefined()
    for (const table of [
      'stories',
      'tapd_source',
      'workspaces',
      'cron_mappings',
      'story_services',
      'application_mappings',
      'meta',
      'app_settings',
      'agent_sessions',
      'agent_messages',
    ]) {
      expect(() => firstDb.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), table).not.toThrow()
    }

    // 旧表必须全部消失，避免历史包袱残留
    const tableNames = firstDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => (row as { name: string }).name)
    expect(tableNames.sort()).toEqual(
      [
        'stories',
        'tapd_source',
        'workspaces',
        'cron_mappings',
        'story_services',
        'application_mappings',
        'meta',
        'app_settings',
        'agent_sessions',
        'agent_messages',
      ].sort(),
    )

    // 配置表形状：key/value 两列均为 TEXT，value 非空（插入 NULL 被约束拒绝），key 主键（重复插入冲突）
    const columns = firstDb
      .prepare('SELECT name, type FROM pragma_table_info(?)')
      .all('app_settings') as Array<{ name: string; type: string }>
    expect(columns.map((column) => [column.name, column.type])).toEqual([
      ['key', 'TEXT'],
      ['value', 'TEXT'],
    ])
    expect(() =>
      firstDb.exec("INSERT INTO app_settings (key, value) VALUES ('only-key', NULL)"),
    ).toThrow()
    firstDb.exec("INSERT INTO app_settings (key, value) VALUES ('only-key', 'v')")
    expect(() =>
      firstDb.exec("INSERT INTO app_settings (key, value) VALUES ('only-key', 'v2')"),
    ).toThrow()

    // 关键列形状：tapd_source 父子自关联索引、workspaces 一对一唯一约束、
    // cron_mappings 去 owner_verified_at 且 paused_by_service_stop 非空、story_services 去 error
    expect(() => firstDb.exec('SELECT parent_tapd_story_id FROM tapd_source LIMIT 1')).not.toThrow()
    // 缺陷明细列默认空数组，空库建表即带列
    expect(() => firstDb.exec('SELECT bugs_json FROM tapd_source LIMIT 1')).not.toThrow()
    expect(
      firstDb
        .prepare("SELECT dflt_value FROM pragma_table_info('tapd_source') WHERE name = 'bugs_json'")
        .get(),
    ).toEqual({ dflt_value: "'[]'" })
    expect(
      firstDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_tapd_parent'")
        .get(),
    ).toEqual({ 1: 1 })
    expect(() => firstDb.exec('SELECT tapd_story_id FROM workspaces LIMIT 1')).not.toThrow()
    expect(() =>
      firstDb.exec('SELECT paused_by_service_stop FROM cron_mappings LIMIT 1'),
    ).not.toThrow()
    expect(() => firstDb.exec('SELECT owner_verified_at FROM cron_mappings LIMIT 1')).toThrow()
    expect(() => firstDb.exec('SELECT error FROM story_services LIMIT 1')).toThrow()

    // 小熊 Agent 会话与消息表形状及约束：含 JSON 列、状态枚举约束与查询索引，不建跨业务表物理外键
    const sessionColumns = firstDb
      .prepare("SELECT name FROM pragma_table_info('agent_sessions')")
      .all() as Array<{ name: string }>
    expect(sessionColumns.map((column) => column.name)).toEqual([
      'id',
      'title',
      'model',
      'sdk_session_id',
      'pinned_card_ids_json',
      'status',
      'usage_json',
      'created_at',
      'updated_at',
    ])
    const messageColumns = firstDb
      .prepare("SELECT name FROM pragma_table_info('agent_messages')")
      .all() as Array<{ name: string }>
    expect(messageColumns.map((column) => column.name)).toEqual([
      'id',
      'session_id',
      'role',
      'content',
      'cited_cards_json',
      'tool_calls_json',
      'status',
      'created_at',
    ])
    expect(
      firstDb
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_sessions_updated_at'",
        )
        .get(),
    ).toEqual({ 1: 1 })
    expect(
      firstDb
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_messages_session_created'",
        )
        .get(),
    ).toEqual({ 1: 1 })
    expect(() =>
      firstDb.exec(
        "INSERT INTO agent_sessions (id, title, model, status, created_at, updated_at) VALUES ('s-bad', 't', 'm', 'invalid', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ),
    ).toThrow()
    expect(() =>
      firstDb.exec(
        "INSERT INTO agent_messages (id, session_id, role, content, status, created_at) VALUES ('m-bad', 's1', 'system', 'hi', 'done', '2026-01-01T00:00:00.000Z')",
      ),
    ).toThrow()
  })

  it('adds bugs_json to a legacy tapd_source table idempotently', async () => {
    const directory = await createDataDirectory()
    // 模拟旧库：先只建不含 bugs_json 的 tapd_source，再重新打开触发迁移
    const legacy = getDatabase(directory)
    legacy.exec('DROP TABLE tapd_source')
    legacy.exec(
      `CREATE TABLE tapd_source (
        tapd_story_id TEXT PRIMARY KEY,
        parent_tapd_story_id TEXT REFERENCES tapd_source(tapd_story_id),
        title TEXT,
        status TEXT,
        priority TEXT,
        owner TEXT,
        iteration_name TEXT,
        bug_new INTEGER NOT NULL DEFAULT 0,
        bug_reopened INTEGER NOT NULL DEFAULT 0,
        fetched_at TEXT NOT NULL
      )`,
    )
    legacy.exec("INSERT INTO tapd_source (tapd_story_id, fetched_at) VALUES ('OLD', '2026-01-01')")
    resetDatabaseForTests()

    const db = getDatabase(directory)
    expect(() => db.exec('SELECT bugs_json FROM tapd_source LIMIT 1')).not.toThrow()
    expect(
      db.prepare('SELECT bugs_json FROM tapd_source WHERE tapd_story_id = ?').get('OLD'),
    ).toEqual({ bugs_json: '[]' })

    // 重复迁移不报错，且保留已有值
    expect(() => ensureTapdSourceBugsColumn(db)).not.toThrow()
    db.exec('UPDATE tapd_source SET bugs_json = \'[{"id":"B1"}]\' WHERE tapd_story_id = \'OLD\'')
    expect(() => ensureTapdSourceBugsColumn(db)).not.toThrow()
    expect(
      db.prepare('SELECT bugs_json FROM tapd_source WHERE tapd_story_id = ?').get('OLD'),
    ).toEqual({ bugs_json: '[{"id":"B1"}]' })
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

  it('initializeStorage backs up legacy files and the old database before starting empty, idempotently', async () => {
    const directory = await createDataDirectory()
    await writeFile(join(directory, 'audit-log.json'), '[{"id":"a1"}]', 'utf8')
    await writeFile(join(directory, 'board-cache.json'), '{"version":"v1"}', 'utf8')
    await writeFile(join(directory, 'console-settings.json'), '{}', 'utf8')
    // 旧库含一张不存在的表作为"旧数据"标记，备份后新库不应继承它
    const oldDb = getDatabase(directory)
    oldDb.exec('CREATE TABLE legacy_marker (id TEXT)')
    oldDb.exec("INSERT INTO legacy_marker VALUES ('old-row')")
    oldDb.close()
    resetDatabaseForTests()

    const first = initializeStorage(directory)

    expect(first.backup.files).toEqual(
      expect.arrayContaining(['audit-log.json', 'board-cache.json', 'devtask.db']),
    )
    expect(first.backup.files).not.toContain('console-settings.json')
    expect(await readFile(join(first.backup.backupDirectory, 'audit-log.json'), 'utf8')).toBe(
      '[{"id":"a1"}]',
    )
    expect(existsSync(join(directory, 'audit-log.json.switched'))).toBe(true)
    expect(existsSync(join(directory, 'devtask.db'))).toBe(true)
    expect(await readdir(directory)).toContain('devtask.db')
    expect(existsSync(join(first.backup.backupDirectory, 'devtask.db'))).toBe(true)
    // 新库从空开始：旧库中的标记表没有被导入
    expect(() => first.database.prepare('SELECT 1 FROM legacy_marker LIMIT 1').get()).toThrow()
    expect(() => first.database.prepare('SELECT 1 FROM cache_entries LIMIT 1').get()).toThrow()

    // 重复启动不重复备份：旧文件已改名、旧库已备份，第二次没有任何文件进入备份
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
      isUniqueConstraintError(new Error('UNIQUE constraint failed: workspaces.tapd_story_id')),
    ).toBe(true)
    expect(
      isUniqueConstraintError(new Error('UNIQUE constraint failed: tapd_source.tapd_story_id')),
    ).toBe(true)
    expect(
      isUniqueConstraintError(new Error('UNIQUE constraint failed: story_services.port')),
    ).toBe(true)
    expect(isUniqueConstraintError(new Error('UNIQUE constraint failed: workspaces.name'))).toBe(
      true,
    )
  })

  it('rejects non-unique errors and non-Error values', () => {
    expect(isUniqueConstraintError(new Error('some other failure'))).toBe(false)
    expect(isUniqueConstraintError(sqliteError('other constraint', 19))).toBe(false)
    expect(isUniqueConstraintError('UNIQUE constraint failed: story_services.port')).toBe(false)
  })
})
