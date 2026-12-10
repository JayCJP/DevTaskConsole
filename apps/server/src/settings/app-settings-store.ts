import { getDataDirectory } from '../security/token-store.js'
import { getDatabase } from '../storage/database.js'

/** `app_settings` 表的数据库行形状 */
interface AppSettingDbRow {
  key: string
  value: string
}

/**
 * 全局配置表（app_settings）的读写封装。
 *
 * 配置集中存于 SQLite 的 key/value 表，进程内通过 getDatabase 的目录单例共享连接；
 * 测试可注入临时数据目录实现隔离。空字符串是合法存储值，但读取端按“未设置”回退。
 */
export class AppSettingsStore {
  private readonly dataDirectory: string

  /**
   * @param dataDirectory 数据目录，默认使用控制台私有目录；测试可注入临时目录
   */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 读取指定配置项。
   * @param key 配置键
   * @returns 配置值；键不存在时返回 undefined
   */
  async get(key: string): Promise<string | undefined> {
    try {
      const row = getDatabase(this.dataDirectory)
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(key) as AppSettingDbRow | undefined
      return row?.value
    } catch (error) {
      throw new Error(`读取配置项 ${key} 失败。`, { cause: error })
    }
  }

  /**
   * 同步读取指定配置项，供服务启动阶段等同步路径使用。
   *
   * 底层 `node:sqlite` 的 DatabaseSync.prepare().get() 本身是同步调用，
   * 因此这里直接查库，无需读取 JSON 文件；配置表不可读时按“未配置”返回 undefined，
   * 绝不阻断启动。
   * @param key 配置键
   * @returns 配置值；键不存在或读取失败时返回 undefined
   */
  getSync(key: string): string | undefined {
    try {
      const row = getDatabase(this.dataDirectory)
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(key) as AppSettingDbRow | undefined
      return row?.value
    } catch {
      // 同步启动路径不能因为单个坏键失败，按“未配置”处理并由调用方回退默认值
      return undefined
    }
  }

  /**
   * 写入（覆盖）指定配置项；键不存在时插入，存在时更新。
   * @param key 配置键
   * @param value 配置值，允许空字符串（读取端按未设置回退）
   * @returns Promise<void>
   */
  async set(key: string, value: string): Promise<void> {
    try {
      getDatabase(this.dataDirectory)
        .prepare(
          'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(key, value)
    } catch (error) {
      throw new Error(`写入配置项 ${key} 失败。`, { cause: error })
    }
  }

  /**
   * 读取全部配置项。
   * @returns 以配置键为属性、配置值为值的对象；表为空时返回空对象
   */
  async getAll(): Promise<Record<string, string>> {
    try {
      const rows = getDatabase(this.dataDirectory)
        .prepare('SELECT key, value FROM app_settings')
        .all() as unknown as AppSettingDbRow[]
      const result: Record<string, string> = {}
      for (const row of rows) result[row.key] = row.value
      return result
    } catch (error) {
      throw new Error('读取全部配置项失败。', { cause: error })
    }
  }
}

/**
 * 统一配置读取：优先取配置表的值，缺失或为空时回退环境变量/默认值。
 *
 * 环境变量由此退化为“首次预填默认值”，运行时修改配置表即可覆盖。
 * @param key 配置键
 * @param envFallback 环境变量或默认值；配置表无有效值时使用
 * @param store 配置存储实例；缺省时按默认数据目录构造，测试可注入隔离实例
 * @returns 最终生效的配置值；两者都无有效值时返回 undefined
 */
export async function resolveConfig(
  key: string,
  envFallback?: string,
  store: AppSettingsStore = new AppSettingsStore(),
): Promise<string | undefined> {
  try {
    const stored = await store.get(key)
    return stored !== undefined && stored !== '' ? stored : envFallback
  } catch {
    // 配置表读取失败时按“未配置”回退，避免单个坏键拖垮整个读取链
    return envFallback
  }
}

/**
 * `resolveConfig` 的同步版本，供启动期字段（工作区根目录、MCP 路径、Story 托管方式等）
 * 在服务初始化阶段读取；配置表有非空值时优先生效，否则回退环境变量/默认值。
 * @param key 配置键
 * @param envFallback 环境变量或默认值；配置表无有效值时使用
 * @param store 配置存储实例；缺省时按默认数据目录构造，测试可注入隔离实例
 * @returns 最终生效的配置值；两者都无有效值时返回 undefined
 */
export function resolveConfigSync(
  key: string,
  envFallback?: string,
  store: AppSettingsStore = new AppSettingsStore(),
): string | undefined {
  const stored = store.getSync(key)
  return stored !== undefined && stored !== '' ? stored : envFallback
}
