import type { FastifyInstance } from 'fastify'
import type { StoryContextCardListResponse } from '@devtask/shared'

/** 需求上下文卡路由依赖 */
export interface AgentCardRouteDeps {
  /** 实时组装全部可引用需求上下文卡的提供器 */
  listCards: () => Promise<StoryContextCardListResponse>
}

/**
 * 注册小熊 Agent 需求上下文卡只读路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerAgentCardRoutes(app: FastifyInstance, deps: AgentCardRouteDeps): void {
  app.get('/api/v1/agent/cards', async () => deps.listCards())
}
