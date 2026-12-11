import type { AgentModelCapability } from '@devtask/shared'
import { resolveAgentConfig } from '../settings/agent-config.js'
import type { AppSettingsStore } from '../settings/app-settings-store.js'
import type { AgentSdkRuntime } from './runtime.js'

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000

export interface AgentModelCapabilitiesDeps {
  runtime: AgentSdkRuntime
  appSettings: AppSettingsStore
  workspacesRoot: string
  env?: NodeJS.ProcessEnv
  ttlMs?: number
}

/**
 * 惰性拉取并缓存当前小熊 Agent 账号可用模型的上下文窗口上限与积分倍率。
 *
 * - 未配置 API Key 或运行时不支持 `listAvailableModels` 时静默返回空数组；
 * - 并发请求共享同一个 in-flight Promise，避免同时拉起多个子进程；
 * - 拉取异常降级为空数组（且短暂不缓存），不影响主对话流程。
 */
export class AgentModelCapabilitiesCache {
  private readonly deps: AgentModelCapabilitiesDeps
  private readonly ttlMs: number
  private cacheKey = ''
  private cachedModels: AgentModelCapability[] = []
  private cachedMap = new Map<string, AgentModelCapability>()
  private cachedAtMs = 0
  private inflight?: Promise<AgentModelCapability[]>

  constructor(deps: AgentModelCapabilitiesDeps) {
    this.deps = deps
    this.ttlMs = deps.ttlMs ?? MODEL_CACHE_TTL_MS
  }

  /** 清空缓存（配置变更时调用） */
  invalidate(): void {
    this.cacheKey = ''
    this.cachedModels = []
    this.cachedMap.clear()
    this.cachedAtMs = 0
  }

  /** 同步读取已缓存的单个模型最大输入窗口；未命中返回 undefined */
  getCachedMaxInputTokens(modelId: string | undefined): number | undefined {
    const key = modelId?.trim()
    if (!key || key === 'auto') return undefined
    return this.cachedMap.get(key)?.maxInputTokens
  }

  /** 返回已缓存的模型列表（若当前可用） */
  getCachedModels(): AgentModelCapability[] {
    return this.cachedModels
  }

  /**
   * 异步获取可用模型能力列表；命中有效缓存时直接返回。
   */
  async listModels(): Promise<AgentModelCapability[]> {
    if (!this.deps.runtime.listAvailableModels) return []

    const config = await resolveAgentConfig(this.deps.appSettings, this.deps.env)
    if (!config.hasApiKey || !config.apiKey) {
      this.invalidate()
      return []
    }

    const nextKey = `${config.apiKey}:${config.internetEnv}`
    const now = Date.now()
    if (
      this.cacheKey === nextKey &&
      this.cachedModels.length > 0 &&
      now - this.cachedAtMs < this.ttlMs
    ) {
      return this.cachedModels
    }

    if (this.inflight) return this.inflight

    const listFn = this.deps.runtime.listAvailableModels
    let currentPromise: Promise<AgentModelCapability[]> | undefined = undefined
    currentPromise = (async (): Promise<AgentModelCapability[]> => {
      try {
        const models = await listFn({
          cwd: this.deps.workspacesRoot,
          apiKey: config.apiKey!,
          internetEnv: config.internetEnv,
        })
        this.cacheKey = nextKey
        this.cachedModels = models
        this.cachedMap = new Map(models.map((item) => [item.id, item]))
        this.cachedAtMs = Date.now()
        return models
      } catch {
        return this.cachedModels
      } finally {
        if (this.inflight === currentPromise) {
          this.inflight = undefined
        }
      }
    })()

    this.inflight = currentPromise
    return currentPromise
  }
}
