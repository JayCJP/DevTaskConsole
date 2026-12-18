import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { defaultTapdWorkspaceId, type Requirement, type WorkspacePipeline } from '@devtask/shared'
import { useCronsPage } from './useCronsPage'

/**
 * 构造定时页 composable 的最小依赖。
 * @param pipelineRequirements 工作区流水线里的需求（页面分组实际使用的数据）
 * @param flatRequirements 扁平 requirements 列表（快照段）
 * @returns composable 与可调用的打开新建弹层方法
 */
function buildPage(pipelineRequirements: Requirement[], flatRequirements: Requirement[]) {
  const workspacePipelines = ref<WorkspacePipeline[]>(
    pipelineRequirements.map((requirement) => ({
      name: requirement.storyId,
      path: requirement.workspacePath ?? '',
      missingProjects: [],
      storyCandidates: 1,
      story: { requirement, harnessActive: false, crons: [] },
      crons: [],
      ...(requirement.workspacePath
        ? { workspaceFile: `${requirement.workspacePath}/x.code-workspace` }
        : {}),
    })) as WorkspacePipeline[],
  )
  const page = useCronsPage({
    sourceTasks: ref([]),
    workspacePipelines,
    requirements: ref(flatRequirements),
    storyServices: ref({}),
    tapdOwner: ref('蔡杰鹏'),
    refreshCrons: vi.fn().mockResolvedValue(undefined),
    refreshStoryServices: vi.fn().mockResolvedValue(undefined),
  })
  return page
}

function requirement(overrides: Partial<Requirement> = {}): Requirement {
  return {
    storyId: 'conversations',
    title: '主动对用户发起客服会话与离线消息池静默用户区分',
    tapdStoryId: '1138260062001032134',
    tapdWorkspaceId: Number(defaultTapdWorkspaceId),
    owner: '蔡杰鹏',
    workspacePath: '主动对用户发起客服会话与离线消息池静默用户区分/CustomerServiceSystem',
    ...overrides,
  }
}

describe('useCronsPage 新建弹层需求上下文', () => {
  it('优先取 workspacePipelines.story.requirement，即使扁平 requirements 里没有该 Story', () => {
    const page = buildPage([requirement()], [])
    page.openCronCreator('conversations')
    expect(page.editorRequirement.value).toMatchObject({
      storyId: 'conversations',
      title: '主动对用户发起客服会话与离线消息池静默用户区分',
      tapdStoryId: '1138260062001032134',
      tapdWorkspaceId: Number(defaultTapdWorkspaceId),
      owner: '蔡杰鹏',
    })
  })

  it('扁平 requirements 缺失处理人/workspace_id 时用配置兜底', () => {
    const page = buildPage([], [requirement({ owner: '', tapdWorkspaceId: undefined })])
    page.openCronCreator('conversations')
    expect(page.editorRequirement.value).toMatchObject({
      owner: '蔡杰鹏',
      tapdWorkspaceId: Number(defaultTapdWorkspaceId),
    })
  })
})
