import type { ConsoleSettings, ConsoleSettingsFile } from '@devtask/shared'
import type { AppSettingsStore } from './app-settings-store.js'
import type { SettingsStore } from './settings-store.js'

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

/** 旧 JSON 配置中的可编辑字段，与 app_settings 键同名 */
const SETTING_KEYS = ['devtaskSourceRoot', 'tapdOwner', 'cacheDirectory'] as const

/**
 * 创建以 app_settings 为唯一写入源的配置视图。
 *
 * 读取时优先取配置表的值；配置表没有该键时回退到传入的旧 JSON store（兼容尚未
 * 重新初始化的存量环境），从而保证“DB 有值就用 DB 值”，且不破坏依赖注入的测试。
 * 配置表空字符串视为“未设置”，仍回退旧配置。
 *
 * @param appSettings 全局配置表 store
 * @param legacy 可选的旧 JSON 配置 store，仅在配置表无对应键时作为回退
 * @returns 配置视图
 */
export function createConsoleSettingsView(
  appSettings: AppSettingsStore,
  legacy?: SettingsStore,
): ConsoleSettingsView {
  /** 组装读取结果：配置表优先，缺失键回退旧配置 */
  const read = async (): Promise<ConsoleSettingsFile> => {
    const legacyValues = legacy ? await legacy.get() : {}
    const result: ConsoleSettingsFile = {}
    for (const key of SETTING_KEYS) {
      const value = await appSettings.get(key)
      const effective = value !== undefined && value !== '' ? value : legacyValues[key]
      if (effective !== undefined && effective !== '') result[key] = effective
    }
    return result
  }

  /** 同步读取：配置表有值时使用，否则读旧配置的同步结果 */
  const readSync = (): ConsoleSettingsFile => {
    const fallback = legacy?.getSync() ?? {}
    const result: ConsoleSettingsFile = {}
    for (const key of SETTING_KEYS) {
      const value = appSettings.getSync(key)
      const effective = value !== undefined && value !== '' ? value : fallback[key]
      if (effective !== undefined && effective !== '') result[key] = effective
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
