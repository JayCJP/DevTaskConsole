import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getDataDirectory } from '../security/token-store.js'

/**
 * 底层数据库驱动类型，供适配层之外的模块引用。
 * 这样 `node:sqlite` 的 import 只保留在本适配层，替换驱动时调用方无需改动。
 */
export type { DatabaseSync }

/** 数据库文件名，固定位于数据目录（与 settings/token 同一自举目录） */
const DATABASE_FILENAME = 'devtask.db'
/** 备份根目录名（位于数据目录下） */
const BACKUP_DIRECTORY = 'backup'
/** 旧文件改名留档的后缀 */
const SWITCHED_SUFFIX = '.switched'
/**
 * 需要备份留档的旧 JSON 状态文件。
 *
 * `console-settings.json` 与 `control-panel-token` 是数据库自举前就要读取的文件，
 * 按 spec 保持文件形式、不参与备份与改名；工作区内其它工具的文件也不属于本控制台状态。
 */
const LEGACY_JSON_FILES = [
  'audit-log.json',
  'story-services.json',
  'cron-mappings.json',
  'cron-dispatches.json',
  'workspace-bindings.json',
  'application-mappings.json',
  'workspace-initialization-jobs.json',
  'board-cache.json',
  'snapshot-cache.json',
  'repository-candidates-cache.json',
] as const

/** 每个数据目录对应一个数据库单例，避免测试之间串库 */
const databaseByDirectory = new Map<string, DatabaseSync>()

/** 备份结果：备份目录绝对路径与实际备份的文件名列表 */
export interface LegacyBackupResult {
  /** 备份目录绝对路径（`<数据目录>/backup/<时间戳>`） */
  backupDirectory: string
  /** 实际备份的旧文件名列表 */
  files: string[]
}

/**
 * 建表语句全集。所有表幂等创建；跨实体只用逻辑外键，只有 job_logs → jobs 使用物理外键。
 * 常量在模块加载时构造，不接触数据库。
 */
const SCHEMA_STATEMENTS = [
  // 通用元信息表：记录 schema 版本等，测试也用它验证持久化与隔离
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // 审计流水：500 条上限按 rowid 裁剪（由应用层保证），撤销标志为 0/1
  `CREATE TABLE IF NOT EXISTS audit_entries (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    story_id TEXT,
    before_json TEXT,
    after_json TEXT,
    reversible INTEGER NOT NULL CHECK (reversible IN (0,1)),
    undone INTEGER NOT NULL CHECK (undone IN (0,1)),
    undone_at TEXT,
    result TEXT NOT NULL CHECK (result IN ('succeeded','failed')),
    error TEXT,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_entries(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_audit_story ON audit_entries(story_id)',

  // 工作区初始化任务：同名工作区只允许一个 running（部分唯一索引）
  `CREATE TABLE IF NOT EXISTS workspace_jobs (
    id TEXT PRIMARY KEY,
    workspace_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','interrupted','orphaned')),
    stage TEXT NOT NULL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    exit_code INTEGER,
    pid INTEGER,
    resume_count INTEGER NOT NULL DEFAULT 0,
    request_json TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_ws_active ON workspace_jobs(workspace_name)
    WHERE status = 'running'`,

  // 任务日志：唯一的物理外键关系，级联删除；按 job_id + seq 查询
  `CREATE TABLE IF NOT EXISTS workspace_job_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES workspace_jobs(id) ON DELETE CASCADE,
    line TEXT NOT NULL,
    seq INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_job_logs ON workspace_job_logs(job_id, seq)',

  // 定时映射：mode 枚举约束，story_id 为逻辑外键
  `CREATE TABLE IF NOT EXISTS cron_mappings (
    task_id TEXT PRIMARY KEY,
    story_id TEXT NOT NULL,
    owner_session_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('query_only','query_fix')),
    owner_verified_at TEXT,
    -- NULL 表示该字段从未显式设置（读出时省略），0/1 表示显式 false/true，
    -- 用于保留「停服失败补偿后 pausedByServiceStop 为 false」的 public 返回形状
    paused_by_service_stop INTEGER CHECK (paused_by_service_stop IN (0,1))
  )`,

  // 派发轮次：同一任务只允许一个 open 轮次（部分唯一索引）
  `CREATE TABLE IF NOT EXISTS cron_dispatches (
    round_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    story_id TEXT NOT NULL,
    owner_session_id TEXT,
    job_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('open','archived')),
    outcome TEXT CHECK (outcome IN ('succeeded','failed','stopped')),
    label TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_open_dispatch ON cron_dispatches(task_id)
    WHERE state = 'open'`,

  // 工作区绑定：story 主键 + 工作区名唯一
  `CREATE TABLE IF NOT EXISTS workspace_bindings (
    tapd_story_id TEXT PRIMARY KEY,
    workspace_name TEXT NOT NULL UNIQUE,
    story_title TEXT,
    tapd_url TEXT,
    updated_at TEXT NOT NULL
  )`,

  // 应用映射：至少一个外部身份，devopsApp/Group 成对出现
  `CREATE TABLE IF NOT EXISTS application_mappings (
    repo_name TEXT PRIMARY KEY,
    gitlab_project_id INTEGER,
    devops_app TEXT,
    devops_group TEXT,
    CHECK (gitlab_project_id IS NOT NULL OR devops_app IS NOT NULL),
    CHECK ((devops_app IS NULL) = (devops_group IS NULL))
  )`,

  // 服务注册表：pid 是 number | string，用 kind + 两列保存并在读出时还原
  `CREATE TABLE IF NOT EXISTS story_services (
    story_id TEXT PRIMARY KEY,
    port INTEGER NOT NULL UNIQUE,
    cwd TEXT NOT NULL,
    pid_kind TEXT CHECK (pid_kind IN ('number','string')),
    pid_number INTEGER,
    pid_string TEXT,
    status TEXT NOT NULL CHECK (status IN ('starting','running','failed','stopped')),
    error TEXT,
    updated_at TEXT NOT NULL
  )`,

  // 三类缓存共用一个表，用 namespace 区分；保留版本、工作区根与看板 generation 上下文
  `CREATE TABLE IF NOT EXISTS cache_entries (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    version TEXT,
    workspace_root TEXT,
    generation TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (namespace, key)
  )`,
] as const

/**
 * 返回数据目录对应的数据库单例，首次调用时打开文件并幂等建表。
 *
 * 这是全工程唯一 import `node:sqlite` 的模块；替换驱动只需改这一个文件。
 * @param dataDirectory 数据目录；缺省使用 `getDataDirectory()`
 * @returns 已配置 WAL / busy_timeout 且建好全部表的 `DatabaseSync` 实例
 */
export function getDatabase(dataDirectory = getDataDirectory()): DatabaseSync {
  const existing = databaseByDirectory.get(dataDirectory)
  if (existing) return existing

  mkdirSync(dataDirectory, { recursive: true })
  const database = new DatabaseSync(join(dataDirectory, DATABASE_FILENAME))
  try {
    // busy_timeout 必须先于 WAL 切换设置：多个测试 worker 可能同时打开同一个
    // 默认数据目录的数据库，WAL 切换需独占锁；先设超时让并发打开方等待而非直接失败
    database.exec('PRAGMA busy_timeout = 5000')
    database.exec('PRAGMA journal_mode = WAL')
    for (const statement of SCHEMA_STATEMENTS) database.exec(statement)
  } catch (error) {
    database.close()
    throw error
  }

  databaseByDirectory.set(dataDirectory, database)
  return database
}

/**
 * 在一个 `BEGIN IMMEDIATE` 事务内执行同步操作；回调抛错时整体回滚。
 * @param fn 事务体，接收当前数据库实例，可返回结果供调用方使用
 * @param dataDirectory 数据目录；缺省使用 `getDataDirectory()`，测试可注入临时目录
 * @returns 回调的返回值
 * @throws 原样重抛回调错误，事务已回滚
 */
export function withTransaction<T>(fn: (database: DatabaseSync) => T, dataDirectory?: string): T {
  const database = dataDirectory ? getDatabase(dataDirectory) : getDatabase()
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = fn(database)
    database.exec('COMMIT')
    return result
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/**
 * 关闭并清空所有数据库连接，仅供测试在用例之间重置单例使用。
 * 生产路径不要调用：已打开的 store 仍持有旧连接引用。
 */
export function resetDatabaseForTests(): void {
  for (const database of databaseByDirectory.values()) {
    try {
      database.close()
    } catch {
      // 连接已关闭时忽略，保证清理不会因单个异常中断
    }
  }
  databaseByDirectory.clear()
}

/**
 * 存储层自举：先把旧 JSON 状态文件备份改名，再打开 SQLite 数据库并建表。
 *
 * 启动顺序固定为 settings 文件 → 数据目录 → 数据库文件；本函数负责最后两步中的
 * 备份与建库，必须在任何 store 实例化之前调用。重复调用是幂等的：旧 JSON 已被改名，
 * 后续启动不会再产生备份目录，数据库单例也会被复用。
 * @param dataDirectory 数据目录；缺省使用 `getDataDirectory()`
 * @returns 备份结果与已建表的数据库实例，供启动日志记录
 */
export function initializeStorage(dataDirectory = getDataDirectory()): {
  backup: LegacyBackupResult
  database: DatabaseSync
} {
  // 必须在 getDatabase 之前备份：一旦库文件生成，旧 JSON 就不再是运行时的数据来源
  const backup = backupLegacyJsonFiles(dataDirectory)
  const database = getDatabase(dataDirectory)
  return { backup, database }
}

/**
 * 把旧 JSON 状态文件复制到带时间戳的备份目录，并把原文件改名留档。
 *
 * 只复制、不导入任何数据；`console-settings.json` 与 `control-panel-token` 不参与。
 * 重复调用安全：已被改名的文件不会再被备份。
 * @param dataDirectory 数据目录；缺省使用 `getDataDirectory()`
 * @returns 备份目录与本次备份的文件名列表
 */
export function backupLegacyJsonFiles(dataDirectory = getDataDirectory()): LegacyBackupResult {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  const backupDirectory = join(dataDirectory, BACKUP_DIRECTORY, timestamp)
  mkdirSync(backupDirectory, { recursive: true })

  const files: string[] = []
  for (const filename of LEGACY_JSON_FILES) {
    const source = join(dataDirectory, filename)
    if (!existsSync(source)) continue
    copyFileSync(source, join(backupDirectory, filename))
    renameSync(source, `${source}${SWITCHED_SUFFIX}`)
    files.push(filename)
  }

  // 没有文件时不要留下空目录，保持"无副作用"的可观察行为
  if (files.length === 0 && readdirSync(backupDirectory).length === 0) {
    rmdirSync(backupDirectory)
    const backupRoot = join(dataDirectory, BACKUP_DIRECTORY)
    if (readdirSync(backupRoot).length === 0) rmdirSync(backupRoot)
  }

  return { backupDirectory, files }
}

/**
 * 判断错误是否为 SQLite UNIQUE 约束冲突。
 *
 * 各 store 的冲突映射都以此为准：优先看驱动统一错误码 2067，
 * 再兼容不同 node 版本下形如 `UNIQUE constraint failed: <table>.<column>` 的消息，
 * 以及部分唯一索引名（如 `uq_ws_active`）出现在消息里的情况。
 * @param error 捕获到的未知错误
 * @returns 是否为唯一约束冲突
 */
export function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.includes('UNIQUE constraint failed:') ||
    error.message.includes('uq_ws_active')
  )
}
