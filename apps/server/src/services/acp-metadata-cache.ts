import {
  consoleSessionKey,
  isConfigValue,
  isRecord,
  parseAcpModes,
  parseAcpModels,
  parseAvailableCommands,
  parseConfigOptions,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpModeOption,
  type AcpModelOption,
  type AcpSessionMetadataSnapshot,
} from '@devtask/shared'

/** 按实例缓存的最近一次能力元数据（来自 session/new 或 session/resume） */
interface CachedInstanceMetadata {
  availableModels: AcpModelOption[]
  availableModes: AcpModeOption[]
  configOptions: AcpConfigOption[]
  availableCommands: AcpAvailableCommand[]
  defaultModelId?: string
  defaultModeId?: string
  updatedAt: number
}

/** 按需求 + 会话记忆的最近已知配置选型 */
interface CachedSessionSettings {
  currentModelId?: string
  currentModeId?: string
  configOptions?: AcpConfigOption[]
  updatedAt: number
}

/** 深拷贝配置项列表，避免调用方与缓存互相污染 */
function cloneConfigOptions(options: readonly AcpConfigOption[]): AcpConfigOption[] {
  return options.map((opt) => ({
    ...opt,
    options: opt.options.map((sub) => ({ ...sub })),
  }))
}

/**
 * 缓存 ACP 实例级能力元数据（模型/模式/配置项/斜杠命令）与每会话最近已知配置选型。
 * 用于只读预览切换其它主会话时不触发重型 `session/resume` 仍能展示设置栏与 `/` 菜单。
 */
export class AcpMetadataCache {
  private readonly instanceMetadata = new Map<string, CachedInstanceMetadata>()
  private readonly sessionSettings = new Map<string, CachedSessionSettings>()

  private ensureInstanceMetadata(storyId: string): CachedInstanceMetadata {
    let entry = this.instanceMetadata.get(storyId)
    if (!entry) {
      entry = {
        availableModels: [],
        availableModes: [],
        configOptions: [],
        availableCommands: [],
        updatedAt: Date.now(),
      }
      this.instanceMetadata.set(storyId, entry)
    }
    return entry
  }

  private ensureSessionSettings(storyId: string, sessionId: string): CachedSessionSettings {
    const key = consoleSessionKey(storyId, sessionId)
    let entry = this.sessionSettings.get(key)
    if (!entry) {
      entry = { updatedAt: Date.now() }
      this.sessionSettings.set(key, entry)
    }
    return entry
  }

  /**
   * 从 `session/new` / `session/resume` / `session/load` 的 JSON-RPC result 采集实例能力元数据与会话选型。
   */
  recordSessionInitResult(storyId: string, sessionId: string | undefined, result: unknown): void {
    if (!storyId || !isRecord(result)) return
    const now = Date.now()
    const inst = this.ensureInstanceMetadata(storyId)
    let instTouched = false

    const models = parseAcpModels(result.models)
    if (models.availableModels?.length) {
      inst.availableModels = models.availableModels.map((m) => ({ ...m }))
      instTouched = true
    }
    if (models.currentModelId) {
      inst.defaultModelId = models.currentModelId
      instTouched = true
    }

    const modes = parseAcpModes(result.modes)
    if (modes.availableModes?.length) {
      inst.availableModes = modes.availableModes.map((m) => ({ ...m }))
      instTouched = true
    }
    if (modes.currentModeId) {
      inst.defaultModeId = modes.currentModeId
      instTouched = true
    }

    const parsedConfigs = Array.isArray(result.configOptions)
      ? parseConfigOptions(result.configOptions).options
      : undefined
    if (parsedConfigs?.length) {
      inst.configOptions = cloneConfigOptions(parsedConfigs)
      instTouched = true
    }
    if (instTouched) inst.updatedAt = now

    if (sessionId) {
      const sess = this.ensureSessionSettings(storyId, sessionId)
      if (models.currentModelId) sess.currentModelId = models.currentModelId
      if (modes.currentModeId) sess.currentModeId = modes.currentModeId
      if (parsedConfigs?.length) sess.configOptions = cloneConfigOptions(parsedConfigs)
      sess.updatedAt = now
    }
  }

  /**
   * 从 `session/update` 通知采集能力元数据与会话选型（含 `available_commands_update` 等）。
   */
  recordSessionUpdateMetadata(
    storyId: string,
    sessionId: string | undefined,
    update: Record<string, unknown>,
  ): void {
    if (!storyId || !isRecord(update)) return
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (!kind) return
    const now = Date.now()

    if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      const inst = this.ensureInstanceMetadata(storyId)
      inst.availableCommands = parseAvailableCommands(update.availableCommands)
      inst.updatedAt = now
      return
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const options = parseConfigOptions(update.configOptions).options
      const inst = this.ensureInstanceMetadata(storyId)
      if (options.length > 0 || inst.configOptions.length === 0) {
        inst.configOptions = cloneConfigOptions(options)
        inst.updatedAt = now
      }
      if (sessionId) {
        const sess = this.ensureSessionSettings(storyId, sessionId)
        sess.configOptions = cloneConfigOptions(options)
        sess.updatedAt = now
      }
      return
    }

    if (kind === 'model_update') {
      const models = parseAcpModels(update)
      const directModelId =
        typeof update.modelId === 'string' && update.modelId ? update.modelId : undefined
      const currentModelId = models.currentModelId ?? directModelId
      const inst = this.ensureInstanceMetadata(storyId)
      if (models.availableModels?.length) {
        inst.availableModels = models.availableModels.map((m) => ({ ...m }))
        inst.updatedAt = now
      }
      if (currentModelId) {
        inst.defaultModelId = currentModelId
        inst.updatedAt = now
        if (sessionId) {
          const sess = this.ensureSessionSettings(storyId, sessionId)
          sess.currentModelId = currentModelId
          sess.updatedAt = now
        }
      }
      return
    }

    if (kind === 'mode_update' || kind === 'current_mode_update') {
      const modes = parseAcpModes(update)
      const directModeId =
        typeof update.modeId === 'string' && update.modeId ? update.modeId : undefined
      const currentModeId = modes.currentModeId ?? directModeId
      const inst = this.ensureInstanceMetadata(storyId)
      if (modes.availableModes?.length) {
        inst.availableModes = modes.availableModes.map((m) => ({ ...m }))
        inst.updatedAt = now
      }
      if (currentModeId) {
        inst.defaultModeId = currentModeId
        inst.updatedAt = now
        if (sessionId) {
          const sess = this.ensureSessionSettings(storyId, sessionId)
          sess.currentModeId = currentModeId
          sess.updatedAt = now
        }
      }
    }
  }

  /**
   * 在托管设置（`set_model` / `set_mode` / `set_config_option`）成功后更新某会话最近已知配置。
   */
  recordSessionSettingSelection(
    storyId: string,
    sessionId: string,
    selection: {
      modelId?: string
      modeId?: string
      configOptions?: AcpConfigOption[]
      configSelection?: { configId: string; value: AcpConfigValue }
    },
  ): void {
    if (!storyId || !sessionId) return
    const now = Date.now()
    const sess = this.ensureSessionSettings(storyId, sessionId)
    if (selection.modelId) sess.currentModelId = selection.modelId
    if (selection.modeId) sess.currentModeId = selection.modeId
    if (selection.configOptions?.length) {
      sess.configOptions = cloneConfigOptions(selection.configOptions)
      const inst = this.ensureInstanceMetadata(storyId)
      if (inst.configOptions.length === 0) {
        inst.configOptions = cloneConfigOptions(selection.configOptions)
        inst.updatedAt = now
      }
    } else if (selection.configSelection && isConfigValue(selection.configSelection.value)) {
      const base = sess.configOptions ?? this.instanceMetadata.get(storyId)?.configOptions ?? []
      if (base.length > 0) {
        sess.configOptions = cloneConfigOptions(base).map((opt) =>
          opt.id === selection.configSelection!.configId
            ? { ...opt, currentValue: selection.configSelection!.value }
            : opt,
        )
      }
    }
    sess.updatedAt = now
  }

  /**
   * 读取某实例缓存的能力元数据与指定会话最近已知选型（纯只读内存，不发起上游请求）。
   */
  getSessionMetadata(storyId: string, sessionId: string): AcpSessionMetadataSnapshot | undefined {
    const inst = this.instanceMetadata.get(storyId)
    const sess = sessionId
      ? this.sessionSettings.get(consoleSessionKey(storyId, sessionId))
      : undefined
    if (!inst && !sess) return undefined
    const availableModels = inst?.availableModels.map((m) => ({ ...m })) ?? []
    const availableModes = inst?.availableModes.map((m) => ({ ...m })) ?? []
    const availableCommands = inst?.availableCommands.map((c) => ({ ...c })) ?? []
    const configOptions = cloneConfigOptions(sess?.configOptions ?? inst?.configOptions ?? [])
    const currentModelId = sess?.currentModelId ?? inst?.defaultModelId
    const currentModeId = sess?.currentModeId ?? inst?.defaultModeId
    if (
      availableModels.length === 0 &&
      availableModes.length === 0 &&
      availableCommands.length === 0 &&
      configOptions.length === 0 &&
      !currentModelId &&
      !currentModeId
    ) {
      return undefined
    }
    return {
      availableModels,
      availableModes,
      configOptions,
      availableCommands,
      ...(currentModelId ? { currentModelId } : {}),
      ...(currentModeId ? { currentModeId } : {}),
      source: sess ? 'session' : 'instance',
      updatedAt: Math.max(inst?.updatedAt ?? 0, sess?.updatedAt ?? 0),
    }
  }
}
