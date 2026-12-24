/**
 * 控制台核心状态与行为（组合式函数）。
 * 由 ConsoleShell 在路由父级调用一次并通过 provide 共享，避免单组件巨石化。
 * 保留自 ConsolePage.vue 的全部逻辑，未改动任何业务语义。
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  applicationMappingSchema,
  buildEnvironmentSpecs,
  buildTriggerResultSchema,
  deployMultipleRequestSchema,
  deployMultipleResultSchema,
  deployEnvironments,
  defaultDevOpsGroup,
  type BuildEnvironment,
  type BuildEnvironmentSpec,
  type ConsoleSettings,
  type SetupConfigUpdate,
  defaultTapdOwner,
  repositoryCandidateSchema,
  workspaceDeleteResultSchema,
  workspaceInitializationJobSchema,
  workspaceMergeRequestCreateResultSchema,
  workspacePreviewSchema,
  workspaceSummarySchema,
  type Requirement,
  type ApplicationMapping,
  type BoardStory,
  type InboxItem,
  type RepositoryCandidate,
  type WorkspaceDeleteResult,
  type WorkspaceInitializationJob,
  type WorkspaceMergeRequestCreateItem,
  type WorkspacePipeline,
  type WorkspacePreview,
  type WorkspaceSummary,
} from '@devtask/shared'
import { z } from 'zod'
import { useRoute, useRouter } from 'vue-router'
import { apiRequest } from '../api/client'
import { defaultBoardOwner, useBoardStories } from '../composables/useBoardStories'
import { useCronsPage } from '../composables/useCronsPage'
import { useStoryUpload } from '../composables/useStoryUpload'
import { useActionToasts } from '../composables/useActionToasts'
import { notifyChannelsUpdated, useChannelStatus } from '../composables/useChannelStatus'
import { useConsoleSettings } from '../composables/useConsoleSettings'
import {
  buildInboxAnswerText,
  splitSuggestion,
  useInboxAnswers,
} from '../composables/useInboxAnswers'
import { usePageData } from '../composables/usePageData'
import { useServiceLifecycle, type StoryServiceInfo } from '../composables/useServiceLifecycle'
import { useConsoleStore } from '../stores/console'
import { buildMappingRows } from '../utils/application-mapping'
import { copyToClipboard } from '../utils/clipboard'
import { formatTime } from '../utils/format-time'
import { buildInstanceGroups, type InstanceGroup } from '../utils/instance-groups'
import { mrStatusClass, mrStatusLabel } from '../utils/mr-status'
import { collectOpenableUrls, openUrlsInBrowser, type OpenUrlsResult } from '../utils/open-urls'
import { collectSummarizedBuildItems, type BuildConfirmItem } from '../utils/release-summary'

export function useConsole() {
  /* ------------------------- 共享基础：路由、快照、抽屉、刷新分发 ------------------------- */

  const route = useRoute()
  const router = useRouter()
  const store = useConsoleStore()
  /** 页面级数据：各页面挂载后只拉自己的接口，壳层不再拉全量快照 */
  const pageData = usePageData()
  /** 控制台可编辑配置（源根目录 / TAPD 处理人 / 缓存目录） */
  const consoleSettings = useConsoleSettings()
  /** 看板：TAPD 需求 × 本地工作区绑定 */
  const board = reactive(useBoardStories())
  const selectedRequirement = ref<Requirement | null>(null)
  /** 详情抽屉数据来自 /pages/stories/:id/detail，已按 storyId 过滤 */
  const selectedBugs = computed(() => pageData.detailBugs.value)
  const selectedHarnessBugs = computed(() => pageData.detailHarnessBugs.value)
  const selectedQuestions = computed(() =>
    pageData.detailOpenQuestions.value.filter(
      (question) =>
        // 需求详情抽屉只展示未确认的待确认项；已确认/非正式确认不再展示
        question.state !== 'confirmed' && question.state !== 'confirmed_informal',
    ),
  )
  /** TAPD 通道可用性读独立通道接口，不再依赖全量快照的 channels 段 */
  const channelStatus = useChannelStatus()
  const tapdAvailable = computed(() => channelStatus.channels.value.tapd?.ok ?? false)
  /** 页面数据是否至少加载过一次；模板通过它区分「尚未加载」与「加载完成但无数据」 */
  const snapshotLoaded = computed(() => pageData.loaded.value)
  /** 页面数据错误；ConsoleShell 用它展示重试横幅 */
  const snapshotError = computed(() => pageData.error.value)

  /**
   * 兼容旧调用点的全量快照刷新：仅 tools 页的「重新检测」仍需要连通性全量重建。
   * 其它页面均通过页面级接口刷新，不再走这里。
   * @param force 是否强制重建服务端快照
   * @returns Promise<void>
   */
  async function refreshSnapshot(force = false): Promise<void> {
    await store.refresh(force)
  }

  /**
   * 刷新当前路由页面的数据——「来自哪里就刷新哪里」。
   * 各页都重新调用自己的页面级接口（force=1），tools 页仍走全量快照以重测连通性。
   * @param options.workspaceRescan 是否允许重扫工作区磁盘（默认 true）；移除项目等场景传 false，只读 DB 避免整库重扫
   * @returns Promise<void>
   */
  async function refreshCurrentPage(options: { workspaceRescan?: boolean } = {}): Promise<void> {
    const current = page.value
    const workspaceRescan = options.workspaceRescan ?? true
    // 刷新本页数据后补一次通道状态加载：后端页面接口的 refresh=1 不再一律重测外部通道，
    // 顶栏连接状态需由前端显式刷新，保证刷新后仍是最新（release-gate/tools 自身已重测通道，无需重复）。
    const refreshChannels = (): Promise<void> => channelStatus.load().catch(() => undefined)
    if (current === 'inbox') {
      await Promise.all([
        pageData.loadInbox(true),
        refreshWorkspacesAndBoard(workspaceRescan),
        refreshChannels(),
      ])
      return
    }
    if (current === 'board') {
      // 看板上下文走定时页接口（含 pipeline.crons）与发布门控，不再请求收件箱接口
      await Promise.all([
        board.load(true),
        pageData.loadBoardContext(),
        pageData.loadReleaseGate(true),
        refreshChannels(),
      ])
      return
    }
    if (current === 'workspaces') {
      await Promise.all([
        refreshWorkspacesAndBoard(workspaceRescan),
        refreshRepositoryCandidates(),
        refreshChannels(),
      ])
      return
    }
    if (current === 'instances') {
      await Promise.all([pageData.loadInstances(true), refreshStoryServices(), refreshChannels()])
      return
    }
    if (current === 'crons') {
      // 自动修复模板要用 Story 服务的 cwd 拼 plans 绝对路径；定时页接口已自带需求数据，不再请求收件箱接口。
      await Promise.all([pageData.loadCrons(true), refreshStoryServices(), refreshChannels()])
      return
    }
    if (current === 'releases') {
      await pageData.loadReleaseGate(true)
      await prepareReleasePage()
      return
    }
    if (current === 'tools') {
      await Promise.all([refreshSnapshot(true), consoleSettings.load()])
    }
  }
  const gitLabProjectSchema = z.object({
    id: z.number().int().positive(),
    pathWithNamespace: z.string(),
  })

  const detailOpen = computed({
    get: () => selectedRequirement.value !== null,
    set: (open: boolean) => {
      if (!open) selectedRequirement.value = null
    },
  })
  const search = ref('')
  /* ------------------------- 工作区 / 映射：表单状态与列表快照 ------------------------- */

  const repositoryCandidates = ref<RepositoryCandidate[]>([])
  const selectedRepositoryNames = ref<string[]>([])
  /** 已保存的差异映射：服务端只返回与默认约定不一致、经人工确认的记录 */
  const applicationMappings = ref<ApplicationMapping[]>([])
  /** GitLab 项目候选项，仅用于人工选择 */
  type MappingProjectOption = { id: number; pathWithNamespace: string }
  /** 映射表单弹窗开关 */
  const mappingDialogOpen = ref(false)
  /** 正在编辑的仓库名；null 表示新增 */
  const mappingEditingRepo = ref<string | null>(null)
  /** 新增与编辑共用的表单草稿，留空字段表示沿用默认 */
  const mappingForm = ref({
    repoName: '',
    gitlabProjectId: undefined as number | undefined,
    devopsApp: '',
    devopsGroup: '',
  })
  /** GitLab 搜索结果只作候选，不会自动采用 */
  const mappingProjectOptions = ref<MappingProjectOption[]>([])
  const mappingProjectsLoading = ref(false)
  const mappingFormError = ref('')
  const mappingSaving = ref(false)
  /** 正在「恢复默认」的仓库名 */
  const mappingRemoving = ref('')
  const candidatesLoading = ref(false)
  const candidatesError = ref('')
  const mappingsError = ref('')

  /**
   * 列表数据 = 一份默认规则 + 人工确认的差异映射。
   * 同名的仓库不产生数据行，未变动的字段折叠为「沿用默认」，只突出变动项。
   */
  const mappingRows = computed(() => buildMappingRows(applicationMappings.value))

  /** 新增映射时可选的仓库：扫描到的候选中排除已有差异映射的仓库 */
  const mappingRepoOptions = computed(() => {
    const mapped = new Set(applicationMappings.value.map((mapping) => mapping.repoName))
    return repositoryCandidates.value
      .map((candidate) => candidate.name)
      .filter((name) => !mapped.has(name))
  })

  /** 弹窗标题：编辑时带仓库名，便于确认操作对象 */
  const mappingDialogTitle = computed(() =>
    mappingEditingRepo.value ? `编辑映射 · ${mappingEditingRepo.value}` : '新增映射',
  )

  /**
   * 表单是否偏离默认约定。与默认一致时无需落盘，避免生成无意义的记录。
   */
  const mappingFormChanged = computed(() => {
    const form = mappingForm.value
    const repoName = form.repoName.trim()
    return (
      typeof form.gitlabProjectId === 'number' ||
      (form.devopsApp.trim() !== '' && form.devopsApp.trim() !== repoName) ||
      (form.devopsGroup.trim() !== '' && form.devopsGroup.trim() !== defaultDevOpsGroup)
    )
  })

  /** 是否允许提交映射表单 */
  const canSubmitMappingForm = computed(
    () =>
      mappingForm.value.repoName.trim().length > 0 &&
      mappingFormChanged.value &&
      !mappingSaving.value,
  )

  /** 扫描完成但没有候选仓库时才提示，避免与加载态、错误态叠加 */
  const showNoRepositoryHint = computed(
    () =>
      !candidatesLoading.value && repositoryCandidates.value.length === 0 && !candidatesError.value,
  )
  const workspaceName = ref('')
  const branch = ref('')
  const baseBranch = ref('')
  const skipInstall = ref(false)
  const skipGraphify = ref(false)
  /** 新建工作区时可选绑定的 TAPD 需求链接（或纯数字 ID）；留空表示不绑定 */
  const workspaceTapdInput = ref('')
  /** 新建工作区时可选的需求名称，TAPD 查询不到时用于展示 */
  const workspaceTapdTitle = ref('')
  /** 本轮工作区创建待写入的绑定；目标工作区名在提交时快照，避免轮询回调期间被新 job 覆盖 */
  let pendingWorkspaceBinding: {
    tapdStoryId: string
    storyTitle: string
    workspaceName: string
  } | null = null
  const previewResult = ref<WorkspacePreview | null>(null)
  const workspaceJob = ref<WorkspaceInitializationJob | null>(null)
  const workspaceError = ref('')

  /* ------------------------- 工作区管理（列表 / 详情 / 删除） ------------------------- */

  /** 删除工作区时必须逐字输入的确认文案 */
  const deleteConfirmationPhrase = '确认删除'
  /** 工作区列表数据，来自 GET /api/v1/workspaces */
  const workspaces = ref<WorkspaceSummary[]>([])
  const workspacesLoading = ref(false)
  const workspacesError = ref('')
  /** 详情抽屉当前展示的工作区 */
  const selectedWorkspace = ref<WorkspaceSummary | null>(null)
  /** 新建工作区弹窗开关 */
  const createDialogOpen = ref(false)
  /** 删除确认弹窗开关 */
  const deleteDialogOpen = ref(false)
  /** 待删除的工作区 */
  const workspacePendingDelete = ref<WorkspaceSummary | null>(null)
  /** 删除确认输入框内容 */
  const deleteConfirmText = ref('')
  const deleting = ref(false)
  const deleteError = ref('')
  const deleteResult = ref<WorkspaceDeleteResult | null>(null)

  /** 非 null 表示新建弹窗处于「向已有工作区新增项目」模式，值为目标工作区名 */
  const addModeTarget = ref<string | null>(null)
  /** 移除项目确认弹窗开关 */
  const removeDialogOpen = ref(false)
  /** 待移除项目的工作区 */
  const removeTarget = ref<WorkspaceSummary | null>(null)
  /** 待移除的项目名 */
  const removeRepositoryNames = ref<string[]>([])
  /** 移除项目确认文案 */
  const removeConfirmationPhrase = '确认移除'
  /** 移除确认输入框内容 */
  const removeConfirmText = ref('')
  const removing = ref(false)
  const removeError = ref('')
  /** 移除按钮是否可用：至少选一个项目且逐字输入确认文案 */
  const canConfirmRemove = computed(
    () =>
      removeRepositoryNames.value.length > 0 &&
      removeConfirmText.value.trim() === removeConfirmationPhrase,
  )
  /**
   * 详情抽屉的 v-model 双向绑定。
   * 关闭时清空当前选中工作区，保证再次点击同一行也能正常打开。
   */
  const workspaceDetailOpen = computed({
    get: () => selectedWorkspace.value !== null,
    set: (open: boolean) => {
      if (!open) selectedWorkspace.value = null
    },
  })

  /** 删除按钮是否可用：必须完整输入确认文案 */
  const canConfirmDelete = computed(
    () => deleteConfirmText.value.trim() === deleteConfirmationPhrase,
  )

  /** 新建弹窗中的进度日志（DryRun 或真实初始化任务） */
  const workspaceLogs = computed(() => workspaceJob.value?.logs ?? previewResult.value?.logs ?? [])

  /** 新建弹窗是否仍有初始化任务在跑 */
  const workspaceRunning = computed(() => workspaceJob.value?.status === 'running')
  /**
   * 创建/续跑请求是否正在提交（POST /initialize 飞行中）。
   * 这段窗口内 workspaceJob 尚未赋值、workspaceRunning 仍为 false，
   * 必须单独禁用按钮与关闭操作，否则用户连点会并发创建多个工作区并让轮询互相干扰。
   */
  const workspaceSubmitting = ref(false)
  /** 新建弹窗整体忙碌态：覆盖提交中与任务运行中，供按钮禁用与 loading 使用 */
  const workspaceBusy = computed(() => workspaceSubmitting.value || workspaceRunning.value)

  /** 已选项目数量的展示文案 */
  const selectedRepositoryLabel = computed(
    () => `已选择 ${selectedRepositoryNames.value.length} 个`,
  )
  /**
   * Story 服务生命周期与运行期监督。
   * 服务的启动、停止、删除映射与监督事件都由它统一管理，页面只负责渲染。
   */
  /* ------------------------- 实例页：服务生命周期与运行期监督 ------------------------- */

  const lifecycle = useServiceLifecycle({
    onChange: async () => {
      // 服务状态变化影响实例列表与详情上下文，重新拉实例页数据
      await pageData.loadInstances(true)
    },
  })
  /** Story ID → 服务状态（模板沿用既有命名） */
  const storyServices = lifecycle.services
  /** 正在操作的 Story ID */
  const startingStoryService = lifecycle.loadingStoryId
  /** 服务操作错误 */
  const storyServiceError = lifecycle.error
  /** 未关闭的运行期监督事件（模板需要顶层绑定才能自动解包） */
  const activeServiceEvents = lifecycle.activeEvents
  /** 是否存在 error 级监督事件 */
  const hasServiceFailure = lifecycle.hasServiceFailure
  /** 关闭一条监督事件 */
  const dismissServiceEvent = lifecycle.dismissEvent
  /** 读取某个 Story 最近的服务操作失败原因 */
  const serviceErrorOf = lifecycle.errorOf
  /** 实例写操作的结果提示（成功/失败） */
  const actionToasts = useActionToasts()
  /** 提示列表（模板顶层绑定） */
  const actionToastItems = actionToasts.toasts
  /** 关闭一条操作提示 */
  const dismissActionToast = actionToasts.dismiss
  /** 收件箱答案草稿：仅本地存储，用于汇总复制，不回写上游 */
  const inboxAnswers = useInboxAnswers()
  /** 答案映射（模板顶层绑定） */
  const inboxAnswerMap = inboxAnswers.answers
  /** 当前展开答案面板的事项 ID */
  const inboxExpandedId = inboxAnswers.expandedId
  const selectedStoryId = ref('')
  /** Story 文件上传：图片上传状态与方法 */
  const { uploading: imageUploading } = useStoryUpload()
  /** 实例状态筛选 */
  const jobStateFilter = ref<'all' | 'running' | 'other'>('all')
  let workspacePollTimer: ReturnType<typeof setTimeout> | undefined
  /** 工作区初始化轮询代际令牌：每次开启新一轮或取消时自增，用于作废旧 job 的在途回调 */
  let workspacePollGeneration = 0

  /**
   * 取消当前工作区初始化轮询，并作废其所有在途回调。
   * 通过递增代际令牌实现：即便旧 setTimeout 已排队执行，也会因令牌不匹配被丢弃。
   */
  function cancelWorkspacePolling(): void {
    workspacePollGeneration += 1
    if (workspacePollTimer) {
      clearTimeout(workspacePollTimer)
      workspacePollTimer = undefined
    }
  }

  const page = computed(() => String(route.meta.page ?? 'inbox'))
  const requirements = computed(() => {
    const rows = pageData.requirements.value
    const query = search.value.trim().toLocaleLowerCase()
    return query
      ? rows.filter(
          (row) =>
            row.title.toLocaleLowerCase().includes(query) ||
            row.storyId.toLocaleLowerCase().includes(query),
        )
      : rows
  })
  const inbox = computed(() => pageData.inboxItems.value)

  /** 收件箱中同一 Story 的待决策事项 */
  interface InboxStoryGroup {
    key: string
    /** Story 标识；无法归属到 Story 时显示占位文案 */
    storyId: string
    /** Story 标题，取自需求快照 */
    title: string
    items: InboxItem[]
    highCount: number
  }

  /** 收件箱中同一工作区的待决策事项：工作区 → Story → 事项 */
  interface InboxWorkspaceGroup {
    key: string
    /** 工作区名（`*.code-workspace` 文件名），与看板/流水线同一口径 */
    name: string
    /** Story 所在项目目录，仅当比工作区名更具体时展示 */
    pathHint: string
    /** 该组是否被工作区流水线认领；false 表示 Story 没进任何工作区，属于未同步数据 */
    synced: boolean
    itemCount: number
    highCount: number
    stories: InboxStoryGroup[]
  }

  /** 未被工作区流水线认领的事项统一落到这个兜底分组 */
  const unsyncedWorkspaceName = '未同步到工作区'

  /**
   * 收件箱分组：工作区 → Story → 待决策事项。
   *
   * 骨架是**工作区列表**（`workspacePipelines`），顺序沿用工作区扫描结果：
   * 一个工作区最多一个 Story（`*.code-workspace` 的 `folders[0]` + 该项目的 `.codebuddy/plans`），
   * Story 下面才是它的 open question / blocked 事项。没有事项的工作区不出现。
   * 快照来自旧后端或出现未认领事项时，尾部追加「未同步到工作区」兜底分组，避免数据凭空消失。
   *
   * @returns 分组后的收件箱数据，直接供模板渲染
   */
  /* ------------------------- 收件箱：分组、建议稿与答复汇总 ------------------------- */

  const inboxGroups = computed<InboxWorkspaceGroup[]>(() => {
    const titles = new Map(
      pageData.requirements.value.map((requirement) => [requirement.storyId, requirement.title]),
    )
    const itemsByStory = new Map<string, InboxItem[]>()
    const unattachedItems: InboxItem[] = []

    for (const item of inbox.value) {
      const storyId = item.requirementId
      if (!storyId) {
        unattachedItems.push(item)
        continue
      }
      const bucket = itemsByStory.get(storyId)
      if (bucket) bucket.push(item)
      else itemsByStory.set(storyId, [item])
    }

    /**
     * 把一批事项打包成一个 Story 分组。
     * @param key 分组键
     * @param storyId Story 标识
     * @param items 该 Story 的事项
     * @returns Story 分组
     */
    const toStoryGroup = (key: string, storyId: string, items: InboxItem[]): InboxStoryGroup => ({
      key,
      storyId: storyId || '未归属 Story',
      title: titles.get(storyId) ?? (storyId || '未归属 Story'),
      items,
      highCount: items.filter((item) => item.priority === 'high').length,
    })

    const groups: InboxWorkspaceGroup[] = []
    for (const pipeline of workspacePipelines.value) {
      const requirement = pipeline.story?.requirement
      if (!requirement) continue
      const items = itemsByStory.get(requirement.storyId)
      if (!items?.length) continue
      itemsByStory.delete(requirement.storyId)
      const story = toStoryGroup(
        `inbox:${pipeline.path}:${requirement.storyId}`,
        requirement.storyId,
        items,
      )
      groups.push({
        key: `inbox:${pipeline.path}`,
        name: pipeline.name,
        pathHint:
          requirement.workspacePath && requirement.workspacePath !== pipeline.name
            ? requirement.workspacePath
            : '',
        synced: true,
        itemCount: items.length,
        highCount: story.highCount,
        stories: [story],
      })
    }

    // 兜底：工作区列表里找不到归属的事项（旧快照 / Story 未被认领）单独成组，不静默丢弃
    const leftovers = [...itemsByStory.values()].flat()
    if (leftovers.length || unattachedItems.length) {
      const stories = [...itemsByStory.entries()].map(([storyId, items]) =>
        toStoryGroup(`unsynced:${storyId}`, storyId, items),
      )
      if (unattachedItems.length) {
        stories.push(toStoryGroup('unsynced:no-story', '', unattachedItems))
      }
      const allItems = [...leftovers, ...unattachedItems]
      groups.push({
        key: 'inbox:unsynced',
        name: unsyncedWorkspaceName,
        pathHint: '',
        synced: false,
        itemCount: allItems.length,
        highCount: allItems.filter((item) => item.priority === 'high').length,
        stories,
      })
    }
    return groups
  })

  /**
   * 建议稿索引：以 `storyId:questionId` 为键，值为建议稿文本。
   * 来源为收件箱页与需求详情接口返回的待确认项（均来自 local 段），只取有 resolution 的条目。
   * 收件箱 open_question 事项的 id 形如 `question:<storyId>:<questionId>:<标题指纹>`，据此关联。
   */
  const questionSuggestions = computed<Map<string, string>>(() => {
    const map = new Map<string, string>()
    for (const question of [
      ...pageData.inboxOpenQuestions.value,
      ...pageData.detailOpenQuestions.value,
    ]) {
      if (question.resolution?.trim()) {
        map.set(`${question.storyId}:${question.id}`, question.resolution)
      }
    }
    return map
  })

  /**
   * 读取某条收件箱事项对应的建议稿。
   * @param item 收件箱事项
   * @returns 建议稿文本；无对应建议稿时返回空字符串
   */
  function suggestionOf(item: InboxItem): string {
    const storyId = item.requirementId ?? ''
    const parts = item.id.split(':')
    const questionId = parts.length >= 3 ? parts[2] : ''
    return questionSuggestions.value.get(`${storyId}:${questionId}`) ?? ''
  }

  /** 把建议稿按圈号切分成段，供面板分行展示（纯函数，模板不重复解析） */
  const suggestionSegmentsOf = (item: InboxItem) => splitSuggestion(suggestionOf(item))

  /**
   * 读取 open_question 事项的原始 question id（收件箱 id 形如 `question:<storyId>:<questionId>:<标题指纹>`）。
   * @param item 收件箱事项
   * @returns question id；非 question 类型或无有效 id 时返回空字符串
   */
  function inboxQuestionIdOf(item: InboxItem): string {
    if (item.kind !== 'open_question') return ''
    const parts = item.id.split(':')
    return parts.length >= 3 ? (parts[2] ?? '') : ''
  }

  /**
   * 统计一组事项中已填写答案的数量，用于单个 Story 的汇总按钮计数胶囊。
   * @param items 该 Story 下的收件箱事项
   * @returns 已填写答案的条数
   */
  function storyAnswerCount(items: InboxItem[]): number {
    return items.filter((item) => inboxAnswerMap.value[item.id]?.text.trim()).length
  }

  /** 与 kind 标签语义重复的通用原因文案：open question 的「待用户确认」已由 kind 标签表达，不再重复展示 */
  const redundantInboxReason = '待用户确认。'

  /**
   * 读取事项原因；若只是重复 kind 标签的通用文案则返回空串，避免同一行出现两层同义信息。
   * @param item 收件箱事项
   * @returns 需要展示的原因文本；无有效原因时返回空字符串
   */
  function inboxReasonOf(item: InboxItem): string {
    return item.reason === redundantInboxReason ? '' : item.reason
  }

  /**
   * 设置某条事项的答案，交给 composable 防抖落盘。
   * @param id 收件箱事项 ID
   * @param text 输入的答案文本
   */
  function setInboxAnswer(id: string, text: string): void {
    inboxAnswers.setAnswer(id, text)
  }

  /**
   * 切换某条事项的答案面板展开/收起。
   * @param id 收件箱事项 ID
   */
  function toggleInboxAnswer(id: string): void {
    inboxAnswers.toggleExpanded(id)
  }

  /**
   * 读取某条事项的当前答案文本，供 textarea 双向绑定。
   * @param id 收件箱事项 ID
   * @returns 答案文本；无答案时返回空字符串
   */
  function inboxAnswerText(id: string): string {
    return inboxAnswerMap.value[id]?.text ?? ''
  }

  /**
   * 把某个 Story 下已填答案按 Qn:答案 格式汇总并复制到剪贴板。
   * 每个 Story 独立编号（Q1 起），复制不改变收件箱状态。
   * 剪贴板 API 不可用时回退到 execCommand。
   * @param items 该 Story 下的收件箱事项
   */
  async function copyStoryAnswers(items: InboxItem[]): Promise<void> {
    const count = storyAnswerCount(items)
    if (!count) {
      actionToasts.notify('这个 Story 还没有填写答案。', 'error')
      return
    }
    const text = buildInboxAnswerText(items, inboxAnswerMap.value)
    if (await copyToClipboard(text)) {
      actionToasts.notify(
        `已复制「${items[0]?.requirementId ?? 'Story'}」的 ${count} 条答案。`,
        'success',
      )
    } else {
      actionToasts.notify('复制失败，请手动选择文本。', 'error')
    }
  }

  /** 工作区流水线视图：一个工作区一条流水线，最多一个 Story */
  const workspacePipelines = computed<WorkspacePipeline[]>(() => pageData.workspacePipelines.value)
  /** 定时任务页领域状态与操作：筛选、分组、计数、编辑弹层与执行记录 */
  const cronsPage = useCronsPage({
    sourceTasks: computed(() => pageData.cronsTasks.value),
    workspacePipelines,
    requirements: computed(() => pageData.requirements.value),
    storyServices,
    tapdOwner: computed(() => consoleSettings.settings.value.tapdOwner),
    refreshCrons: pageData.loadCrons,
    refreshStoryServices,
  })

  /** 定时任务列表：快照事实 + 本地乐观覆盖（覆盖仅用于写操作期间的即时反馈） */
  const activeWorkflows = computed(() => pageData.harnessActive.value)
  /* ------------------------- 通道状态展示（看板 / 连接与配置共用） ------------------------- */

  /**
   * 把上游原始报错翻译成「谁出的问题 + 可能原因 + 该做什么」。
   * 上游返回的英文原文不直接展示给用户，但会保留在 tooltip 中便于排查。
   * @param raw 原始错误文本
   * @returns 中文说明与恢复动作
   */
  function describeChannelError(raw: string): { reason: string; action: string } {
    const text = raw.toLowerCase()
    // 本项目 MCP 客户端 / TAPD 适配器自身生成的错误文案不来自上游 HTTP，
    // 不匹配 4xx/5xx，过去会落到「未识别的错误」兜底。需与后端实际抛出的文案保持一致。
    if (/missing required read-only tools|required read-only tools/.test(text)) {
      return {
        reason: 'MCP 服务缺少本控制台要求的只读工具',
        action: '确认 mcp-server-tapd 版本与 requiredReadTools 清单一致后重新检测',
      }
    }
    if (
      /mcp connection failed|mcp 启动失败|mcp.*is not configured|mcp.*connect|handshake|spawn.*failed/.test(
        text,
      )
    ) {
      return {
        reason: 'MCP 服务连接或握手失败（可能是限流、进程启动失败或配置错误）',
        action: '确认本机 MCP 服务可用后重新检测',
      }
    }
    if (/tapd is not configured|not configured|no config|未配置/.test(text)) {
      return { reason: '尚未配置该通道', action: '在「连接与配置」补齐后再检测' }
    }
    if (/429|rate limit|quota|too many/.test(text)) {
      return { reason: '上游限流或配额用尽', action: '等待几分钟后到「连接与配置」重新检测' }
    }
    if (/401|403|unauthori[sz]ed|expired|session/.test(text)) {
      return { reason: '令牌或登录会话失效', action: '在「连接与配置」更新凭证后重新检测' }
    }
    if (/timeout|etimedout|\btimed out\b|econnrefused/.test(text)) {
      return { reason: '网络超时或服务未启动', action: '确认本机网络与该服务可用后重试' }
    }
    if (/request failed|failed to fetch|network error|\b5\d\d\b|internal server/.test(text)) {
      return {
        reason: '上游服务返回了失败响应，可能是令牌过期、配额用尽或该服务暂时不可用',
        action: '先到「连接与配置」重新检测，确认是哪一条通道失败',
      }
    }
    return { reason: '上游返回了未识别的错误', action: '请查看下方原始错误信息并据此排查' }
  }

  /**
   * 工具页通道列表：快照里没有的已知通道补一条「未检测」，未知通道追加在末尾。
   * @returns 按展示顺序排好的行数据
   */
  /**
   * 看板页的 TAPD 错误说明。
   * 模板里需要同时在标题、说明与原文三处使用，提取为计算属性避免重复解析。
   */
  const boardErrorHint = computed(() => describeChannelError(board.error ?? ''))

  /**
   * 看板右上角的 TAPD 通道标签。
   * 查询失败、已连接、不可用三种情况各自对应一个语气，模板里不再嵌套三元。
   */
  const boardStatusTag = computed<{ tone: string; label: string }>(() => {
    if (board.error) return { tone: 'tag-danger', label: 'TAPD 查询失败' }
    return board.channelOk
      ? { tone: 'tag-success', label: 'TAPD 已连接' }
      : { tone: 'tag-warning', label: 'TAPD 不可用' }
  })

  /**
   * 解析 CodeBuddy 通道的展示信息。
   * 后端把 CLI 版本或安装提示统一放在 channel.error 字段中承载：
   * - 已安装：形如 `codebuddy 2.185.0`，直接作为版本文案展示；
   * - 未安装：含安装链接，提取为可点击链接。
   * @param raw 通道 error 字段原文
   * @returns 展示文本与安装链接（无链接时为空串）
   */
  function codebuddyChannelView(raw: string): { text: string; installUrl: string } {
    const urlMatch = raw.match(/https?:\/\/\S+/)
    const installUrl = urlMatch ? urlMatch[0] : ''
    const text = installUrl ? raw.replace(installUrl, '').trim() : raw
    return { text, installUrl }
  }

  /**
   * 实例页分组：以工作区为根，只展示第一个项目下识别到的 Story。
   * 运行中（status === 'running'）的分组排在前面，其余状态与空工作区保持原相对顺序。
   * @returns 实例页分组数组
   */
  const instanceGroups = computed<InstanceGroup[]>(() =>
    buildInstanceGroups(workspacePipelines.value, storyServices.value, jobStateFilter.value),
  )

  /**
   * 各实例分组的空态引导文案（纯静态文字，无跳转交互）。
   * Story 本体由 Harness 在项目中执行 /start 生成 .codebuddy/plans/story-info.json，
   * 新建工作区默认为空，因此这里给出可操作的静态指引，告知用户如何生成 Story 后回来刷新。
   * 以 group.key 为键供模板在 stories 为空时直接取用，避免在 template 中拼接多条件判断。
   */
  const emptyWorkspaceGuides = computed<Record<string, string>>(() => {
    const guides: Record<string, string> = {}
    for (const group of instanceGroups.value) {
      const subject = group.project?.name ? `项目 ${group.project.name} ` : '当前工作区'
      guides[group.key] =
        `${subject}下还没有 Story。点「新建 Story」在右侧填写信息创建骨架，即可启动实例并在对话中执行 /start 补全需求。`
    }
    return guides
  })

  /* ------------------------- 空工作区：新建最小 Story 骨架 ------------------------- */

  /** 新建 Story 表单草稿：业务标识 + 标题 */
  const storyDraft = ref<{ storyId: string; title: string }>({ storyId: '', title: '' })
  /** 新建 Story 的表单校验 / 接口错误 */
  const storyCreateError = ref('')
  /** 新建 Story 提交中标记 */
  const storyCreating = ref(false)
  /** 当前在右侧创建区锁定的空工作区 key；非空时右侧展示新建 Story 表单 */
  const selectedEmptyGroupKey = ref('')
  /** 当前创建表单锁定的工作区 key 与 name */
  const storyTargetWorkspace = ref<{ key: string; name: string }>({ key: '', name: '' })
  /**
   * 工作区关联的 TAPD 需求推导状态：
   * pending 查询中 / bound 已关联（带 TAPD 来源）/ unbound 未关联。
   * 由看板「工作区 ↔ TAPD 需求」绑定自动推导，无需用户输入。
   */
  const storyTapdBinding = ref<
    | { state: 'pending' }
    | { state: 'bound'; storyIdInTapd: string; tapdUrl?: string; owner?: string; title: string }
    | { state: 'unbound' }
  >({ state: 'pending' })
  /** TAPD 推导代际令牌：快速切换工作区时作废旧推导，避免把 A 的绑定写到 B 的 Story */
  let storyBindingGeneration = 0

  /**
   * 选中一个空工作区并在右侧打开「新建 Story」表单。
   * 清空当前 Story / Job 选中态，避免右侧同时渲染实例内容与创建表单；
   * 然后从看板绑定自动推导该工作区关联的 TAPD 需求（board 未加载时主动补拉）。
   * 使用代际令牌保证：快速切换工作区时，只有最后一次推导能写入结果。
   * @param group 被点击的空工作区实例分组
   * @returns Promise<void>
   */
  async function selectEmptyWorkspace(group: InstanceGroup): Promise<void> {
    const generation = ++storyBindingGeneration
    selectedEmptyGroupKey.value = group.key
    storyTargetWorkspace.value = { key: group.key, name: group.name }
    storyDraft.value = { storyId: '', title: '' }
    storyCreateError.value = ''
    selectedStoryId.value = ''

    // 自动带出 TAPD 关联：board 仅在看板页加载，实例页可能未加载，这里按需补拉
    storyTapdBinding.value = { state: 'pending' }
    try {
      if (!board.fetchedAt || board.error) await board.load()
      // 请求飞行期间可能已切到别的工作区，令牌不符则丢弃，避免串数据
      if (generation !== storyBindingGeneration) return
      const stories: BoardStory[] = board.stories
      const binding = stories.find((story) => story.workspaceName === group.name)
      // 写入前二次校验：目标工作区必须与当前锁定一致，否则丢弃旧推导
      if (generation !== storyBindingGeneration || storyTargetWorkspace.value.name !== group.name)
        return
      if (binding?.storyId) {
        storyTapdBinding.value = {
          state: 'bound',
          storyIdInTapd: binding.storyId,
          ...(binding.tapdUrl ? { tapdUrl: binding.tapdUrl } : {}),
          ...(binding.owner ? { owner: binding.owner } : {}),
          title: binding.title,
        }
      } else {
        storyTapdBinding.value = { state: 'unbound' }
      }
    } catch {
      // board.load() 内部已吞异常并写 board.error，这里仅兜底为未关联
      if (generation !== storyBindingGeneration) return
      storyTapdBinding.value = { state: 'unbound' }
    }
  }

  /** 取消在右侧的新建 Story 表单，回到默认占位态。 */
  function cancelStoryCreate(): void {
    if (storyCreating.value) return
    selectedEmptyGroupKey.value = ''
    storyTargetWorkspace.value = { key: '', name: '' }
    storyDraft.value = { storyId: '', title: '' }
    storyCreateError.value = ''
    storyTapdBinding.value = { state: 'pending' }
  }

  /**
   * 提交新建最小 Story 骨架。
   * 成功后强制刷新快照重建 local 扫描段，instanceGroups 为 computed 会自动重算，
   * 新 Story 卡片随即出现，用户即可启动实例并在对话中执行 /start 补全。
   * @returns Promise<void>，失败信息写入 storyCreateError
   */
  async function submitStoryCreate(): Promise<void> {
    const draft = storyDraft.value
    const storyId = draft.storyId.trim()
    const title = draft.title.trim()
    // 前端校验：与后端 storyCreateRequestSchema 同口径，提前给出友好提示
    if (!/^[A-Za-z0-9._-]+$/.test(storyId) || storyId === '.' || storyId === '..') {
      storyCreateError.value = 'Story ID 仅允许字母、数字、点、下划线、连字符，且不能是 . 或 ..'
      return
    }
    if (!title) {
      storyCreateError.value = '请填写 Story 标题。'
      return
    }
    storyCreating.value = true
    storyCreateError.value = ''
    try {
      // 组装 TAPD 来源：仅在推导出绑定时携带，后端据此写 sources.storyIdInTapd
      const binding = storyTapdBinding.value
      const sources =
        binding.state === 'bound'
          ? {
              storyIdInTapd: binding.storyIdInTapd,
              ...(binding.tapdUrl ? { tapdUrl: binding.tapdUrl } : {}),
              ...(binding.owner ? { owner: binding.owner } : {}),
            }
          : undefined
      await apiRequest('/api/v1/stories', {
        method: 'POST',
        body: JSON.stringify({
          storyId,
          title,
          workspaceName: storyTargetWorkspace.value.name,
          ...(sources ? { sources } : {}),
        }),
      })
      // 重新拉实例页数据：readPlans 扫描到新目录，实例卡片自动出现
      await pageData.loadInstances(true)
      // 创建完成后退出创建态并自动聚焦新 Story，右侧切换为实例操作面板
      selectedEmptyGroupKey.value = ''
      selectedStoryId.value = storyId
      actionToasts.notify(
        `Story「${title}」已创建，现在可以启动实例并在对话中执行 /start ${storyId}`,
        'success',
      )
    } catch (cause) {
      storyCreateError.value = cause instanceof Error ? cause.message : '创建 Story 失败。'
    } finally {
      storyCreating.value = false
    }
  }

  /**
   * 右侧工作区当前上下文对应的 Story。
   * 优先从实例分组取（带工作区信息），分组缺失时回退到快照需求，保证深链或数据刷新后不丢上下文。
   * @returns 当前 Story；未选择时返回 undefined
   */
  const currentStory = computed<Requirement | undefined>(() => {
    if (!selectedStoryId.value) return undefined
    const grouped = instanceGroups.value
      .flatMap((group) => group.stories)
      .find((requirement) => requirement.storyId === selectedStoryId.value)
    if (grouped) return grouped
    return pageData.requirements.value.find((row) => row.storyId === selectedStoryId.value)
  })

  /** 当前 Story 的服务登记（未启动时缺省） */
  const currentService = computed<StoryServiceInfo | undefined>(() =>
    selectedStoryId.value ? storyServices.value[selectedStoryId.value] : undefined,
  )

  /** 当前服务的状态点样式 */
  const currentServiceDot = computed(() => {
    const status = currentService.value?.status
    if (status === 'running') return 'is-active'
    if (status === 'failed') return 'is-error'
    return ''
  })

  /** 当前服务的中文状态 */
  const currentServiceLabel = computed(() => {
    const status = currentService.value?.status
    if (status === 'running') return '运行中'
    if (status === 'starting') return '启动中'
    if (status === 'failed') return '异常'
    if (status === 'stopped') return '已停止'
    return '未启动'
  })

  /** 当前服务状态徽标样式 */
  const currentServiceClass = computed(() => {
    const status = currentService.value?.status
    if (status === 'running') return 'tag-success'
    if (status === 'failed') return 'tag-danger'
    if (status === 'stopped') return ''
    return 'tag-warning'
  })

  /** 当前服务的端口文案 */
  const currentPortLabel = computed(() =>
    currentService.value?.port ? `端口 ${currentService.value.port}` : '端口未分配',
  )

  /**
   * 当前 Story 对应的 CodeBuddy 实例 Web 入口。
   * 只有服务正在运行且已分配端口时才提供跳转，避免打开一个打不开的地址。
   * @returns 实例首页 URL；不可用时返回空字符串
   */
  const currentServiceUrl = computed(() => {
    const service = currentService.value
    if (!service?.port || service.status !== 'running') return ''
    return `http://127.0.0.1:${service.port}/`
  })

  /** 当前 Story 的服务是否在运行；未运行时禁止创建实例/恢复会话 */
  const currentServiceRunning = computed(() => currentService.value?.status === 'running')

  const pageHeading = computed(() =>
    page.value === 'tools' ? '连接与配置' : String(route.meta.title ?? 'DevTask'),
  )

  // 页面级数据到达后初始化各页的配套状态（Story 服务、发布页 DevOps 只读数据等）。
  // 依赖 requirements.length：路由切换时立即触发一次，数据到达后再触发一次，
  // 让 refreshStoryServices 能拿到 Story 列表。
  watch(
    [page, () => pageData.requirements.value.length],
    ([value]) => {
      if (value === 'instances') void refreshStoryServices()
      // 定时页新建弹层的自动修复模板依赖 Story 服务 cwd 推导 plans 目录
      if (value === 'crons') void refreshStoryServices()
      // 发布页按工作区列出项目，并按需拉取每个项目的 DevOps 只读数据
      if (value === 'releases') void prepareReleasePage()
    },
    { immediate: true },
  )

  // 看板以 TAPD 需求为数据元，与其他页面的本地快照分开拉取。
  // 单独监听 page：避免页面数据到达时重复请求看板接口。
  watch(
    page,
    (value) => {
      if (value === 'board') void board.load()
    },
    { immediate: true },
  )

  onMounted(() => {
    // 通道状态仅供详情页文案使用，命中 8 小时缓存时开销极小
    void channelStatus.load()
    // 加载可编辑配置并同步默认处理人到看板。
    // 配置是异步的，看板首次请求可能已用默认 owner 发出；值变化时重新拉取，保证展示与配置一致。
    void consoleSettings.load().then(() => {
      const configured = consoleSettings.settings.value.tapdOwner?.trim()
      if (configured && configured !== board.owner) {
        board.owner = configured
        // 配置为默认值时首次请求口径已一致，无需重复拉取
        if (configured !== defaultBoardOwner) void board.load(true)
      }
    })
    // 运行期监督事件由后端巡检产生，页面按固定间隔拉取
    lifecycle.startEventPolling()
  })

  watch([page, () => route.query.storyId], ([value, storyId]) => {
    if (value !== 'board' || typeof storyId !== 'string') return
    const requirement = pageData.requirements.value.find((row) => row.storyId === storyId)
    if (requirement) openRequirement(requirement)
  })

  watch(
    [workspaceName, selectedRepositoryNames, branch, baseBranch, skipInstall, skipGraphify],
    () => {
      previewResult.value = null
    },
    { deep: true },
  )

  onUnmounted(() => {
    cancelWorkspacePolling()
    inboxAnswers.flushPending()
  })

  /**
   * 打开需求详情抽屉：按选中 Story ID 加载对应的详情接口数据。
   * @param requirement 选中的需求
   * @returns Promise<void>，加载失败由 pageData.error 呈现
   */
  async function openRequirement(requirement: Requirement): Promise<void> {
    selectedRequirement.value = requirement
    try {
      await pageData.loadDetail(requirement.storyId)
    } catch (cause) {
      // loadDetail 内部已吞错并写入 pageData.error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[console] 加载需求详情失败', cause)
    }
  }

  /**
   * 打开某个 Story 的主会话总览。
   * @param storyId Story 标识
   */
  function focusStory(storyId: string): void {
    selectedStoryId.value = storyId
  }

  /**
   * 启动或接管 Story 服务。
   * @param requirement 需求
   * @returns Promise<void>
   */
  async function startStoryService(requirement: Requirement): Promise<void> {
    if (!requirement.workspacePath) return
    // 启动后把该 Story 设为当前上下文，右侧立刻显示它对应的服务信息
    selectedStoryId.value = requirement.storyId
    await lifecycle.start(requirement.storyId)
  }

  /**
   * 停止 Story 服务（服务端会先暂停关联定时任务）。
   * @param storyId Story 标识
   * @returns Promise<void>
   */
  async function stopStoryService(storyId: string): Promise<void> {
    await lifecycle.stop(storyId)
  }

  /**
   * 删除服务映射。
   * @param storyId Story 标识
   * @returns Promise<void>
   */
  async function removeStoryService(storyId: string): Promise<void> {
    await lifecycle.remove(storyId)
  }

  /**
   * 刷新服务状态。
   * @returns Promise<void>
   */
  async function refreshStoryServices(): Promise<void> {
    await lifecycle.refresh()
  }

  /**
   * 确保候选项目列表可用：新建弹窗等入口调用。
   * 已有数据直接复用（不发请求，服务端命中缓存零 readdir）；
   * 无数据先按缓存口径请求一次，返回仍为空且无错误时再强制扫描
   * （refresh=1 穿透服务端缓存）一次，扫描结果由服务端写盘缓存。
   * @returns Promise<void>
   */
  async function ensureRepositoryCandidates(): Promise<void> {
    if (repositoryCandidates.value.length > 0 || candidatesLoading.value) return
    await refreshRepositoryCandidates()
    if (repositoryCandidates.value.length === 0 && !candidatesError.value) {
      await refreshRepositoryCandidates(true)
    }
  }

  /**
   * 刷新工作区候选项目列表。
   * @param force 是否穿透服务端候选缓存（保存源目录配置后为 true）
   * @returns Promise<void>，错误写入 candidatesError
   */
  async function refreshRepositoryCandidates(force = false): Promise<void> {
    candidatesLoading.value = true
    candidatesError.value = ''
    try {
      const result: unknown = await apiRequest(
        `/api/v1/workspaces/candidates${force ? '?refresh=1' : ''}`,
      )
      repositoryCandidates.value = repositoryCandidateSchema.array().parse(result)
      const availableNames = new Set(repositoryCandidates.value.map((candidate) => candidate.name))
      selectedRepositoryNames.value = selectedRepositoryNames.value.filter((name) =>
        availableNames.has(name),
      )
      await loadApplicationMappings()
    } catch (cause) {
      candidatesError.value =
        cause instanceof Error ? cause.message : 'Repository discovery failed.'
    } finally {
      candidatesLoading.value = false
    }
  }

  /**
   * 读取已保存的差异映射。服务端只返回人工确认且与默认不一致的记录。
   * @returns Promise<void>，错误写入 mappingsError
   */
  async function loadApplicationMappings(): Promise<void> {
    mappingsError.value = ''
    try {
      applicationMappings.value = applicationMappingSchema
        .array()
        .parse(await apiRequest<unknown>('/api/v1/application-mappings'))
    } catch (cause) {
      mappingsError.value =
        cause instanceof Error ? cause.message : 'Unable to load application mappings.'
    }
  }

  /**
   * 打开映射表单：新增时清空草稿，编辑时只预填已发生变动的字段。
   * @param repoName 要编辑的仓库名；省略表示新增
   * @returns void
   */
  function openMappingDialog(repoName?: string): void {
    mappingFormError.value = ''
    const saved = repoName
      ? applicationMappings.value.find((mapping) => mapping.repoName === repoName)
      : undefined
    const savedProjectId = saved?.gitlabProjectId
    mappingEditingRepo.value = saved ? saved.repoName : null
    const form = mappingForm.value
    form.repoName = saved?.repoName ?? ''
    form.gitlabProjectId = savedProjectId
    form.devopsApp =
      saved?.devopsApp !== undefined && saved.devopsApp !== saved.repoName ? saved.devopsApp : ''
    form.devopsGroup =
      saved?.devopsGroup !== undefined && saved.devopsGroup !== defaultDevOpsGroup
        ? saved.devopsGroup
        : ''
    // 编辑时已保存的项目 ID 需要一个占位选项，否则下拉无法显示已选值
    mappingProjectOptions.value =
      savedProjectId !== undefined
        ? [{ id: savedProjectId, pathWithNamespace: `GitLab 项目 #${savedProjectId}（已保存）` }]
        : []
    mappingDialogOpen.value = true
    if (form.repoName) void loadMappingProjectOptions(form.repoName)
  }

  /**
   * 关闭映射表单并清理草稿与搜索候选。
   * @returns void
   */
  function closeMappingDialog(): void {
    mappingDialogOpen.value = false
    mappingEditingRepo.value = null
    mappingFormError.value = ''
    mappingProjectOptions.value = []
  }

  /**
   * 按关键字搜索 GitLab 项目，结果只作为人工选择候选，不写库也不自动采用。
   * 编辑态保留已保存项目的占位选项，避免搜索结果变化导致已选值丢失。
   * @param query 搜索关键字（通常为仓库名）
   * @returns Promise<void>，错误写入 mappingFormError
   */
  async function loadMappingProjectOptions(query: string): Promise<void> {
    const keyword = query.trim()
    if (!keyword) {
      mappingProjectOptions.value = []
      return
    }
    mappingProjectsLoading.value = true
    try {
      const search = new URLSearchParams({ search: keyword })
      const result: unknown = await apiRequest(`/api/v1/gitlab/projects?${search}`)
      const projects = gitLabProjectSchema.array().parse(result)
      const savedProjectId = applicationMappings.value.find(
        (mapping) => mapping.repoName === mappingEditingRepo.value,
      )?.gitlabProjectId
      const savedOption = mappingProjectOptions.value.find((option) => option.id === savedProjectId)
      mappingProjectOptions.value = [
        ...(savedOption && !projects.some((project) => project.id === savedProjectId)
          ? [savedOption]
          : []),
        ...projects,
      ]
    } catch (cause) {
      mappingFormError.value =
        cause instanceof Error ? cause.message : 'GitLab project search failed.'
    } finally {
      mappingProjectsLoading.value = false
    }
  }

  /**
   * 提交新增或编辑的映射。与默认约定完全一致时拒绝写入，沿用默认即可。
   * @returns Promise<void>，错误写入 mappingFormError
   */
  async function submitMappingForm(): Promise<void> {
    mappingFormError.value = ''
    const form = mappingForm.value
    const repoName = form.repoName.trim()
    if (!repoName || !mappingFormChanged.value) {
      mappingFormError.value = '与默认规则一致，无需单独保存；如需移除已有映射请点击「恢复默认」。'
      return
    }
    const input: ApplicationMapping = {
      repoName,
      devopsApp: form.devopsApp.trim() || repoName,
      devopsGroup: form.devopsGroup.trim() || defaultDevOpsGroup,
      ...(typeof form.gitlabProjectId === 'number'
        ? { gitlabProjectId: form.gitlabProjectId }
        : {}),
    }
    const parsed = applicationMappingSchema.safeParse(input)
    if (!parsed.success) {
      mappingFormError.value = parsed.error.issues.map((issue) => issue.message).join(' ')
      return
    }
    mappingSaving.value = true
    try {
      applicationMappings.value = applicationMappingSchema.array().parse(
        await apiRequest<unknown>('/api/v1/application-mappings', {
          method: 'PUT',
          body: JSON.stringify(parsed.data),
        }),
      )
      closeMappingDialog()
    } catch (cause) {
      mappingFormError.value =
        cause instanceof Error ? cause.message : 'Unable to save application mapping.'
    } finally {
      mappingSaving.value = false
    }
  }

  /**
   * 删除差异映射，使该仓库回到默认约定。
   * @param repoName git 仓库名
   * @returns Promise<void>，错误写入 mappingsError
   */
  async function removeApplicationMapping(repoName: string): Promise<void> {
    mappingRemoving.value = repoName
    mappingsError.value = ''
    try {
      applicationMappings.value = applicationMappingSchema
        .array()
        .parse(
          await apiRequest<unknown>(
            `/api/v1/application-mappings/${encodeURIComponent(repoName)}`,
            { method: 'DELETE' },
          ),
        )
    } catch (cause) {
      mappingsError.value =
        cause instanceof Error ? cause.message : 'Unable to remove application mapping.'
    } finally {
      mappingRemoving.value = ''
    }
  }

  function workspaceRequest(): Record<string, unknown> {
    return {
      workspaceName: workspaceName.value,
      repositoryNames: selectedRepositoryNames.value,
      ...(branch.value ? { branch: branch.value } : {}),
      ...(baseBranch.value ? { baseBranch: baseBranch.value } : {}),
      skipInstall: skipInstall.value,
      skipGraphify: skipGraphify.value,
      ...(addModeTarget.value ? { mode: 'Add' } : {}),
    }
  }

  async function previewWorkspace(): Promise<void> {
    workspaceError.value = ''
    workspaceJob.value = null
    try {
      previewResult.value = workspacePreviewSchema.parse(
        await apiRequest<unknown>('/api/v1/workspaces/initialize/preview', {
          method: 'POST',
          body: JSON.stringify(workspaceRequest()),
        }),
      )
    } catch (cause) {
      workspaceError.value = cause instanceof Error ? cause.message : 'DryRun failed.'
    }
  }

  async function startWorkspace(): Promise<void> {
    if (!workspaceName.value || !selectedRepositoryNames.value.length) {
      workspaceError.value = '请先填写工作区名并选择至少一个项目。'
      return
    }
    workspaceError.value = ''
    workspaceJob.value = null
    // 在 POST 发起前就作废旧轮询并置提交中：POST 飞行期间 workspaceJob 尚未赋值，
    // 仅靠 workspaceRunning 无法禁用按钮，必须靠 workspaceSubmitting 防止连点并发创建。
    cancelWorkspacePolling()
    // 记录本轮要绑定的 TAPD 输入，供 job 成功后写入；仅在填了链接时绑定。
    // 目标工作区名在此刻快照，避免回调的 await 期间被新一轮 job 覆盖导致写错工作区。
    // 向已有工作区新增项目时不做 TAPD 绑定（绑定属于工作区创建流程）
    const tapdStoryId = addModeTarget.value ? '' : workspaceTapdInput.value.trim()
    pendingWorkspaceBinding = tapdStoryId
      ? {
          tapdStoryId,
          storyTitle: workspaceTapdTitle.value.trim(),
          workspaceName: workspaceName.value,
        }
      : null
    workspaceSubmitting.value = true
    try {
      workspaceJob.value = workspaceInitializationJobSchema.parse(
        await apiRequest<unknown>('/api/v1/workspaces/initialize', {
          method: 'POST',
          body: JSON.stringify(workspaceRequest()),
        }),
      )
      // 用自增后的最新令牌发起本轮轮询
      pollWorkspaceJob(workspaceJob.value.id, workspacePollGeneration)
    } catch (cause) {
      workspaceError.value =
        cause instanceof Error ? cause.message : 'Unable to start workspace initialization.'
    } finally {
      // 提交阶段结束；此后忙碌态由 job 的 running 状态接管
      workspaceSubmitting.value = false
    }
  }

  /**
   * 工作区变更（新建 / 续跑初始化成功）后统一刷新所有受影响视图数据。
   *
   * 工作区初始化会改变本地扫描结果，进而影响统一快照的 local 段、工作区列表、
   * 以及发布页使用的应用差异映射，因此三处数据一起更新：
   * store.refresh(true) 重建快照 local 段 + tapd + connectivity；
   * refreshWorkspaces() 刷新工作区列表；loadApplicationMappings() 刷新发布页映射。
   *
   * 三路并发执行。三者内部已各自 try/catch 并把错误写入对应 error ref，正常情况下
   * 不会 reject；此处用 Promise.allSettled 作防御性兜底——万一某路意外抛出，既不阻断
   * 其它两路，也通过 toast 给用户可见反馈，而不是只写控制台。
   *
   * @returns Promise<void>，永不 reject；常规失败信息由各函数自身的 error ref 呈现
   */
  /**
   * 工作区创建成功后，把提交时填写的 TAPD 需求写入「工作区 ↔ TAPD 需求」绑定。
   * 独立于其它刷新：工作区已真实存在即应绑定，不受快照/映射刷新成败影响。
   * 绑定失败不回滚已创建的工作区，仅提示，用户仍可在看板补绑。
   * @returns Promise<void>，永不 reject
   */
  async function applyPendingWorkspaceBinding(): Promise<void> {
    const binding = pendingWorkspaceBinding
    pendingWorkspaceBinding = null
    if (!binding) return
    try {
      await apiRequest('/api/v1/workspace-bindings', {
        method: 'PUT',
        body: JSON.stringify({
          tapdStoryId: binding.tapdStoryId,
          workspaceName: binding.workspaceName,
          ...(binding.storyTitle ? { storyTitle: binding.storyTitle } : {}),
        }),
      })
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '未知错误'
      actionToasts.notify(`工作区已创建，但绑定 TAPD 需求失败：${message}`, 'error')
    }
  }

  /**
   * 工作区变更后的唯一刷新入口：严格按「先写库、再绑定、后读库」顺序执行。
   * 先强制重扫把新工作区写进 DB 并同步下拉，再提交可能挂起的 TAPD 绑定，
   * 最后才并发刷新看板/当前页/应用映射，避免旧 DB 数据覆盖新工作区或导致绑定 404。
   */
  async function refreshAfterWorkspaceChange(): Promise<void> {
    // 第一步：强制重扫写库 + 更新共享 workspaces + board.setWorkspaces 下拉，一次完成。
    await refreshWorkspacesAndBoard(true)
    // 第二步：此时 DB 已有新工作区，PUT 绑定校验能命中。
    await applyPendingWorkspaceBinding()
    // 第三步：DB 已新，这些读 DB 的刷新不会再拿到旧数据；失败 toast 逻辑保留。
    const results = await Promise.allSettled([
      board.load(true),
      refreshCurrentPage(),
      loadApplicationMappings(),
    ])
    const failed = results.filter(
      (item): item is PromiseRejectedResult => item.status === 'rejected',
    )
    if (failed.length) {
      const reasons = failed.map((item) =>
        item.reason instanceof Error ? item.reason.message : '未知错误',
      )
      actionToasts.notify(`工作区已创建，但部分数据刷新失败：${reasons.join('；')}`, 'error')
    }
  }

  /** 工作区任务轮询用途：初始化与移除项目在终态后的刷新策略不同 */
  type WorkspacePollPurpose = { kind: 'initialize' } | { kind: 'remove'; workspaceName: string }

  /**
   * 轮询工作区初始化任务，直至进入终态。
   * 通过 generation 令牌保证只有最新一轮轮询的回调能写入状态并触发刷新：
   * 回调入口与请求返回后各校验一次，避免使用旧响应覆盖新 job 或触发多余刷新。
   *
   * @param jobId 初始化任务 ID
   * @param generation 发起本轮轮询时的代际令牌
   * @param purpose 轮询用途；移除项目进入终态后按单工作区增量刷新
   */
  function pollWorkspaceJob(
    jobId: string,
    generation: number,
    purpose: WorkspacePollPurpose = { kind: 'initialize' },
  ): void {
    if (workspacePollTimer) clearTimeout(workspacePollTimer)
    workspacePollTimer = setTimeout(async () => {
      // 令牌校验：代际不一致说明已被新一轮/关闭/卸载作废，直接丢弃
      if (generation !== workspacePollGeneration) return
      try {
        const next = workspaceInitializationJobSchema.parse(
          await apiRequest<unknown>(`/api/v1/workspaces/initialize/${jobId}`),
        )
        // 请求飞行期间可能已作废，二次校验，避免用旧响应覆盖新状态
        if (generation !== workspacePollGeneration) return
        workspaceJob.value = next
        if (next.status === 'running') {
          // 递归沿用同一令牌与用途
          pollWorkspaceJob(jobId, generation, purpose)
        } else if (purpose.kind === 'remove') {
          // 移除任务进入终态：无论成功或失败都可能已改动磁盘，按单工作区增量刷新最新项目信息
          await refreshAfterWorkspaceRemove(purpose.workspaceName)
          if (next.status !== 'succeeded') {
            actionToasts.notify(
              `移除项目未成功（${next.status}，退出码 ${next.exitCode ?? '未知'}）`,
              'error',
            )
          }
        } else if (next.status === 'succeeded') {
          // 统一走唯一入口：内部顺序保证「先写库 → 再绑定 → 后读库」，
          // 不能在此处提前 applyPendingWorkspaceBinding，否则 DB 未命中必现 404。
          await refreshAfterWorkspaceChange()
          // 创建完成后自动关闭弹窗，避免用户误以为仍在提交中而手动关闭
          closeCreateDialog()
        }
        // failed / interrupted 等其它终态：仅更新 workspaceJob，不触发刷新（沿用原行为）
      } catch (cause) {
        workspaceError.value =
          cause instanceof Error ? cause.message : 'Unable to read initialization progress.'
      }
    }, 1000)
  }

  /** 初始化任务是否可续跑：中断或失败，且保存了原始参数 */
  const canResumeWorkspaceJob = computed(() => {
    const job = workspaceJob.value
    if (!job) return false
    if (job.status !== 'interrupted' && job.status !== 'failed') return false
    return Boolean(job.request)
  })

  /**
   * 续跑中断的初始化任务。
   * 服务端以同一参数重放幂等脚本，无法重新附着原进程，因此需要显式确认。
   * @returns Promise<void>
   */
  async function resumeWorkspaceJob(): Promise<void> {
    const job = workspaceJob.value
    if (!job) return
    workspaceError.value = ''
    // 与新建一致：POST 前作废旧轮询并置提交中，防止续跑请求飞行期间重复操作
    cancelWorkspacePolling()
    workspaceSubmitting.value = true
    try {
      workspaceJob.value = workspaceInitializationJobSchema.parse(
        await apiRequest<unknown>(`/api/v1/workspaces/initialize/${job.id}/resume`, {
          method: 'POST',
          body: JSON.stringify({ acknowledgeRerun: true }),
        }),
      )
      pollWorkspaceJob(job.id, workspacePollGeneration)
    } catch (cause) {
      workspaceError.value = cause instanceof Error ? cause.message : '续跑初始化任务失败。'
    } finally {
      workspaceSubmitting.value = false
    }
  }

  /* ------------------------- 工作区管理：列表 / 详情 / 删除 ------------------------- */

  /**
   * 拉取工作区列表（含每个工作区包含的项目及其分支）。
   *
   * 常规读走 DB 派生数据；force=true 时后端重扫磁盘并同步写库，
   * 用于用户显式刷新或工作区目录刚发生变化的场景。
   * @param force 是否强制重扫磁盘并同步 DB
   * @returns Promise<boolean> 是否拉取成功；失败信息同时写入 workspacesError
   */
  async function refreshWorkspaces(force = false): Promise<boolean> {
    workspacesLoading.value = true
    workspacesError.value = ''
    try {
      const result: unknown = await apiRequest(
        force ? '/api/v1/workspaces?refresh=1' : '/api/v1/workspaces',
      )
      workspaces.value = workspaceSummarySchema.array().parse(result)
      // 抽屉打开时同步刷新详情，避免删除/新建后展示旧数据
      const current = selectedWorkspace.value
      if (current) {
        selectedWorkspace.value =
          workspaces.value.find((item) => item.name === current.name) ?? null
      }
      return true
    } catch (cause) {
      workspacesError.value = cause instanceof Error ? cause.message : '工作区列表加载失败。'
      return false
    } finally {
      workspacesLoading.value = false
    }
  }

  /**
   * 刷新工作区列表，并同步看板的工作区下拉选项（不查询 TAPD）。
   *
   * 发布页/看板的「刷新」按钮都要走这里：看板「选择本地工作区」下拉的数据源是
   * board.workspaces，与发布页的 workspaces 相互独立。只刷 workspaces 会导致
   * 新建工作区在看板下拉中不可见、无法绑定 TAPD。
   * refreshWorkspaces() 默认走 DB（零 TAPD 请求），force=true 时重扫磁盘并写库；
   * 成功后把同一份结果注入 board.setWorkspaces；失败时保持旧值不动，避免用旧数据
   * 冒充「已刷新」。TAPD 数据由看板「刷新 TAPD」按钮单独负责。
   * @param force 是否强制重扫磁盘并同步 DB
   * @returns Promise<void>，永不 reject
   */
  async function refreshWorkspacesAndBoard(force = false): Promise<void> {
    // 用返回值判断成败，不读 workspacesError：并发刷新时该 ref 可能被其它请求清空
    const ok = await refreshWorkspaces(force)
    if (ok) board.setWorkspaces(workspaces.value)
  }

  /**
   * 增量刷新单个工作区（移除项目等只影响单个工作区的场景）。
   *
   * 调用后端增量刷新接口：只重读目标工作区的配置文件与项目信息并更新派生表对应行，
   * 不清空/重扫其它工作区；成功后同步发布页列表、详情抽屉与看板下拉缓存。
   * 增量接口不可用时回退为读 DB 列表（不触发全量扫盘）。
   * @param workspaceName 目标工作区名
   * @returns Promise<boolean> 是否刷新成功
   */
  async function refreshWorkspaceIncremental(workspaceName: string): Promise<boolean> {
    try {
      const updated = workspaceSummarySchema.parse(
        await apiRequest<unknown>(
          `/api/v1/workspaces/${encodeURIComponent(workspaceName)}/refresh`,
          { method: 'POST' },
        ),
      )
      const exists = workspaces.value.some((item) => item.name === updated.name)
      // 列表中存在则原位替换，避免整表重建；不存在时补入最新摘要
      workspaces.value = exists
        ? workspaces.value.map((item) => (item.name === updated.name ? updated : item))
        : [...workspaces.value, updated]
      // 抽屉打开时同步刷新详情，避免移除项目后仍展示旧项目列表
      if (selectedWorkspace.value?.name === updated.name) {
        selectedWorkspace.value = updated
      }
      // 同步看板工作区下拉缓存，避免其它页仍显示旧项目信息
      board.setWorkspaces(workspaces.value)
      return true
    } catch {
      // 回退到读 DB 列表（force=false 不触发全量扫盘），失败信息由 refreshWorkspaces 写入
      return refreshWorkspaces(false)
    }
  }

  /**
   * 移除项目后的定向刷新：只增量刷新受影响工作区，并刷新看板下拉、当前页与映射数据。
   * @param workspaceName 被移除项目所在的工作区名
   * @returns Promise<void>，永不 reject
   */
  async function refreshAfterWorkspaceRemove(workspaceName: string): Promise<void> {
    const ok = await refreshWorkspaceIncremental(workspaceName)
    if (!ok) return
    const results = await Promise.allSettled([
      board.load(true),
      // 移除项目只改动单个工作区，当前页刷新不得再触发 refresh=1 全量重扫工作区
      refreshCurrentPage({ workspaceRescan: false }),
      loadApplicationMappings(),
    ])
    const failed = results.filter(
      (item): item is PromiseRejectedResult => item.status === 'rejected',
    )
    if (failed.length) {
      const reasons = failed.map((item) =>
        item.reason instanceof Error ? item.reason.message : '未知错误',
      )
      actionToasts.notify(`已移除项目，但部分数据刷新失败：${reasons.join('；')}`, 'error')
    }
  }

  /**
   * 打开工作区详情抽屉。
   * 先展示缓存摘要，再对该工作区做一次增量检查（只重读这一个工作区）更新最新项目信息，
   * 不触发整库全量扫盘；接口失败时回退读 DB 列表。
   * @param workspace 列表中被点击的工作区
   */
  function openWorkspaceDetail(workspace: WorkspaceSummary): void {
    selectedWorkspace.value = workspace
    void refreshWorkspaceIncremental(workspace.name)
  }

  /** 重置新建表单并打开新建弹窗。 */
  function openCreateDialog(): void {
    // 作废旧 job 的在途回调，避免重复打开弹窗时被上一轮轮询覆盖状态或触发多余刷新
    cancelWorkspacePolling()
    addModeTarget.value = null
    workspaceName.value = ''
    branch.value = ''
    baseBranch.value = ''
    selectedRepositoryNames.value = []
    skipInstall.value = false
    skipGraphify.value = false
    workspaceTapdInput.value = ''
    workspaceTapdTitle.value = ''
    pendingWorkspaceBinding = null
    previewResult.value = null
    workspaceJob.value = null
    workspaceError.value = ''
    createDialogOpen.value = true
    // 弹窗打开时确保项目候选可用：有数据直接复用；无数据先取缓存，仍为空则强制扫描一次
    void ensureRepositoryCandidates()
  }

  /**
   * 以「向已有工作区新增项目」模式打开表单：工作区名预填且只读，
   * 候选列表中已包含的项目在提交时由脚本幂等跳过。
   * @param workspace 目标工作区
   */
  function openAddDialog(workspace: WorkspaceSummary): void {
    cancelWorkspacePolling()
    addModeTarget.value = workspace.name
    workspaceName.value = workspace.name
    branch.value = ''
    baseBranch.value = ''
    selectedRepositoryNames.value = []
    skipInstall.value = false
    skipGraphify.value = false
    workspaceTapdInput.value = ''
    workspaceTapdTitle.value = ''
    pendingWorkspaceBinding = null
    previewResult.value = null
    workspaceJob.value = null
    workspaceError.value = ''
    createDialogOpen.value = true
    void ensureRepositoryCandidates()
  }

  /** 关闭新建弹窗；提交中或初始化任务运行中时禁止关闭，避免丢失进度。 */
  function closeCreateDialog(): void {
    if (workspaceBusy.value) return
    cancelWorkspacePolling()
    createDialogOpen.value = false
    addModeTarget.value = null
  }

  /**
   * el-dialog 关闭前的守卫：提交中或初始化任务运行中不允许关闭。
   * 忙碌时不再静默忽略，而是给出可见提示，避免 ESC / 遮罩关闭无反应让用户误以为卡死。
   * @param done 允许关闭时调用的回调
   */
  function beforeCreateDialogClose(done: () => void): void {
    if (workspaceBusy.value) {
      actionToasts.notify('工作区初始化进行中，请等待完成后再关闭。', 'error')
      return
    }
    cancelWorkspacePolling()
    addModeTarget.value = null
    done()
  }

  /**
   * 打开删除确认弹窗。
   * @param workspace 待删除的工作区
   */
  function openDeleteDialog(workspace: WorkspaceSummary): void {
    workspacePendingDelete.value = workspace
    deleteConfirmText.value = ''
    deleteError.value = ''
    deleteResult.value = null
    deleteDialogOpen.value = true
  }

  /** 关闭删除确认弹窗并重置输入。 */
  function closeDeleteDialog(): void {
    if (deleting.value) return
    deleteDialogOpen.value = false
    workspacePendingDelete.value = null
    deleteConfirmText.value = ''
  }

  /**
   * 执行工作区删除：后端移除 git worktree 登记并删除工作区目录，不删除远程分支。
   * @returns Promise<void>
   */
  async function confirmDeleteWorkspace(): Promise<void> {
    const workspace = workspacePendingDelete.value
    if (!workspace || !canConfirmDelete.value || deleting.value) return
    deleting.value = true
    deleteError.value = ''
    deleteResult.value = null
    try {
      const result: unknown = await apiRequest<unknown>(
        `/api/v1/workspaces/${encodeURIComponent(workspace.name)}`,
        {
          method: 'DELETE',
          body: JSON.stringify({ confirmText: deleteConfirmationPhrase }),
        },
      )
      deleteResult.value = workspaceDeleteResultSchema.parse(result)
      if (selectedWorkspace.value?.name === workspace.name) selectedWorkspace.value = null
      // 删除后同步看板下拉，避免已删除的工作区仍可被选择；强制重扫确认目录状态
      await refreshWorkspacesAndBoard(true)
    } catch (cause) {
      deleteError.value = cause instanceof Error ? cause.message : '工作区删除失败。'
    } finally {
      deleting.value = false
    }
  }

  /**
   * 打开「移除项目」确认弹窗。
   * @param workspace 目标工作区
   * @param projects 预选项目；详情抽屉中针对单个项目移除时传入
   */
  function openRemoveDialog(workspace: WorkspaceSummary, projects?: string[]): void {
    removeTarget.value = workspace
    removeRepositoryNames.value = projects ? [...projects] : []
    removeConfirmText.value = ''
    removeError.value = ''
    removeDialogOpen.value = true
  }

  /** 关闭移除确认弹窗并重置输入。 */
  function closeRemoveDialog(): void {
    if (removing.value) return
    removeDialogOpen.value = false
    removeTarget.value = null
    removeRepositoryNames.value = []
    removeConfirmText.value = ''
    removeError.value = ''
  }

  /** el-dialog 关闭前守卫：移除进行中不允许 ESC / 遮罩关闭 */
  function beforeRemoveDialogClose(done: () => void): void {
    if (removing.value) return
    closeRemoveDialog()
    done()
  }

  /**
   * 执行项目移除：后端以 Remove 模式启动初始化任务，轮询成功后统一刷新工作区数据。
   * 源仓库的本地分支不会被删除。
   * @returns Promise<void>
   */
  async function confirmRemoveProjects(): Promise<void> {
    const workspace = removeTarget.value
    if (!workspace || !canConfirmRemove.value || removing.value) return
    removing.value = true
    removeError.value = ''
    cancelWorkspacePolling()
    workspaceJob.value = null
    try {
      workspaceJob.value = workspaceInitializationJobSchema.parse(
        await apiRequest<unknown>(
          `/api/v1/workspaces/${encodeURIComponent(workspace.name)}/remove`,
          {
            method: 'POST',
            body: JSON.stringify({
              repositoryNames: removeRepositoryNames.value,
              confirmText: removeConfirmationPhrase,
            }),
          },
        ),
      )
      pollWorkspaceJob(workspaceJob.value.id, workspacePollGeneration, {
        kind: 'remove',
        workspaceName: workspace.name,
      })
      removeDialogOpen.value = false
      removeTarget.value = null
      removeRepositoryNames.value = []
      removeConfirmText.value = ''
      removeError.value = ''
    } catch (cause) {
      removeError.value = cause instanceof Error ? cause.message : '移除项目失败。'
    } finally {
      removing.value = false
    }
  }

  /* ------------------------- 发布页：按工作区构建与创建 MR ------------------------- */

  /** 发布页的 6 档构建环境，顺序即分段器展示顺序 */
  const buildEnvironments: readonly BuildEnvironment[] = [
    'dev',
    'test',
    'pre',
    'pre-txnj',
    'prod-txnj',
    'prod',
  ]
  /** 当前选中的构建环境 */
  const selectedBuildEnv = ref<BuildEnvironment>('dev')
  /** DevOps 数据是否连接：取发布门控页接口的通道状态 */
  const devopsOk = computed(() => pageData.devopsChannel.value?.ok ?? false)
  /**
   * 当前是否处于 Harness Phase 4-6 门控区间：该区间发布写操作硬禁用，由发布助手负责。
   */
  const releaseGatePhase = computed<number | undefined>(() => {
    const phases = pageData.harnessActive.value
      .map((active) => active.phase)
      .filter((phase): phase is number => typeof phase === 'number' && phase >= 4 && phase <= 6)
    return phases.length ? Math.min(...phases) : undefined
  })
  /** 构建写操作是否可用：门控未命中 + DevOps 已连接 */
  const buildAllowed = computed(() => !releaseGatePhase.value && devopsOk.value)
  /** 构建不可用的原因文案（用于按钮 tooltip 与横幅），可用时为空 */
  const buildBlockReason = computed(() => {
    if (releaseGatePhase.value !== undefined) {
      return `Harness 正在执行 Phase ${releaseGatePhase.value}，由发布助手负责；此阶段禁止触发构建与创建 MR。`
    }
    if (!devopsOk.value)
      return 'DevOps 通道不可用：构建与创建 MR 已禁用，工作区管理不受影响；请到「连接与配置」检查会话。'
    return ''
  })

  /**
   * 取环境固定口径（分支 / build_other / MR 目标分支），模板通过函数访问。
   * @param env 环境标识
   * @returns 环境固定参数
   */
  function envSpecOf(env: BuildEnvironment): BuildEnvironmentSpec {
    return buildEnvironmentSpecs[env]
  }

  /**
   * 取环境对应的 build_other 值（模板通过函数访问）。
   * @param env 环境标识
   * @returns build_other 字符串
   */
  function buildOtherOf(env: BuildEnvironment): string {
    return buildEnvironmentSpecs[env].buildOther
  }

  /**
   * 取环境对应的构建分支（模板通过函数访问）。
   * @param env 环境标识
   * @returns origin/xxx 形式的分支
   */
  function branchOfEnv(env: BuildEnvironment): string {
    return buildEnvironmentSpecs[env].branch
  }

  /** 二次确认弹窗开关 */
  const buildConfirmOpen = ref(false)
  /** 二次确认弹窗展示的构建清单 */
  const buildConfirmItems = ref<BuildConfirmItem[]>([])
  /** 正在提交构建的应用集合（真实回执前禁用重复点击） */
  const buildingApps = ref<string[]>([])
  /** 构建结果汇总：逐应用记录成功/失败 */
  interface BuildOutcome {
    app: string
    ok: boolean
    message: string
    number?: string
  }
  const buildOutcomes = ref<BuildOutcome[]>([])

  /**
   * 计算某项目最终用于构建的 DevOps 应用名：优先人工映射，否则沿用仓库名。
   * @param projectName 项目/仓库名
   * @returns DevOps 应用名
   */
  function devopsAppOf(projectName: string): string {
    return (
      applicationMappings.value.find((mapping) => mapping.repoName === projectName)?.devopsApp ??
      projectName
    )
  }

  /**
   * 计算某项目最终用于构建的 DevOps 分组：优先人工映射，否则用默认分组。
   * @param projectName 项目/仓库名
   * @returns DevOps 分组名
   */
  function devopsGroupOf(projectName: string): string {
    return (
      applicationMappings.value.find((mapping) => mapping.repoName === projectName)?.devopsGroup ??
      defaultDevOpsGroup
    )
  }

  /**
   * 切换构建环境时只需更新选中项；无锁状态可清理。
   * @param env 目标环境
   */
  function selectBuildEnv(env: BuildEnvironment): void {
    selectedBuildEnv.value = env
  }

  /**
   * 打开二次确认弹窗：逐项列出即将构建的应用，用户核对后才提交。
   * @param items 待构建清单
   */
  function openBuildConfirm(items: BuildConfirmItem[]): void {
    buildConfirmItems.value = items
    buildOutcomes.value = []
    buildConfirmOpen.value = true
  }

  /**
   * 为单个项目打开构建确认。
   * @param workspace 工作区名
   * @param project 项目名
   */
  function requestSingleBuild(workspace: string, project: string): void {
    openBuildConfirm([
      {
        workspace,
        project,
        group: devopsGroupOf(project),
        app: devopsAppOf(project),
      },
    ])
  }

  /**
   * 收集某工作区中可构建的项目清单。
   * @param workspaceName 工作区名
   * @returns 构建清单
   */
  function collectBuildItems(workspaceName: string): BuildConfirmItem[] {
    const workspace = workspaces.value.find((item) => item.name === workspaceName)
    if (!workspace) return []
    return workspace.projects.map((project) => ({
      workspace: workspace.name,
      project: project.name,
      group: devopsGroupOf(project.name),
      app: devopsAppOf(project.name),
    }))
  }

  /**
   * 为整个工作区的所有项目打开一键构建确认。
   * @param workspace 工作区名
   */
  function requestWorkspaceBuild(workspace: string): void {
    const items = collectBuildItems(workspace)
    if (!items.length) {
      actionToasts.notify(`工作区「${workspace}」没有项目，无法构建。`, 'error')
      return
    }
    openBuildConfirm(items)
  }

  /**
   * 为多个选中工作区汇总并去重后的项目打开一键构建确认。
   * @param workspaceNames 选中的工作区名称列表
   * @returns 是否成功打开确认弹窗
   */
  function requestWorkspacesBuild(workspaceNames: string[]): boolean {
    if (!buildAllowed.value || buildingApps.value.length > 0) return false
    const items = collectSummarizedBuildItems(
      workspaces.value,
      workspaceNames,
      devopsAppOf,
      devopsGroupOf,
    )
    if (!items.length) {
      actionToasts.notify('所选工作区没有可构建的项目。', 'error')
      return false
    }
    openBuildConfirm(items)
    return true
  }

  /** 二次确认是否可提交：仅在途时禁用 */
  const canSubmitBuild = computed(() => buildingApps.value.length === 0)

  /**
   * 真正提交构建：逐应用串行请求，等每个真实回执后再推进，不乐观更新。
   * 分支、build_other、env 字段完全由后端按所选环境固定映射决定。
   * @returns Promise<void>
   */
  async function submitBuilds(): Promise<void> {
    if (!canSubmitBuild.value) return
    const env = selectedBuildEnv.value
    buildOutcomes.value = []
    for (const item of buildConfirmItems.value) {
      buildingApps.value.push(item.app)
      try {
        const result = buildTriggerResultSchema.parse(
          await apiRequest<unknown>('/api/v1/devops/build', {
            method: 'POST',
            body: JSON.stringify({ group: item.group, app: item.app, env }),
          }),
        )
        buildOutcomes.value.push({
          app: item.app,
          ok: true,
          message: result.number ? `构建号 ${result.number}` : '已提交构建',
          ...(result.number ? { number: result.number } : {}),
        })
      } catch (cause) {
        buildOutcomes.value.push({
          app: item.app,
          ok: false,
          message: cause instanceof Error ? cause.message : '触发构建失败。',
        })
      } finally {
        buildingApps.value = buildingApps.value.filter((name) => name !== item.app)
      }
    }
    const failed = buildOutcomes.value.filter((outcome) => !outcome.ok).length
    actionToasts.notify(
      failed
        ? `构建完成：成功 ${buildOutcomes.value.length - failed} 个，失败 ${failed} 个。`
        : `构建已提交：${buildOutcomes.value.length} 个。`,
      failed ? 'error' : 'success',
    )
  }

  /**
   * 判断某应用当前是否正在提交构建。
   * @param app DevOps 应用名
   * @returns 提交中返回 true
   */
  function isAppBuilding(app: string): boolean {
    return buildingApps.value.includes(app)
  }

  /* ------------------------- 发布页：批量发布 ------------------------- */

  /** textarea 中原始输入的制品链接文本（每行一个） */
  const deployText = ref('')
  /** 二次确认弹窗开关 */
  const deployConfirmOpen = ref(false)
  /** 解析后待发布的制品链接（已校验、去重） */
  const deployParsedUrls = ref<string[]>([])
  /** 发布提交中标记（真实回执前禁用重复点击） */
  const deploySubmitting = ref(false)
  /** 最近一次发布回执，供结果区展示；不宣称"已上线" */
  const deployOutcome = ref<{
    env: string
    urls: string[]
    ok: boolean
    message: string
    raw?: unknown
  } | null>(null)

  /**
   * 当前是否允许批量发布：顶部所选环境在白名单内，且未处于 Harness 发布写操作锁定。
   * 环境白名单与后端 deployMultipleRequestSchema 共用同一份口径。
   */
  const deployAllowed = computed(
    () =>
      buildAllowed.value &&
      (deployEnvironments as readonly string[]).includes(selectedBuildEnv.value),
  )

  /**
   * 解析 textarea 文本：按换行/逗号/空白拆分，过滤空项，仅保留 http(s) URL，按首次出现去重。
   * @param text 用户输入的原始文本
   * @returns 合法且去重的制品链接列表
   */
  function parseDeployUrls(text: string): string[] {
    const parts = text
      .split(/[\r\n,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const seen = new Set<string>()
    const result: string[] = []
    for (const part of parts) {
      let parsed: URL
      try {
        parsed = new URL(part)
      } catch {
        continue
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      if (seen.has(part)) continue
      seen.add(part)
      result.push(part)
    }
    return result
  }

  /**
   * 点击「发布」：先解析校验链接，合法则打开二次确认弹窗逐条列出制品。
   * @returns void
   */
  function requestDeploy(): void {
    if (!deployAllowed.value) return
    const urls = parseDeployUrls(deployText.value)
    if (!urls.length) {
      actionToasts.notify('请至少输入一个合法的 http(s) 制品链接。', 'error')
      return
    }
    deployParsedUrls.value = urls
    deployOutcome.value = null
    deployConfirmOpen.value = true
  }

  /**
   * 真正提交批量发布：调用后端一次发布全部制品，等待 DevOps 真实回执。
   * 请求体只带 urls 与 env，force/timeout 由后端用 schema 默认值补齐。
   * @returns Promise<void>
   */
  async function submitDeploy(): Promise<void> {
    if (deploySubmitting.value || !deployAllowed.value || !deployParsedUrls.value.length) return
    const env = selectedBuildEnv.value
    const urls = [...deployParsedUrls.value]
    deploySubmitting.value = true
    try {
      // 前端预校验与后端 schema 保持同一口径，提前拦截异常环境
      deployMultipleRequestSchema.parse({ urls, env })
      const result = deployMultipleResultSchema.parse(
        await apiRequest<unknown>('/api/v1/devops/deploy-multiple', {
          method: 'POST',
          body: JSON.stringify({ urls, env }),
        }),
      )
      deployOutcome.value = {
        env: result.env,
        urls: result.urls,
        ok: true,
        message: '发布请求已被 DevOps 接受（异步执行，非已上线）。',
        ...(result.raw !== undefined ? { raw: result.raw } : {}),
      }
      actionToasts.notify(`已提交 ${urls.length} 个制品到 ${env} 环境发布。`, 'success')
      deployConfirmOpen.value = false
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '批量发布失败。'
      deployOutcome.value = { env, urls, ok: false, message }
      actionToasts.notify(message, 'error')
    } finally {
      deploySubmitting.value = false
    }
  }

  /* ------------------------- 发布页：创建 MR ------------------------- */

  /** 当前正在创建 MR 的「工作区/项目」键集合 */
  const releaseMrCreating = ref<string[]>([])
  /** 创建 MR 的错误提示 */
  const releaseMrError = ref('')
  /** 创建 MR 结果弹窗开关 */
  const releaseMrDialogOpen = ref(false)
  /** 创建 MR 结果弹窗展示的项（含可打开的 MR 链接） */
  const releaseMrDialogItems = ref<WorkspaceMergeRequestCreateItem[]>([])
  /** 最近一次批量打开 MR 时被浏览器弹窗拦截的数量 */
  const releaseMrBlockedCount = ref(0)
  /** 当前弹窗中可在浏览器打开的 MR 链接列表 */
  const releaseMrOpenableUrls = computed(() => collectOpenableUrls(releaseMrDialogItems.value))

  watch(releaseMrDialogOpen, (open) => {
    if (!open) releaseMrBlockedCount.value = 0
  })

  /**
   * 在浏览器新标签页中打开当前弹窗里的全部 MR 链接，并记录被弹窗拦截的数量。
   * @returns 打开与被拦截数量统计
   */
  function openAllReleaseMrs(): OpenUrlsResult {
    const urls = releaseMrOpenableUrls.value
    if (!urls.length) {
      releaseMrBlockedCount.value = 0
      return { total: 0, opened: 0, blocked: 0 }
    }
    const outcome = openUrlsInBrowser(urls)
    releaseMrBlockedCount.value = outcome.blocked
    return outcome
  }

  /**
   * 生成一项 MR 结果的键。
   * @param workspace 工作区名
   * @param project 项目名
   * @returns 唯一键
   */
  function mrKey(workspace: string, project: string): string {
    return `${workspace}/${project}`
  }

  /**
   * 在发布页为指定项目创建 MR：源分支取项目检出分支，目标分支跟随顶部所选环境。
   * 不传项目名表示对该工作区全部项目批量创建。
   * 成功后弹出结果对话框列出 MR 链接，支持新窗口打开。
   * @param workspace 工作区名
   * @param projects 指定项目名清单；缺省表示工作区全部
   * @returns Promise<void>
   */
  async function createReleaseMr(workspace: string, projects?: string[]): Promise<void> {
    if (releaseMrCreating.value.length || !buildAllowed.value) return
    const names =
      projects ??
      workspaces.value
        .find((item) => item.name === workspace)
        ?.projects.map((project) => project.name) ??
      []
    if (!names.length) return
    releaseMrError.value = ''
    releaseMrBlockedCount.value = 0
    releaseMrCreating.value.push(...names.map((name) => mrKey(workspace, name)))
    try {
      const result: unknown = await apiRequest(
        `/api/v1/workspaces/${encodeURIComponent(workspace)}/merge-requests`,
        {
          method: 'POST',
          body: JSON.stringify({
            targetBranch: buildEnvironmentSpecs[selectedBuildEnv.value].mrTargetBranch,
            projects: names,
          }),
        },
      )
      const parsed = workspaceMergeRequestCreateResultSchema.parse(result)
      const failed = parsed.items.filter((item) => item.status === 'failed')
      if (failed.length) {
        releaseMrError.value = failed
          .map((item) => `${item.project}：${item.message ?? '创建失败'}`)
          .join('；')
      }
      const succeeded = parsed.items.filter((item) => item.status !== 'failed')
      if (succeeded.length) {
        releaseMrDialogItems.value = succeeded
        releaseMrDialogOpen.value = true
        openAllReleaseMrs()
      }
      actionToasts.notify(
        failed.length
          ? `合并请求处理完成：成功 ${succeeded.length} 个，失败 ${failed.length} 个。`
          : `合并请求处理完成：${succeeded.length} 个。`,
        failed.length ? 'error' : 'success',
      )
    } catch (cause) {
      releaseMrError.value = cause instanceof Error ? cause.message : '创建合并请求失败。'
      actionToasts.notify(`创建合并请求失败：${releaseMrError.value}`, 'error')
    } finally {
      releaseMrCreating.value = releaseMrCreating.value.filter(
        (key) => !names.some((name) => key === mrKey(workspace, name)),
      )
    }
  }

  /**
   * MR 结果状态文案（结果弹窗用）。
   * @param status 结果状态
   * @returns 中文文案
   */
  function releaseMrStatusLabel(status: WorkspaceMergeRequestCreateItem['status']): string {
    return mrStatusLabel(status)
  }

  /**
   * MR 结果状态样式类（结果弹窗用）。
   * @param status 结果状态
   * @returns 标签样式类
   */
  function releaseMrStatusClass(status: WorkspaceMergeRequestCreateItem['status']): string {
    return mrStatusClass(status)
  }

  /**
   * 进入发布页时加载差异映射与工作区列表（同时同步看板工作区下拉，不查询 TAPD）。
   * @returns Promise<void>
   */
  async function prepareReleasePage(): Promise<void> {
    await Promise.all([loadApplicationMappings(), refreshWorkspacesAndBoard()])
  }

  /**
   * 格式化时间为本地可读文本。
   * @param value ISO 时间字符串
   * @returns 本地时间文本；无值时返回 '未知'
   */
  function formatWorkspaceTime(value?: string): string {
    return formatTime(value)
  }

  /**
   * 保存控制台配置，并按字段实际变化联动刷新相关页面数据。
   * - devtaskSourceRoot：穿透候选缓存重新拉取项目列表
   * - tapdOwner：同步看板处理人并强制刷新；清空时回退默认处理人
   * - cacheDirectory：缓存实例在启动时固定，需重启服务（提示由调用方统一给出）
   * @param patch 要保存的配置字段
   * @returns 是否保存成功
   */
  async function saveSettings(patch: ConsoleSettings | SetupConfigUpdate): Promise<boolean> {
    const before = consoleSettings.settings.value
    const ok = await consoleSettings.update(patch)
    if (!ok) return false

    if (
      patch.devtaskSourceRoot !== undefined &&
      patch.devtaskSourceRoot !== before.devtaskSourceRoot
    ) {
      await refreshRepositoryCandidates(true)
    }
    if (patch.tapdOwner !== undefined && patch.tapdOwner !== before.tapdOwner) {
      // 空串表示清空配置：看板回退到默认处理人，与后端取值保持一致
      board.owner = patch.tapdOwner.trim() || defaultTapdOwner
      await board.load(true)
    }
    const agentPatch = patch as SetupConfigUpdate
    if (
      agentPatch.agentApiKey !== undefined ||
      agentPatch.clearAgentApiKey ||
      agentPatch.agentInternetEnv !== undefined ||
      agentPatch.agentModel !== undefined ||
      agentPatch.agentMaxTurns !== undefined
    ) {
      await channelStatus.load()
      notifyChannelsUpdated()
    }
    return true
  }

  /** 修复模式 prompt 后缀：追加当前处理人与缺陷状态口径，避免把无关缺陷纳入本轮 */
  const bugFixPromptSuffix = computed(
    () =>
      `处理人${consoleSettings.settings.value.tapdOwner?.trim() || defaultTapdOwner}，缺陷状态待解决和重新打开，根据结果使用查询+修复按流程修复bug`,
  )

  /**
   * 生成快捷模板提示词（需求开发 / Bug 修复）。
   * @param story 需求
   * @param mode 快捷模式
   * @returns 提示词文本
   */
  function promptTemplateOf(story: Requirement, mode: 'run' | 'fixbugs'): string {
    return mode === 'run'
      ? `使用 start skill 按流程，需求开发，story id 是 ${story.storyId}`
      : `使用 start skill 按流程，bug修复，story id 是 ${story.storyId}
${bugFixPromptSuffix.value}`
  }

  /** 跳转到定时任务页 */
  function goCrons(): void {
    void router.push('/crons')
  }

  return {
    route,
    goCrons,
    jobStateFilter,
    promptTemplateOf,
    defaultDevOpsGroup,
    deleteConfirmationPhrase,
    imageUploading,
    buildEnvironments,
    router,
    store,
    board,
    selectedRequirement,
    selectedBugs,
    selectedHarnessBugs,
    selectedQuestions,
    tapdAvailable,
    snapshotLoaded,
    snapshotError,
    /** 页面级加载动作，供各页面 onMounted 调用 */
    loadInbox: pageData.loadInbox,
    loadInstances: pageData.loadInstances,
    loadCrons: pageData.loadCrons,
    loadReleaseGate: pageData.loadReleaseGate,
    loadBoardContext: pageData.loadBoardContext,
    loadDetail: pageData.loadDetail,
    pageSnapshotAt: pageData.snapshotAt,
    refreshSnapshot,
    refreshCurrentPage,
    detailOpen,
    search,
    repositoryCandidates,
    selectedRepositoryNames,
    applicationMappings,
    mappingDialogOpen,
    mappingEditingRepo,
    mappingForm,
    mappingProjectOptions,
    mappingProjectsLoading,
    mappingFormError,
    mappingSaving,
    mappingRemoving,
    candidatesLoading,
    candidatesError,
    mappingsError,
    mappingRows,
    mappingRepoOptions,
    mappingDialogTitle,
    mappingFormChanged,
    canSubmitMappingForm,
    showNoRepositoryHint,
    workspaceName,
    branch,
    baseBranch,
    skipInstall,
    skipGraphify,
    workspaceTapdInput,
    workspaceTapdTitle,
    pendingWorkspaceBinding,
    previewResult,
    workspaceJob,
    workspaceError,
    workspaces,
    workspacesLoading,
    workspacesError,
    selectedWorkspace,
    createDialogOpen,
    deleteDialogOpen,
    workspacePendingDelete,
    deleteConfirmText,
    deleting,
    deleteError,
    deleteResult,
    addModeTarget,
    removeDialogOpen,
    removeTarget,
    removeRepositoryNames,
    removeConfirmationPhrase,
    removeConfirmText,
    removing,
    removeError,
    canConfirmRemove,
    workspaceDetailOpen,
    canConfirmDelete,
    workspaceLogs,
    workspaceRunning,
    workspaceSubmitting,
    workspaceBusy,
    selectedRepositoryLabel,
    lifecycle,
    storyServices,
    startingStoryService,
    storyServiceError,
    activeServiceEvents,
    hasServiceFailure,
    dismissServiceEvent,
    serviceErrorOf,
    actionToasts,
    actionToastItems,
    dismissActionToast,
    inboxAnswers,
    inboxAnswerMap,
    inboxExpandedId,
    selectedStoryId,
    workspacePollTimer,
    workspacePollGeneration,
    cancelWorkspacePolling,
    page,
    requirements,
    inbox,
    inboxGroups,
    questionSuggestions,
    suggestionOf,
    suggestionSegmentsOf,
    inboxQuestionIdOf,
    storyAnswerCount,
    redundantInboxReason,
    inboxReasonOf,
    setInboxAnswer,
    toggleInboxAnswer,
    inboxAnswerText,
    copyStoryAnswers,
    ...cronsPage,
    workspacePipelines,
    activeWorkflows,
    describeChannelError,
    boardErrorHint,
    boardStatusTag,
    codebuddyChannelView,
    instanceGroups,
    emptyWorkspaceGuides,
    storyDraft,
    storyCreateError,
    storyCreating,
    selectedEmptyGroupKey,
    storyTargetWorkspace,
    storyTapdBinding,
    storyBindingGeneration,
    selectEmptyWorkspace,
    cancelStoryCreate,
    submitStoryCreate,
    currentStory,
    currentService,
    currentServiceDot,
    currentServiceLabel,
    currentServiceClass,
    currentPortLabel,
    currentServiceUrl,
    currentServiceRunning,
    pageHeading,
    openRequirement,
    focusStory,
    startStoryService,
    stopStoryService,
    removeStoryService,
    refreshStoryServices,
    refreshRepositoryCandidates,
    loadApplicationMappings,
    openMappingDialog,
    closeMappingDialog,
    loadMappingProjectOptions,
    submitMappingForm,
    removeApplicationMapping,
    workspaceRequest,
    previewWorkspace,
    startWorkspace,
    refreshAfterWorkspaceChange,
    pollWorkspaceJob,
    canResumeWorkspaceJob,
    resumeWorkspaceJob,
    refreshWorkspaces,
    refreshWorkspacesAndBoard,
    refreshWorkspaceIncremental,
    refreshAfterWorkspaceRemove,
    openWorkspaceDetail,
    openCreateDialog,
    openAddDialog,
    closeCreateDialog,
    beforeCreateDialogClose,
    openDeleteDialog,
    closeDeleteDialog,
    confirmDeleteWorkspace,
    openRemoveDialog,
    closeRemoveDialog,
    beforeRemoveDialogClose,
    confirmRemoveProjects,
    selectedBuildEnv,
    devopsOk,
    releaseGatePhase,
    buildAllowed,
    buildBlockReason,
    envSpecOf,
    buildOtherOf,
    branchOfEnv,
    buildConfirmOpen,
    buildConfirmItems,
    buildingApps,
    buildOutcomes,
    devopsAppOf,
    devopsGroupOf,
    selectBuildEnv,
    openBuildConfirm,
    requestSingleBuild,
    collectBuildItems,
    requestWorkspaceBuild,
    requestWorkspacesBuild,
    canSubmitBuild,
    submitBuilds,
    isAppBuilding,
    deployText,
    deployConfirmOpen,
    deployParsedUrls,
    deploySubmitting,
    deployOutcome,
    deployAllowed,
    parseDeployUrls,
    requestDeploy,
    submitDeploy,
    releaseMrCreating,
    releaseMrError,
    releaseMrDialogOpen,
    releaseMrDialogItems,
    releaseMrBlockedCount,
    releaseMrOpenableUrls,
    openAllReleaseMrs,
    mrKey,
    createReleaseMr,
    releaseMrStatusLabel,
    releaseMrStatusClass,
    prepareReleasePage,
    formatWorkspaceTime,
    settings: consoleSettings.settings,
    settingsConfig: consoleSettings.config,
    settingsSavedConfig: consoleSettings.savedConfig,
    settingsLoading: consoleSettings.loading,
    settingsSaving: consoleSettings.saving,
    settingsError: consoleSettings.error,
    saveSettings,
    changePassword: consoleSettings.changePassword,
  }
}
