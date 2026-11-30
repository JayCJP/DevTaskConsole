/**
 * 带"读缓存 → 未命中回源 → 按条件写盘"三段式 provider 的通用包装。
 *
 * 适用于 board / candidates 这类「命中即返回，刷新靠 force 穿透」的只读数据源。
 * 不设 TTL：只要缓存文件存在且合法就一直命中；数据更新完全靠 force 穿透重建。
 *
 * 不适用于 snapshot：它的 provider 即使命中也要回源构建（只是复用缓存段），
 * 且按 rebuilt 标记决定是否写盘，与三段式不同构。
 */

/** 通用缓存 provider 选项；`force` 约定为最后一个参数 */
export interface CachedProviderOptions<TArgs extends unknown[], TResult> {
  /** 缓存标签，用于写盘失败日志（如 "board cache"） */
  label: string
  /** 同步读缓存；返回 undefined 表示未命中 */
  read: (...args: TArgs) => TResult | undefined
  /** 异步写缓存；抛错仅记日志降级，不阻断返回 */
  write: (result: TResult, ...args: TArgs) => Promise<void>
  /** 回源构建 */
  build: (...args: TArgs) => Promise<TResult>
  /** 业务参数个数（即 TArgs 的长度）。用于在运行期把 force 从参数列表末尾剥离——
   *  不能靠"最后一个参数是否为 true"判断，因为业务参数本身也可能取布尔值 */
  arity: number
  /** 结果是否可缓存；缺省一律缓存。用于跳过失败结果（如 board.ok=false）或空结果 */
  shouldCache?: (result: TResult) => boolean
  /** 写盘失败时的日志回调 */
  logError?: (message: string) => void
}

/**
 * 构造带缓存的只读 provider。
 * @param options 见 CachedProviderOptions
 * @returns 带缓存的 provider：业务参数后面追加可选的 `force`，为 true 时跳过读缓存直接回源并写盘
 */
export function createCachedProvider<TArgs extends unknown[], TResult>(
  options: CachedProviderOptions<TArgs, TResult>,
): (...args: [...TArgs, force?: boolean]) => Promise<TResult> {
  return async (...allArgs: [...TArgs, force?: boolean]) => {
    // 按 arity 切分：前 arity 个是业务参数，其余（最多一个）是 force
    const args = allArgs.slice(0, options.arity) as TArgs
    const force = allArgs.length > options.arity && allArgs[options.arity] === true
    if (!force) {
      const hit = options.read(...args)
      if (hit !== undefined) return hit
    }
    const result = await options.build(...args)
    if (options.shouldCache?.(result) ?? true) {
      try {
        await options.write(result, ...args)
      } catch (error) {
        options.logError?.(
          `Failed to write ${options.label}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return result
  }
}
