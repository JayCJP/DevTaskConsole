import type { FastifyInstance } from 'fastify'
import type { WorkspaceBindingStore } from './bindings.js'
import { syncWorkspaceRegistry } from './scan-sync.js'

/**
 * 启动后扫一次工作区目录并同步到 DB，作为工作区列表的派生数据来源。
 *
 * 工作区常规读路径已改为读 `workspaces` 表；本函数在进程启动时把磁盘上的
 * `*.code-workspace` 扫描结果写库。扫描不完整或写库失败只记告警、不抛错，
 * 保留上次成功的派生数据，避免阻塞服务监听。
 * @param workspacesRoot 工作区根目录
 * @param store 工作区绑定/扫描 store
 * @param log Fastify 日志实例
 * @returns Promise<void>
 */
export async function syncWorkspaceScanOnStartup(
  workspacesRoot: string,
  store: WorkspaceBindingStore,
  log: FastifyInstance['log'],
  onChanged?: () => void,
): Promise<void> {
  try {
    const summaries = await syncWorkspaceRegistry(
      workspacesRoot,
      store,
      (message) => log.warn(message),
      { entryLabel: '启动扫描', ...(onChanged ? { onChanged } : {}) },
    )
    log.info(
      { code: 'WORKSPACE_SCAN_INIT', count: summaries.length },
      'Workspace scan synchronized on startup',
    )
  } catch (error) {
    log.warn(
      { code: 'WORKSPACE_SCAN_INIT_FAILED' },
      error instanceof Error ? error.message : 'Unable to sync workspace scan on startup',
    )
  }
}
