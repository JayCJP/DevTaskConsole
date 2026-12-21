import type { WorkspaceSummary } from '@devtask/shared'
import type { WorkspaceBindingStore } from './bindings.js'
import { listWorkspaces } from './registry.js'

/**
 * 扫描工作区根目录并把结果同步到工作区派生表，返回扫描到的摘要。
 *
 * 扫盘失败会抛错（避免用空数组清空 DB）；写库失败只通过可选回调记告警，
 * 不阻断主流程，因为派生表写入失败不应让工作区初始化/绑定整体失败。
 *
 * @param workspacesRoot 工作区根目录绝对路径
 * @param bindings 工作区绑定/派生数据存储
 * @param logWarn 可选告警回调，写库失败时调用
 * @returns 本次磁盘扫描得到的工作区摘要数组
 */
export async function syncWorkspaceRegistry(
  workspacesRoot: string,
  bindings: WorkspaceBindingStore,
  logWarn?: (message: string) => void,
): Promise<WorkspaceSummary[]> {
  // 扫盘失败必须透出：调用方据此放弃「用空扫描结果覆盖 DB」的操作。
  const summaries = await listWorkspaces(workspacesRoot)
  try {
    await bindings.syncScanRows(
      summaries.map((summary) => ({
        name: summary.name,
        path: summary.path,
        ...(summary.workspaceFile ? { workspaceFile: summary.workspaceFile } : {}),
        projectsJson: JSON.stringify(summary.projects),
        missingProjectsJson: JSON.stringify(summary.missingProjects),
        ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
      })),
    )
  } catch (error) {
    logWarn?.(
      `写入工作区扫描派生数据失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return summaries
}
