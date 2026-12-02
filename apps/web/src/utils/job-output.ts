/**
 * Job 实时输出（SSE 原始流）解析工具。
 * 只保留「用户输入」「助手输出」「系统通知」三类消息，其余（工具调用/结果、
 * keepalive、session-meta、file-history-snapshot 等）全部过滤，避免噪音干扰。
 * 助手文本中嵌着的 <teammate-message> 标签块会被拆成独立的 system 消息。
 */

/** 一条可展示的对话消息 */
export interface JobOutputMessage {
  /** 消息角色：user=用户输入，assistant=助手输出，system=框架系统通知 */
  role: 'user' | 'assistant' | 'system'
  /** 消息正文（已拼接所有文本片段；system 消息为通知正文） */
  text: string
  /** 系统通知摘要（来自 teammate-message 的 summary 属性），仅 system 角色有值 */
  summary?: string
  /** 消息时间戳（毫秒），解析失败时为 null */
  timestamp: number | null
}

/** teammate-message 标签块匹配（含属性与成对正文，忽略大小写） */
const TEAMMATE_MESSAGE_RE = /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message\s*>/gi

/**
 * 从属性串里提取指定属性值（支持单引号/双引号）。
 * @param attrs 标签属性字符串，如 ' teammate_id="system" summary="xxx"'
 * @param name 属性名
 * @returns 属性值，未找到时返回空字符串
 */
function readAttr(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(attrs)
  return match ? match[2].trim() : ''
}

/**
 * 把一段助手文本拆成「普通文本 + 系统通知」的按序消息列表。
 * - <teammate-message> 块 → system 消息（summary 取 summary 属性，text 取正文）
 * - 块外残留文本 → 原角色的普通消息
 * 无正文的通知块被忽略，不产出空消息。
 * @param text 原始助手文本
 * @param role 原始角色（user / assistant）
 * @param timestamp 消息时间戳
 * @returns 按文本出现顺序排列的消息数组
 */
function splitTeammateMessages(
  text: string,
  role: 'user' | 'assistant',
  timestamp: number | null,
): JobOutputMessage[] {
  const messages: JobOutputMessage[] = []
  let cursor = 0

  for (const match of text.matchAll(TEAMMATE_MESSAGE_RE)) {
    const index = match.index ?? 0
    // 块前残留的普通文本
    const before = text.slice(cursor, index).trim()
    if (before) messages.push({ role, text: before, timestamp })
    // 通知块本身
    const summary = readAttr(match[1], 'summary')
    const body = match[2].trim()
    if (body)
      messages.push({ role: 'system', text: body, ...(summary ? { summary } : {}), timestamp })
    cursor = index + match[0].length
  }

  // 最后一段残留文本
  const after = text.slice(cursor).trim()
  if (after) messages.push({ role, text: after, timestamp })
  return messages
}

/**
 * 解析单条 SSE data 的 JSON，提取用户/助手/系统消息。
 * @param raw data: 行之后的 JSON 字符串
 * @returns 解析出的消息数组；不是目标类型或解析失败时返回空数组
 */
function parseEvent(raw: string): JobOutputMessage[] {
  let event: Record<string, unknown>
  try {
    event = JSON.parse(raw) as Record<string, unknown>
  } catch {
    // 流传输中被截断的半块 JSON，忽略即可（下一批会带完整块）
    return []
  }

  // 只处理 message 类型，且角色必须是 user / assistant
  if (event.type !== 'message') return []
  const role = event.role
  if (role !== 'user' && role !== 'assistant') return []

  // content 中可能有多个文本片段，取所有 text 字段拼接
  const content = Array.isArray(event.content) ? event.content : []
  const joined = content
    .map((item) => {
      if (typeof item !== 'object' || item === null) return ''
      const part = (item as Record<string, unknown>).text
      return typeof part === 'string' ? part : ''
    })
    .join('\n')
    .trim()

  if (!joined) return []

  const timestamp = typeof event.timestamp === 'number' ? event.timestamp : null
  return splitTeammateMessages(joined, role, timestamp)
}

/**
 * 把 SSE 原始文本解析为可展示的对话列表。
 * 每个 SSE 事件以空行（\n\n）分隔，data 行以 "data: " 开头。
 * @param raw 原始 SSE 文本（jobOutput 的累加字符串）
 * @returns 按时间顺序排列的用户/助手/系统消息数组
 */
export function parseJobOutput(raw: string): JobOutputMessage[] {
  if (!raw) return []
  const messages: JobOutputMessage[] = []
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLine = block.split(/\r?\n/).find((line) => line.startsWith('data: '))
    if (!dataLine) continue
    messages.push(...parseEvent(dataLine.slice('data: '.length)))
  }
  return messages
}
