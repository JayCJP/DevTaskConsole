import type { FastifyInstance } from 'fastify'
import type { AgentCatalogResponse, AgentModelCapability } from '@devtask/shared'
import { getAgentCatalog } from '../agent/devtask-catalog.js'

/** 小熊 Agent 目录路由依赖 */
export interface AgentCatalogRouteDeps {
  /** 可选覆盖目录提供器（默认返回服务端单一真源目录） */
  catalogProvider?: () => AgentCatalogResponse
  /** 可选模型能力列表提供器（返回 maxInputTokens 与计费倍率） */
  modelsProvider?: () => Promise<AgentModelCapability[]>
}

/**
 * 注册小熊 Agent MCP 工具目录与提示词模板只读路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 */
export function registerAgentCatalogRoutes(
  app: FastifyInstance,
  deps: AgentCatalogRouteDeps = {},
): void {
  const provider = deps.catalogProvider ?? getAgentCatalog
  app.get('/api/v1/agent/catalog', async () => {
    const base = provider()
    if (!deps.modelsProvider) return base
    const models = await deps.modelsProvider().catch(() => [])
    return models.length > 0 ? { ...base, models } : base
  })
}
