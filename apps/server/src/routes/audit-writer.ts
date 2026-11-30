import type { AuditAction } from '@devtask/shared'
import type { AuditLog } from '../services/audit-log.js'

/** 审计包装选项 */
export interface WriteAuditOptions<T> {
  /** 审计流水 */
  audit: AuditLog
  /** 审计动作名 */
  action: AuditAction
  /** 动作目标标识 */
  target: string
  /** 成功后的状态快照：固定值，或由成功结果计算（如从上游响应解析出的构建号） */
  afterSuccess?: Record<string, unknown> | ((result: T) => Record<string, unknown>)
  /** 失败后的状态快照：固定值，通常只含请求侧已知的字段 */
  afterFailure?: Record<string, unknown>
  /** 上游抛出的不是 Error 实例时使用的兜底文案（如"触发构建失败。"） */
  fallbackMessage?: string
  /** 实际执行的上游写操作（含对结果的处理）；抛出即视为失败 */
  run: () => Promise<T>
}

/**
 * 提取错误文案。
 * @param error 原始错误
 * @param fallback 非 Error 实例时的兜底文案
 * @returns 错误文案
 */
export function errorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error) return error.message
  return fallback ?? String(error)
}

/**
 * 把成功快照解析为具体对象。
 * @param after 固定值或计算函数
 * @param result 上游操作结果
 * @returns 状态快照，未提供时返回 undefined
 */
function resolveAfter<T>(
  after: WriteAuditOptions<T>['afterSuccess'],
  result: T,
): Record<string, unknown> | undefined {
  if (typeof after === 'function') return after(result)
  return after
}

/**
 * 包裹一次不可逆写操作：无论成功失败都写审计。
 *
 * - 成功：`result: 'succeeded'`，`after` 取 afterSuccess（固定值或由结果计算）
 * - 失败：`result: 'failed'` + `error`，`after` 取 afterFailure
 *
 * 审计写失败一律吞掉——审计是旁路，不能反过来让已成功的业务操作报错；
 * 失败分支在写完审计后把原始错误原样抛出，由路由层映射为响应。
 *
 * @param options 见 WriteAuditOptions
 * @returns 上游操作的结果
 * @throws 原样抛出上游错误
 */
export async function withWriteAudit<T>(options: WriteAuditOptions<T>): Promise<T> {
  const { audit, action, target, run } = options
  try {
    const result = await run()
    const after = resolveAfter(options.afterSuccess, result)
    await audit
      .record({
        action,
        target,
        reversible: false,
        result: 'succeeded',
        ...(after ? { after } : {}),
      })
      .catch(() => undefined)
    return result
  } catch (error) {
    await audit
      .record({
        action,
        target,
        reversible: false,
        result: 'failed',
        error: errorMessage(error, options.fallbackMessage),
        ...(options.afterFailure ? { after: options.afterFailure } : {}),
      })
      .catch(() => undefined)
    throw error
  }
}
