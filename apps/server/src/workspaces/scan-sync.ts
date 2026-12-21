import { resolve } from 'node:path'
import type { WorkspaceSummary } from '@devtask/shared'
import type { WorkspaceBindingStore, WorkspaceScanInput } from './bindings.js'
import { scanWorkspaces, WorkspaceScanIncompleteError } from './registry.js'

/**
 * 按规范化根目录串行的扫描队列：后启动的扫描必须等前一轮提交后才开始扫盘，
 * 避免较早启动的扫描覆盖较新提交的结果。
 */
const rootScanQueues = new Map<string, Promise<void>>()

/**
 * 计算按根目录协调扫描的队列键（Windows 路径大小写不敏感）。
 * @param workspacesRoot 工作区根目录
 * @returns 规范化后的队列键
 */
function rootScanQueueKey(workspacesRoot: string): string {
  const normalized = resolve(workspacesRoot)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * 在同一工作区根目录的扫描队列中执行一次扫描/写库操作。
 * @param workspacesRoot 工作区根目录
 * @param operation 实际执行的扫描与同步逻辑
 * @returns 操作返回值
 */
async function withRootScanLock<T>(
  workspacesRoot: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = rootScanQueueKey(workspacesRoot)
  const previous = rootScanQueues.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent
  })
  const tail = previous.then(() => current)
  rootScanQueues.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (rootScanQueues.get(key) === tail) rootScanQueues.delete(key)
  }
}

/**
 * 把工作区扫描摘要映射为派生表写入参数。
 * @param summaries 本次扫描得到的摘要
 * @returns 可直接传给 `syncScanRows` 的写入参数
 */
export function toWorkspaceScanInputs(summaries: WorkspaceSummary[]): WorkspaceScanInput[] {
  return summaries.map((summary) => ({
    name: summary.name,
    path: summary.path,
    ...(summary.workspaceFile ? { workspaceFile: summary.workspaceFile } : {}),
    projectsJson: JSON.stringify(summary.projects),
    missingProjectsJson: JSON.stringify(summary.missingProjects),
    ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
  }))
}

/** 扫描同步调用选项 */
export interface SyncWorkspaceRegistryOptions {
  /** 触发同步的入口描述（写入错误消息，例如“启动扫描”“HTTP 手动刷新”） */
  entry?: string
}

/**
 * 扫描工作区根目录并把结果同步到工作区派生表，返回扫描到的摘要。
 *
 * 所有调用共用同一完整性判定：扫描不完整时不写库并抛出
 * `WorkspaceScanIncompleteError`；写库失败同样抛出错误，由手动刷新转为显式失败，
 * 启动扫描/初始化后台同步/绑定补扫各自按场景记告警或保留原错误契约。
 * 同一根目录的扫描按启动顺序串行，较早扫描不能覆盖较新提交。
 *
 * @param workspacesRoot 工作区根目录绝对路径
 * @param bindings 工作区绑定/派生数据存储
 * @param logWarn 可选告警回调，记录失败消息
 * @param options 可选入口描述
 * @returns 本次磁盘扫描得到的工作区摘要数组
 */
export async function syncWorkspaceRegistry(
  workspacesRoot: string,
  bindings: WorkspaceBindingStore,
  logWarn?: (message: string) => void,
  options?: SyncWorkspaceRegistryOptions,
): Promise<WorkspaceSummary[]> {
  const entry = options?.entry ?? '工作区同步'
  return withRootScanLock(workspacesRoot, async () => {
    const scanned = await scanWorkspaces(workspacesRoot)
    if (!scanned.complete) {
      const error = new WorkspaceScanIncompleteError(entry, scanned.failures)
      logWarn?.(error.message)
      throw error
    }
    try {
      await bindings.syncScanRows(toWorkspaceScanInputs(scanned.workspaces))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const syncError = new Error(`工作区扫描结果写入失败（入口：${entry}）：${message}`, {
        cause: error,
      })
      logWarn?.(syncError.message)
      throw syncError
    }
    return scanned.workspaces
  })
}
