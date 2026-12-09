import type { FastifyInstance } from 'fastify'
import type { WorkspaceBindingStore } from './bindings.js'
import { listWorkspaces } from './registry.js'

/**
 * 启动后扫一次工作区目录并同步到 DB，作为工作区列表的派生数据来源。
 *
 * 工作区常规读路径已改为读 `workspaces` 表；本函数在进程启动时把磁盘上的
 * `*.code-workspace` 扫描结果写库。失败只记日志、不抛错，避免阻塞服务监听。
 * `upsertScan` 只覆盖扫描元信息，保留 `tapd_story_id` 绑定列。
 * @param workspacesRoot 工作区根目录
 * @param store 工作区绑定/扫描 store
 * @param log Fastify 日志实例
 * @returns Promise<void>
 */
export async function syncWorkspaceScanOnStartup(
  workspacesRoot: string,
  store: WorkspaceBindingStore,
  log: FastifyInstance['log'],
): Promise<void> {
  try {
    const summaries = await listWorkspaces(workspacesRoot)
    await store.syncScanRows(
      summaries.map((summary) => ({
        name: summary.name,
        path: summary.path,
        ...(summary.workspaceFile ? { workspaceFile: summary.workspaceFile } : {}),
        projectsJson: JSON.stringify(summary.projects),
        missingProjectsJson: JSON.stringify(summary.missingProjects),
        ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
      })),
    )
    log.info(
      { code: 'WORKSPACE_SCAN_INIT', count: summaries.length },
      'Workspace scan synchronized on startup',
    )
  } catch (error) {
    log.error(
      { code: 'WORKSPACE_SCAN_INIT_FAILED', error },
      'Unable to sync workspace scan on startup',
    )
  }
}
