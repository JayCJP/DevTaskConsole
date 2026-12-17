/**
 * 助手正文中的「工具结果回显」识别与结构化拆分。
 *
 * 背景：模型有时不把只读工具结果汇总成自然语言，而是把每一条 tool result 原文
 * 以 `工具名：[{"type":"text","text":"..."}]` 的形式写进正文。这类文本含单条数万字符的
 * 无空白 JSON 串，直接走 Markdown 会把气泡撑出横向滚动条、破坏排版。这里识别这种
 * 回显并把每一条拆成独立的「工具名 + JSON」片段，供结果块渲染成可折叠的凹陷区，
 * 既保留原始信息，又不让长 JSON 破坏页面布局。
 */

/** 单条工具结果回显：工具名 + 原始 JSON 文本 */
export interface ToolResultDumpEntry {
  /** 工具名（回显行冒号前的标识符） */
  toolName: string
  /** 该条结果的原始文本（含 JSON 数组结构） */
  raw: string
}

/** 匹配「工具名：[{"type":"text"...}]」整行的正则：标识符 + 中英文冒号 + JSON 数组 */
const TOOL_RESULT_LINE = /^\s*([A-Za-z_][\w.-]*)\s*[：:]\s*(\[\{[\s\S]*\}\])\s*$/

/**
 * 判断一段正文是否整体是「工具结果回显」（至少有一条回显行，且非空行都符合该格式）。
 *
 * 只识别整段都是回显的情况，避免把正常叙述中偶发的一行 JSON 误判；普通 Markdown、
 * 空文本返回 false。
 *
 * @param text 助手正文
 * @returns 整段是工具结果回显返回 true
 */
export function isToolResultDump(text: string): boolean {
  if (!text || typeof text !== 'string') return false
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return false
  return lines.every((line) => TOOL_RESULT_LINE.test(line))
}

/**
 * 把工具结果回显正文拆成结构化的「工具名 + JSON」条目。
 * 调用前应使用 isToolResultDump 确认格式。
 *
 * @param text 助手正文（工具结果回显格式）
 * @returns 拆分后的条目数组
 */
export function parseToolResultDump(text: string): ToolResultDumpEntry[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = TOOL_RESULT_LINE.exec(line)
      if (!match) return null
      return { toolName: match[1], raw: match[2] }
    })
    .filter((entry): entry is ToolResultDumpEntry => entry !== null)
}
