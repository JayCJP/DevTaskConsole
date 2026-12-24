/**
 * ACP 会话配置项（`configOptions`）的归一化与解析。
 * 浏览器与 Node 共用同一规则：顶层值保留字符串 / 布尔值 / 数值，布尔项不依赖子选项；
 * 子选项只接受字符串 value，非法子项单独跳过并记录配置标识，不丢弃整个配置。
 */

/** 配置项顶层值允许的类型：字符串（下拉）、布尔值（开关）、数值（原样保留，不新增编辑器） */
export type AcpConfigValue = string | boolean | number

/** 单个配置项的合法下拉子选项 */
export interface AcpConfigOptionValue {
  value: string
  name: string
  description?: string | null
}

/** 归一化后的会话配置项 */
export interface AcpConfigOption {
  /** 原始 type（条目自带 type 时保留，缺省为 `select`） */
  type: string
  id: string
  name: string
  description?: string | null
  category?: string | null
  currentValue: AcpConfigValue
  options: AcpConfigOptionValue[]
}

/** 归一化结果：合法配置项、被单独跳过的非法子项（含所属配置标识）与类型不合法的整项标识 */
export interface AcpConfigOptionsParseResult {
  options: AcpConfigOption[]
  skippedSubOptions: Array<{ configId: string; reason: string }>
  skippedConfigs: Array<{ configId: string; reason: string }>
}

/** 子选项 value 必须是非空字符串 */
function isStringValue(value: unknown): value is string {
  return typeof value === 'string'
}

/**
 * 顶层配置值判定：字符串 / 有限数值 / 布尔值；其它类型（null、对象、数组、NaN）不保留。
 * Node 设置提交校验、配置项归一化与浏览器提交校验共用此唯一实现。
 * @param value 待判定值
 * @returns 可作为配置项顶层值时返回 true
 */
export function isConfigValue(value: unknown): value is AcpConfigValue {
  if (typeof value === 'string' || typeof value === 'boolean') return true
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 判断任意值是否为普通对象（键值映射，排除 null 与数组）。
 * 路由层、连接所有者、轮次管理器与浏览器事件解析共用此唯一实现。
 * @param value 待判定值
 * @returns 是对象记录返回 true
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 归一化单个配置项：
 * - 顶层 `id` 非空字符串且 `currentValue` 为字符串 / 布尔值 / 数值才保留；
 * - `options` 中每项单独校验，非对象或 value 非字符串的子项跳过并记录配置标识，其余保留；
 * - 布尔项不依赖子选项（缺省为空数组）。
 * @param raw 原始配置项
 * @param configId 用于日志的配置标识（顶层 id 非法时为空串）
 * @returns 归一化后的配置项与被跳过的子项记录；整项非法时 option 为 undefined
 */
export function normalizeConfigOption(
  raw: unknown,
  configId = '',
): {
  option?: AcpConfigOption
  skippedSubOptions: Array<{ configId: string; reason: string }>
  skipped?: { configId: string; reason: string }
} {
  const skippedSubOptions: Array<{ configId: string; reason: string }> = []
  if (!isRecord(raw)) {
    return { skippedSubOptions, skipped: { configId, reason: 'not_object' } }
  }
  const item = raw
  const id = isStringValue(item.id) && item.id ? item.id : ''
  const recordId = id || configId
  if (!recordId) {
    return { skippedSubOptions, skipped: { configId: '', reason: 'missing_id' } }
  }
  if (!isConfigValue(item.currentValue)) {
    return { skippedSubOptions, skipped: { configId: recordId, reason: 'invalid_current_value' } }
  }
  const next: AcpConfigOption = {
    type: isStringValue(item.type) && item.type ? item.type : 'select',
    id: recordId,
    name: isStringValue(item.name) && item.name ? item.name : recordId,
    currentValue: item.currentValue,
    options: [],
  }
  if (isStringValue(item.description)) next.description = item.description
  if (isStringValue(item.category)) next.category = item.category

  if (item.options !== undefined && !Array.isArray(item.options)) {
    skippedSubOptions.push({ configId: recordId, reason: 'options_not_array' })
  } else if (Array.isArray(item.options)) {
    for (const rawOption of item.options) {
      if (!isRecord(rawOption)) {
        skippedSubOptions.push({ configId: recordId, reason: 'sub_option_not_object' })
        continue
      }
      const opt = rawOption
      if (!isStringValue(opt.value)) {
        skippedSubOptions.push({ configId: recordId, reason: 'sub_option_non_string_value' })
        continue
      }
      next.options.push({
        value: opt.value,
        name: isStringValue(opt.name) && opt.name ? opt.name : opt.value,
        ...(isStringValue(opt.description) ? { description: opt.description } : {}),
      })
    }
  }
  return { option: next, skippedSubOptions }
}

/**
 * 解析配置项列表：合法项保留，非法项整项跳过并记录；非法子项单独跳过，不丢弃整个配置。
 * @param rawList 原始 `configOptions` 数组
 * @returns 归一化结果与跳过记录
 */
export function parseConfigOptions(rawList: unknown[]): AcpConfigOptionsParseResult {
  const options: AcpConfigOption[] = []
  const skippedSubOptions: Array<{ configId: string; reason: string }> = []
  const skippedConfigs: Array<{ configId: string; reason: string }> = []
  for (const raw of rawList) {
    const parsed = normalizeConfigOption(raw)
    skippedSubOptions.push(...parsed.skippedSubOptions)
    if (parsed.skipped) skippedConfigs.push(parsed.skipped)
    if (parsed.option) options.push(parsed.option)
  }
  return { options, skippedSubOptions, skippedConfigs }
}

/**
 * 配置值类型判定：布尔项用开关渲染，不依赖子选项；字符串/数值沿用原有展示。
 * @param value 配置值
 * @returns 是否为布尔项
 */
export function isBooleanConfigValue(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

/** ACP 模型候选项 */
export interface AcpModelOption {
  modelId: string
  name: string
}

/** ACP 权限模式候选项 */
export interface AcpModeOption {
  id: string
  name: string
}

/** ACP 下发的可用斜杠命令（含 Skill），来自 `available_commands_update` */
export interface AcpAvailableCommand {
  /** 命令名，不含前导 `/`（可含连字符、冒号、中文） */
  name: string
  /** 命令说明，缺失时为空串 */
  description: string
  /** 参数输入提示（如 `[prompt]`） */
  inputHint?: string
}

/** 服务端缓存并暴露给只读预览的实例/会话能力元数据快照 */
export interface AcpSessionMetadataSnapshot {
  availableModels: AcpModelOption[]
  availableModes: AcpModeOption[]
  configOptions: AcpConfigOption[]
  availableCommands: AcpAvailableCommand[]
  currentModelId?: string
  currentModeId?: string
  source: 'session' | 'instance'
  updatedAt: number
}

/**
 * 解析 `available_commands_update` 中的 availableCommands 列表（容错丢弃非法条目）。
 * @param rawList 原始 availableCommands 数组（未知类型时视为空）
 * @returns 归一化后的命令清单，保持服务端顺序
 */
export function parseAvailableCommands(rawList: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(rawList)) return []
  const result: AcpAvailableCommand[] = []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    const name = isStringValue(item.name) ? item.name.trim() : ''
    if (!name) continue
    const input = isRecord(item.input) ? item.input : undefined
    const inputHint = input && isStringValue(input.hint) ? input.hint.trim() : ''
    result.push({
      name,
      description: typeof item.description === 'string' ? item.description : '',
      ...(inputHint ? { inputHint } : {}),
    })
  }
  return result
}

/**
 * 从 `models` 对象提取可用模型列表与当前模型 ID。
 * @param rawModels 上游 `models` 字段
 * @returns 解析出的模型列表与当前模型 ID
 */
export function parseAcpModels(rawModels: unknown): {
  availableModels?: AcpModelOption[]
  currentModelId?: string
} {
  if (!isRecord(rawModels)) return {}
  const availableModels = Array.isArray(rawModels.availableModels)
    ? rawModels.availableModels.flatMap((m) =>
        isRecord(m) && isStringValue(m.modelId) && m.modelId
          ? [{ modelId: m.modelId, name: isStringValue(m.name) && m.name ? m.name : m.modelId }]
          : [],
      )
    : undefined
  const currentModelId =
    isStringValue(rawModels.currentModelId) && rawModels.currentModelId
      ? rawModels.currentModelId
      : undefined
  return {
    ...(availableModels ? { availableModels } : {}),
    ...(currentModelId ? { currentModelId } : {}),
  }
}

/**
 * 从 `modes` 对象提取可用权限模式列表与当前模式 ID。
 * @param rawModes 上游 `modes` 字段
 * @returns 解析出的模式列表与当前模式 ID
 */
export function parseAcpModes(rawModes: unknown): {
  availableModes?: AcpModeOption[]
  currentModeId?: string
} {
  if (!isRecord(rawModes)) return {}
  const availableModes = Array.isArray(rawModes.availableModes)
    ? rawModes.availableModes.flatMap((m) =>
        isRecord(m) && isStringValue(m.id) && m.id
          ? [{ id: m.id, name: isStringValue(m.name) && m.name ? m.name : m.id }]
          : [],
      )
    : undefined
  const currentModeId =
    isStringValue(rawModes.currentModeId) && rawModes.currentModeId
      ? rawModes.currentModeId
      : undefined
  return {
    ...(availableModes ? { availableModes } : {}),
    ...(currentModeId ? { currentModeId } : {}),
  }
}
