import { resolve } from 'node:path'

/**
 * 把路径规范化为比较/队列键形式：解析为绝对路径，Windows 上忽略大小写。
 * @param path 原始路径
 * @returns 规范化后的绝对路径
 */
export function normalizePathKey(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
