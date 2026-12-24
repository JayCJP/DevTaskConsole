import { randomUUID } from 'node:crypto'
import type { Cron } from '@devtask/shared'
import type { CronTaskMapping } from '../../aggregator/cron-data.js'
import type { AcpConnectionOwner } from '../acp-connection-owner.js'
import type { CodeBuddyApi } from '../codebuddy-api.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'
import type { StoryService } from '../story-service-supervisor.js'

/**
 * 定时巡检领域错误。
 * HTTP 路由与 MCP 工具各自映射一次即可，业务层不再直接依赖 RouteError/McpToolDomainError。
 */
export class CronError extends Error {
  /**
   * @param code 机器可读错误码
   * @param message 可读错误文案
   * @param status 建议的 HTTP 状态码
   */
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message)
    this.name = 'CronError'
  }
}

/**
 * 定时巡检共享 ACP 执行通道配置（可选注入）。
 * 注入 `connectionOwner` 后统一复用 Story 级共享长连接，不再自行 connect/initialize/DELETE；
 * 注入 `isStoryBusy` 后，若同 Story 正有交互式 ACP 在途轮次，立即以 `CRON_OWNER_BUSY`（409）让路。
 */
export interface CronAcpChannel {
  /** Story 级共享 ACP 连接所有者 */
  connectionOwner?: Pick<AcpConnectionOwner, 'withConnection' | 'runWithConnection'> &
    Partial<
      Pick<AcpConnectionOwner, 'setActiveSession' | 'beginCronSession' | 'tryAcquireBusyOwner'>
    >
  /** 判断目标 Story 当前是否存在交互式 ACP 在途轮次 */
  isStoryBusy?: (storyId: string) => boolean
  /** 目标 Story ID（缺省回退 service.storyId） */
  storyId?: string
  /** 外层复合流程已持有实例忙锁租约时传入（允许复合步骤内可重入） */
  busyLeaseId?: string
  /** 关联定时巡检 ID（用于 409 STORY_TURN_BUSY 附带当前占用详情） */
  taskId?: string
}

/** 控制台创建专属会话时的临时名前缀（任务与映射写入成功前使用） */
export const CRON_OWNER_TEMP_PREFIX = '_creating-'

/** 控制台创建专属会话并落库成功后的最终名前缀 */
export const CRON_OWNER_NAME_PREFIX = 'cron-'

/** 每次 ACP 请求的超时时间（毫秒） */
const ACP_REQUEST_TIMEOUT_MS = 15_000

/** prompt/dispatch 类 ACP 请求超时（毫秒）：需等待模型生成，比普通请求更长 */
const ACP_DISPATCH_TIMEOUT_MS = 30_000

/**
 * 计算专属会话的临时名。
 * @param uuid 本次创建使用的随机标识
 * @returns 形如 `_creating-{uuid}` 的临时名
 */
export function creatingOwnerSessionName(uuid: string = randomUUID()): string {
  return `${CRON_OWNER_TEMP_PREFIX}${uuid}`
}

/**
 * 计算专属会话的最终展示名。
 * @param taskId 定时巡检 ID
 * @returns 形如 `cron-{taskId}` 的展示名
 */
export function cronOwnerSessionName(taskId: string): string {
  return `${CRON_OWNER_NAME_PREFIX}${taskId}`
}

/**
 * 通过 Story 服务的 ACP 通道新建一个会话（控制台专属会话的唯一来源）。
 *
 * 注入 `acpChannel.connectionOwner` 时，先检查 `isStoryBusy` 避免与交互式在途轮次冲突，
 * 再复用 `connectionOwner.runWithConnection` 执行 `session/new`（不再自行建连/拆连）；
 * 未注入时保留原有 `POST /api/v1/acp/connect` → `initialize` → `session/new` → `DELETE /api/v1/acp`
 * 临时连接语义（兼容孤立单测）。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务（提供端口、cwd 与可选 storyId）
 * @param acpChannel 可选共享 ACP 通道与忙守卫
 * @returns 新会话 ID
 * @throws Error | CronError ACP 连接/session/new 失败或同 Story 在途忙时抛出
 */
export async function createSessionViaAcp(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'> & { storyId?: string },
  acpChannel?: CronAcpChannel,
): Promise<string> {
  const storyId = resolveStoryId(service, acpChannel)
  assertStoryAcpAvailable(storyId, acpChannel)
  if (acpChannel?.connectionOwner) {
    if (!storyId) {
      throw new Error('使用共享 ACP 连接创建专属会话时缺少 storyId。')
    }
    const busyLease = acquireCronBusyLease(storyId, '', 'create', acpChannel)
    try {
      const result = await acpChannel.connectionOwner.runWithConnection(
        storyId,
        (connectionId) =>
          acpJsonRpc(api, service.port, connectionId, 'session/new', {
            cwd: service.cwd,
            mcpServers: [],
          }),
        service,
        { sessionId: null },
      )
      const sessionId = extractAcpSessionId(result)
      if (!sessionId) {
        throw new Error('ACP session/new 未返回会话 ID，无法创建专属会话。')
      }
      busyLease.setSessionId(sessionId)
      acpChannel.connectionOwner.setActiveSession?.(storyId, sessionId)
      return sessionId
    } finally {
      busyLease.release()
    }
  }

  // 1) 建立轻量连接，拿到后续请求必须携带的 acp-connection-id
  const connectPayload = await api.request(service.port, '/api/v1/acp/connect', 'POST', {})
  const connectionId = extractAcpConnectionId(connectPayload)
  if (!connectionId) {
    throw new Error('ACP connect 未返回 connectionId，无法创建专属会话。')
  }
  let sessionId: string | undefined
  try {
    // 2) initialize：交换协议版本与客户端能力（响应体只校验有无错误，不依赖具体字段）
    await acpJsonRpc(api, service.port, connectionId, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'DevTaskConsole', version: '1.0.0' },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    })
    // 3) session/new：必须带 cwd（上游要求）且显式 mcpServers: []
    const result = await acpJsonRpc(api, service.port, connectionId, 'session/new', {
      cwd: service.cwd,
      mcpServers: [],
    })
    sessionId = extractAcpSessionId(result)
  } finally {
    // 4) 断开临时连接，释放 writer；断开失败不覆盖主流程结果
    try {
      await api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
        timeoutMs: ACP_REQUEST_TIMEOUT_MS,
        headers: { 'acp-connection-id': connectionId },
      })
    } catch {
      // 仅记日志语义：临时连接断开失败不影响会话创建结果
    }
  }
  if (!sessionId) {
    throw new Error('ACP session/new 未返回会话 ID，无法创建专属会话。')
  }
  return sessionId
}

/**
 * 控制台看门：为定时巡检新建一个专属会话并设定临时名（`_creating-{uuid}`）。
 * 最终重命名为 `cron-{taskId}` 要等任务与映射写入成功后再做（见 {@link renameCronOwnerSession}）。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务
 * @param client 定时巡检客户端（负责会话重命名）
 * @param acpChannel 可选共享 ACP 通道与忙守卫
 * @returns 新会话 ID 与临时名
 */
export async function ensureCronOwnerSession(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'> & { storyId?: string },
  client: Pick<ScheduledTaskClient, 'renameSession'>,
  acpChannel?: CronAcpChannel,
): Promise<{ ownerSessionId: string; tempName: string }> {
  const ownerSessionId = await createSessionViaAcp(api, service, acpChannel)
  const tempName = creatingOwnerSessionName()
  try {
    await client.renameSession(service.port, ownerSessionId, tempName)
  } catch (error) {
    // 临时名设置失败不放弃会话：后续最终重命名仍会修复展示名
    void error
  }
  return { ownerSessionId, tempName }
}

/**
 * 把控制台创建的专属会话重命名为 `cron-{taskId}`。
 * 重命名失败不视为创建失败（任务与映射已落库，展示名可后续修复）。
 * @param client 定时巡检客户端（负责会话重命名）
 * @param service 运行中的 Story 服务
 * @param ownerSessionId 专属会话 ID
 * @param taskId 定时巡检 ID
 * @returns 重命名是否成功
 */
export async function renameCronOwnerSession(
  client: Pick<ScheduledTaskClient, 'renameSession'>,
  service: Pick<StoryService, 'port'>,
  ownerSessionId: string,
  taskId: string,
): Promise<boolean> {
  try {
    await client.renameSession(service.port, ownerSessionId, cronOwnerSessionName(taskId))
    return true
  } catch {
    return false
  }
}

/**
 * 回滚删除刚创建的专属会话（任务或映射写入失败后的补偿）。
 * 删除失败只记日志，不覆盖原始错误。
 * @param client 定时巡检客户端（负责会话删除）
 * @param service 运行中的 Story 服务
 * @param ownerSessionId 待删除的专属会话 ID
 * @param log 失败日志回调
 * @returns 是否确实删除成功
 */
export async function deleteCronOwnerSession(
  client: Pick<ScheduledTaskClient, 'deleteSession'>,
  service: Pick<StoryService, 'port' | 'cwd'>,
  ownerSessionId: string,
  log?: (message: string) => void,
): Promise<boolean> {
  try {
    await client.deleteSession(service.port, ownerSessionId, service.cwd)
    return true
  } catch (error) {
    log?.(
      `CRON_OWNER_SESSION_DELETE_FAILED 删除会话 ${ownerSessionId} 失败：${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

/**
 * 判断给定会话在映射中是否仍是至少一个任务（可选按 Story 过滤）的专属会话。
 * 删除会话接口在执行删除前用它反查归属，决定是否需要显式确认。
 * @param mappings 全量归属映射
 * @param sessionId 待删除的会话 ID
 * @param storyId 可选的 Story 过滤（只认该 Story 的任务）
 * @returns 受影响的映射记录；未命中时返回空数组
 */
export function findCronOwnerTasksForSession(
  mappings: readonly CronTaskMapping[],
  sessionId: string,
  storyId?: string,
): CronTaskMapping[] {
  return mappings.filter(
    (mapping) =>
      mapping.ownerSessionId === sessionId &&
      (storyId === undefined || mapping.storyId === storyId),
  )
}

/**
 * 从一个任务的合并结果（本地任务事实 + 实时任务）里取唯一的归属会话 ID。
 * 只认真实 owner：优先本地映射的 ownerSessionId，缺省时退回任务自身已保存的绑定；
 * 上游回显的 sessionId 不是 owner 的真源，不参与推导。
 * @param cron 合并后的任务
 * @param mapping 该任务的本地映射（若有）
 * @returns 归属会话 ID；无绑定时返回 undefined
 */
export function ownerSessionIdOf(
  cron: Pick<Cron, 'ownerSessionId' | 'sessionId'>,
  mapping?: Pick<CronTaskMapping, 'ownerSessionId'>,
): string | undefined {
  return mapping?.ownerSessionId ?? cron.ownerSessionId ?? undefined
}

/**
 * 发送一条 ACP JSON-RPC 请求并读取 SSE 流中对应的响应。
 * @param api CodeBuddy 原始 API 客户端
 * @param port 服务端口
 * @param connectionId ACP 连接 ID
 * @param method JSON-RPC 方法名
 * @param params JSON-RPC 参数
 * @returns JSON-RPC result 对象
 */
async function acpJsonRpc(
  api: Pick<CodeBuddyApi, 'request'>,
  port: number,
  connectionId: string,
  method: string,
  params: unknown,
  requestId: string = randomUUID(),
  timeoutMs: number = ACP_REQUEST_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  // 所有 ACP JSON-RPC 请求走 CodeBuddyApi.request，由统一客户端负责 HTTP 细节与错误映射；
  // 上游 POST /api/v1/acp 要求携带 acp-connection-id 头，缺省返回 400 Missing acp-connection-id header。
  const response = await api.request(
    port,
    '/api/v1/acp',
    'POST',
    { jsonrpc: '2.0', id: requestId, method, params },
    {
      timeoutMs,
      headers: { 'acp-connection-id': connectionId, accept: 'text/event-stream, application/json' },
    },
  )
  const result = extractAcpResult(response, method, requestId)
  return result
}

/**
 * 定时巡检专属会话的初始化提示词。
 * ACP session/new 创建的空白会话没有用户消息，CodeBuddy 的会话列表会用
 * HistoryUtils.hasResumableHistory 把它判为空会话而不返回；发一条初始化 prompt
 * 写入真实用户消息后，会话才会出现在实例页会话列表中。
 */
export const CRON_OWNER_PRIME_PROMPT =
  '这是一个定时任务的专属会话，已初始化完成。请简短确认即可，不要执行其它操作。'

/**
 * 给刚创建的空白定时专属会话发一条初始化 prompt，使其进入 CodeBuddy 会话列表。
 * 注入 `acpChannel.connectionOwner` 时，先检查 `isStoryBusy`，再通过 `withConnection`（不自动重放
 * `session/prompt`）复用共享连接执行 `session/resume` → `session/prompt`；
 * 未注入时保留原有 `connect → initialize → session/resume → session/prompt → DELETE` 临时连接语义。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务
 * @param ownerSessionId 刚创建的专属会话 ID
 * @param acpChannel 可选共享 ACP 通道与忙守卫
 * @returns 初始化 prompt 的 JSON-RPC result
 * @throws Error | CronError ACP 连接/prompt 失败或同 Story 在途忙时抛出
 */
export async function primeCronOwnerSession(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'> & { storyId?: string },
  ownerSessionId: string,
  acpChannel?: CronAcpChannel,
): Promise<Record<string, unknown>> {
  const storyId = resolveStoryId(service, acpChannel)
  assertStoryAcpAvailable(storyId, acpChannel)
  if (acpChannel?.connectionOwner) {
    if (!storyId) {
      throw new Error('使用共享 ACP 连接初始化专属会话时缺少 storyId。')
    }
    return runCronPromptViaConnectionOwner(
      api,
      service,
      storyId,
      ownerSessionId,
      CRON_OWNER_PRIME_PROMPT,
      { ...acpChannel, connectionOwner: acpChannel.connectionOwner },
      'prime',
      randomUUID(),
    )
  }

  const connectPayload = await api.request(service.port, '/api/v1/acp/connect', 'POST', {})
  const connectionId = extractAcpConnectionId(connectPayload)
  if (!connectionId) {
    throw new Error('ACP connect 未返回 connectionId，无法初始化专属会话。')
  }
  try {
    await acpJsonRpc(api, service.port, connectionId, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'DevTaskConsole', version: '1.0.0' },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    })
    await acpJsonRpc(api, service.port, connectionId, 'session/resume', {
      sessionId: ownerSessionId,
      cwd: service.cwd,
    })
    return await acpJsonRpc(
      api,
      service.port,
      connectionId,
      'session/prompt',
      { sessionId: ownerSessionId, prompt: [{ type: 'text', text: CRON_OWNER_PRIME_PROMPT }] },
      randomUUID(),
      ACP_DISPATCH_TIMEOUT_MS,
    )
  } finally {
    try {
      await api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
        timeoutMs: ACP_REQUEST_TIMEOUT_MS,
        headers: { 'acp-connection-id': connectionId },
      })
    } catch {
      // 仅记日志语义：临时连接断开失败不影响初始化结果
    }
  }
}

/**
 * 从 ACP 响应中提取本次 JSON-RPC 请求的 result。
 * 兼容三种形态：已解析的 JSON-RPC 对象（含 error/result）、SSE/NDJSON 文本、以及 `data` 包装。
 * @param response api.request 的返回值
 * @param method 方法名（仅用于错误文案）
 * @param requestId 本次请求 id
 * @returns 响应中的 result 对象
 */
function extractAcpResult(
  response: unknown,
  method: string,
  requestId: string,
): Record<string, unknown> {
  if (typeof response === 'string') {
    return readAcpText(response, method, requestId)
  }
  if (typeof response === 'object' && response !== null) {
    const record = response as Record<string, unknown>
    // 若返回的是 JSON-RPC response 外壳（有 result 或 error 字段）
    if ('result' in record || 'error' in record) {
      if (record.error) {
        const errorRecord = record.error as Record<string, unknown>
        const message =
          typeof errorRecord.message === 'string' ? errorRecord.message : 'unknown error'
        throw new Error(`ACP ${method} 返回错误：${message}`)
      }
      const result = record.result
      return isRecord(result) ? result : {}
    }
    // 直接就是 result 对象
    return record
  }
  throw new Error(`ACP ${method} 响应格式无法识别。`)
}

/**
 * 从 ACP 响应文本里找出本次请求的 JSON-RPC 结果。
 * @param text 响应全文（NDJSON 或 SSE 均可）
 * @param method 方法名（仅用于错误文案）
 * @param requestId 本次请求的 JSON-RPC id
 * @returns 响应中的 result 对象
 */
function readAcpText(text: string, method: string, requestId: string): Record<string, unknown> {
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseAcpLine(line)
    if (!parsed) continue
    const result = matchResponse(parsed, requestId, method)
    if (result !== undefined) return result
  }
  throw new Error(`ACP ${method} 响应未包含匹配的 JSON-RPC 结果。`)
}

/**
 * 解析单行 ACP 响应帧（兼容直接 JSON 与 `data: ` 前缀）。
 * @param line 原始行
 * @returns 解析后的 JSON 对象；空行或非对象行返回 undefined
 */
function parseAcpLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':')) return undefined
  const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
  if (!payload) return undefined
  try {
    const parsed = JSON.parse(payload) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 在 JSON-RPC 帧里匹配本次请求的 response；命中错误时抛出。
 * @param frame 已解析的帧
 * @param requestId 本次请求 id
 * @param method 方法名（仅用于错误文案）
 * @returns 命中的 result 对象；不是本次请求的响应时返回 undefined
 */
function matchResponse(
  frame: Record<string, unknown>,
  requestId: string,
  method: string,
): Record<string, unknown> | undefined {
  // notification（无 id）直接跳过
  if (frame.id === undefined || frame.id === null) return undefined
  if (String(frame.id) !== requestId) return undefined
  const error = frame.error
  if (typeof error === 'object' && error !== null) {
    const message =
      typeof (error as Record<string, unknown>).message === 'string'
        ? ((error as Record<string, unknown>).message as string)
        : 'unknown error'
    throw new Error(`ACP ${method} 返回错误：${message}`)
  }
  const result = frame.result
  return typeof result === 'object' && result !== null && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {}
}

/**
 * 为定时巡检 ACP 操作申请实例级统一忙锁租约；若外层已持有租约则复用（不提前释放）。
 */
function acquireCronBusyLease(
  storyId: string,
  sessionId: string,
  operation: 'create' | 'prime' | 'dispatch',
  acpChannel?: CronAcpChannel,
): { release: () => void; setSessionId: (sid: string) => void } {
  const connectionOwner = acpChannel?.connectionOwner
  if (!acpChannel || !connectionOwner?.tryAcquireBusyOwner || !storyId) {
    return { release: () => undefined, setSessionId: () => undefined }
  }
  const result = connectionOwner.tryAcquireBusyOwner(
    {
      kind: 'cron',
      storyId,
      sessionId,
      ...(acpChannel.taskId ? { taskId: acpChannel.taskId } : {}),
      operation,
    },
    ...(acpChannel.busyLeaseId ? [{ leaseId: acpChannel.busyLeaseId }] : []),
  )
  if (!result.acquired) {
    throw new CronError(
      CRON_OWNER_BUSY_CODE,
      '专属会话正忙（同 Story 当前有在途 ACP 操作），请稍后重试。',
      409,
    )
  }
  return { release: result.release, setSessionId: result.setSessionId }
}

/**
 * 通过共享连接所有者执行一次定时巡检的 `session/resume` + `session/prompt`：
 * 期间持有实例忙锁并登记定时巡检占用标记（供 `writerOwner === 'cron'` 与双向 `409` 裁决），同时刷新连接最后激活会话。
 */
async function runCronPromptViaConnectionOwner(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'>,
  storyId: string,
  ownerSessionId: string,
  prompt: string,
  acpChannel: CronAcpChannel & {
    connectionOwner: NonNullable<CronAcpChannel['connectionOwner']>
  },
  operation: 'prime' | 'dispatch',
  promptRequestId?: string,
): Promise<Record<string, unknown>> {
  const { connectionOwner } = acpChannel
  const busyLease = acquireCronBusyLease(storyId, ownerSessionId, operation, acpChannel)
  busyLease.setSessionId(ownerSessionId)
  const endCron = connectionOwner.beginCronSession?.(storyId, ownerSessionId)
  try {
    return await connectionOwner.withConnection(
      storyId,
      async (connectionId) => {
        await acpJsonRpc(
          api,
          service.port,
          connectionId,
          'session/resume',
          { sessionId: ownerSessionId, cwd: service.cwd },
          undefined,
          ACP_DISPATCH_TIMEOUT_MS,
        )
        connectionOwner.setActiveSession?.(storyId, ownerSessionId)
        return acpJsonRpc(
          api,
          service.port,
          connectionId,
          'session/prompt',
          { sessionId: ownerSessionId, prompt: [{ type: 'text', text: prompt }] },
          promptRequestId,
          ACP_DISPATCH_TIMEOUT_MS,
        )
      },
      service,
      { sessionId: ownerSessionId },
    )
  } finally {
    endCron?.()
    busyLease.release()
  }
}

/** 异步直发派发占用的 writer 被占用时抛出的冲突错误码 */
export const CRON_OWNER_BUSY_CODE = 'CRON_OWNER_BUSY'

/**
 * 通过 ACP 异步直发一条提示词到专属会话（session/resume + session/prompt）。
 *
 * 注入 `acpChannel.connectionOwner` 时，先检查 `isStoryBusy` 让路给在途交互轮次，再复用
 * `connectionOwner.withConnection`（`session/prompt` 不可自动重放）发送 `session/resume` → `session/prompt`，
 * 不再自行 `POST /acp/connect`、`initialize` 或 `DELETE /acp`；
 * 未注入时保留原有临时连接流程（兼容孤立单测）。
 * 不取消其它会话的生成、不创建 Job、不兜底主会话。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务（端口、cwd 与可选 storyId）
 * @param ownerSessionId 专属归属会话 ID
 * @param prompt 提示词文本
 * @param acpChannel 可选共享 ACP 通道与忙守卫
 * @returns 直发完成后的 session/prompt result
 * @throws Error | CronError ACP 失败或同 Story 在途忙时抛出
 */
export async function dispatchPromptViaAcp(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'> & { storyId?: string },
  ownerSessionId: string,
  prompt: string,
  acpChannel?: CronAcpChannel,
): Promise<Record<string, unknown>> {
  const storyId = resolveStoryId(service, acpChannel)
  assertStoryAcpAvailable(storyId, acpChannel)
  if (acpChannel?.connectionOwner) {
    if (!storyId) {
      throw new Error('使用共享 ACP 连接直发专属会话时缺少 storyId。')
    }
    return runCronPromptViaConnectionOwner(
      api,
      service,
      storyId,
      ownerSessionId,
      prompt,
      { ...acpChannel, connectionOwner: acpChannel.connectionOwner },
      'dispatch',
    )
  }

  const connectPayload = await api.request(service.port, '/api/v1/acp/connect', 'POST', {})
  const connectionId = extractAcpConnectionId(connectPayload)
  if (!connectionId) {
    throw new Error('ACP connect 未返回 connectionId，无法直发专属会话。')
  }
  let promptResult: Record<string, unknown> = {}
  try {
    // 1) initialize：交换协议版本与客户端能力
    await acpJsonRpc(
      api,
      service.port,
      connectionId,
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'DevTaskConsole', version: '1.0.0' },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      },
      undefined,
      ACP_DISPATCH_TIMEOUT_MS,
    )
    // 2) session/resume：恢复专属会话运行态（必须带 cwd）
    await acpJsonRpc(
      api,
      service.port,
      connectionId,
      'session/resume',
      { sessionId: ownerSessionId, cwd: service.cwd },
      undefined,
      ACP_DISPATCH_TIMEOUT_MS,
    )
    // 3) session/prompt：发送提示词，等待本次生成结束
    promptResult = await acpJsonRpc(
      api,
      service.port,
      connectionId,
      'session/prompt',
      { sessionId: ownerSessionId, prompt: [{ type: 'text', text: prompt }] },
      undefined,
      ACP_DISPATCH_TIMEOUT_MS,
    )
  } finally {
    // 4) 断开连接释放 writer；断开失败不覆盖主流程结果
    try {
      await api.request(service.port, '/api/v1/acp', 'DELETE', undefined, {
        timeoutMs: ACP_REQUEST_TIMEOUT_MS,
        headers: { 'acp-connection-id': connectionId },
      })
    } catch {
      // 仅记日志语义：临时连接断开失败不影响直发结果
    }
  }
  return promptResult
}

/**
 * 解析定时巡检 ACP 操作所属的 storyId（显式配置优先，其次服务对象自带）。
 */
function resolveStoryId(
  service: { storyId?: string },
  acpChannel?: CronAcpChannel,
): string | undefined {
  return acpChannel?.storyId ?? service.storyId
}

/**
 * 校验指定 Story 当前无交互式 ACP 在途轮次；存在在途轮次时抛出 409 `CRON_OWNER_BUSY`。
 */
function assertStoryAcpAvailable(storyId: string | undefined, acpChannel?: CronAcpChannel): void {
  if (storyId && acpChannel?.isStoryBusy?.(storyId)) {
    throw new CronError(
      CRON_OWNER_BUSY_CODE,
      '专属会话正忙（该 Story 当前有交互式 ACP 对话在途），请稍后重试。',
      409,
    )
  }
}

/**
 * 探测 Story 实例上指定会话的 ACP writer 是否被占用。
 *
 * 只读 `GET /api/v1/sessions/live`：当该实例当前活会话就是目标专属会话且 `writerOccupied=true` 时视为占用；
 * 其它会话被占用或接口不可用时返回 false（不阻断直发，由 resume/prompt 的 409 兜底）。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务（端口）
 * @param ownerSessionId 专属归属会话 ID
 * @returns 目标专属会话是否正被占用
 */
export async function isCronOwnerSessionBusy(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port'>,
  ownerSessionId: string,
): Promise<boolean> {
  try {
    const payload = await api.request(service.port, '/api/v1/sessions/live', 'GET')
    const record = isRecord(payload) ? payload : {}
    const data = isRecord(record.data) ? record.data : record
    const liveSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined
    return liveSessionId === ownerSessionId && data.writerOccupied === true
  } catch {
    return false
  }
}

/**
 * 从 ACP connect 响应中取出连接 ID，兼容裸字段与 `data` 包装。
 * @param payload 上游响应
 * @returns 连接 ID；无法识别时返回 undefined
 */
export function extractAcpConnectionId(payload: unknown): string | undefined {
  const record = isRecord(payload) ? payload : undefined
  const data = record && isRecord(record.data) ? record.data : undefined
  const connectionId = record?.connectionId ?? data?.connectionId
  return typeof connectionId === 'string' && connectionId ? connectionId : undefined
}

/**
 * 从 session/new 的 result 中取出会话 ID。
 * @param result JSON-RPC result 对象
 * @returns 会话 ID；无法识别时返回 undefined
 */
export function extractAcpSessionId(
  result: Record<string, unknown> | undefined,
): string | undefined {
  if (!result) return undefined
  const sessionId = result.sessionId
  if (typeof sessionId === 'string' && sessionId) return sessionId
  const data = result.data
  if (isRecord(data) && typeof data.sessionId === 'string' && data.sessionId) return data.sessionId
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
