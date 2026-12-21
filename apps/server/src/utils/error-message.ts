/**
 * 把未知错误转为可读文本。
 * @param error 捕获的错误
 * @returns 错误信息字符串
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
