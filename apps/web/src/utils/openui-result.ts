/**
 * 助手正文的 OpenUI Lang 兜底识别工具。
 *
 * 背景：后端只对展示类只读工具结果发射 `content_block(openui-lang)`；模型自行输出的
 * OpenUI Lang 叙述文本仍走 `text_delta` 进入 `message.content`。本工具在前端渲染前识别
 * 这类正文，决定是否改走 OpenUI Renderer，避免语法原文（`root = Text(...)`）泄漏到 Markdown 气泡。
 *
 * 判定口径：仅当整段文本是「完整程序」时才返回 true——以 `root =` 开头、能被白名单库
 * 解析器解析出非空 root、且无截断/校验错误。普通 Markdown 与半截流式文本一律返回 false。
 */
import { createParser } from '@openuidev/lang-core'
import { openuiLibrary } from '../lib/openui/library'

/** 复用同一份白名单 schema 构造解析器，避免每次调用重复生成 */
const openUiParser = createParser(openuiLibrary.toJSONSchema())

/**
 * 判断一段助手正文是否为完整的 OpenUI Lang 程序。
 *
 * 只在「整段文本以 root = 开头且解析出完整 root（无截断、无校验错误）」时返回 true，
 * 从而避免把普通 Markdown 或半截流式文本误判为 OpenUI 语法；解析异常一律视为非 OpenUI 内容。
 *
 * @param text 待判定的助手正文（可能来自 content block 或 message.content 兜底）
 * @returns 是完整 OpenUI Lang 程序返回 true，否则 false
 */
export function looksLikeOpenUiLangProgram(text: string): boolean {
  if (!text || typeof text !== 'string') return false

  const trimmed = text.trim()
  // 必须是以 root 赋值开头的完整程序；普通 Markdown / 叙述文本不会满足
  if (!/^root\s*=/.test(trimmed)) return false

  try {
    const result = openUiParser.parse(trimmed)
    return result.root !== null && !result.meta.incomplete && result.meta.errors.length === 0
  } catch {
    // 半截程序、语法错误或解析器异常都不视为完整程序
    return false
  }
}
