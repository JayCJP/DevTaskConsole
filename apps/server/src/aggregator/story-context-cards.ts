import { isAbsolute, resolve } from 'node:path'
import type {
  CardBindingKind,
  Cron,
  Requirement,
  StoryContextCard,
  StoryContextCardCron,
  StoryContextCardInstance,
  StoryContextCardListResponse,
  StoryContextCardStory,
  StoryContextCardTapd,
  StoryContextCardTapdChildSummary,
  StoryContextCardWorkspace,
  WorkspaceSummary,
} from '@devtask/shared'
import type { TapdSourceRow, TapdSourceStore } from '../storage/tapd-source-store.js'
import type { StoryIndexRow, StoryStore } from '../storage/stories-store.js'
import {
  workspaceRecordToSummary,
  type WorkspaceBindingStore,
  type WorkspaceRecord,
} from '../workspaces/bindings.js'
import { readLocalHarness } from './local-harness.js'
import { readLocalCrons, type CronMappingStore, type CronTaskMapping } from './cron-data.js'
import { ownerSessionIdOf } from '../services/cron/cron-owner.js'
import { mergeCronFacts, type CronRealtimeSource } from './cron-merge.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { extractJobList, type CodeBuddyApi } from '../services/codebuddy-api.js'
import type { ScheduledTaskClient } from '../services/scheduled-tasks.js'

/** 需求上下文卡实时聚合所需的只读依赖 */
export interface StoryContextCardDeps {
  /** 工作区根目录绝对路径 */
  workspacesRoot: string
  tapdSourceStore: Pick<TapdSourceStore, 'list'>
  workspaceBindingStore: Pick<WorkspaceBindingStore, 'listWorkspaces'>
  storyStore: Pick<StoryStore, 'list'>
  cronMappingStore: Pick<CronMappingStore, 'list'>
  storyServiceSupervisor: Pick<StoryServiceSupervisor, 'list' | 'inspect'>
  codeBuddyApi: Pick<CodeBuddyApi, 'request'>
  scheduledTaskClient: Pick<ScheduledTaskClient, 'list' | 'listSessionIds'>
}

/** 工作区内部聚合节点：原始记录 + 解析后的摘要 */
interface WorkspaceEntry {
  record: WorkspaceRecord
  summary: WorkspaceSummary
}

/** 归一化后的本地 Story 事实（合并磁盘扫描与 SQLite stories 索引） */
interface StoryFact {
  storyId: string
  title: string
  tapdStoryId?: string
  mode: 'run' | 'fixbugs'
  phase: number
  harnessActive: boolean
  workspacePath?: string
}

/** 卡片排序优先级：完整需求 > 已绑无 Story > 未建工作区 > 纯本地工作区 */
const KIND_SORT_ORDER: Record<CardBindingKind, number> = {
  full_story: 0,
  bound_no_story: 1,
  tapd_unbound: 2,
  workspace_only: 3,
}

/** 实例运行期探测单次超时上限，避免不可达实例拖慢整页卡片聚合 */
const RUNTIME_TIMEOUT_MS = 3_000

/** 视为终态（非活跃）的 Job 状态集合，与实例页/自动重启口径一致 */
const TERMINAL_JOB_STATES = new Set(['done', 'stopped', 'failed'])

/**
 * 归一化路径用于目录比对（统一分隔符，Windows 忽略大小写）。
 * @param target 目标路径
 * @returns 归一化字符串
 */
function normalizePath(target: string): string {
  const unified = resolve(target).replaceAll('\\', '/')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/**
 * 把 Story 或定时任务的相对/绝对工作区路径还原为绝对路径。
 * @param workspacesRoot 工作区根目录
 * @param workspacePath 相对或绝对工作区路径
 * @returns 绝对路径；缺失时返回 undefined
 */
function resolveWorkspaceRelativePath(
  workspacesRoot: string,
  workspacePath: string | undefined,
): string | undefined {
  if (!workspacePath) return undefined
  return isAbsolute(workspacePath) ? resolve(workspacePath) : resolve(workspacesRoot, workspacePath)
}

/**
 * 归一化父需求 ID：空字符串、'0' 或指向自身都视为无父需求。
 * @param row TAPD 源数据行
 * @returns 有效的父需求 ID；无父需求时返回 undefined
 */
function normalizeParentTapdStoryId(row: TapdSourceRow): string | undefined {
  const parent = row.parentTapdStoryId?.trim()
  if (!parent || parent === '0' || parent === row.tapdStoryId) return undefined
  return parent
}

/**
 * 组装卡片的 TAPD 维度数据，计算 parent / child / standalone 层级与子需求摘要。
 * @param tapdStoryId TAPD 需求 ID
 * @param row TAPD 源数据行（手动绑定但源表暂无记录时可能为空）
 * @param childrenByParent 父 ID → 直接子需求列表索引
 * @param fallbackTitle 源表缺省时的兜底标题
 * @returns 卡片 TAPD 维度
 */
function buildTapdFacet(
  tapdStoryId: string,
  row: TapdSourceRow | undefined,
  childrenByParent: Map<string, TapdSourceRow[]>,
  fallbackTitle: string,
): StoryContextCardTapd {
  const parentTapdStoryId = row ? normalizeParentTapdStoryId(row) : undefined
  const children = childrenByParent.get(tapdStoryId) ?? []
  const hierarchy = parentTapdStoryId ? 'child' : children.length > 0 ? 'parent' : 'standalone'
  const childrenSummary: StoryContextCardTapdChildSummary[] | undefined =
    children.length > 0
      ? [...children]
          .sort((left, right) => left.tapdStoryId.localeCompare(right.tapdStoryId))
          .map((child) => ({
            tapdStoryId: child.tapdStoryId,
            title: child.title ?? child.tapdStoryId,
            status: child.status ?? '',
          }))
      : undefined
  return {
    tapdStoryId,
    title: row?.title ?? fallbackTitle,
    status: row?.status ?? '',
    iterationName: row?.iterationName ?? '',
    owner: row?.owner ?? '',
    priority: row?.priority ?? '',
    bugNew: row?.bugNew ?? 0,
    bugReopened: row?.bugReopened ?? 0,
    hierarchy,
    ...(parentTapdStoryId ? { parentTapdStoryId } : {}),
    ...(childrenSummary ? { childrenSummary } : {}),
  }
}

/**
 * 把工作区数据库记录还原为工作区条目（派生 JSON 损坏时安全降级为空项目列表）。
 * @param record 工作区数据库记录
 * @returns 工作区聚合条目
 */
function toWorkspaceEntry(record: WorkspaceRecord): WorkspaceEntry {
  const summary = workspaceRecordToSummary(record) ?? {
    name: record.name,
    path: record.path,
    ...(record.workspaceFile ? { workspaceFile: record.workspaceFile } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    missingProjects: [],
    projects: [],
  }
  return { record, summary }
}

/**
 * 组装卡片的工作区维度数据。
 * @param summary 工作区摘要
 * @returns 卡片工作区维度
 */
function buildWorkspaceFacet(summary: WorkspaceSummary): StoryContextCardWorkspace {
  return {
    name: summary.name,
    localPath: summary.path,
    repos: summary.projects.map((project) => ({
      name: project.name,
      branch: project.branch ?? '',
    })),
    missingProjects: [...summary.missingProjects],
  }
}

/**
 * 组装卡片的本地需求维度数据。
 * @param fact 本地 Story 事实
 * @returns 卡片本地需求维度
 */
function buildStoryFacet(fact: StoryFact): StoryContextCardStory {
  return {
    storyId: fact.storyId,
    mode: fact.mode,
    phase: fact.phase,
    harnessActive: fact.harnessActive,
  }
}

/**
 * 把 StoryService 状态映射为需求上下文卡的实例状态枚举。
 * @param status StoryService 监督器状态
 * @returns 卡片实例状态
 */
function mapInstanceStatus(status: StoryService['status']): StoryContextCardInstance['status'] {
  if (status === 'stopped') return 'stopped'
  if (status === 'failed') return 'error'
  return 'running'
}

/**
 * 统计 CodeBuddy Job 列表中的活跃（非终态）Job 数量。
 * @param payload CodeBuddy `/api/v1/jobs` 原始响应
 * @returns 活跃 Job 数
 */
function countActiveJobs(payload: unknown): number {
  const list = extractJobList(payload)
  if (!list) return 0
  let count = 0
  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (record.settled === true) continue
    if (record.status === 'stopped') continue
    if (typeof record.state === 'string' && TERMINAL_JOB_STATES.has(record.state)) continue
    count += 1
  }
  return count
}

/**
 * 把合并后的 Cron 对象投影为需求上下文卡的定时巡检摘要。
 * @param cron 合并后的定时巡检任务
 * @returns 卡片定时巡检条目
 */
function toCardCron(cron: Cron): StoryContextCardCron {
  return {
    taskId: cron.id,
    name: cron.promptFirstLine?.trim() || cron.id,
    schedule: cron.cron,
    enabled: cron.enabled ?? true,
    mode: cron.mode ?? 'query_only',
    ...(cron.ownerState ? { ownerState: cron.ownerState } : {}),
  }
}

/**
 * 合并磁盘实时扫描的 Story 与 SQLite `stories` 索引：磁盘实时结果优先，索引补齐未扫到条目。
 * @param requirements 磁盘扫描得到的需求
 * @param activeStoryIds `.harness-active` 中的活跃 Story ID 集合
 * @param indexRows SQLite `stories` 表记录
 * @returns 按 storyId 去重后的本地 Story 事实列表
 */
function mergeStoryFacts(
  requirements: Requirement[],
  activeStoryIds: Set<string>,
  indexRows: StoryIndexRow[],
): StoryFact[] {
  const facts = new Map<string, StoryFact>()
  for (const req of requirements) {
    facts.set(req.storyId, {
      storyId: req.storyId,
      title: req.title,
      ...(req.tapdStoryId ? { tapdStoryId: req.tapdStoryId } : {}),
      mode: req.mode ?? 'run',
      phase: req.phase ?? 0,
      harnessActive: activeStoryIds.has(req.storyId),
      ...(req.workspacePath ? { workspacePath: req.workspacePath } : {}),
    })
  }
  for (const row of indexRows) {
    if (facts.has(row.storyId)) continue
    facts.set(row.storyId, {
      storyId: row.storyId,
      title: row.title,
      ...(row.tapdStoryId ? { tapdStoryId: row.tapdStoryId } : {}),
      mode: row.mode ?? 'run',
      phase: row.phase ?? 0,
      harnessActive: activeStoryIds.has(row.storyId),
    })
  }
  return [...facts.values()]
}

/**
 * 为某个工作区挑选归属于它的本地 Story。
 * 优先级：主项目目录 → 其它项目或工作区根目录 → 绑定 TAPD ID 匹配（用于 SQLite 索引行）。
 * @param workspace 工作区条目
 * @param stories 全部本地 Story 事实
 * @param workspacesRoot 工作区根目录
 * @returns 匹配到的 Story；不存在时返回 undefined
 */
function matchStoryForWorkspace(
  workspace: WorkspaceEntry,
  stories: StoryFact[],
  workspacesRoot: string,
): StoryFact | undefined {
  const { record, summary } = workspace
  const primary = summary.projects[0]
  const pickCandidate = (candidates: StoryFact[]): StoryFact | undefined => {
    if (candidates.length === 0) return undefined
    const sorted = [...candidates].sort((left, right) => left.storyId.localeCompare(right.storyId))
    if (record.tapdStoryId) {
      const exactTapd = sorted.find((item) => item.tapdStoryId === record.tapdStoryId)
      if (exactTapd) return exactTapd
    }
    return sorted[0]
  }

  if (primary) {
    const primaryNorm = normalizePath(primary.path)
    const primaryMatches = stories.filter((story) => {
      const dir = resolveWorkspaceRelativePath(workspacesRoot, story.workspacePath)
      return dir !== undefined && normalizePath(dir) === primaryNorm
    })
    const picked = pickCandidate(primaryMatches)
    if (picked) return picked
  }

  const candidateDirs = new Set<string>()
  if (summary.path) candidateDirs.add(normalizePath(summary.path))
  for (const project of summary.projects) candidateDirs.add(normalizePath(project.path))

  const dirMatches = stories.filter((story) => {
    const dir = resolveWorkspaceRelativePath(workspacesRoot, story.workspacePath)
    return dir !== undefined && candidateDirs.has(normalizePath(dir))
  })
  const pickedByDir = pickCandidate(dirMatches)
  if (pickedByDir) return pickedByDir

  if (record.tapdStoryId) {
    const tapdMatches = stories.filter((story) => story.tapdStoryId === record.tapdStoryId)
    return pickCandidate(tapdMatches)
  }
  return undefined
}

/**
 * 收集与指定 Story / 工作区关联的全部定时巡检（去重后转为卡片摘要）。
 * @param storyId 卡片本地 Story ID（可选）
 * @param workspace 卡片工作区摘要（可选）
 * @param allCrons 合并后的全量定时巡检
 * @param workspacesRoot 工作区根目录
 * @returns 该卡片关联的定时巡检摘要列表
 */
function selectCardCrons(
  storyId: string | undefined,
  workspace: WorkspaceSummary | undefined,
  allCrons: Cron[],
  workspacesRoot: string,
): StoryContextCardCron[] {
  const workspaceDirs = new Set<string>()
  if (workspace) {
    if (workspace.path) workspaceDirs.add(normalizePath(workspace.path))
    for (const project of workspace.projects) workspaceDirs.add(normalizePath(project.path))
  }

  const seen = new Set<string>()
  const matched: StoryContextCardCron[] = []
  for (const cron of allCrons) {
    if (seen.has(cron.id)) continue
    const matchesStory = storyId !== undefined && cron.storyId === storyId
    const matchesWorkspace =
      !cron.storyId &&
      workspaceDirs.size > 0 &&
      (() => {
        const dir = resolveWorkspaceRelativePath(workspacesRoot, cron.workspacePath)
        return dir !== undefined && workspaceDirs.has(normalizePath(dir))
      })()
    if (!matchesStory && !matchesWorkspace) continue
    seen.add(cron.id)
    matched.push(toCardCron(cron))
  }
  return matched
}

/**
 * 并发探测所有已登记实例的健康状态、活跃 Job 数与实时定时巡检。
 * 单实例异常仅降级该实例的运行期计数，不阻断整体卡片聚合。
 * @param deps 聚合依赖
 * @param localCrons 本地定时巡检（用于复用已绑定的 sessionId）
 *   @param storyById Story 事实索引（用于补齐实时巡检的 workspacePath）
 * @param cronMappings 本地归属映射（用于按每个任务各自的 owner 只读查询）
 * @returns storyId → 实例维度映射与实时巡检来源列表
 */
async function probeRuntimeFacts(
  deps: StoryContextCardDeps,
  localCrons: Cron[],
  storyById: Map<string, StoryFact>,
  mappings: readonly CronTaskMapping[] = [],
): Promise<{
  instanceByStoryId: Map<string, StoryContextCardInstance>
  realtimeCrons: CronRealtimeSource[]
  ownerMissingTaskIds: Set<string>
}> {
  const instanceByStoryId = new Map<string, StoryContextCardInstance>()
  const realtimeCrons: CronRealtimeSource[] = []
  const ownerMissingTaskIds = new Set<string>()

  let registered: StoryService[] = []
  try {
    registered = await deps.storyServiceSupervisor.list()
  } catch {
    return { instanceByStoryId, realtimeCrons, ownerMissingTaskIds }
  }

  await Promise.all(
    registered.map(async (service) => {
      const inspected =
        (await deps.storyServiceSupervisor.inspect(service.storyId).catch(() => service)) ?? service
      const status = mapInstanceStatus(inspected.status)

      if (inspected.status !== 'running') {
        instanceByStoryId.set(inspected.storyId, {
          status,
          port: inspected.port,
          activeJobs: 0,
        })
        return
      }

      const query = new URLSearchParams({ all: '1', cwd: inspected.cwd })

      // 只读路径：按该 Story 每个任务各自的映射 owner 查询实时运行态，不取「第一个任务的 owner」串号，
      // 也不调用 resolveSessionId 兜底主会话；归属会话缺失的任务只标 owner_missing（不重建）。
      const mappingByTask = new Map(
        mappings
          .filter((mapping) => mapping.storyId === inspected.storyId)
          .map((mapping) => [mapping.taskId, mapping]),
      )
      // 任务集合以本地事实 + 该 Story 的映射并集为准：本地文件缺少 storyId 或任务尚未写入本地文件时也能覆盖
      const localCronById = new Map(localCrons.map((cron) => [cron.id, cron]))
      const storyCronIds = new Set<string>([
        ...localCrons.filter((cron) => cron.storyId === inspected.storyId).map((cron) => cron.id),
        ...mappingByTask.keys(),
      ])
      const storyCrons: Cron[] = [...storyCronIds].map(
        (taskId) =>
          localCronById.get(taskId) ?? {
            id: taskId,
            storyId: inspected.storyId,
            cron: '',
          },
      )
      let sessionIds: string[] | undefined
      try {
        sessionIds = await deps.scheduledTaskClient.listSessionIds(inspected.port, inspected.cwd)
      } catch {
        sessionIds = undefined
      }

      const [activeJobs, tasks] = await Promise.all([
        deps.codeBuddyApi
          .request(inspected.port, `/api/v1/jobs?${query}`, 'GET', undefined, RUNTIME_TIMEOUT_MS)
          .then(countActiveJobs)
          .catch(() => 0),
        (async (): Promise<Cron[] | undefined> => {
          if (storyCrons.length > 0) {
            if (!sessionIds) return undefined
            const listed: Cron[] = []
            for (const cron of storyCrons) {
              const ownerSessionId = ownerSessionIdOf(cron, mappingByTask.get(cron.id))
              if (!ownerSessionId || !sessionIds.includes(ownerSessionId)) {
                ownerMissingTaskIds.add(cron.id)
                continue
              }
              try {
                const items = await deps.scheduledTaskClient.list(inspected.port, {
                  sessionId: ownerSessionId,
                })
                listed.push(...items)
              } catch {
                // 单任务查询失败不阻断其它任务的实时状态
              }
            }
            return listed
          }
          // 本地事实没有该 Story 的任务：沿用按工作区查询一次的只读行为
          try {
            return await deps.scheduledTaskClient.list(inspected.port, {})
          } catch {
            return undefined
          }
        })(),
      ])

      instanceByStoryId.set(inspected.storyId, {
        status: 'running',
        port: inspected.port,
        activeJobs,
      })

      if (tasks) {
        const workspacePath = storyById.get(inspected.storyId)?.workspacePath
        realtimeCrons.push({
          storyId: inspected.storyId,
          ...(workspacePath ? { workspacePath } : {}),
          tasks: tasks as unknown as CronRealtimeSource['tasks'],
        })
      }
    }),
  )

  return { instanceByStoryId, realtimeCrons, ownerMissingTaskIds }
}

/**
 * 实时组装全部可引用的需求上下文卡列表（每次请求实时聚合，不设派生缓存）。
 * @param deps 聚合所需的存储与服务依赖
 * @returns 需求上下文卡列表响应
 */
export async function buildStoryContextCards(
  deps: StoryContextCardDeps,
): Promise<StoryContextCardListResponse> {
  const snapshotAt = new Date().toISOString()
  const [tapdRows, workspaceRecords, storyIndexRows, cronMappings] = await Promise.all([
    deps.tapdSourceStore.list(),
    deps.workspaceBindingStore.listWorkspaces(),
    deps.storyStore.list(),
    deps.cronMappingStore.list(),
  ])

  const workspaceTapdIds = new Map<string, string>()
  for (const record of workspaceRecords) {
    if (record.tapdStoryId) workspaceTapdIds.set(record.name, record.tapdStoryId)
  }

  // 只读扫描本地 Harness（不传 storyIndex，避免读取接口产生写副作用）
  const localHarness = await readLocalHarness(deps.workspacesRoot, workspaceTapdIds)
  const activeStoryIds = new Set(localHarness.harnessActive.map((item) => item.storyId))
  const storyFacts = mergeStoryFacts(localHarness.requirements, activeStoryIds, storyIndexRows)
  const storyById = new Map(storyFacts.map((fact) => [fact.storyId, fact]))

  const workspaces = workspaceRecords.map(toWorkspaceEntry)
  const workspaceSummaries = workspaces.map((entry) => entry.summary)

  const localCronsResult = await readLocalCrons(
    deps.workspacesRoot,
    localHarness.requirements,
    cronMappings,
    workspaceSummaries,
  )
  const { instanceByStoryId, realtimeCrons, ownerMissingTaskIds } = await probeRuntimeFacts(
    deps,
    localCronsResult.crons,
    storyById,
    cronMappings,
  )
  // 本地事实未收录但映射指向该 Story 的任务也纳入合并（读路径以映射补归属，owner 缺失只标状态不重建）
  const localCronById = new Map(localCronsResult.crons.map((cron) => [cron.id, cron]))
  const extraMappedCrons: Cron[] = cronMappings
    .filter((mapping) => !localCronById.has(mapping.taskId))
    .map((mapping) => ({
      id: mapping.taskId,
      storyId: mapping.storyId,
      cron: '',
      mode: mapping.mode,
      ownerSessionId: mapping.ownerSessionId,
    }))
  const mergedCrons = mergeCronFacts(
    [...localCronsResult.crons, ...extraMappedCrons],
    realtimeCrons,
    cronMappings,
  ).map((cron) =>
    ownerMissingTaskIds.has(cron.id) ? { ...cron, ownerState: 'owner_missing' as const } : cron,
  )

  const tapdById = new Map(tapdRows.map((row) => [row.tapdStoryId, row]))
  const childrenByParent = new Map<string, TapdSourceRow[]>()
  for (const row of tapdRows) {
    const parentId = normalizeParentTapdStoryId(row)
    if (!parentId) continue
    const bucket = childrenByParent.get(parentId)
    if (bucket) bucket.push(row)
    else childrenByParent.set(parentId, [row])
  }

  const workspaceByTapdId = new Map<string, WorkspaceEntry>()
  const unboundWorkspaces: WorkspaceEntry[] = []
  for (const ws of workspaces) {
    if (ws.record.tapdStoryId) workspaceByTapdId.set(ws.record.tapdStoryId, ws)
    else unboundWorkspaces.push(ws)
  }

  const claimedStoryIds = new Set<string>()
  const workspaceStoryMap = new Map<string, StoryFact>()
  for (const ws of workspaces) {
    const matched = matchStoryForWorkspace(ws, storyFacts, deps.workspacesRoot)
    if (matched) {
      workspaceStoryMap.set(ws.record.name, matched)
      claimedStoryIds.add(matched.storyId)
    }
  }

  // 未被工作区认领、但声明了 tapdStoryId 的 Story，按 TAPD ID 索引兜底挂载
  const unclaimedStoryByTapdId = new Map<string, StoryFact>()
  const standaloneStories: StoryFact[] = []
  for (const fact of storyFacts) {
    if (claimedStoryIds.has(fact.storyId)) continue
    if (fact.tapdStoryId) {
      if (!unclaimedStoryByTapdId.has(fact.tapdStoryId)) {
        unclaimedStoryByTapdId.set(fact.tapdStoryId, fact)
      }
    } else {
      standaloneStories.push(fact)
    }
  }

  // 汇总全部出现过的 TAPD ID（源数据表 ∪ 工作区绑定 ∪ 本地 Story 声明）
  const allTapdIds = new Set<string>([
    ...tapdById.keys(),
    ...workspaceByTapdId.keys(),
    ...unclaimedStoryByTapdId.keys(),
  ])

  const cards: StoryContextCard[] = []

  // 1. 所有带 TAPD 身份的卡片（full_story / bound_no_story / tapd_unbound）
  for (const tapdStoryId of allTapdIds) {
    const tapdRow = tapdById.get(tapdStoryId)
    const ws = workspaceByTapdId.get(tapdStoryId)
    const story =
      (ws ? workspaceStoryMap.get(ws.record.name) : undefined) ??
      unclaimedStoryByTapdId.get(tapdStoryId)
    const kind: CardBindingKind = story ? 'full_story' : ws ? 'bound_no_story' : 'tapd_unbound'
    const fallbackTitle = story?.title ?? ws?.record.name ?? tapdStoryId
    const instance = story ? instanceByStoryId.get(story.storyId) : undefined
    cards.push({
      cardId: `tapd:${tapdStoryId}`,
      kind,
      tapd: buildTapdFacet(tapdStoryId, tapdRow, childrenByParent, fallbackTitle),
      ...(ws ? { workspace: buildWorkspaceFacet(ws.summary) } : {}),
      ...(story ? { story: buildStoryFacet(story) } : {}),
      ...(instance ? { instance } : {}),
      crons: selectCardCrons(story?.storyId, ws?.summary, mergedCrons, deps.workspacesRoot),
      snapshotAt,
    })
  }

  // 2. 未绑定 TAPD 的纯本地工作区（workspace_only）
  for (const ws of unboundWorkspaces) {
    const story = workspaceStoryMap.get(ws.record.name)
    const instance = story ? instanceByStoryId.get(story.storyId) : undefined
    cards.push({
      cardId: story ? `story:${story.storyId}` : `ws:${ws.record.name}`,
      kind: 'workspace_only',
      workspace: buildWorkspaceFacet(ws.summary),
      ...(story ? { story: buildStoryFacet(story) } : {}),
      ...(instance ? { instance } : {}),
      crons: selectCardCrons(story?.storyId, ws.summary, mergedCrons, deps.workspacesRoot),
      snapshotAt,
    })
  }

  // 3. 既未绑定 TAPD 也不在已注册工作区中的独立本地 Story
  for (const story of standaloneStories) {
    const instance = instanceByStoryId.get(story.storyId)
    cards.push({
      cardId: `story:${story.storyId}`,
      kind: 'workspace_only',
      story: buildStoryFacet(story),
      ...(instance ? { instance } : {}),
      crons: selectCardCrons(story.storyId, undefined, mergedCrons, deps.workspacesRoot),
      snapshotAt,
    })
  }

  cards.sort((left, right) => {
    const kindDiff = KIND_SORT_ORDER[left.kind] - KIND_SORT_ORDER[right.kind]
    if (kindDiff !== 0) return kindDiff
    return left.cardId.localeCompare(right.cardId)
  })

  return { cards, snapshotAt }
}

/**
 * 按指定 `cardIds` 批量实时拉取最新需求上下文卡快照（供发送消息与业务 MCP 工具使用）。
 *
 * 严格遵循 ADR-0006 每次实时组装，不读取派生缓存；按入参顺序返回去重后的命中卡片，
 * 不存在的 cardId（如工作区已被删除）静默跳过而不抛错。
 * @param cardIds 目标卡片逻辑 ID 列表
 * @param source 聚合依赖或单飞实时卡片提供器
 * @returns 按请求顺序排列的最新卡片快照列表
 */
export async function loadStoryContextCardsByIds(
  cardIds: readonly string[],
  source: StoryContextCardDeps | (() => Promise<StoryContextCardListResponse>),
): Promise<StoryContextCard[]> {
  if (cardIds.length === 0) return []
  const uniqueIds: string[] = []
  const seen = new Set<string>()
  for (const id of cardIds) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    uniqueIds.push(id)
  }
  if (uniqueIds.length === 0) return []

  const { cards } =
    typeof source === 'function' ? await source() : await buildStoryContextCards(source)
  const byId = new Map(cards.map((card) => [card.cardId, card]))
  const matched: StoryContextCard[] = []
  for (const id of uniqueIds) {
    const card = byId.get(id)
    if (card) matched.push(card)
  }
  return matched
}
