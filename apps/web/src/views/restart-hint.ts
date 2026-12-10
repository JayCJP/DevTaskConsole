import type { SetupConfig } from '@devtask/shared'

/** 启动期读取的字段：改动后需要重启后端服务才生效 */
export const startupFieldKeys = [
  'mcpConfigPath',
  'workspacesRoot',
  'devtaskSourceRoot',
  'cacheDirectory',
  'storyLauncher',
] as const

/** 启动期字段的中文展示名，用于重启提示横幅 */
export const startupFieldLabels: Record<(typeof startupFieldKeys)[number], string> = {
  mcpConfigPath: 'mcp.json 路径',
  workspacesRoot: '工作区根目录',
  devtaskSourceRoot: '候选项目根目录',
  cacheDirectory: '缓存目录',
  storyLauncher: '进程托管方式',
}

/**
 * 比较保存前后的配置，列出改动过的启动期字段展示名。
 * devtaskSourceRoot / tapdOwner / tapdWorkspaceId 为请求期读取，不在此列。
 * @param before 保存前的配置
 * @param after 保存后的配置
 * @returns 需要重启才生效的字段中文名列表
 */
export function startupFieldsChanged(before: SetupConfig, after: SetupConfig): string[] {
  return startupFieldKeys
    .filter((key) => before[key] !== after[key])
    .map((key) => startupFieldLabels[key])
}
