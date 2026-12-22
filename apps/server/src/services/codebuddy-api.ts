export class CodeBuddyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'CodeBuddyApiError'
  }
}

/**
 * 解包 CodeBuddy `{ data: ... }` 通用响应外壳；无外壳时返回原对象。
 * @param payload 上游原始响应
 * @returns 拆包后的对象或原始值
 */
export function unwrapCodeBuddyData(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload
  const record = payload as Record<string, unknown>
  return 'data' in record && record.data !== undefined ? record.data : payload
}

/**
 * 解包会话列表响应（`GET /api/v1/sessions`）。
 * 兼容 `{ data: { sessions: [...] } }`、`{ sessions: [...] }` 与裸数组。
 * @param payload 上游原始响应
 * @returns 会话数组；无法识别时返回 undefined
 */
export function extractSessionList(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload
  if (typeof payload !== 'object' || payload === null) return undefined
  const unwrapped = unwrapCodeBuddyData(payload)
  if (Array.isArray(unwrapped)) return unwrapped
  if (typeof unwrapped !== 'object' || unwrapped === null) return undefined
  const sessions = (unwrapped as Record<string, unknown>).sessions
  return Array.isArray(sessions) ? sessions : undefined
}

/**
 * 解包会话置顶 ID 列表（`GET/PUT /api/v1/sessions/pins`）。
 * @param payload 上游原始响应
 * @returns 置顶会话 ID 字符串数组；缺省时返回空数组
 */
export function extractSessionPins(payload: unknown): string[] {
  const unwrapped = unwrapCodeBuddyData(payload)
  if (Array.isArray(unwrapped)) {
    return unwrapped.filter((item): item is string => typeof item === 'string')
  }
  if (typeof unwrapped !== 'object' || unwrapped === null) return []
  const pinned = (unwrapped as Record<string, unknown>).pinned
  if (!Array.isArray(pinned)) return []
  return pinned.filter((item): item is string => typeof item === 'string')
}

/**
 * 比较两个工作目录是否指向同一项目（Windows 大小写不敏感、分隔符统一为正斜杠）。
 * 上游会话列表按 cwd 精确匹配，而 ACP session/new 写入的 cwd 在 Windows 上可能为小写盘符，
 * 导致按 cwd 查询漏掉新建会话；用本比较兼容大小写与分隔符差异。
 * @param left 左侧路径
 * @param right 右侧路径
 * @returns 指向同一项目时返回 true
 */
export function sameWorkspacePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  const normalize = (value: string): string => {
    const replaced = value.replace(/\\/g, '/').replace(/\/+$/, '')
    return replaced.toLowerCase()
  }
  return normalize(left) === normalize(right)
}

export interface CodeBuddyRequestOptions {
  /** 单次超时（毫秒）；缺省用实例默认值 */
  timeoutMs?: number
  /** 附加请求头（如 `acp-connection-id`） */
  headers?: Record<string, string>
  /**
   * 覆盖默认的 `Accept`（默认 `application/json`）。
   * `POST /api/v1/acp` 的真实实例要求同时接受 `application/json` 与 `text/event-stream`，否则回 406。
   */
  accept?: string
}

export interface CodeBuddyStreamOptions {
  /** HTTP 方法；默认 GET，ACP 请求需传 POST */
  method?: 'GET' | 'POST'
  /** 可选 JSON 请求体（用于 `POST /api/v1/acp`） */
  body?: unknown
  /** 断线重连游标 */
  lastEventId?: string
  /** 附加请求头（如 `acp-connection-id`） */
  headers?: Record<string, string>
}

export class CodeBuddyApi {
  /**
   * @param defaultTimeoutMs 实例默认超时；默认 30s。ScheduledTaskClient 等封装调用方不传单次超时时用它，
   * runtime 快照链路注入 3s 实例以封顶首屏等待
   */
  constructor(private readonly defaultTimeoutMs = 30_000) {}

  /**
   * 发起一次 CodeBuddy HTTP 请求。
   * @param port 实例端口
   * @param path 请求路径
   * @param method HTTP 方法
   * @param body 可选请求体
   * @param timeoutMs 可选单次超时；缺省时用实例默认值
   * @returns 解析后的响应
   */
  async request(
    port: number,
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: unknown,
    timeoutMsOrOptions: number | CodeBuddyRequestOptions = this.defaultTimeoutMs,
  ): Promise<unknown> {
    const options: CodeBuddyRequestOptions =
      typeof timeoutMsOrOptions === 'number'
        ? { timeoutMs: timeoutMsOrOptions }
        : timeoutMsOrOptions
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const response = await fetch(this.url(port, path), {
      method,
      headers: {
        accept: options.accept ?? 'application/json',
        'X-CodeBuddy-Request': '1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.headers ?? {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const upstreamDetail = await readErrorMessage(response)
      throw new CodeBuddyApiError(
        response.status,
        upstreamDetail
          ? `CodeBuddy request failed with HTTP ${response.status}: ${upstreamDetail}`
          : `CodeBuddy request failed with HTTP ${response.status}.`,
      )
    }
    // 删除类接口（如 DELETE /scheduled-tasks/{id}）返回 204 且没有响应体
    if (response.status === 204) return undefined
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      try {
        return (await response.json()) as unknown
      } catch {
        throw new CodeBuddyApiError(502, 'CodeBuddy returned invalid JSON.')
      }
    }
    const text = await response.text()
    return text.length > 0 ? text : undefined
  }

  async openStream(
    port: number,
    path: string,
    signal: AbortSignal,
    lastEventIdOrOptions?: string | CodeBuddyStreamOptions,
  ): Promise<Response> {
    const options: CodeBuddyStreamOptions =
      typeof lastEventIdOrOptions === 'string'
        ? { lastEventId: lastEventIdOrOptions }
        : (lastEventIdOrOptions ?? {})
    const method = options.method ?? 'GET'
    const response = await fetch(this.url(port, path), {
      method,
      headers: {
        accept: 'text/event-stream',
        'X-CodeBuddy-Request': '1',
        ...(options.lastEventId ? { 'Last-Event-ID': options.lastEventId } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.headers ?? {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: 'error',
      signal,
    })
    if (!response.ok) {
      const upstreamDetail = await readErrorMessage(response)
      throw new CodeBuddyApiError(
        response.status,
        upstreamDetail
          ? `CodeBuddy stream failed with HTTP ${response.status}: ${upstreamDetail}`
          : `CodeBuddy stream failed with HTTP ${response.status}.`,
      )
    }
    return response
  }

  private url(port: number, path: string): string {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !path.startsWith('/api/v1/')) {
      throw new Error('Invalid CodeBuddy proxy target.')
    }
    return `http://127.0.0.1:${port}${path}`
  }
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim()
    if (!text) return undefined
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const errorObj = parsed.error
      if (typeof errorObj === 'object' && errorObj !== null && 'message' in errorObj) {
        const msg = (errorObj as Record<string, unknown>).message
        if (typeof msg === 'string' && msg.trim()) return msg.trim()
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return parsed.message.trim()
      }
    } catch {
      // 非 JSON 响应则退回纯文本片段
    }
    return text.slice(0, 200)
  } catch {
    return undefined
  }
}
