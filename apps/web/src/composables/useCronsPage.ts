/**
 * 定时任务页领域 composable。
 * 承载筛选、分组、计数、行内执行记录、编辑弹层与写操作，定时任务页专属状态不再堆进 useConsole。
 */
import { computed, onUnmounted, ref, type Ref } from 'vue'
import {
  defaultTapdOwner,
  defaultTapdWorkspaceId,
  type Cron,
  type CronMode,
  type Requirement,
  type WorkspacePipeline,
} from '@devtask/shared'
import { apiRequest } from '../api/client'
import { copyToClipboard } from '../utils/clipboard'
import { useCronActions } from './useCronActions'
import { useCronExecutions } from './useCronExecutions'
import type { StoryServiceInfo } from './useServiceLifecycle'

/** 定时页故事分组：一个 Story 及其定时任务 */
export interface CronStoryGroup {
  requirement: Requirement
  crons: Cron[]
}

/** 定时页工作区分组 */
export interface CronGroup {
  key: string
  name: string
  path: string
  project?: { name: string; branch?: string }
  stories: CronStoryGroup[]
  looseCrons: Cron[]
  unassignedCrons: Cron[]
}

/** 定时页 composable 依赖 */
export interface CronsPageOptions {
  /** 页面级 cron 事实（来自页面接口，已含本地乐观覆盖前的原始值） */
  sourceTasks: Ref<Cron[]>
  /** 工作区流水线（用于按工作区分组） */
  workspacePipelines: Ref<WorkspacePipeline[]>
  /** 需求列表（新建弹层补齐 TAPD 字段用） */
  requirements: Ref<Requirement[]>
  /** Story 服务状态（判断 Story 是否运行、cwd 拼 plans 路径） */
  storyServices: Ref<Record<string, StoryServiceInfo>>
  /** 当前配置的处理人 */
  tapdOwner: Ref<string | undefined>
  /** 写操作后强制刷新定时页数据 */
  refreshCrons: (force?: boolean) => Promise<void>
  /** 刷新 Story 服务状态 */
  refreshStoryServices: () => Promise<void>
}

/** 定时页任务状态筛选值 */
export type CronStatusFilter = 'all' | 'enabled' | 'paused' | 'attention'

/**
 * 定时页领域状态与操作。
 * @param options 外部数据源与刷新回调
 * @returns 定时页筛选项、分组、计数、编辑弹层状态、执行记录与动作方法
 */
export function useCronsPage(options: CronsPageOptions) {
  /** 定时任务写操作错误 */
  const cronError = ref('')
  /** 定时任务搜索关键词 */
  const cronQuery = ref('')
  /** 定时任务状态筛选 */
  const cronStatusFilter = ref<CronStatusFilter>('all')
  /** 当前展开执行记录的任务 ID */
  const expandedCronId = ref('')
  /** cron 编辑弹层开关 */
  const cronEditorOpen = ref(false)
  /** 正在编辑的任务；为空表示新建 */
  const editingCron = ref<Cron | null>(null)
  /** 新建任务的目标 Story */
  const editorStoryId = ref('')
  /** 编辑保存中 */
  const cronSaving = ref(false)
  /** 编辑保存错误 */
  const cronEditorError = ref('')

  /** 定时任务写操作：乐观更新、失败回滚与成功提示 */
  const cronActions = useCronActions({
    onRefresh: async () => {
      await options.refreshCrons(true)
    },
    onError: (message: string) => {
      cronError.value = message
    },
  })
  /** 行内执行记录 */
  const cronExecutions = useCronExecutions()

  /** 任务列表：快照事实 + 本地乐观覆盖（覆盖仅用于写操作期间的即时反馈） */
  const crons = computed<Cron[]>(() =>
    options.sourceTasks.value.map((cron) => {
      const override = cronActions.overrides.value[cron.id]
      return override ? { ...cron, ...override } : cron
    }),
  )

  /** 任务 IDs 已被工作区流水线认领的集合（用于兜底未归属任务） */
  const assignedCronIds = computed(
    () =>
      new Set(
        options.workspacePipelines.value.flatMap((pipeline) => [
          ...pipeline.crons.map((cron) => cron.id),
          ...(pipeline.story?.crons ?? []).map((cron) => cron.id),
        ]),
      ),
  )

  /** 未能归属到工作区项目的定时任务（工作区扫描失败时的兜底数据） */
  const unassignedCrons = computed<Cron[]>(() =>
    crons.value.filter((cron) => !assignedCronIds.value.has(cron.id)),
  )

  /** 定时页分组：工作区 → 第一个项目 → Story → 定时任务，尾部兜底未归属 */
  const cronGroups = computed<CronGroup[]>(() => {
    const groups: CronGroup[] = options.workspacePipelines.value.map((pipeline) => ({
      key: `cron:${pipeline.path}`,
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
      // 没有任务的 Story 也保留，确保「新建任务」入口不会随空列表一起消失
      stories: pipeline.story
        ? [{ requirement: pipeline.story.requirement, crons: pipeline.story.crons }]
        : [],
      // pipeline.crons 已含该 Story 的任务，这里只留下未关联 Story 的部分
      looseCrons: pipeline.crons.filter((cron) => !cron.storyId),
      unassignedCrons: [],
    }))

    const unassigned = unassignedCrons.value
    if (unassigned.length) {
      groups.push({
        key: 'cron:unassigned',
        name: '未归属定时任务',
        path: '任务无法定位到工作区项目',
        stories: [],
        looseCrons: [],
        unassignedCrons: unassigned,
      })
    }
    return groups
  })

  /** 定时页是否一条任务都没有（用于空态提示） */
  const cronGroupsEmpty = computed(() => crons.value.length === 0)
  /** 运行中的任务数量 */
  const activeCronCount = computed(() => crons.value.filter((cron) => cron.enabled === true).length)
  /** 已暂停的任务数量 */
  const pausedCronCount = computed(
    () => crons.value.filter((cron) => cron.enabled === false).length,
  )

  /**
   * 判断任务是否缺少必要配置或尚未完成归属校验。
   * @param cron 定时任务
   * @returns 需要处理时返回 true
   */
  function cronNeedsAttention(cron: Cron): boolean {
    return !cron.storyId || !(cron.sessionId ?? cron.ownerSessionId)
  }

  /** 待完善配置的任务数量 */
  const attentionCronCount = computed(() => crons.value.filter(cronNeedsAttention).length)

  /**
   * 判断任务是否匹配当前关键词与状态筛选。
   * @param cron 定时任务
   * @param query 已转为小写的搜索关键词
   * @returns 匹配时返回 true
   */
  function matchesCronFilters(cron: Cron, query: string): boolean {
    const matchesStatus =
      cronStatusFilter.value === 'all' ||
      (cronStatusFilter.value === 'enabled' && cron.enabled === true) ||
      (cronStatusFilter.value === 'paused' && cron.enabled === false) ||
      (cronStatusFilter.value === 'attention' && cronNeedsAttention(cron))
    if (!matchesStatus) return false
    if (!query) return true
    const searchable = [
      cron.id,
      cron.storyTitle,
      cron.storyId,
      cron.cron,
      cron.promptFirstLine,
      cron.ownerSessionId,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase()
    return searchable.includes(query)
  }

  /** 应用搜索与状态筛选后的定时任务分组 */
  const visibleCronGroups = computed<CronGroup[]>(() => {
    const query = cronQuery.value.trim().toLocaleLowerCase()
    const hasFilters = Boolean(query) || cronStatusFilter.value !== 'all'
    return cronGroups.value
      .map((group) => ({
        ...group,
        stories: group.stories
          .map((story) => ({
            ...story,
            crons: story.crons.filter((cron) => matchesCronFilters(cron, query)),
          }))
          .filter((story) => story.crons.length > 0 || !hasFilters),
        looseCrons: group.looseCrons.filter((cron) => matchesCronFilters(cron, query)),
        unassignedCrons: group.unassignedCrons.filter((cron) => matchesCronFilters(cron, query)),
      }))
      .filter(
        (group) =>
          group.stories.length > 0 ||
          group.looseCrons.length > 0 ||
          group.unassignedCrons.length > 0,
      )
  })

  /** 当前筛选结果中的任务数量 */
  const filteredCronCount = computed(() =>
    visibleCronGroups.value.reduce(
      (total, group) =>
        total +
        group.looseCrons.length +
        group.unassignedCrons.length +
        group.stories.reduce((storyTotal, story) => storyTotal + story.crons.length, 0),
      0,
    ),
  )

  /** 是否已设置搜索或筛选条件 */
  const cronHasActiveFilters = computed(
    () => Boolean(cronQuery.value.trim()) || cronStatusFilter.value !== 'all',
  )

  /** 清空定时任务搜索与状态筛选。 */
  function resetCronFilters(): void {
    cronQuery.value = ''
    cronStatusFilter.value = 'all'
  }

  /**
   * 判断定时页某个工作区是否具备任务操作条件。
   * 定时任务的全部写操作都经该 Story 的服务执行；服务需要 running。
   * @param group 定时页工作区分组
   * @returns 服务就绪返回 true
   */
  function isCronGroupServiceReady(group: CronGroup): boolean {
    if (!group.stories.length) return true
    return group.stories.some((story) => {
      const storyId = story.requirement.storyId
      return options.storyServices.value[storyId]?.status === 'running'
    })
  }

  /**
   * 定时页工作区不可操作的具体原因，供界面在按钮旁提示；可操作时返回空串。
   * @param group 定时页工作区分组
   * @returns 中文原因文案，可操作为空串
   */
  function cronGroupBlockReason(group: CronGroup): string {
    if (!group.stories.length || isCronGroupServiceReady(group)) return ''
    const anyRunning = group.stories.some(
      (story) => options.storyServices.value[story.requirement.storyId]?.status === 'running',
    )
    return anyRunning
      ? '该 Story 尚无会话，请先在实例页创建轮次后再操作定时任务'
      : '服务未启动，任务操作已禁用 · 请在实例页启动该 Story 的服务'
  }

  /**
   * 切换任务的启用状态。
   * @param cron 任务
   * @param enabled 目标状态
   * @returns Promise<void>
   */
  async function toggleCron(cron: Cron, enabled: boolean): Promise<void> {
    await cronActions.toggle(cron, enabled)
  }

  /**
   * 打开编辑弹层。
   * @param cron 任务
   */
  function openCronEditor(cron: Cron): void {
    editingCron.value = cron
    editorStoryId.value = cron.storyId ?? ''
    cronEditorError.value = ''
    cronEditorOpen.value = true
  }

  /**
   * 打开新建弹层。
   * @param storyId 目标 Story
   */
  function openCronCreator(storyId: string): void {
    editingCron.value = null
    editorStoryId.value = storyId
    cronEditorError.value = ''
    cronEditorOpen.value = true
    // 新建弹层需要 Story 服务 cwd 才能拼出自动修复模板的 plans 目录。
    void options.refreshStoryServices()
  }

  /** 新建弹层对应的 Story 与 TAPD 上下文；处理人统一取当前项目配置，与巡检口径一致 */
  const editorRequirement = computed(() => {
    // 优先取定时页分组实际使用的 workspacePipelines.story.requirement：
    // 它与 openCronCreator 传入的 storyId 严格一致，且往往带完整的 TAPD 字段；
    // 仅当流水线里没有该 Story 时才回退到快照的扁平 requirements 列表，
    // 避免两个列表不同步时弹窗拿不到需求、误报「缺少模板信息」。
    const fromPipeline = options.workspacePipelines.value
      .map((pipeline) => pipeline.story?.requirement)
      .find((requirement) => requirement?.storyId === editorStoryId.value)
    const requirement =
      fromPipeline ??
      options.requirements.value.find((item) => item.storyId === editorStoryId.value)
    if (!requirement) return null
    return {
      ...requirement,
      owner: options.tapdOwner.value?.trim() || defaultTapdOwner,
      tapdWorkspaceId: requirement.tapdWorkspaceId ?? defaultTapdWorkspaceId,
    }
  })

  /** 当前 Story 工作区中的 plans 绝对路径，供自动修复模板读取 harness 状态 */
  const editorPlansDir = computed(() => {
    const cwd = options.storyServices.value[editorStoryId.value]?.cwd
    if (!cwd) return ''
    const normalized = cwd.replaceAll('\\', '/').replace(/\/$/, '')
    return `${normalized}/.codebuddy/plans`
  })

  /** 编辑弹层对应的 Story 是否有可用服务端口 */
  const editorServiceReady = computed(
    () => options.storyServices.value[editorStoryId.value]?.status === 'running',
  )

  /**
   * 提交编辑弹层：新建走创建接口，编辑走更新接口。
   * @param payload 表达式与可选提示词、模式
   * @returns Promise<void>
   */
  async function submitCronEditor(payload: {
    cron: string
    prompt?: string
    mode?: CronMode
  }): Promise<void> {
    cronSaving.value = true
    cronEditorError.value = ''
    try {
      if (editingCron.value) {
        const ok = await cronActions.update(editingCron.value, payload)
        if (ok) cronEditorOpen.value = false
        return
      }
      const created = await apiRequest<{ taskId: string | null; ownerSessionId?: string }>(
        '/api/v1/crons',
        {
          method: 'POST',
          body: JSON.stringify({
            storyId: editorStoryId.value,
            cron: payload.cron,
            prompt: payload.prompt,
            mode: payload.mode ?? 'query_only',
            durable: true,
            expiryDays: 30,
          }),
        },
      )
      await options.refreshCrons(true)
      cronEditorOpen.value = false
      if (created?.ownerSessionId) {
        cronActions.notify(`已创建定时任务，专属会话：${created.ownerSessionId}`)
      }
    } catch (cause) {
      cronEditorError.value = cause instanceof Error ? cause.message : '保存定时任务失败。'
    } finally {
      cronSaving.value = false
    }
  }

  /**
   * 展开或收起行内执行记录。
   * @param cron 任务
   * @returns Promise<void>
   */
  async function toggleCronExecutions(cron: Cron): Promise<void> {
    if (expandedCronId.value === cron.id) {
      expandedCronId.value = ''
      cronExecutions.reset()
      return
    }
    expandedCronId.value = cron.id
    await cronExecutions.load(cron.id)
  }

  /**
   * 续期任务。
   * @param cron 任务
   * @returns Promise<void>
   */
  async function renewCron(cron: Cron): Promise<void> {
    await cronActions.renew(cron)
  }

  /**
   * 派发到任务的专属会话（ACP 直发，不创建 Job）。
   * @param cron 任务
   * @returns Promise<void>
   */
  async function dispatchCron(cron: Cron): Promise<void> {
    const confirmed = window.confirm(
      `将任务「${cron.id}」派发到专属会话立即执行（提示词 /start fixbugs ${cron.storyId}）？`,
    )
    if (confirmed) await cronActions.dispatch(cron)
  }

  /**
   * 删除任务（组件内已二次确认）。
   * @param cron 任务
   * @returns Promise<void>
   */
  async function removeCron(cron: Cron): Promise<void> {
    expandedCronId.value = ''
    await cronActions.remove(cron)
  }

  /**
   * 按任务与过滤条件加载执行记录（模板调用的薄封装）。
   * @param taskId 任务 ID
   * @param filters 过滤条件
   * @returns Promise<void>
   */
  async function loadCronExecutions(
    taskId: string,
    filters: { status?: 'queued' | 'running' | 'succeeded' | 'failed'; query?: string },
  ): Promise<void> {
    await cronExecutions.load(taskId, filters)
  }

  /**
   * 加载更多执行记录（模板调用的薄封装）。
   * @returns Promise<void>
   */
  async function loadMoreCronExecutions(): Promise<void> {
    await cronExecutions.loadMore()
  }

  /**
   * 关闭一条定时任务成功提示。
   * @param id 提示 ID
   */
  function dismissCronNotice(id: string): void {
    cronActions.dismiss(id)
  }

  /**
   * 复制文本到剪贴板。
   * @param text 待复制文本
   * @returns Promise<void>
   */
  async function copyText(text: string): Promise<void> {
    await copyToClipboard(text)
  }

  const cronExecutionRows = cronExecutions.executions
  const cronExecutionsLoading = cronExecutions.loading
  const cronExecutionsError = cronExecutions.error
  const cronExecutionsSource = cronExecutions.source
  const cronExecutionsWarning = cronExecutions.warning
  const cronExecutionsHasMore = cronExecutions.hasMore
  const cronNotices = cronActions.notices
  const cronBusyTaskId = cronActions.busyTaskId

  // 定时页卸载时清掉行内执行记录缓存，避免下次进入残留旧任务记录
  onUnmounted(() => {
    cronExecutions.reset()
  })

  return {
    cronError,
    cronQuery,
    cronStatusFilter,
    crons,
    cronActions,
    expandedCronId,
    cronEditorOpen,
    editingCron,
    editorStoryId,
    cronSaving,
    cronEditorError,
    cronExecutionRows,
    cronExecutionsLoading,
    cronExecutionsError,
    cronExecutionsSource,
    cronExecutionsWarning,
    cronExecutionsHasMore,
    cronNotices,
    cronBusyTaskId,
    loadCronExecutions,
    loadMoreCronExecutions,
    dismissCronNotice,
    cronGroups,
    cronGroupsEmpty,
    activeCronCount,
    pausedCronCount,
    cronNeedsAttention,
    attentionCronCount,
    matchesCronFilters,
    visibleCronGroups,
    filteredCronCount,
    cronHasActiveFilters,
    resetCronFilters,
    isCronGroupServiceReady,
    cronGroupBlockReason,
    toggleCron,
    openCronEditor,
    openCronCreator,
    editorRequirement,
    editorPlansDir,
    editorServiceReady,
    submitCronEditor,
    toggleCronExecutions,
    renewCron,
    dispatchCron,
    removeCron,
    copyText,
  }
}
