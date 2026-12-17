/**
 * 页面级数据加载 composable。
 *
 * 壳层首屏不再调用 /api/v1/snapshot 聚合接口；每个页面只拉取 T01 提供的对应接口，
 * 并在本 composable 内以响应式 ref 承载，供 useConsole 的各 computed 读取。
 * 各接口内部复用后端同一批段构建函数，写操作后的刷新也走这里的 load(force) 方法。
 */
import { ref } from 'vue'
import { z } from 'zod'
import {
  channelStateSchema,
  cronSchema,
  harnessActiveSchema,
  inboxItemSchema,
  openQuestionSchema,
  requirementSchema,
  workspacePipelineSchema,
  bugSchema,
  harnessBugSchema,
  type Bug,
  type ChannelState,
  type Cron,
  type HarnessActive,
  type HarnessBug,
  type InboxItem,
  type OpenQuestion,
  type Requirement,
  type WorkspacePipeline,
} from '@devtask/shared'
import { apiRequest } from '../api/client'

/** 收件箱页响应：仅含本页所需的收件事项、需求、工作区流水线与时间 */
const inboxPageSchema = z.object({
  inbox: z.array(inboxItemSchema),
  requirements: z.array(requirementSchema),
  workspacePipelines: z.array(workspacePipelineSchema),
  openQuestions: z.array(openQuestionSchema),
  snapshotAt: z.string(),
})

/** 定时页响应：仅含定时任务、归属分组所需工作区流水线、需求与时间 */
const cronsPageSchema = z.object({
  crons: z.array(cronSchema),
  workspacePipelines: z.array(workspacePipelineSchema),
  requirements: z.array(requirementSchema),
  snapshotAt: z.string(),
})
/** 实例页响应：仅含工作区流水线、需求与时间（实例页与看板共用的轻量上下文） */
const instancesPageSchema = z.object({
  workspacePipelines: z.array(workspacePipelineSchema),
  requirements: z.array(requirementSchema),
  snapshotAt: z.string(),
})

/** 发布门控页响应：仅含活跃流程、DevOps 通道与时间 */
const releaseGatePageSchema = z.object({
  harnessActive: z.array(harnessActiveSchema),
  channels: z.object({ devops: channelStateSchema.optional() }),
  snapshotAt: z.string(),
})

/** 需求详情抽屉响应：按 storyId 过滤后的缺陷、问题与需求子集 */
const storyDetailSchema = z.object({
  bugs: z.array(bugSchema),
  harnessBugs: z.array(harnessBugSchema),
  openQuestions: z.array(openQuestionSchema),
  requirements: z.array(requirementSchema),
  snapshotAt: z.string(),
})

/**
 * 创建页面级数据状态与加载动作。
 * 返回的引用由 useConsole 持有并通过 provide 共享，页面只在自己挂载时触发对应 load。
 *
 * @returns 各页数据 ref、加载标记、错误与加载/刷新方法
 */
export function usePageData() {
  /** 收件箱页数据 */
  const inboxItems = ref<InboxItem[]>([])
  /** 本地 Harness 需求列表（全局 Story 需求索引：标题映射、搜索、归属分组与详情共用） */
  const requirements = ref<Requirement[]>([])
  /** 收件箱页待确认项：收件箱「建议稿」用其 resolution，取自 local 段 */
  const inboxOpenQuestions = ref<OpenQuestion[]>([])
  /** 定时页任务 */
  const cronsTasks = ref<Cron[]>([])
  /** 收件箱/定时页共用的工作区流水线；按最近一次成功加载的页面数据更新 */
  const workspacePipelines = ref<WorkspacePipeline[]>([])
  /** 发布门控的活跃 Harness 流程 */
  const harnessActive = ref<HarnessActive[]>([])
  /** 发布门控的 DevOps 通道状态 */
  const devopsChannel = ref<ChannelState | undefined>(undefined)
  /** 需求详情抽屉的本地缺陷数据（按 storyId 过滤） */
  const detailBugs = ref<Bug[]>([])
  /** 需求详情抽屉的 Harness 缺陷数据（按 storyId 过滤） */
  const detailHarnessBugs = ref<HarnessBug[]>([])
  /** 需求详情抽屉的待确认问题数据（按 storyId 过滤） */
  const detailOpenQuestions = ref<OpenQuestion[]>([])
  /** 需求详情抽屉的需求数据（按 storyId 过滤） */
  const detailRequirements = ref<Requirement[]>([])
  /** 当前详情已加载的 Story ID；用于避免过期响应覆盖新选中 Story 的数据 */
  let loadedDetailStoryId = ''
  /** 是否已至少成功加载过当前页数据，用于区分「未加载」与「加载后为空」 */
  const loaded = ref(false)
  /** 最近一次页面数据请求的错误；供 ConsoleShell 的重试横幅展示 */
  const error = ref('')
  /** 最近一次页面数据时间；供页面标题栏展示 */
  const snapshotAt = ref('')
  /** 按页面去重的在途请求，避免视图 onMounted 与路由 watch 重复触发同页请求 */
  const inflight = new Map<string, Promise<void>>()

  /**
   * 通用页面数据请求：去重、解析、写入 error。
   * @param key 去重键（页面名 + force 标记）
   * @param path 页面接口路径
   * @param schema 响应校验 schema
   * @param apply 校验通过后的写入回调
   * @returns Promise<void>，失败信息写入 error，不抛出
   */
  async function fetchPage<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    apply: (parsed: T) => void,
  ): Promise<void> {
    const existing = inflight.get(key)
    if (existing) return existing
    const task = (async () => {
      error.value = ''
      try {
        const payload: unknown = await apiRequest(path)
        apply(schema.parse(payload))
        loaded.value = true
      } catch (cause) {
        error.value = cause instanceof Error ? cause.message : '页面数据加载失败。'
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, task)
    await task
  }

  /**
   * 加载收件箱页数据。
   * @param force 为 true 强制后端重建本页所需数据段
   * @returns Promise<void>
   */
  async function loadInbox(force = false): Promise<void> {
    try {
      await fetchPage(
        `inbox:${force}`,
        `/api/v1/pages/inbox${force ? '?refresh=1' : ''}`,
        inboxPageSchema,
        (parsed) => {
          inboxItems.value = parsed.inbox
          requirements.value = parsed.requirements
          inboxOpenQuestions.value = parsed.openQuestions
          workspacePipelines.value = parsed.workspacePipelines
          snapshotAt.value = parsed.snapshotAt
        },
      )
    } catch (cause) {
      // fetchPage 内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载收件箱页数据失败', cause)
    }
  }

  /**
   * 加载实例页数据：只请求实例页自己的轻量接口（只跑 local 段，不碰收件箱接口）。
   * 分组依赖工作区流水线，同时返回本地需求列表。
   * @param force 为 true 强制后端重建本页所需数据段
   * @returns Promise<void>
   */
  async function loadInstances(force = false): Promise<void> {
    try {
      await fetchPage(
        `instances:${force}`,
        `/api/v1/pages/instances${force ? '?refresh=1' : ''}`,
        instancesPageSchema,
        (parsed) => {
          workspacePipelines.value = parsed.workspacePipelines
          requirements.value = parsed.requirements
          snapshotAt.value = parsed.snapshotAt
        },
      )
    } catch (cause) {
      // fetchPage 内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载实例页数据失败', cause)
    }
  }

  /**
   * 加载定时页数据。
   * @param force 为 true 强制后端重建本页所需数据段
   * @returns Promise<void>
   */
  async function loadCrons(force = false): Promise<void> {
    try {
      await fetchPage(
        `crons:${force}`,
        `/api/v1/pages/crons${force ? '?refresh=1' : ''}`,
        cronsPageSchema,
        (parsed) => {
          cronsTasks.value = parsed.crons
          workspacePipelines.value = parsed.workspacePipelines
          requirements.value = parsed.requirements
          snapshotAt.value = parsed.snapshotAt
        },
      )
    } catch (cause) {
      // fetchPage 内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载定时页数据失败', cause)
    }
  }

  /**
   * 加载发布门控数据。
   * @param force 为 true 强制后端重建本页所需数据段
   * @returns Promise<void>
   */
  async function loadReleaseGate(force = false): Promise<void> {
    try {
      await fetchPage(
        `release-gate:${force}`,
        `/api/v1/pages/release-gate${force ? '?refresh=1' : ''}`,
        releaseGatePageSchema,
        (parsed) => {
          harnessActive.value = parsed.harnessActive
          devopsChannel.value = parsed.channels.devops
          snapshotAt.value = parsed.snapshotAt
        },
      )
    } catch (cause) {
      // fetchPage 内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载发布门控数据失败', cause)
    }
  }

  /**
   * 按 Story ID 加载需求详情抽屉数据。
   * @param storyId 选中的 Story ID；为空时清空详情
   * @param force 为 true 强制后端重建本页所需数据段
   * @returns Promise<void>
   */
  async function loadDetail(storyId: string, force = false): Promise<void> {
    if (!storyId) {
      loadedDetailStoryId = ''
      detailBugs.value = []
      detailHarnessBugs.value = []
      detailOpenQuestions.value = []
      detailRequirements.value = []
      return
    }
    // 记录目标 Story：请求期间用户切换 Story 时，旧响应会被丢弃
    loadedDetailStoryId = storyId
    try {
      await fetchPage(
        `detail:${storyId}:${force}`,
        `/api/v1/pages/stories/${encodeURIComponent(storyId)}/detail${force ? '?refresh=1' : ''}`,
        storyDetailSchema,
        (parsed) => {
          if (loadedDetailStoryId !== storyId) return
          detailBugs.value = parsed.bugs
          detailHarnessBugs.value = parsed.harnessBugs
          detailOpenQuestions.value = parsed.openQuestions
          detailRequirements.value = parsed.requirements
        },
      )
    } catch (cause) {
      // fetchPage 内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载需求详情数据失败', cause)
    }
  }

  /**
   * 看板行需要工作区流水线（含定时任务事实，用于 cronCount/nextRun）、需求与活跃流程；
   * 看板本身仍走 /api/v1/board/stories；流水线+定时+需求走定时页接口（带 pipeline.crons 的本地事实），
   * 活跃流程走发布门控接口，不再请求收件箱接口。
   * @returns Promise<void>
   */
  async function loadBoardContext(): Promise<void> {
    try {
      await Promise.all([loadCrons(), loadReleaseGate()])
    } catch (cause) {
      // 子请求内部已吞错并写入 error，此处仅作防御性兜底，避免 unhandled rejection
      console.error('[pageData] 加载看板上下文数据失败', cause)
    }
  }

  return {
    inboxItems,
    requirements,
    inboxOpenQuestions,
    cronsTasks,
    workspacePipelines,
    harnessActive,
    devopsChannel,
    detailBugs,
    detailHarnessBugs,
    detailOpenQuestions,
    detailRequirements,
    loaded,
    error,
    snapshotAt,
    loadInbox,
    loadInstances,
    loadCrons,
    loadReleaseGate,
    loadDetail,
    loadBoardContext,
  }
}
