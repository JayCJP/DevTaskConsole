import type { WorkspaceSummary } from '@devtask/shared'
import { messageOf } from '../utils/error-message.js'
import { normalizePathKey } from '../utils/path-key.js'
import { runSerialized } from '../utils/serial-queue.js'
import type { WorkspaceBindingStore, WorkspaceRecord, WorkspaceScanInput } from './bindings.js'
import {
  locateWorkspaceFile,
  scanWorkspaceFile,
  scanWorkspaces,
  WorkspaceNotFoundError,
  WorkspaceScanIncompleteError,
} from './registry.js'

/**
 * 按规范化根目录串行的扫描队列：后启动的扫描必须等前一轮提交后才开始扫盘，
 * 避免较早启动的扫描覆盖较新提交的结果。
 */
const rootScanQueues = new Map<string, Promise<void>>()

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
  entryLabel?: string
  /** 同步写入成功且内容确实发生变化后的回调（用于失效页面缓存） */
  onChanged?: () => void
}

/**
 * 判断本次扫描内容与数据库既有派生数据是否不同。
 * 只比较名称、路径、配置文件与项目/缺失项目派生列；占位行与时间戳不参与比较。
 * @param previous 同步前的全部工作区记录
 * @param next 本次扫描得到的写入参数
 * @returns 是否发生变化
 */
function scanContentChanged(previous: WorkspaceRecord[], next: WorkspaceScanInput[]): boolean {
  const previousSignatures = previous
    .filter((row) => row.path !== '')
    .map((row) =>
      JSON.stringify([
        row.name,
        row.path,
        row.workspaceFile ?? null,
        row.projectsJson ?? null,
        row.missingProjectsJson ?? null,
      ]),
    )
    .sort()
  const nextSignatures = next
    .map((row) =>
      JSON.stringify([
        row.name.trim(),
        row.path.trim(),
        row.workspaceFile ?? null,
        row.projectsJson ?? null,
        row.missingProjectsJson ?? null,
      ]),
    )
    .sort()
  if (previousSignatures.length !== nextSignatures.length) return true
  return previousSignatures.some((item, index) => item !== nextSignatures[index])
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
  const entry = options?.entryLabel ?? '工作区同步'
  return runSerialized(rootScanQueues, normalizePathKey(workspacesRoot), async () => {
    const scanned = await scanWorkspaces(workspacesRoot)
    if (!scanned.complete) {
      const error = new WorkspaceScanIncompleteError(entry, scanned.failures)
      logWarn?.(error.message)
      throw error
    }
    let previousRows: WorkspaceRecord[] | undefined
    try {
      previousRows = await bindings.listWorkspaces()
    } catch (error) {
      logWarn?.(`读取工作区现有派生数据失败（${messageOf(error)}），本次同步按已变化处理。`)
    }
    const scanInputs = toWorkspaceScanInputs(scanned.workspaces)
    try {
      await bindings.syncScanRows(scanInputs)
    } catch (error) {
      const syncError = new Error(`工作区扫描结果写入失败（入口：${entry}）：${messageOf(error)}`, {
        cause: error,
      })
      logWarn?.(syncError.message)
      throw syncError
    }
    const changed = previousRows === undefined || scanContentChanged(previousRows, scanInputs)
    if (changed && options?.onChanged) {
      try {
        options.onChanged()
      } catch (error) {
        logWarn?.(`工作区变更通知失败：${messageOf(error)}`)
      }
    }
    return scanned.workspaces
  })
}

/**
 * 判断单条既有派生记录与本次工作区扫描结果是否不同。
 * 只比较扫描派生列（路径、配置文件、项目/缺失项目 JSON），忽略行更新时间。
 * @param previous 既有派生记录
 * @param next 本次扫描写入参数
 * @returns 是否存在实际变化
 */
function workspaceScanChanged(previous: WorkspaceRecord, next: WorkspaceScanInput): boolean {
  return (
    previous.path.trim() !== next.path.trim() ||
    (previous.workspaceFile ?? null) !== (next.workspaceFile ?? null) ||
    (previous.projectsJson ?? null) !== (next.projectsJson ?? null) ||
    (previous.missingProjectsJson ?? null) !== (next.missingProjectsJson ?? null)
  )
}

/**
 * 增量刷新单个工作区：只重新读取目标工作区的配置文件与其声明的项目元数据，
 * 只更新该工作区在派生表中的一行，不遍历/改写其它工作区（不清空整个工作区缓存）。
 *
 * 与全量同步共用同一根目录串行队列，保证增量与全量扫描不会互相覆盖；
 * 仅在内容确实变化时写库并触发页面缓存失效，绑定列由单行 upsert 保留。
 *
 * @param workspacesRoot 工作区根目录绝对路径
 * @param bindings 工作区绑定/派生数据存储
 * @param workspaceName 目标工作区名
 * @param logWarn 可选告警回调
 * @param options 入口描述与内容变化回调
 * @returns 刷新后的工作区摘要
 * @throws WorkspaceNotFoundError 工作区配置文件不存在
 * @throws WorkspaceScanIncompleteError 配置声明非法或读取失败
 */
export async function refreshWorkspaceIncremental(
  workspacesRoot: string,
  bindings: WorkspaceBindingStore,
  workspaceName: string,
  logWarn?: (message: string) => void,
  options?: SyncWorkspaceRegistryOptions,
): Promise<WorkspaceSummary> {
  const entry = options?.entryLabel ?? '工作区增量刷新'
  return runSerialized(rootScanQueues, normalizePathKey(workspacesRoot), async () => {
    let previousRows: WorkspaceRecord[] | undefined
    try {
      previousRows = await bindings.listWorkspaces()
    } catch (error) {
      logWarn?.(`读取工作区现有派生数据失败（${messageOf(error)}），本次同步按已变化处理。`)
    }
    const previous = previousRows?.find((row) => row.name === workspaceName)
    const workspaceFile = await locateWorkspaceFile(workspacesRoot, workspaceName, {
      ...(previous?.path ? { path: previous.path } : {}),
      ...(previous?.workspaceFile ? { workspaceFile: previous.workspaceFile } : {}),
    })
    if (!workspaceFile) {
      throw new WorkspaceNotFoundError(`工作区不存在：${workspaceName}`)
    }
    const summary = await scanWorkspaceFile(workspacesRoot, workspaceFile, workspaceName, entry)
    const scanInput = toWorkspaceScanInputs([summary])[0]
    if (!scanInput) throw new Error('工作区摘要为空，无法写入派生表。')
    const changed =
      previousRows === undefined ||
      previous === undefined ||
      workspaceScanChanged(previous, scanInput)
    if (changed) {
      try {
        await bindings.upsertScan(scanInput)
      } catch (error) {
        const syncError = new Error(
          `工作区增量刷新写入失败（入口：${entry}）：${messageOf(error)}`,
          { cause: error },
        )
        logWarn?.(syncError.message)
        throw syncError
      }
      if (options?.onChanged) {
        try {
          options.onChanged()
        } catch (error) {
          logWarn?.(`工作区变更通知失败：${messageOf(error)}`)
        }
      }
    }
    return summary
  })
}
