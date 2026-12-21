/**
 * 按键串行执行异步操作：同一键的后续操作必须等待前一个操作 settle 后才执行。
 * @param queues 每个键对应的队尾 Promise（由调用方持有）
 * @param key 串行键
 * @param operation 实际执行的操作
 * @returns 操作结果
 */
export async function runSerialized<K, T>(
  queues: Map<K, Promise<void>>,
  key: K,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent
  })
  const tail = previous.then(() => current)
  queues.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (queues.get(key) === tail) queues.delete(key)
  }
}
