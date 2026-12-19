import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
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
 * 旧库已备份标记：一旦写入，后续启动不再备份数据库。
 *
 * 仅靠"devtask.db 是否存在"无法区分旧库与新库（initializeStorage 每次都会打开新库），
 * 因此用这个标记保证备份严格只发生一次。
 */
const DATABASE_BACKUP_MARKER = '.devtask-db-backed-up'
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
 * 建表语句全集：按数据源各一张表的 10 表结构（含全局配置表 app_settings 与小熊 Agent 会话/消息表）。
 *
 * 所有表幂等创建；跨业务表只用逻辑关联（ADR-0004），
 * 仅保留同域父子从属声明（`tapd_source.parent_tapd_story_id`、`agent_messages.session_id`）。
 * 常量在模块加载时构造，不接触数据库。
 */
const SCHEMA_STATEMENTS = [
  // 本地 Story 索引：身份来自 story-info.json，tapd_story_id 为逻辑关联
  `CREATE TABLE IF NOT EXISTS stories (
    story_id TEXT PRIMARY KEY,
    tapd_story_id TEXT,
    title TEXT NOT NULL,
    mode TEXT CHECK (mode IN ('run','fixbugs')),
    phase INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // TAPD 需求源数据：父子关系同表自关联，唯一物理外键；父行存 bug 计数
  `CREATE TABLE IF NOT EXISTS tapd_source (
    tapd_story_id TEXT PRIMARY KEY,
    parent_tapd_story_id TEXT REFERENCES tapd_source(tapd_story_id),
    title TEXT,
    status TEXT,
    priority TEXT,
    owner TEXT,
    iteration_name TEXT,
    bug_new INTEGER NOT NULL DEFAULT 0,
    bug_reopened INTEGER NOT NULL DEFAULT 0,
    bugs_json TEXT NOT NULL DEFAULT '[]',
    fetched_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_tapd_parent ON tapd_source(parent_tapd_story_id)',

  // 工作区元信息与一对一绑定：tapd_story_id UNIQUE 保证一个 Story 最多一个工作区
  `CREATE TABLE IF NOT EXISTS workspaces (
    name TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    workspace_file TEXT,
    tapd_story_id TEXT UNIQUE,
    projects_json TEXT,
    missing_projects_json TEXT,
    updated_at TEXT NOT NULL
  )`,

  // 定时巡检归属：mode 枚举约束，story_id 为逻辑外键，paused_by_service_stop 非空；
  // owner_origin 标识专属会话来源（console=控制台创建，legacy=存量映射），owner_session_name 缓存展示名
  `CREATE TABLE IF NOT EXISTS cron_mappings (
    task_id TEXT PRIMARY KEY,
    story_id TEXT NOT NULL,
    owner_session_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('query_only','query_fix')),
    paused_by_service_stop INTEGER NOT NULL DEFAULT 0 CHECK (paused_by_service_stop IN (0,1)),
    owner_origin TEXT NOT NULL DEFAULT 'legacy' CHECK (owner_origin IN ('console','legacy')),
    owner_session_name TEXT
  )`,

  // 服务实例端口登记：pid 是 number | string，用 kind + 两列保存并在读出时还原
  `CREATE TABLE IF NOT EXISTS story_services (
    story_id TEXT PRIMARY KEY,
    port INTEGER NOT NULL UNIQUE,
    cwd TEXT NOT NULL,
    pid_kind TEXT CHECK (pid_kind IN ('number','string')),
    pid_number INTEGER,
    pid_string TEXT,
    status TEXT NOT NULL CHECK (status IN ('starting','running','failed','stopped')),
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

  // 通用元信息表：记录 schema 版本等，测试也用它验证持久化与隔离
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // 全局配置表：初始化配置（密码/路径/处理人等）的唯一真源，key 主键、value 非空
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // 小熊 Agent 会话：保存多会话元信息、SDK 续聊 ID、钉住的卡片逻辑 ID、运行态与上下文/积分用量快照
  `CREATE TABLE IF NOT EXISTS agent_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    sdk_session_id TEXT,
    pinned_card_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','streaming','awaiting_approval','aborted')),
    usage_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated_at ON agent_sessions(updated_at DESC)',

  // 小熊 Agent 消息：强从属 agent_sessions（删除会话时事务内显式级联清理）；
  // 内容唯一有序载体为 parts_json（片段联合：reasoning/text/tool/openui/image/task/notice）；
  // cited_cards_json 中仅存 tapdStoryId / storyId / workspaceName 逻辑关联，不建跨业务表物理外键（ADR-0004）
  `CREATE TABLE IF NOT EXISTS agent_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user','assistant')),
    parts_json TEXT NOT NULL DEFAULT '[]',
    cited_cards_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming','awaiting_approval','aborted','done')),
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_agent_messages_session_created ON agent_messages(session_id, created_at)',
] as const

/**
 * 为旧库补加 `tapd_source.bugs_json` 列（幂等）。
 *
 * `CREATE TABLE IF NOT EXISTS` 不会给已存在的表补列，因此升级时需单独迁移。
 * 列已存在时 SQLite 报 "duplicate column name"，视为迁移已完成并忽略。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureTapdSourceBugsColumn(database: DatabaseSync): void {
  try {
    database.exec("ALTER TABLE tapd_source ADD COLUMN bugs_json TEXT NOT NULL DEFAULT '[]'")
  } catch (error) {
    if (error instanceof Error && error.message.includes('duplicate column name')) return
    throw error
  }
}

/**
 * 为旧库补加 `workspaces.missing_projects_json` 列（幂等）。
 *
 * 该列承载扫描时发现的「声明但目录缺失的项目名」，是工作区列表从磁盘改走 DB 读所必需。
 * 列已存在时 SQLite 报 "duplicate column name"，视为迁移已完成并忽略。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureWorkspacesMissingProjectsColumn(database: DatabaseSync): void {
  try {
    database.exec('ALTER TABLE workspaces ADD COLUMN missing_projects_json TEXT')
  } catch (error) {
    if (error instanceof Error && error.message.includes('duplicate column name')) return
    throw error
  }
}

/**
 * 为旧库补加 `agent_sessions.usage_json` 列（幂等）。
 *
 * 用于持久化小熊 Agent 会话的上下文占用与积分/计费 token 统计。
 * 列已存在时 SQLite 报 "duplicate column name"，视为迁移已完成并忽略。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureAgentSessionsUsageColumn(database: DatabaseSync): void {
  try {
    database.exec('ALTER TABLE agent_sessions ADD COLUMN usage_json TEXT')
  } catch (error) {
    if (error instanceof Error && error.message.includes('duplicate column name')) return
    throw error
  }
}

/**
 * 为旧库补加 cron_mappings.owner_origin 列（幂等）。
 *
 * 存量行在补列时由列默认值统一落为 'legacy'，不比对活跃会话、不做迁移；
 * 控制台新建/重建专属会话时显式写 'console'。
 * 列已存在时 SQLite 报 "duplicate column name"，视为迁移已完成并忽略。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureCronMappingsOwnerOriginColumn(database: DatabaseSync): void {
  try {
    database.exec(
      "ALTER TABLE cron_mappings ADD COLUMN owner_origin TEXT NOT NULL DEFAULT 'legacy' CHECK (owner_origin IN ('console','legacy'))",
    )
  } catch (error) {
    if (error instanceof Error && error.message.includes('duplicate column name')) return
    throw error
  }
}

/**
 * 为旧库补加 cron_mappings.owner_session_name 列（幂等）。
 *
 * 该列缓存控制台创建的专属会话展示名，允许为空。
 * 列已存在时 SQLite 报 "duplicate column name"，视为迁移已完成并忽略。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureCronMappingsOwnerSessionNameColumn(database: DatabaseSync): void {
  try {
    database.exec('ALTER TABLE cron_mappings ADD COLUMN owner_session_name TEXT')
  } catch (error) {
    if (error instanceof Error && error.message.includes('duplicate column name')) return
    throw error
  }
}

/**
 * 检测 `agent_messages` 表是否仍为旧结构（含 `content` / `tool_calls_json` 或缺少 `parts_json`）。
 * @param database 已打开的数据库实例
 * @returns 是否为需要重建的旧表结构；表不存在时返回 false
 */
function isLegacyAgentMessagesTable(database: DatabaseSync): boolean {
  const columns = database
    .prepare("SELECT name FROM pragma_table_info('agent_messages')")
    .all() as Array<{
    name: string
  }>
  if (columns.length === 0) return false
  const names = new Set(columns.map((column) => column.name))
  return names.has('content') || names.has('tool_calls_json') || !names.has('parts_json')
}

/**
 * 迁移 `agent_messages` 到 `parts_json` 单一内容模型（幂等）。
 *
 * 按需求不兼容历史消息数据：检测到旧列（`content` / `tool_calls_json`）或缺 `parts_json` 时，
 * 直接 DROP 旧表并按新 DDL 重建，旧会话的消息历史将不可回放（`agent_sessions` 表不受影响）。
 * 重复执行安全：新表结构下不触发重建。
 * @param database 已打开、已建表的数据库实例
 */
export function ensureAgentMessagesPartsSchema(database: DatabaseSync): void {
  if (!isLegacyAgentMessagesTable(database)) return
  database.exec('DROP TABLE IF EXISTS agent_messages')
  database.exec(`CREATE TABLE agent_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user','assistant')),
    parts_json TEXT NOT NULL DEFAULT '[]',
    cited_cards_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming','awaiting_approval','aborted','done')),
    created_at TEXT NOT NULL
  )`)
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_agent_messages_session_created ON agent_messages(session_id, created_at)',
  )
}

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
    // 跨表关系均为逻辑关联（ADR-0004）：TAPD 父需求可能不属于当前处理人、不在本地库里，
    // 强制外键会让子需求整批写入失败。关闭外键，由聚合层用父 ID 兜底造父行。
    database.exec('PRAGMA foreign_keys = OFF')
    database.exec('PRAGMA journal_mode = WAL')
    for (const statement of SCHEMA_STATEMENTS) database.exec(statement)
    // 旧库已存在 tapd_source 表但缺列时补列；空库此时列已在 CREATE TABLE 中，调用会命中 duplicate 并忽略
    ensureTapdSourceBugsColumn(database)
    // 旧库 workspaces 表缺 missing_projects_json 时补列，兼容工作区列表改走 DB 读之前创建的库
    ensureWorkspacesMissingProjectsColumn(database)
    // 旧库 agent_sessions 表缺 usage_json 时补列，兼容上下文/积分统计上线前创建的库
    ensureAgentSessionsUsageColumn(database)
    // 旧库 cron_mappings 表缺 owner_origin/owner_session_name 时补列，存量行默认 legacy
    ensureCronMappingsOwnerOriginColumn(database)
    ensureCronMappingsOwnerSessionNameColumn(database)
    // 旧库 agent_messages 表为 content/tool_calls_json 结构时重建为 parts_json（不兼容历史数据，丢弃旧消息）
    ensureAgentMessagesPartsSchema(database)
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
  // 必须在 getDatabase 之前备份：一旦库文件生成，旧 JSON 与旧库就不再是运行时的数据来源
  const backup = backupLegacyJsonFiles(dataDirectory)
  if (backupLegacyDatabase(dataDirectory, backup.backupDirectory)) {
    backup.files.push(DATABASE_FILENAME)
  }
  const database = getDatabase(dataDirectory)
  return { backup, database }
}

/**
 * 把旧 `devtask.db` 复制到本次启动的备份目录并移除原文件，使新库从空开始。
 *
 * 幂等：写入标记后不再重复备份；标记不存在但库文件也不存在时为空操作。
 * 标记与备份目录共用同一时间戳目录，便于把旧 JSON 与旧库一起留档。
 * @param dataDirectory 数据目录；缺省使用 `getDataDirectory()`
 * @param backupDirectory 本次启动的备份目录；缺省时按当前时间戳新建
 * @returns 是否实际备份了旧库（供调用方观察）
 */
export function backupLegacyDatabase(
  dataDirectory = getDataDirectory(),
  backupDirectory?: string,
): boolean {
  const marker = join(dataDirectory, DATABASE_BACKUP_MARKER)
  if (existsSync(marker)) return false

  const databasePath = join(dataDirectory, DATABASE_FILENAME)
  if (!existsSync(databasePath)) {
    // 没有旧库也要写标记，避免下次启动时把新建的空库当成旧库备份
    writeFileSync(marker, new Date().toISOString(), 'utf8')
    return false
  }

  const targetDirectory =
    backupDirectory ??
    join(
      dataDirectory,
      BACKUP_DIRECTORY,
      new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19),
    )
  mkdirSync(targetDirectory, { recursive: true })
  copyFileSync(databasePath, join(targetDirectory, DATABASE_FILENAME))
  // 新库从空开始：删除旧库，让 getDatabase 重新建表
  unlinkSync(databasePath)
  writeFileSync(marker, new Date().toISOString(), 'utf8')
  return true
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

  // 没有文件时不要留下空目录，保持"无副作用"的可观察行为。
  // 同一秒并发启动（tsx watch 重启或两个 worktree）时，另一个进程可能已清理同名目录，
  // 因此这里只做尽力清理：目录消失属于正常竞态，不能让备份逻辑阻塞服务启动。
  if (files.length === 0) {
    try {
      if (readdirSync(backupDirectory).length === 0) {
        rmdirSync(backupDirectory)
        const backupRoot = join(dataDirectory, BACKUP_DIRECTORY)
        if (readdirSync(backupRoot).length === 0) rmdirSync(backupRoot)
      }
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    }
  }

  return { backupDirectory, files }
}

/**
 * 判断错误是否为 SQLite UNIQUE 约束冲突。
 *
 * 各 store 的冲突映射都以此为准：优先看驱动统一错误码 2067，
 * 再兼容不同 node 版本下形如 `UNIQUE constraint failed: <table>.<column>` 的消息。
 * @param error 捕获到的未知错误
 * @returns 是否为唯一约束冲突
 */
export function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('errcode' in error && error.errcode === 2067) ||
    error.message.includes('UNIQUE constraint failed:')
  )
}
