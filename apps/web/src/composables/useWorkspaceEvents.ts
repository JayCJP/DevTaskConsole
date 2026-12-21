/**
 * 跨组件通知工作区列表已变更的事件名（例如小熊 Agent 工具创建/绑定工作区后通知共享列表刷新）。
 */
export const WORKSPACES_UPDATED_EVENT = 'devtask:workspaces-updated'

/**
 * 通知挂载点重新强制刷新工作区列表、看板下拉与卡片：
 * 其它页面注入同一 ConsoleShell ctx，因此列表会自动更新。
 */
export function notifyWorkspacesUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WORKSPACES_UPDATED_EVENT))
  }
}
