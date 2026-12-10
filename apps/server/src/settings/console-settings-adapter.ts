import type { ConsoleSettings, ConsoleSettingsFile } from '@devtask/shared'
import type { AppSettingsStore } from './app-settings-store.js'

/**
 * 业务读取端使用的控制台配置视图。
 *
 * 只暴露 get/getSync/update 三个方法，形状与旧 SettingsStore 一致，
 * 便于看板、工作区候选、旧 /api/v1/settings 路由共用同一份配置来源。
 */
export interface ConsoleSettingsView {
  /** 异步读取合并后的配置 */
  get(): Promise<ConsoleSettingsFile>
  /** 同步读取合并后的配置（启动期使用） */
  getSync(): ConsoleSettingsFile
  /** 合并更新配置（写入 app_settings 表） */
  update(patch: ConsoleSettings): Promise<ConsoleSettingsFile>
}

/** app_settings 中的可编辑配置键，与旧 console-settings.json 字段同名 */
const SETTING_KEYS = ['devtaskSourceRoot', 'tapdOwner', 'cacheDirectory'] as const

/**
 * 创建以 app_settings 为唯一来源的配置视图。
 *
 * Q17=B：忽略旧 console-settings.json、不迁移、全部重填。配置表无值（键不存在或空串）
 * 即视为未配置，返回对象不含该键；绝不回退到旧 JSON 值。
 * 注入 AppSettingsStore 仅用于测试隔离数据目录。
 *
 * @param appSettings 全局配置表 store
 * @returns 配置视图
 */
export function createConsoleSettingsView(appSettings: AppSettingsStore): ConsoleSettingsView {
  /** 组装读取结果：只取 app_settings 中的非空值 */
  const read = async (): Promise<ConsoleSettingsFile> => {
    const result: ConsoleSettingsFile = {}
    for (const key of SETTING_KEYS) {
      const value = await appSettings.get(key)
      if (value !== undefined && value !== '') result[key] = value
    }
    return result
  }

  /** 同步读取：只取 app_settings 中的非空值 */
  const readSync = (): ConsoleSettingsFile => {
    const result: ConsoleSettingsFile = {}
    for (const key of SETTING_KEYS) {
      const value = appSettings.getSync(key)
      if (value !== undefined && value !== '') result[key] = value
    }
    return result
  }

  return {
    get: read,
    getSync: readSync,
    async update(patch: ConsoleSettings): Promise<ConsoleSettingsFile> {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue
        await appSettings.set(key, value)
      }
      return read()
    },
  }
}
