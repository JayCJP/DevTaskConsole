import { randomUUID } from 'node:crypto'
import type { Cron } from '@devtask/shared'
import type { CronTaskMapping } from '../../aggregator/cron-data.js'
import type { CodeBuddyApi } from '../codebuddy-api.js'
import type { ScheduledTaskClient } from '../scheduled-tasks.js'
import type { StoryService } from '../story-service-supervisor.js'

/** 控制台创建专属会话时的临时名前缀（任务与映射写入成功前使用） */
export const CRON_OWNER_TEMP_PREFIX = '_creating-'

/** 控制台创建专属会话并落库成功后的最终名前缀 */
export const CRON_OWNER_NAME_PREFIX = 'cron-'

/** 每次 ACP 请求的超时时间（毫秒） */
const ACP_REQUEST_TIMEOUT_MS = 15_000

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
 * @param taskId 定时任务 ID
 * @returns 形如 `cron-{taskId}` 的展示名
 */
export function cronOwnerSessionName(taskId: string): string {
  return `${CRON_OWNER_NAME_PREFIX}${taskId}`
}

/**
 * 通过 Story 服务的 ACP 通道新建一个会话（控制台专属会话的唯一来源）。
 *
 * 流程严格按协议顺序：`POST /api/v1/acp/connect` 取连接凭证 → `initialize` →
 * `session/new`（带 cwd 与 `mcpServers: []`）→ `DELETE /api/v1/acp` 断开临时连接。
 * 无论成功还是失败，临时连接都会在 finally 中断开，避免占用 writer。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务（提供端口与 cwd）
 * @returns 新会话 ID
 * @throws Error ACP 连接或 session/new 未能返回 sessionId 时抛出
 */
export async function createSessionViaAcp(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'>,
): Promise<string> {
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
      await api.request(service.port, '/api/v1/acp', 'DELETE', undefined, ACP_REQUEST_TIMEOUT_MS)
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
 * 控制台看门：为定时任务新建一个专属会话并设定临时名（`_creating-{uuid}`）。
 * 最终重命名为 `cron-{taskId}` 要等任务与映射写入成功后再做（见 {@link renameCronOwnerSession}）。
 * @param api CodeBuddy 原始 API 客户端
 * @param service 运行中的 Story 服务
 * @param client 定时任务客户端（负责会话重命名）
 * @returns 新会话 ID 与临时名
 */
export async function ensureCronOwnerSession(
  api: Pick<CodeBuddyApi, 'request'>,
  service: Pick<StoryService, 'port' | 'cwd'>,
  client: Pick<ScheduledTaskClient, 'renameSession'>,
): Promise<{ ownerSessionId: string; tempName: string }> {
  const ownerSessionId = await createSessionViaAcp(api, service)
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
 * @param client 定时任务客户端（负责会话重命名）
 * @param service 运行中的 Story 服务
 * @param ownerSessionId 专属会话 ID
 * @param taskId 定时任务 ID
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
 * @param client 定时任务客户端（负责会话删除）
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
): Promise<Record<string, unknown>> {
  void connectionId
  // 所有 ACP JSON-RPC 请求走 CodeBuddyApi.request，由统一客户端负责 HTTP 细节与错误映射
  const response = await api.request(
    port,
    '/api/v1/acp',
    'POST',
    { jsonrpc: '2.0', id: requestId, method, params },
    ACP_REQUEST_TIMEOUT_MS,
  )
  const result = extractAcpResult(response, method, requestId)
  return result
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
