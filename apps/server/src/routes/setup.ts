import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { defaultAgentModel, setupConfigSchema, setupConfigUpdateSchema } from '@devtask/shared'
import { z } from 'zod'
import type { AppSettingsStore } from '../settings/app-settings-store.js'
import { AGENT_SETTING_KEYS, resolveAgentConfig } from '../settings/agent-config.js'
import { invalidParameters } from './support.js'
import { tokenMatches } from '../security/token-store.js'

/** 改密码请求体：须提供旧密码与新密码。 */
const changePasswordSchema = z.object({
  oldPassword: z.string().min(1).max(500),
  newPassword: z.string().min(1).max(500),
})

/** 可编辑配置字段到 app_settings 键的映射（不含密码与 initialized）。 */
const CONFIG_KEYS = [
  'mcpConfigPath',
  'tapdWorkspaceId',
  'workspacesRoot',
  'devtaskSourceRoot',
  'tapdOwner',
  'cacheDirectory',
  'storyLauncher',
] as const

/** 初始化相关路由依赖 */
export interface SetupRouteDeps {
  /** 全局配置表存储 */
  appSettings: AppSettingsStore
  /**
   * 测试注入的令牌。存在时作为当前有效密码，并使初始化状态视为已完成；
   * 生产路径不注入，改从配置表实时读取。
   */
  injectedToken?: string
  /** 小熊 Agent 配置变更后的通知回调，用于立即刷新 agent 通道状态缓存 */
  onAgentConfigChanged?: () => void
}

/**
 * 读取当前是否已完成初始化。
 *
 * 判定规则：配置表 initialized=1 且 password 非空；测试注入令牌时视为已初始化。
 * 配置表无表/缺字段时按未初始化处理，供 setup-status 判定。
 * @param deps 路由依赖
 * @returns initialized 布尔值
 */
async function readInitialized(deps: SetupRouteDeps): Promise<boolean> {
  if (deps.injectedToken !== undefined) return true
  try {
    const [initialized, password] = await Promise.all([
      deps.appSettings.get('initialized'),
      deps.appSettings.get('password'),
    ])
    return initialized === '1' && Boolean(password)
  } catch {
    return false
  }
}

/**
 * 校验已初始化状态下的写权限：请求头 token 必须等于当前密码，否则返回 401。
 * @param request Fastify 请求
 * @param reply Fastify 回复
 * @param deps 路由依赖
 * @returns 校验通过返回 true；已返回 401 时返回 false
 */
async function requireCurrentToken(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: SetupRouteDeps,
): Promise<boolean> {
  if (!(await readInitialized(deps))) return true
  const candidate = request.headers['x-devtask-token']
  const password = deps.injectedToken ?? (await deps.appSettings.get('password')) ?? ''
  if (typeof candidate !== 'string' || !tokenMatches(candidate, password)) {
    reply.code(401).send({
      error: { code: 'UNAUTHORIZED', message: 'A valid local access token is required.' },
    })
    return false
  }
  return true
}

/**
 * 读取对外可见的当前配置。
 *
 * 未初始化时返回空对象；密码字段一律返回空字符串，绝不回传明文。
 * tapdWorkspaceId 从字符串转为 number，与 setupConfigSchema 的字段类型保持一致。
 * @param deps 路由依赖
 * @returns 对外可见的配置对象
 */
async function readPublicConfig(deps: SetupRouteDeps): Promise<Record<string, unknown>> {
  if (!(await readInitialized(deps))) return {}
  try {
    const result: Record<string, unknown> = { password: '' }
    for (const key of CONFIG_KEYS) {
      const value = await deps.appSettings.get(key)
      if (value === undefined || value === '') continue
      result[key] = key === 'tapdWorkspaceId' ? Number(value) : value
    }
    const agent = await resolveAgentConfig(deps.appSettings)
    // API Key 永不以明文回传前端，只返回可用标记、脱敏摘要与来源
    result.hasAgentApiKey = agent.hasApiKey
    result.agentApiKeySource = agent.apiKeySource
    if (agent.apiKeyMask) result.agentApiKeyMask = agent.apiKeyMask
    result.agentInternetEnv = agent.internetEnv
    result.agentModel = agent.model ?? defaultAgentModel
    if (agent.storedMaxTurns !== undefined) result.agentMaxTurns = agent.storedMaxTurns
    return result
  } catch {
    return { password: '' }
  }
}

/**
 * 注册初始化状态与配置读写路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerSetupRoutes(app: FastifyInstance, deps: SetupRouteDeps): void {
  app.get('/api/v1/setup-status', async () => ({
    initialized: await readInitialized(deps),
  }))

  app.post('/api/v1/setup', async (request, reply) => {
    const parsed = setupConfigSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    if (!(await requireCurrentToken(request, reply, deps))) return reply

    const config = parsed.data
    try {
      // 密码明文入库（Q13），但对外接口一律不回传明文。
      const entries: Record<string, string> = {
        password: config.password,
        mcpConfigPath: config.mcpConfigPath,
        tapdWorkspaceId: String(config.tapdWorkspaceId),
        workspacesRoot: config.workspacesRoot,
        devtaskSourceRoot: config.devtaskSourceRoot,
        tapdOwner: config.tapdOwner,
        storyLauncher: config.storyLauncher,
        initialized: '1',
      }
      if (config.cacheDirectory !== undefined) entries.cacheDirectory = config.cacheDirectory
      else await deps.appSettings.set('cacheDirectory', '')
      // 仅当提交了非空 CodeBuddykey 时写入/覆盖，留空保留配置表中原有 Key
      const nextAgentApiKey = config.agentApiKey?.trim()
      if (nextAgentApiKey) entries[AGENT_SETTING_KEYS.apiKey] = nextAgentApiKey
      for (const [key, value] of Object.entries(entries)) {
        await deps.appSettings.set(key, value)
      }
      if (nextAgentApiKey) deps.onAgentConfigChanged?.()
      return { initialized: true }
    } catch (error) {
      request.log.error(
        { code: 'SETUP_WRITE_FAILED' },
        `Unable to save setup config: ${error instanceof Error ? error.message : String(error)}`,
      )
      return reply.code(500).send({
        error: { code: 'SETUP_WRITE_FAILED', message: 'Unable to save setup config.' },
      })
    }
  })

  // 设置页读取当前配置：密码字段恒为空，未初始化时返回空对象。
  // 路由在白名单内以便未初始化读取空配置，初始化后须自行校验 token。
  app.get('/api/v1/setup-config', async (request, reply) => {
    if (!(await requireCurrentToken(request, reply, deps))) return reply
    return readPublicConfig(deps)
  })

  // 设置页合并更新配置：password/initialized 不在 schema 内，自然被忽略；
  // 改密码走独立的 /api/v1/change-password 入口。
  app.put('/api/v1/setup-config', async (request, reply) => {
    const parsed = setupConfigUpdateSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    const {
      agentApiKey,
      clearAgentApiKey,
      agentInternetEnv,
      agentModel,
      agentMaxTurns,
      ...standardFields
    } = parsed.data
    if (clearAgentApiKey && agentApiKey && agentApiKey.length > 0) {
      return invalidParameters(reply)
    }
    if (!(await requireCurrentToken(request, reply, deps))) return reply

    try {
      for (const [key, value] of Object.entries(standardFields)) {
        if (value === undefined) continue
        await deps.appSettings.set(key, String(value))
      }
      let agentTouched = false
      if (clearAgentApiKey) {
        await deps.appSettings.set(AGENT_SETTING_KEYS.apiKey, '')
        agentTouched = true
      } else if (agentApiKey) {
        await deps.appSettings.set(AGENT_SETTING_KEYS.apiKey, agentApiKey)
        agentTouched = true
      }
      if (agentInternetEnv !== undefined) {
        await deps.appSettings.set(AGENT_SETTING_KEYS.internetEnv, agentInternetEnv)
        agentTouched = true
      }
      if (agentModel !== undefined) {
        await deps.appSettings.set(AGENT_SETTING_KEYS.model, agentModel)
        agentTouched = true
      }
      if (agentMaxTurns !== undefined) {
        await deps.appSettings.set(
          AGENT_SETTING_KEYS.maxTurns,
          agentMaxTurns === null ? '' : String(agentMaxTurns),
        )
        agentTouched = true
      }
      if (agentTouched) deps.onAgentConfigChanged?.()
      return await readPublicConfig(deps)
    } catch (error) {
      request.log.error(
        { code: 'SETUP_CONFIG_WRITE_FAILED' },
        `Unable to update setup config: ${error instanceof Error ? error.message : String(error)}`,
      )
      return reply.code(500).send({
        error: { code: 'SETUP_CONFIG_WRITE_FAILED', message: 'Unable to update setup config.' },
      })
    }
  })

  // 设置页改密码：校验旧 token（请求体 oldPassword 与请求头 token 一致）后写入新密码。
  app.post('/api/v1/change-password', async (request, reply) => {
    const parsed = changePasswordSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    if (!(await requireCurrentToken(request, reply, deps))) return reply

    const current = deps.injectedToken ?? (await deps.appSettings.get('password')) ?? ''
    if (!tokenMatches(parsed.data.oldPassword, current)) {
      return reply.code(401).send({
        error: { code: 'UNAUTHORIZED', message: 'The old password is invalid.' },
      })
    }

    try {
      await deps.appSettings.set('password', parsed.data.newPassword)
      return { changed: true }
    } catch (error) {
      request.log.error(
        { code: 'CHANGE_PASSWORD_FAILED' },
        `Unable to change password: ${error instanceof Error ? error.message : String(error)}`,
      )
      return reply.code(500).send({
        error: { code: 'CHANGE_PASSWORD_FAILED', message: 'Unable to change password.' },
      })
    }
  })
}
