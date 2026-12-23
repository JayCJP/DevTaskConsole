/**
 * ACP 通知流（GET /acp）的 NDJSON / SSE 分帧解析器：把逐行到达的文本还原为 data 载荷，
 * 供通知通道在识别到完整载荷后解析 JSON-RPC `session/update`。
 */
import { isRecord } from '@devtask/shared'

/** 单条通知流连接的分帧状态：帧模式与未闭合帧内已收集的 data 行 */
export interface NotifyLineState {
  mode: 'unknown' | 'ndjson' | 'sse'
  pending: string[]
}

/**
 * 处理通知流的一行：SSE（空行分帧）或 NDJSON（每行一条）都能处理。
 * - SSE 空行：把已收集的 data 行以换行拼接成载荷交给回调；
 * - 注释 / event: / id: / retry: 行忽略；首条 data 行按 NDJSON 直接交出；
 * - 处于 SSE 帧内时继续收集 data 行，待空行时交出。
 * @param state 当前连接的分帧状态（原地更新）
 * @param rawLine 原始行（不含行尾换行；可能带 `\r`）
 * @param onPayload 收到完整 data 载荷时的回调
 * @returns 无返回值
 */
export function consumeNotifyLine(
  state: NotifyLineState,
  rawLine: string,
  onPayload: (payload: string) => void,
): void {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  if (line === '') {
    if (state.pending.length > 0) {
      const payload = state.pending.join('\n')
      state.pending = []
      onPayload(payload)
    }
    if (state.mode === 'unknown') state.mode = 'sse'
    return
  }
  if (
    line.startsWith(':') ||
    line.startsWith('event:') ||
    line.startsWith('id:') ||
    line.startsWith('retry:') ||
    !line.startsWith('data:')
  ) {
    return
  }
  const value = line.slice('data:'.length).trimStart()
  if (state.mode === 'ndjson' || (state.mode === 'unknown' && state.pending.length === 0)) {
    state.mode = 'ndjson'
    onPayload(value)
    return
  }
  state.mode = 'sse'
  state.pending.push(value)
}

/**
 * 解析一条通知流 data 载荷为 JSON-RPC `session/update` 的更新体与会话 ID。
 * 空载荷、`[DONE]`、损坏帧与非 `session/update` 消息一律忽略。
 * @param payload data 载荷
 * @returns 解析出的会话 ID 与更新体；不可用返回 undefined
 */
export function parseNotificationUpdate(
  payload: string,
): { sessionId: string; update: Record<string, unknown> } | undefined {
  const text = payload.trim()
  if (!text || text === '[DONE]') return undefined
  let message: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) return undefined
    message = parsed
  } catch {
    // 心跳注释 / 损坏帧：忽略，不影响后续行
    return undefined
  }
  if (message.method !== 'session/update') return undefined
  const params = isRecord(message.params) ? message.params : undefined
  const update = params && isRecord(params.update) ? params.update : undefined
  const sessionId =
    typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : ''
  if (!update || !sessionId) return undefined
  return { sessionId, update }
}
