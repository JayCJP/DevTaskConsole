import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * JSON 文件缓存的公共底座。
 *
 * 封装两类横切逻辑，供 board / candidates / snapshot 三种缓存共用：
 * 1. `readFileRaw`：同步读取并 JSON.parse，任何异常（文件不存在、JSON 损坏）一律返回 undefined——
 *    缓存是加速手段，绝不让坏缓存阻断业务接口。
 * 2. `writeFileAtomic`：串行化 + 临时文件 + rename 原子替换。串行化避免并发写坏同一文件；
 *    原子替换保证读方永远看不到写了一半的文件。rename 失败时清理残留临时文件并把原错误抛出。
 *
 * 子类只需提供 schema 校验与 key 寻址，不必重复这些 I/O 细节。
 */
export abstract class JsonFileCache {
  private queue: Promise<void> = Promise.resolve()

  /** 缓存文件绝对路径；由子类在构造时确定 */
  protected abstract readonly filePath: string

  /**
   * 同步读取并解析整个 JSON 文件。
   * @returns 解析后的原始对象；文件缺失或 JSON 非法时返回 undefined
   */
  protected readFileRaw(): unknown {
    try {
      if (!existsSync(this.filePath)) return undefined
      return JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
    } catch {
      return undefined
    }
  }

  /**
   * 串行原子写入整份 JSON 文件（带尾随换行，权限 0600）。
   * 调用会按到达顺序排队执行；写失败时原错误抛出，由调用方决定是否降级。
   * 传入函数时在临界区内以最新文件内容求值，避免「先读后写」队列外读到旧值、
   * 排队期间被其它写入更新后把旧值写回（如 generation 回退）。
   * @param data 要序列化的对象，或基于当前文件内容生成新对象的函数
   * @returns Promise<void>
   */
  protected writeFileAtomic(data: unknown | ((current: unknown) => unknown)): Promise<void> {
    return this.serialize(async () => {
      const resolved =
        typeof data === 'function'
          ? (data as (current: unknown) => unknown)(this.readFileRaw())
          : data
      await mkdir(dirname(this.filePath), { recursive: true })
      const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`
      await writeFile(temporaryPath, `${JSON.stringify(resolved, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      try {
        await rename(temporaryPath, this.filePath)
      } catch (error) {
        // 清理残留临时文件，避免脏文件堆积；原错误照常抛出，由调用方记日志降级
        await rm(temporaryPath, { force: true }).catch(() => {})
        throw error
      }
    })
  }

  /**
   * 串行化操作：前一个完成后再执行下一个。
   * @param operation 待串行执行的操作
   * @returns 操作结果
   */
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release: () => void = () => {}
    this.queue = new Promise<void>((resolveQueue) => {
      release = resolveQueue
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
