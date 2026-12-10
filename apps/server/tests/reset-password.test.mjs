import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { resetPassword } from '../../../scripts/reset-password.mjs'

/** 每个用例创建的临时数据目录，用例结束后统一清理。 */
const dataDirectories = []

afterEach(async () => {
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建隔离的临时数据目录，并在其中初始化一张带种子数据的 app_settings/stories/workspaces 表。
 * @returns {Promise<{ directory: string, databasePath: string }>} 临时目录与数据库文件路径
 */
async function createSeededDatabase() {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-reset-password-'))
  dataDirectories.push(directory)
  const databasePath = join(directory, 'devtask.db')
  const database = new DatabaseSync(databasePath)
  database.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE stories (story_id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE workspaces (name TEXT PRIMARY KEY, path TEXT NOT NULL);
  `)
  database
    .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)')
    .run('password', 'my-secret')
  database.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('initialized', '1')
  database.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('tapdOwner', '蔡杰鹏')
  database.prepare('INSERT INTO stories (story_id, title) VALUES (?, ?)').run('S1', '保留的需求')
  database.prepare('INSERT INTO workspaces (name, path) VALUES (?, ?)').run('W1', '/tmp/w1')
  return { directory, databasePath, database }
}

describe('resetPassword', () => {
  it('删除 password 与 initialized 行，保留其它配置与 stories/workspaces', async () => {
    const { directory, databasePath, database } = await createSeededDatabase()

    const result = resetPassword(directory)

    expect(result.removed).toEqual(['password', 'initialized'])
    const verify = new DatabaseSync(databasePath)
    const keys = verify
      .prepare('SELECT key FROM app_settings')
      .all()
      .map((row) => row.key)
    expect(keys).toEqual(['tapdOwner'])
    expect(verify.prepare('SELECT COUNT(*) AS count FROM stories').get().count).toBe(1)
    expect(verify.prepare('SELECT COUNT(*) AS count FROM workspaces').get().count).toBe(1)
    verify.close()
    database.close()
  })

  it('key 不存在时是幂等操作，不抛错', async () => {
    const { directory, database } = await createSeededDatabase()
    database.prepare("DELETE FROM app_settings WHERE key IN ('password', 'initialized')").run()
    database.close()

    const result = resetPassword(directory)
    expect(result.removed).toEqual([])
  })

  it('数据库文件不存在时不创建文件，返回未找到', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtask-reset-empty-'))
    dataDirectories.push(directory)

    const result = resetPassword(directory)
    expect(result.found).toBe(false)
    expect(existsSync(join(directory, 'devtask.db'))).toBe(false)
  })
})
