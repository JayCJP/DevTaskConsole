import type { FastifyReply, FastifyRequest } from 'fastify'
import { CodeBuddyApiError } from '../services/codebuddy-api.js'
import { isDevOpsSessionExpired } from '../integrations/devops.js'

/**
 * Story 没有关联工作区（或工作区尚未初始化）时抛出。
 * 路由层映射为 409 + STORY_WORKSPACE_UNAVAILABLE，提示用户先初始化并关联工作区。
 */
export class StoryWorkspaceUnavailableError extends Error {
  constructor() {
    super('This Story has no associated workspace; initialize and associate its workspace first.')
    this.name = 'StoryWorkspaceUnavailableError'
  }
}

/**
 * 映射 Story CodeBuddy 转发链路（jobs / uploads）的错误。
 * 工作区未关联 → 409；上游返回错误 → 502；本地服务不可用 → 503。
 * @param request Fastify 请求，用于写日志
 * @param reply Fastify 响应
 * @param error 原始错误
 * @returns 已发送的响应；连接已断开时返回 undefined
 */
export function codeBuddyError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (reply.raw.destroyed) return undefined
  if (error instanceof StoryWorkspaceUnavailableError) {
    return reply.code(409).send({
      error: { code: 'STORY_WORKSPACE_UNAVAILABLE', message: error.message },
    })
  }
  const isUpstream = error instanceof CodeBuddyApiError
  const status = isUpstream ? 502 : 503
  request.log.error(
    {
      code: isUpstream ? 'CODEBUDDY_UPSTREAM_ERROR' : 'STORY_SERVICE_UNAVAILABLE',
      ...(isUpstream ? { upstreamStatus: error.status } : {}),
    },
    'CodeBuddy API request failed',
  )
  return reply.code(status).send({
    error: {
      code: isUpstream ? 'CODEBUDDY_UPSTREAM_ERROR' : 'STORY_SERVICE_UNAVAILABLE',
      message: error instanceof Error ? error.message : 'CodeBuddy API request failed.',
    },
  })
}

/** 支持的上游读通道 */
export type UpstreamChannel = 'DevOps' | 'GitLab'

/**
 * 把上游只读请求的失败映射为 HTTP 响应。
 *
 * - DevOps 会话过期 → 403 + DEVOPS_SESSION_EXPIRED（提示刷新凭据）
 * - 其它上游错误 → 502 + UPSTREAM_ERROR（不泄露上游细节，引导查服务端日志）
 *
 * @param request Fastify 请求，用于写日志
 * @param reply Fastify 响应
 * @param channel 上游通道名，用于日志与兜底文案
 * @param error 原始错误
 * @returns 已发送的响应
 */
export function upstreamReadError(
  request: FastifyRequest,
  reply: FastifyReply,
  channel: UpstreamChannel,
  error: unknown,
): FastifyReply {
  const message = error instanceof Error ? error.message : `${channel} request failed.`
  const expiredSession = channel === 'DevOps' && isDevOpsSessionExpired(error)
  request.log.error(
    { channel, code: expiredSession ? 'SESSION_EXPIRED' : 'UPSTREAM_ERROR' },
    'Read-only upstream request failed',
  )
  return reply.code(expiredSession ? 403 : 502).send({
    error: {
      code: expiredSession ? 'DEVOPS_SESSION_EXPIRED' : 'UPSTREAM_ERROR',
      message: expiredSession
        ? message
        : `${channel} request failed. Check the connection status and server logs.`,
    },
  })
}

/**
 * 执行一次上游只读请求，失败时自动映射错误响应。
 * @param request Fastify 请求
 * @param reply Fastify 响应
 * @param channel 上游通道名
 * @param operation 实际的上游调用
 * @returns 上游结果，或失败时已发送的错误响应
 */
export async function relayUpstreamRead(
  request: FastifyRequest,
  reply: FastifyReply,
  channel: UpstreamChannel,
  operation: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await operation()
  } catch (error) {
    return upstreamReadError(request, reply, channel, error)
  }
}
