import {
  defaultAgentInternetEnv,
  defaultAgentMaxTurns,
  type AgentApiKeySource,
} from '@devtask/shared'
import { AppSettingsStore } from './app-settings-store.js'

/** 小熊 Agent 在 app_settings 表中的配置键 */
export const AGENT_SETTING_KEYS = {
  apiKey: 'agentApiKey',
  internetEnv: 'agentInternetEnv',
  model: 'agentModel',
  maxTurns: 'agentMaxTurns',
  thinkingMode: 'agentThinkingMode',
} as const

/** 小熊 Agent 深度思考（extended thinking）配置模式：adaptive 自适应 / disabled 关闭 */
export type AgentThinkingMode = 'adaptive' | 'disabled'

/** 默认深度思考模式：开启 adaptive，模型不支持时不产出思考块自然退化 */
export const defaultAgentThinkingMode: AgentThinkingMode = 'adaptive'

/**
 * 解析深度思考模式字符串。
 * 仅接受 `'adaptive'` / `'disabled'`，其余一律返回 undefined 以便上层回退默认。
 * @param raw 原始配置值
 * @returns 归一化后的模式；非法时返回 undefined
 */
function parseThinkingMode(raw: string | undefined): AgentThinkingMode | undefined {
  if (!raw) return undefined
  const normalized = raw.trim().toLowerCase()
  return normalized === 'adaptive' || normalized === 'disabled' ? normalized : undefined
}

/** 解析后的小熊 Agent 运行时配置（包含内部使用的 apiKey，切勿直接序列化返给前端） */
export interface ResolvedAgentConfig {
  /** 生效的 CodeBuddykey / CODEBUDDY_API_KEY（仅从配置表读取，仅服务端内部使用） */
  apiKey?: string
  /** 是否存在可用 API Key（仅判断配置表是否已配置非空值） */
  hasApiKey: boolean
  /** 脱敏后的 Key 摘要，绝不包含完整明文 */
  apiKeyMask?: string
  /** 当前生效 Key 的来源：settings / none（不再从环境变量读取） */
  apiKeySource: AgentApiKeySource
  /** 生效的网络环境标识；默认 'internal'，显式清空后为空串（海外版） */
  internetEnv: string
  /** 生效的默认模型；未配置时为 undefined（沿用 SDK 默认） */
  model?: string
  /** 生效的单轮最大轮数 */
  maxTurns: number
  /** 配置表中显式保存的最大轮数（未配置或非法时为 undefined） */
  storedMaxTurns?: number
  /** 生效的深度思考模式：配置表优先，未配置回退 CODEBUDDY_AGENT_THINKING，再默认 adaptive */
  thinkingMode: AgentThinkingMode
}

/**
 * 对 API Key 做前后缀掩码脱敏，确保任何长度的输入都不会泄露完整明文。
 * @param apiKey 原始 API Key
 * @returns 脱敏摘要；空白输入返回空字符串
 */
export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (!trimmed) return ''
  if (trimmed.length >= 10) return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`
  if (trimmed.length >= 4) return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`
  return '****'
}

/** 解析 1..200 范围内的正整数轮数；非法输入返回 undefined。 */
function parseMaxTurns(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) return undefined
  return parsed
}

/**
 * 解析小熊 Agent 的最终生效配置：
 * - `agentApiKey`（CodeBuddykey）只读取配置表 `app_settings`，不读取服务端环境变量 `CODEBUDDY_API_KEY`；
 * - `agentInternetEnv` / `agentModel` / `agentMaxTurns` 保持配置表优先，未配置时回退环境变量与默认值。
 *
 * 注意 `agentInternetEnv` 的语义差异：
 * - 配置表从未写入（`undefined`）时回退 `CODEBUDDY_INTERNET_ENVIRONMENT`，再默认 `'internal'`；
 * - 配置表显式写入空字符串 `''` 时保持 `''`（代表开发者主动切换海外版）。
 *
 * @param store 全局配置表 store，默认使用控制台数据目录
 * @param env 环境变量映射，默认 `process.env`，测试可注入隔离对象
 * @returns 解析后的小熊 Agent 配置
 */
export async function resolveAgentConfig(
  store: AppSettingsStore = new AppSettingsStore(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedAgentConfig> {
  const [rawApiKey, rawInternetEnv, rawModel, rawMaxTurns, rawThinkingMode] = await Promise.all([
    store.get(AGENT_SETTING_KEYS.apiKey),
    store.get(AGENT_SETTING_KEYS.internetEnv),
    store.get(AGENT_SETTING_KEYS.model),
    store.get(AGENT_SETTING_KEYS.maxTurns),
    store.get(AGENT_SETTING_KEYS.thinkingMode),
  ])

  // CodeBuddykey 只读配置表，不回退进程环境变量，避免误用宿主机凭证
  const storedApiKey = rawApiKey?.trim() ?? ''
  const apiKey = storedApiKey || undefined
  const apiKeySource: AgentApiKeySource = storedApiKey ? 'settings' : 'none'

  let internetEnv: string
  if (rawInternetEnv !== undefined) {
    internetEnv = rawInternetEnv.trim()
  } else if (env.CODEBUDDY_INTERNET_ENVIRONMENT !== undefined) {
    internetEnv = env.CODEBUDDY_INTERNET_ENVIRONMENT.trim()
  } else {
    internetEnv = defaultAgentInternetEnv
  }

  const storedModel = rawModel?.trim() ?? ''
  const envModel = env.CODEBUDDY_MODEL?.trim() ?? ''
  const model = storedModel || envModel || undefined

  const storedMaxTurns = parseMaxTurns(rawMaxTurns)
  const envMaxTurns = parseMaxTurns(env.CODEBUDDY_MAX_TURNS)
  const maxTurns = storedMaxTurns ?? envMaxTurns ?? defaultAgentMaxTurns

  // 深度思考模式：配置表优先，未配置或非法时回退 CODEBUDDY_AGENT_THINKING，再默认 adaptive
  const thinkingMode =
    parseThinkingMode(rawThinkingMode) ??
    parseThinkingMode(env.CODEBUDDY_AGENT_THINKING) ??
    defaultAgentThinkingMode

  return {
    ...(apiKey ? { apiKey, apiKeyMask: maskApiKey(apiKey) } : {}),
    hasApiKey: Boolean(apiKey),
    apiKeySource,
    internetEnv,
    ...(model ? { model } : {}),
    maxTurns,
    ...(storedMaxTurns !== undefined ? { storedMaxTurns } : {}),
    thinkingMode,
  }
}
