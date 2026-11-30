import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  buildEnvironmentSpecs,
  buildTriggerRequestSchema,
  buildTriggerResultSchema,
  deployMultipleRequestSchema,
  deployMultipleResultSchema,
  type Snapshot,
} from '@devtask/shared'
import { DevOpsAdapter, isDevOpsSessionExpired } from '../integrations/devops.js'
import type { AuditLog } from '../services/audit-log.js'
import { errorMessage, withWriteAudit } from './audit-writer.js'
import { checkHarnessGate, type GateResult } from './gate.js'
import { relayUpstreamRead } from './errors.js'
import { invalidParameters } from './support.js'

/** DevOps 路由依赖 */
export interface DevOpsRouteDeps {
  /** DevOps 适配器 */
  devOps: DevOpsAdapter
  /** 审计流水；构建与发布写操作必须留痕 */
  audit: AuditLog
  /** 快照获取函数；写操作前用于校验 Harness 门控 */
  snapshotProvider: (force?: boolean) => Promise<Snapshot>
}

/** 构建记录分页参数 */
const buildRecordsQuerySchema = z.object({
  pageNo: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

/**
 * 从 DevOps 触发构建的原始响应里尽力解析构建号。
 * 响应格式不固定，解析不出时返回 undefined，不伪装成有构建号。
 * @param raw DevOps 原始响应
 * @returns 构建号字符串，或 undefined
 */
function extractBuildNumber(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const candidates = [record.number, record.build_no, record.buildNo, record.id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate)
  }
  const data = record.data
  if (typeof data === 'object' && data !== null) return extractBuildNumber(data)
  return undefined
}

/**
 * 统一处理门控结果：读快照失败时记日志，然后直接返回拒绝响应。
 * @param request Fastify 请求
 * @param reply Fastify 响应
 * @param gate 门控结果
 * @param logContext 读快照失败时的日志文案
 * @returns 已发送的拒绝响应；门控通过时返回 undefined
 */
function rejectIfGated(
  request: FastifyRequest,
  reply: FastifyReply,
  gate: GateResult,
  logContext: string,
): unknown {
  if (gate.ok) return undefined
  if (gate.cause !== undefined) {
    request.log.error({ err: gate.cause }, logContext)
  }
  return reply.code(gate.status).send(gate.body)
}

/**
 * 注册 DevOps 与发布事实相关路由：只读查询、触发构建、批量发布。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerDevOpsRoutes(app: FastifyInstance, deps: DevOpsRouteDeps): void {
  app.get('/api/v1/devops/groups', async (request, reply) => {
    return relayUpstreamRead(request, reply, 'DevOps', () => deps.devOps.getGroups())
  })

  app.get('/api/v1/devops/groups/:group/applications', async (request, reply) => {
    const params = z.object({ group: z.string().min(1).max(200) }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'DevOps', () =>
      deps.devOps.getApplications(params.data.group),
    )
  })

  app.get('/api/v1/devops/apps/:app/branches', async (request, reply) => {
    const params = z.object({ app: z.string().min(1).max(200) }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'DevOps', () =>
      deps.devOps.getBranches(params.data.app),
    )
  })

  app.get('/api/v1/devops/apps/:app/builds', async (request, reply) => {
    const params = z.object({ app: z.string().min(1).max(200) }).safeParse(request.params)
    const query = buildRecordsQuerySchema.safeParse(request.query)
    if (!params.success || !query.success) return invalidParameters(reply)
    return relayUpstreamRead(request, reply, 'DevOps', () =>
      deps.devOps.getBuildRecords(params.data.app, query.data.pageNo, query.data.pageSize),
    )
  })

  /**
   * 触发构建（发布页写操作兜底）。
   * 硬规则：Harness Phase 4-6 期间站点所有发布写操作禁用；high-risk 环境必须显式解锁；
   * 不可乐观，必须等 DevOps 真实回执后才返回，并写审计。
   */
  app.post('/api/v1/devops/build', async (request, reply) => {
    const parsed = buildTriggerRequestSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    const input = parsed.data

    // 门控 1：Harness Phase 4-6 期间由发布助手负责，站点一律拒绝写操作
    const gate = await checkHarnessGate(() => deps.snapshotProvider(false), '触发构建')
    const rejected = rejectIfGated(request, reply, gate, 'Failed to read harness gate before build')
    if (rejected !== undefined) return rejected

    // 环境固定口径：分支 / build_other / env 字段均由后端映射决定，不信任前端传参
    const spec = buildEnvironmentSpecs[input.env]
    const requestSummary = { branch: spec.branch, env: input.env, buildOther: spec.buildOther }
    try {
      return await withWriteAudit({
        audit: deps.audit,
        action: 'build.trigger',
        target: `${input.group}/${input.app}`,
        afterSuccess: (result) => ({
          ...requestSummary,
          ...(result.number ? { number: result.number } : {}),
        }),
        afterFailure: requestSummary,
        fallbackMessage: '触发构建失败。',
        run: async () => {
          const raw = await deps.devOps.triggerBuild({
            group: input.group,
            app: input.app,
            branch: spec.branch,
            buildOther: spec.buildOther,
            ...(spec.sendEnv ? { env: input.env } : {}),
          })
          const number = extractBuildNumber(raw)
          return buildTriggerResultSchema.parse({
            group: input.group,
            app: input.app,
            env: input.env,
            branch: spec.branch,
            buildOther: spec.buildOther,
            ...(number ? { number } : {}),
            ...(raw !== undefined ? { raw } : {}),
            triggeredAt: new Date().toISOString(),
          })
        },
      })
    } catch (error) {
      const message = errorMessage(error, '触发构建失败。')
      const expiredSession = isDevOpsSessionExpired(error)
      request.log.error({ channel: 'DevOps', err: error }, 'Trigger build failed')
      return reply.code(expiredSession ? 403 : 502).send({
        error: {
          code: expiredSession ? 'DEVOPS_SESSION_EXPIRED' : 'BUILD_TRIGGER_FAILED',
          message,
        },
      })
    }
  })

  /**
   * 批量发布制品（发布页 M6-11 写操作兜底）。
   * 仅放行 dev / pre / pre-txnj（由 zod schema 的环境白名单保证），env 原样透传；
   * Harness Phase 4-6 期间一律拒绝，必须等 DevOps 真实回执并写审计，不伪装成"已上线"。
   */
  app.post('/api/v1/devops/deploy-multiple', async (request, reply) => {
    const parsed = deployMultipleRequestSchema.safeParse(request.body)
    if (!parsed.success) return invalidParameters(reply)
    const input = parsed.data

    // 门控 1：Harness Phase 4-6 期间由发布助手负责，站点一律拒绝写操作
    const gate = await checkHarnessGate(() => deps.snapshotProvider(false), '批量发布')
    const rejected = rejectIfGated(
      request,
      reply,
      gate,
      'Failed to read harness gate before deploy',
    )
    if (rejected !== undefined) return rejected

    const requestSummary = {
      urls: input.urls,
      env: input.env,
      force: input.force,
      timeout: input.timeout,
    }
    try {
      return await withWriteAudit({
        audit: deps.audit,
        action: 'deploy.multiple',
        target: input.env,
        afterSuccess: requestSummary,
        afterFailure: requestSummary,
        fallbackMessage: '批量发布失败。',
        run: async () => {
          const raw = await deps.devOps.deployMultiple({
            urls: input.urls,
            env: input.env,
            force: input.force,
            timeout: input.timeout,
          })
          return deployMultipleResultSchema.parse({
            env: input.env,
            urls: input.urls,
            force: input.force,
            timeout: input.timeout,
            ...(raw !== undefined ? { raw } : {}),
            deployedAt: new Date().toISOString(),
          })
        },
      })
    } catch (error) {
      const message = errorMessage(error, '批量发布失败。')
      const expiredSession = isDevOpsSessionExpired(error)
      request.log.error({ channel: 'DevOps', err: error }, 'Batch deploy failed')
      return reply.code(expiredSession ? 403 : 502).send({
        error: {
          code: expiredSession ? 'DEVOPS_SESSION_EXPIRED' : 'DEPLOY_MULTIPLE_FAILED',
          message,
        },
      })
    }
  })

  app.get('/api/v1/release/facts', async (request, reply) => {
    const query = z.object({ app: z.string().trim().min(1).max(200) }).safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    return deps.devOps.getReleaseFacts(query.data.app)
  })
}
