import { createHash } from 'node:crypto'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { unlink } from 'node:fs/promises'

/** 当前进程未取得目录运行权：另一个存活运行者正在使用该数据目录 */
export class RuntimeOwnershipError extends Error {
  /** 规范化后的数据目录 */
  readonly dataDirectory: string

  constructor(dataDirectory: string) {
    super(
      `数据目录正在被另一个控制台实例使用：${dataDirectory}。请先关闭该实例，或为另一实例设置独立的 DEVTASK_DATA_DIR 后重试。`,
    )
    this.name = 'RuntimeOwnershipError'
    this.dataDirectory = dataDirectory
  }
}

/** 目录运行权句柄 */
export interface RuntimeOwnership {
  /** 规范化后的数据目录 */
  readonly dataDirectory: string
  /** 释放运行权（幂等）；释放后其他运行者可立即取得 */
  release(): Promise<void>
}

/** 取得运行权的选项 */
export interface RuntimeOwnershipOptions {
  /** 持有者仍存活时的短暂重试窗口（毫秒），默认 2000；不会抢占存活持有者 */
  retryWindowMs?: number
  /** 重试间隔（毫秒），默认 200 */
  retryIntervalMs?: number
}

/**
 * 规范化数据目录作为运行权键：解析为绝对路径并在 Windows 上忽略大小写。
 * @param dataDirectory 原始数据目录
 * @returns 规范化路径
 */
export function normalizeOwnershipDirectory(dataDirectory: string): string {
  const resolved = resolve(dataDirectory)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * 根据规范化数据目录生成系统级独占对象名（Windows 命名管道 / Unix socket）。
 * @param normalizedDirectory 规范化数据目录
 * @returns 独占对象路径
 */
function ownershipEndpoint(normalizedDirectory: string): string {
  const hash = createHash('sha256').update(normalizedDirectory).digest('hex').slice(0, 24)
  if (process.platform === 'win32') return `\\\\.\\pipe\\devtask-console-${hash}`
  return join(tmpdir(), `devtask-console-${hash}.sock`)
}

/**
 * 检查错误是否为「端点已被占用」。
 * @param error 监听失败的错误
 * @returns 是否被占用
 */
function isAddressInUse(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
  )
}

/**
 * 尝试在指定端点启动独占监听；失败时抛出错误。
 * @param endpoint 命名管道或 socket 路径
 * @returns 持有独占资格的 net.Server
 */
async function listenExclusive(endpoint: string): Promise<Server> {
  return new Promise<Server>((resolveServer, reject) => {
    const server = createServer((socket: Socket) => {
      socket.destroy()
    })
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolveServer(server)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(endpoint)
  })
}

/**
 * 在非 Windows 平台检查 socket 是否仍有存活持有者；无响应则清理残留 socket 文件。
 * @param endpoint socket 路径
 */
async function cleanupStaleUnixSocket(endpoint: string): Promise<void> {
  if (process.platform === 'win32') return
  const alive = await new Promise<boolean>((resolveAlive) => {
    const socket = createConnection(endpoint)
    const finish = (value: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolveAlive(value)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(300, () => finish(false))
  })
  if (!alive) {
    try {
      await unlink(endpoint)
    } catch {
      // socket 不存在或已被清理
    }
  }
}

/**
 * 等待指定毫秒（用于持有者仍存活时的有界重试）。
 * @param milliseconds 毫秒
 */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}

/**
 * 取得一个规范化数据目录的**目录运行权**。
 *
 * 使用操作系统级独占对象（Windows 命名管道按规范化目录哈希命名）：
 * 同一目录同一时刻只允许一个运行者；持有者正常释放或异常退出后系统自动解除，
 * 不依赖锁文件残留，也不会因超时抢占仍存活的持有者。持有者仍存活时在
 * 有界窗口内短暂重试，仍占用则抛出 `RuntimeOwnershipError` 并提示配置独立
 * `DEVTASK_DATA_DIR`。
 *
 * @param dataDirectory 数据目录
 * @param options 重试窗口与间隔
 * @returns 运行权句柄
 * @throws RuntimeOwnershipError 数据目录已被另一个存活运行者占用
 */
export async function acquireRuntimeOwnership(
  dataDirectory: string,
  options: RuntimeOwnershipOptions = {},
): Promise<RuntimeOwnership> {
  const normalized = normalizeOwnershipDirectory(dataDirectory)
  const endpoint = ownershipEndpoint(normalized)
  const retryWindowMs = options.retryWindowMs ?? 2_000
  const retryIntervalMs = options.retryIntervalMs ?? 200
  const deadline = Date.now() + retryWindowMs

  for (;;) {
    try {
      const server = await listenExclusive(endpoint)
      let released = false
      return {
        dataDirectory: normalized,
        release: async () => {
          if (released) return
          released = true
          await new Promise<void>((resolveClose) => {
            server.close(() => resolveClose())
          })
          if (process.platform !== 'win32') {
            try {
              await unlink(endpoint)
            } catch {
              // socket 可能已不存在
            }
          }
        },
      }
    } catch (error) {
      if (!isAddressInUse(error)) throw error
      await cleanupStaleUnixSocket(endpoint)
      if (Date.now() >= deadline) throw new RuntimeOwnershipError(normalized)
      await delay(Math.min(retryIntervalMs, Math.max(1, deadline - Date.now())))
    }
  }
}
