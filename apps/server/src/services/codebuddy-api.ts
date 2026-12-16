export class CodeBuddyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'CodeBuddyApiError'
  }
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
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<unknown> {
    const response = await fetch(this.url(port, path), {
      method,
      headers: {
        accept: 'application/json',
        'X-CodeBuddy-Request': '1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok)
      throw new CodeBuddyApiError(
        response.status,
        `CodeBuddy request failed with HTTP ${response.status}.`,
      )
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
    lastEventId?: string,
  ): Promise<Response> {
    const response = await fetch(this.url(port, path), {
      headers: {
        accept: 'text/event-stream',
        'X-CodeBuddy-Request': '1',
        ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
      },
      redirect: 'error',
      signal,
    })
    if (!response.ok)
      throw new CodeBuddyApiError(
        response.status,
        `CodeBuddy stream failed with HTTP ${response.status}.`,
      )
    return response
  }

  private url(port: number, path: string): string {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !path.startsWith('/api/v1/')) {
      throw new Error('Invalid CodeBuddy proxy target.')
    }
    return `http://127.0.0.1:${port}${path}`
  }
}
