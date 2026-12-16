import type { Requirement, WorkspacePipeline } from '@devtask/shared'
import type { StoryServiceInfo } from '../composables/useServiceLifecycle'

/** 实例页的「工作区 → 第一个项目 → Story」分组 */
export interface InstanceGroup {
  key: string
  name: string
  path: string
  /** 第一个项目；`.code-workspace` 没声明项目时缺省 */
  project?: { name: string; branch?: string }
  /** 该工作区的唯一 Story */
  stories: Requirement[]
}

/**
 * 构建并排序实例页左侧分组列表：
 * - `all` 保留空工作区以展示「新建 Story」引导；`running`/`other` 仅留命中的工作区。
 * - 运行中（`status === 'running'`）排在前面，其余状态与空工作区保持原相对顺序。
 */
export function buildInstanceGroups(
  pipelines: readonly WorkspacePipeline[],
  storyServices: Readonly<Record<string, StoryServiceInfo | undefined>>,
  filter: 'all' | 'running' | 'other',
): InstanceGroup[] {
  const runningGroups: InstanceGroup[] = []
  const otherGroups: InstanceGroup[] = []

  for (const pipeline of pipelines) {
    const storyId = pipeline.story?.requirement.storyId
    const running = Boolean(storyId && storyServices[storyId]?.status === 'running')

    if (filter === 'running' && !running) continue
    if (filter === 'other' && (!storyId || running)) continue

    const group: InstanceGroup = {
      key: `instance:${pipeline.path}`,
      name: pipeline.name,
      path: pipeline.path,
      ...(pipeline.primaryProject
        ? {
            project: {
              name: pipeline.primaryProject.name,
              ...(pipeline.primaryProject.branch ? { branch: pipeline.primaryProject.branch } : {}),
            },
          }
        : {}),
      stories: pipeline.story ? [pipeline.story.requirement] : [],
    }

    if (running) {
      runningGroups.push(group)
    } else {
      otherGroups.push(group)
    }
  }

  return [...runningGroups, ...otherGroups]
}
