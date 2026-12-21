/**
 * 按键串行执行异步操作：同一队列键的后续操作必须等待前一个操作 settle 后才执行。
 *
 * 队列键只用于标识互斥域，本身不参与业务逻辑：相同键（严格相等或 Map 的 SameValueZero）
 * 的操作按发起顺序逐个执行，不同键的操作互不等待。调用方持有 `queuesByKey` Map，
 * 本函数在队列排空后自动清理对应键，避免 Map 无限增长。
 *
 * @typeParam Key 队列键类型（用于区分互斥域，例如需求 ID、规范化根目录）
 * @typeParam Result 操作返回值类型
 * @param queuesByKey 每个队列键对应的队尾 Promise（由调用方持有，通常为实例私有字段）
 * @param serialKey 本次操作所属的串行键（相同键的操作互斥）
 * @param operation 实际执行的异步操作；其结果或异常原样返回给调用方
 * @returns 操作结果
 */
export async function runSerialized<Key, Result>(
  queuesByKey: Map<Key, Promise<void>>,
  serialKey: Key,
  operation: () => Promise<Result>,
): Promise<Result> {
  const previous = queuesByKey.get(serialKey) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent
  })
  // 队尾链：必须等前一个操作 settle 且当前操作结束后才轮到下一个等待者
  const tail = previous.then(() => current)
  queuesByKey.set(serialKey, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    // 仅当自己仍是队尾时清理，避免误删后来者写入的队尾 Promise
    if (queuesByKey.get(serialKey) === tail) queuesByKey.delete(serialKey)
  }
}
