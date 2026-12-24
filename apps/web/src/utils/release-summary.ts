import type { WorkspaceSummary } from '@devtask/shared'

/** 二次确认弹窗：待构建的清单（每项 = 一个 DevOps 应用） */
export interface BuildConfirmItem {
  workspace: string
  project: string
  group: string
  app: string
}

/**
 * 收集选中的工作区中每个项目及其来源工作区列表（按项目名排序）。
 * 仅统计 projects 数组中的项目名，不包含缺失目录项目。
 */
function collectProjectSources(
  workspaces: readonly WorkspaceSummary[],
  selectedWorkspaceNames: readonly string[],
): Array<{ projectName: string; workspaceNames: string[] }> {
  const selected = new Set(selectedWorkspaceNames)
  const sourcesByProject = new Map<string, Set<string>>()
  for (const workspace of workspaces) {
    if (!selected.has(workspace.name)) continue
    for (const project of workspace.projects) {
      if (!project.name) continue
      let sourceSet = sourcesByProject.get(project.name)
      if (!sourceSet) {
        sourceSet = new Set<string>()
        sourcesByProject.set(project.name, sourceSet)
      }
      sourceSet.add(workspace.name)
    }
  }
  return Array.from(sourcesByProject.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([projectName, sourceSet]) => ({
      projectName,
      workspaceNames: Array.from(sourceSet),
    }))
}

/**
 * 根据选中的工作区汇总其项目名，去重后按名称排序。
 * 仅统计 projects 数组中的项目名，不包含缺失目录项目。
 * @param workspaces 工作区列表
 * @param selectedWorkspaceNames 选中的工作区名称列表
 * @returns 去重排序后的项目名数组
 */
export function summarizeWorkspaceProjects(
  workspaces: readonly WorkspaceSummary[],
  selectedWorkspaceNames: readonly string[],
): string[] {
  return collectProjectSources(workspaces, selectedWorkspaceNames).map((entry) => entry.projectName)
}

/**
 * 根据选中的工作区生成去重后的批量构建清单。
 * 多个工作区包含同一项目或映射为同一 DevOps 应用时，合并展示来源工作区与项目名，避免重复触发构建。
 * @param workspaces 工作区列表
 * @param selectedWorkspaceNames 选中的工作区名称列表
 * @param resolveApp 解析项目对应的 DevOps 应用名
 * @param resolveGroup 解析项目对应的 DevOps 分组名
 * @returns 去重后的构建确认清单
 */
export function collectSummarizedBuildItems(
  workspaces: readonly WorkspaceSummary[],
  selectedWorkspaceNames: readonly string[],
  resolveApp: (projectName: string) => string,
  resolveGroup: (projectName: string) => string,
): BuildConfirmItem[] {
  const entries = collectProjectSources(workspaces, selectedWorkspaceNames)
  const byTarget = new Map<
    string,
    { workspaces: Set<string>; projects: Set<string>; group: string; app: string }
  >()
  for (const { projectName, workspaceNames } of entries) {
    const app = resolveApp(projectName)
    const group = resolveGroup(projectName)
    const key = `${group}\0${app}`
    let bucket = byTarget.get(key)
    if (!bucket) {
      bucket = {
        workspaces: new Set<string>(),
        projects: new Set<string>(),
        group,
        app,
      }
      byTarget.set(key, bucket)
    }
    for (const ws of workspaceNames) bucket.workspaces.add(ws)
    bucket.projects.add(projectName)
  }
  return Array.from(byTarget.values()).map((bucket) => ({
    workspace: Array.from(bucket.workspaces).join('、') || '汇总项目',
    project: Array.from(bucket.projects).join('、'),
    group: bucket.group,
    app: bucket.app,
  }))
}
