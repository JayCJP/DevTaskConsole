#!/usr/bin/env node
/**
 * 忘记登录密码后的重置脚本。
 *
 * 直接操作数据目录中的 SQLite 数据库 `devtask.db`，仅删除 `app_settings` 表里的
 * `password` 与 `initialized` 两个键；下次启动控制台会判定为「未初始化」并跳到初始化页。
 * **不清空 stories / workspaces 等业务数据**，用户可借初始化页重设密码与全部配置。
 *
 * 使用方式：
 *   node scripts/reset-password.mjs
 *   DEVTASK_DATA_DIR=/path/to/data node scripts/reset-password.mjs
 *
 * 数据目录解析优先级：DEVTASK_DATA_DIR 环境变量 > LOCALAPPDATA/DevTaskConsole > 用户主目录/DevTaskConsole。
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

/** 数据库文件名，与服务端 storage/database.ts 保持一致。 */
const DATABASE_FILENAME = 'devtask.db'
/** 需要清除的配置键：密码与初始化标记。 */
const RESET_KEYS = ['password', 'initialized']

/**
 * 解析控制台数据目录，规则与服务端 `getDataDirectory()` 一致。
 * @returns {string} 数据目录绝对路径
 */
function resolveDataDirectory() {
  const baseDirectory = process.env.LOCALAPPDATA || homedir()
  return process.env.DEVTASK_DATA_DIR || join(baseDirectory, 'DevTaskConsole')
}

/**
 * 重置密码：删除 app_settings 中的 password 与 initialized 行，保留其余配置及全部业务表。
 *
 * 这是同步操作（node:sqlite 为同步 API）；数据库文件不存在时按幂等空操作返回，
 * 不会创建文件，也不会创建任何表。
 * @param {string} [dataDirectory] 数据目录，缺省时按 DEVTASK_DATA_DIR/系统默认解析
 * @returns {{ found: boolean, removed: string[], databasePath: string }} 实际删除的键列表与数据库路径
 * @throws {Error} 打开数据库或执行删除失败时抛出，附带原始错误
 */
export function resetPassword(dataDirectory = resolveDataDirectory()) {
  const databasePath = join(dataDirectory, DATABASE_FILENAME)
  if (!existsSync(databasePath)) {
    return { found: false, removed: [], databasePath }
  }

  const database = new DatabaseSync(databasePath)
  try {
    // app_settings 表可能尚不存在（极老的库），此时 nothing to reset，按幂等处理。
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")
      .get()
    if (!table) return { found: true, removed: [], databasePath }

    const removed = []
    for (const key of RESET_KEYS) {
      const result = database.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
      if (result.changes > 0) removed.push(key)
    }
    return { found: true, removed, databasePath }
  } catch (error) {
    throw new Error(`重置密码失败：${databasePath}`, { cause: error })
  } finally {
    database.close()
  }
}

/**
 * 命令行入口：解析数据目录、执行重置并打印结果。
 * @returns {Promise<void>}
 */
async function main() {
  try {
    const dataDirectory = resolveDataDirectory()
    const result = resetPassword(dataDirectory)
    if (!result.found) {
      console.log(`未找到数据库：${result.databasePath}`)
      console.log('无需重置：控制台尚未初始化，下次启动会直接进入初始化页。')
      return
    }
    console.log(`已重置密码配置：${result.databasePath}`)
    console.log(
      result.removed.length > 0
        ? `已删除配置项：${result.removed.join('、')}`
        : 'password / initialized 本就不存在，无需删除。',
    )
    console.log(
      '业务数据（stories / workspaces 等）已保留；下次启动将进入初始化页，可重新设置密码。',
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

// 仅在直接执行脚本时运行 main，作为模块导入时不产生副作用。
const invokedPath = resolve(process.argv[1] ?? '')
const modulePath = resolve(fileURLToPath(import.meta.url))
if (invokedPath === modulePath) {
  await main()
}
