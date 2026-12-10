import { getDataDirectory } from '../security/token-store.js'
import { AppSettingsStore, resolveConfigSync } from './app-settings-store.js'

/**
 * 解析缓存数据目录（启动期读取，改动后需重启服务生效）。
 *
 * 优先级：显式传入的 settings.cacheDirectory → app_settings.cacheDirectory → 数据目录。
 * 配置文件固定留在数据目录（见 SettingsStore），因此自身不读 JSON 文件；
 * 缓存目录在本次进程内固定，修改后需重启服务生效。
 *
 * @param settings 已读取的配置（cacheDirectory 可缺省），显式传入时优先
 * @param store 全局配置表 store；未显式传 settings 时从其读取 cacheDirectory
 * @returns 生效的缓存目录绝对路径
 */
export function resolveCacheDirectory(
  settings?: { cacheDirectory?: string },
  store?: AppSettingsStore,
): string {
  const explicit = settings?.cacheDirectory?.trim()
  if (explicit) return explicit
  // 仅在显式传入 store 时查配置表：启动路径由 startServer 传入，
  // 通用 helper 不隐式依赖全局数据目录，避免测试/嵌入场景串用默认库。
  const configured = store ? resolveConfigSync('cacheDirectory', undefined, store) : undefined
  if (configured) return configured
  return getDataDirectory()
}
