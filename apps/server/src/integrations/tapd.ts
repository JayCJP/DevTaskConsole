import {
  defaultTapdOwner,
  defaultTapdWorkspaceId,
  type Bug,
  type Requirement,
  type TapdStory,
} from '@devtask/shared'
import { McpConnectError, mcpClientRegistry, type McpClientRegistry } from './mcp-client.js'
import type { TapdSourceInput, TapdSourceRow } from '../storage/tapd-source-store.js'

const requiredReadTools = ['get_stories_or_tasks', 'get_related_bugs', 'get_bug', 'get_iterations']
type ToolListing = Awaited<ReturnType<McpClientRegistry['listTools']>>
type ToolResult = Awaited<ReturnType<McpClientRegistry['callTool']>>
const tapdWorkspaceId = defaultTapdWorkspaceId
const storyFields = 'id,name,status,priority_label,owner,iteration_id,iteration_name,parent_id'
/**
 * 按处理人列需求时额外需要的字段：
 * - created：创建时间
 * - parent_id / ancestor_id / children_id：父子关系，用于把子需求聚合到父需求行
 */
const ownedStoryFields = `${storyFields},created,parent_id,ancestor_id,children_id`
/** TAPD 未返回 url_template 时使用的需求详情链接模板 */
const defaultStoryUrlTemplate = 'https://www.tapd.cn/38260062/prong/stories/view/{id}'
const bugFields = 'id,title,status,current_owner,created,module,description'

/** `aggregate()` 的返回结果 */
export interface TapdAggregateResult {
  requirements: Requirement[]
  bugs: Bug[]
  /**
   * 本次实时拉取的 TAPD 原始增强字段（tapdStoryId → 增强字段与缺陷明细）。
   *
   * 不持久化、不跨请求复用；仅供快照组装层在同一请求内合并且回读 bug 计数。
   */
  raw?: Map<string, TapdStoryCacheEntry>
}

/** TAPD 侧返回、可缓存到需求上的增强字段 */
export interface StoryEnrichment {
  title?: string
  status?: string
  priority?: string
  owner?: string
  iterationName?: string
  bugNew?: number
  bugReopened?: number
}

/** 单个 TAPD Story 的原始缓存条目：增强字段 + 关联缺陷（缺陷不含 storyId） */
export interface TapdStoryCacheEntry {
  enrichment: StoryEnrichment
  bugs: Array<Omit<Bug, 'storyId'>>
}

/**
 * 看板父子需求行：父需求一行，折叠其子需求。
 * tapdUrl 指向父需求；bugNew/bugReopened 为直接关联该父 TAPD 需求、
 * 且处理人为系统默认处理人的缺陷数（子需求 bugs 不汇总到父行）。
 */
export interface TapdParentStory extends TapdStory {
  /** 折叠在其下的子需求（自身为父、无子时为空数组） */
  children: TapdStory[]
  /** 父行/子行标识 */
  isParentRow: boolean
  /** 父需求详情链接（父行指向自身） */
  parentTapdUrl: string
  /** 直接关联本需求、处理人为系统默认处理人的新增/重开缺陷数（不汇总子需求） */
  bugNew?: number
  bugReopened?: number
}

interface RelatedBug {
  bugId: string
  storyId?: string
}

/**
 * 用 TAPD 原始增强字段合并本地需求骨架，并派生关联缺陷。
 *
 * 始终以传入的本地需求为骨架，只对带 `tapdStoryId` 的需求叠加 TAPD 字段，
 * 因此本地新增/删除需求立即生效，不会被旧的 TAPD 数组覆盖。
 * 该函数是纯函数——每次实时拉取的增强字段都走同一套合并语义。
 *
 * @param requirements 本地需求骨架
 * @param enrichment tapdStoryId → 原始增强字段与缺陷
 * @returns 增强后的需求与关联缺陷
 */
export function mergeTapdEnrichment(
  requirements: Requirement[],
  enrichment: ReadonlyMap<string, TapdStoryCacheEntry>,
): { requirements: Requirement[]; bugs: Bug[] } {
  const bugs: Bug[] = []
  const seenBugs = new Set<string>()
  const enrichedRequirements = requirements.map((requirement) => {
    const tapdStoryId = requirement.tapdStoryId
    if (!tapdStoryId) return requirement
    const cached = enrichment.get(tapdStoryId)
    if (!cached) return { ...requirement, tapdWorkspaceId }
    for (const bug of cached.bugs) {
      const key = `${requirement.storyId}:${bug.id}`
      if (seenBugs.has(key)) continue
      seenBugs.add(key)
      bugs.push({ ...bug, storyId: requirement.storyId })
    }
    return { ...requirement, tapdWorkspaceId, ...cached.enrichment }
  })
  return { requirements: enrichedRequirements, bugs }
}

interface StoryDetails {
  storyId: string
  iterationId?: string
  title?: string
  status?: string
  priority?: string
  owner?: string
  iterationName?: string
  /** TAPD parent_id；'0' 或缺省表示自身即父需求 */
  parentId?: string
}

/** TAPD 源数据写入器（最小接口，便于测试注入替身） */
export interface TapdSourceWriter {
  upsertMany(rows: TapdSourceInput[]): Promise<unknown>
}

/** TAPD 源数据读取器（最小接口，非 force 读路径只依赖 list） */
export interface TapdSourceReader {
  list?: () => Promise<TapdSourceRow[]>
}

/** TapdAdapter 构造选项 */
export interface TapdAdapterOptions {
  /**
   * 缺陷计数归属口径（系统默认处理人）。
   * 可以是固定值，也可以是每次拉取时读取配置的回调；缺省回退到 `defaultTapdOwner`。
   */
  tapdOwner?: string | (() => string | undefined | Promise<string | undefined>)
  /**
   * TAPD 源数据存储：force 时写入，非 force 时读取。
   * 同时满足读写最小接口的实例即可注入（生产为 `TapdSourceStore`）。
   */
  tapdSourceStore?: TapdSourceWriter & TapdSourceReader
}

/** aggregate 的调用选项 */
export interface TapdAggregateOptions {
  /** 手动刷新：force 时打 MCP 并重算落库；非 force 时完全从 tapd_source 读取 */
  force?: boolean
}

/** 每条需求的缺陷计数（按 new / reopened 拆分） */
interface BugCounts {
  bugNew: number
  bugReopened: number
}

/**
 * 按默认处理人口径统计每条需求直接关联的缺陷数。
 * 只统计直接关联该需求 ID 的 bugs，不含子需求；处理人用默认处理人判定。
 *
 * @param bugs 已按 new|reopened 过滤的缺陷列表
 * @param bugIdsByStory storyId → 直接关联的 bugId 集合
 * @param storyIds 需要统计的需求 ID
 * @param defaultOwner 系统默认处理人
 * @returns storyId → 缺陷计数
 */
function countBugsByDefaultOwner(
  bugs: TapdBug[],
  bugIdsByStory: Map<string, Set<string>>,
  storyIds: string[],
  defaultOwner: string,
): Map<string, BugCounts> {
  const result = new Map<string, BugCounts>()
  for (const storyId of storyIds) {
    const ids = bugIdsByStory.get(storyId)
    const matching = ids
      ? bugs.filter((bug) => ids.has(bug.id) && hasOwnerMatch(bug.currentOwner, defaultOwner))
      : []
    result.set(storyId, {
      bugNew: matching.filter((bug) => bug.status === 'new').length,
      bugReopened: matching.filter((bug) => bug.status === 'reopened').length,
    })
  }
  return result
}

export class TapdAdapter {
  /** TAPD 需求状态码到中文名的映射缓存，避免每次查询需求都重复拉取 */
  private storyStatusLabels?: Promise<Map<string, string>>

  constructor(
    private readonly tools: Pick<McpClientRegistry, 'listTools' | 'callTool'> = mcpClientRegistry,
    private readonly options: TapdAdapterOptions = {},
  ) {}

  /**
   * 读取系统默认处理人（缺陷计数归属口径）。
   * 回调形式每次拉取时读取，使控制台配置的变更立即生效；缺省回退到共享常量。
   * @returns 默认处理人姓名
   */
  private async resolveDefaultOwner(): Promise<string> {
    const configured = this.options.tapdOwner
    const value = typeof configured === 'function' ? await configured() : configured
    return value?.trim() || defaultTapdOwner
  }

  /**
   * 把本次拉取的 TAPD 源数据幂等写入 `tapd_source`（每行一个需求）。
   * 写入失败不影响 TAPD 查询本身——源数据落库是增强能力，不是看板/快照的前置条件。
   * @param rows TAPD 源数据行
   */
  private async persistSource(rows: TapdSourceInput[]): Promise<void> {
    if (!this.options.tapdSourceStore || !rows.length) return
    try {
      await this.options.tapdSourceStore.upsertMany(rows)
    } catch (error) {
      console.error(
        `[tapd] failed to persist tapd_source: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  async checkConnection(): Promise<boolean> {
    let listing: ToolListing
    try {
      listing = await this.tools.listTools('TAPD_MCP_Server')
    } catch (error) {
      const code = safeErrorCode(error)
      const codeDetail = code ? ` (${code})` : ''
      // 只透出 MCP 客户端已脱敏的启动错误（含 429 限流、子进程输出等），避免转发未净化的原始错误
      const reason = error instanceof McpConnectError ? describeError(error) : ''
      throw new Error(
        `TAPD MCP connection failed${codeDetail}${reason ? `: ${reason}` : ''}. ` +
          'Check its local command and configuration.',
        { cause: error },
      )
    }
    if (!listing) return false
    const available = new Set(listing.tools.map((tool) => tool.name))
    const missing = requiredReadTools.filter((name) => !available.has(name))
    if (missing.length) {
      throw new Error(`TAPD MCP is missing required read-only tools: ${missing.join(', ')}.`)
    }
    return true
  }

  /**
   * 用 TAPD 数据增强本地需求，并返回按 Story 关联的缺陷。
   *
   * 合并时始终以传入的本地需求为骨架，因此本地改动立刻生效。
   * 非 force 时完全从 `tapd_source` 读取（零 MCP 调用）；force 时实时拉取全部
   * storyIds 并回写源数据。结果只活到本次请求结束，不做任何内存缓存。
   *
   * @param requirements 当前本地 Harness 需求
   * @param options 调用选项；force=true 时走 MCP 刷新，否则读 DB
   * @returns 增强后的需求、缺陷与本次使用的原始增强字段
   */
  async aggregate(
    requirements: Requirement[],
    options: TapdAggregateOptions = {},
  ): Promise<TapdAggregateResult> {
    const mappedRequirements = requirements.filter(
      (requirement): requirement is Requirement & { tapdStoryId: string } =>
        typeof requirement.tapdStoryId === 'string' && requirement.tapdStoryId.trim().length > 0,
    )
    if (!mappedRequirements.length) return { requirements, bugs: [] }
    const storyIds = [...new Set(mappedRequirements.map((requirement) => requirement.tapdStoryId))]
    const harnessStoriesByTapdId = new Map<string, string>()
    for (const requirement of mappedRequirements) {
      const harnessStoryId = harnessStoriesByTapdId.get(requirement.tapdStoryId)
      if (harnessStoryId && harnessStoryId !== requirement.storyId) {
        throw new Error(`TAPD Story ${requirement.tapdStoryId} maps to multiple Harness Stories.`)
      }
      harnessStoriesByTapdId.set(requirement.tapdStoryId, requirement.storyId)
    }

    // 非 force：从 tapd_source 组装 raw，绝不触达 MCP。
    // 需求字段与计数来自源数据列，bugs 明细来自 bugs_json；两种口径不可混用。
    const raw =
      options.force === true
        ? await this.fetchEnrichment(storyIds)
        : await this.loadEnrichmentFromSource(storyIds)
    const merged = mergeTapdEnrichment(requirements, raw)
    return {
      requirements: merged.requirements,
      bugs: merged.bugs,
      raw,
    }
  }

  /**
   * 从 tapd_source 读取指定需求的增强字段与缺陷明细（非 force 读路径）。
   *
   * 不调用任何 MCP 工具、不写库、不刷新 fetched_at。源数据缺失的 ID 不出现在结果里，
   * 合并层会保留本地需求骨架。bugs_json 为已按需求自身 owner 过滤的明细，
   * bugNew/bugReopened 为按默认处理人口径统计的计数，两者保持各自口径。
   *
   * @param storyIds 需要读取的 TAPD 需求 ID
   * @returns 需求 ID 到增强字段和缺陷明细的映射
   */
  private async loadEnrichmentFromSource(
    storyIds: string[],
  ): Promise<Map<string, TapdStoryCacheEntry>> {
    const result = new Map<string, TapdStoryCacheEntry>()
    const store = this.options.tapdSourceStore
    if (!store?.list) return result
    const rows = await store.list()
    const wanted = new Set(storyIds)
    for (const row of rows) {
      if (!wanted.has(row.tapdStoryId)) continue
      const enrichment: StoryEnrichment = {
        ...(row.title ? { title: row.title } : {}),
        ...(row.status ? { status: row.status } : {}),
        ...(row.priority ? { priority: row.priority } : {}),
        ...(row.owner ? { owner: row.owner } : {}),
        ...(row.iterationName ? { iterationName: row.iterationName } : {}),
        bugNew: row.bugNew,
        bugReopened: row.bugReopened,
      }
      result.set(row.tapdStoryId, {
        enrichment,
        bugs: row.bugsJson ?? [],
      })
    }
    return result
  }

  /**
   * 从 TAPD 拉取指定需求的增强字段与关联缺陷。
   * @param storyIds 需要拉取的 TAPD 需求 ID
   * @returns 需求 ID 到增强字段和缺陷明细的映射
   */
  private async fetchEnrichment(
    storyIds: string[],
  ): Promise<Map<string, { enrichment: StoryEnrichment; bugs: Array<Omit<Bug, 'storyId'>> }>> {
    const [storiesResponse, relatedResponse] = await Promise.all([
      this.callJsonTool('get_stories_or_tasks', {
        workspace_id: tapdWorkspaceId,
        options: {
          entity_type: 'stories',
          id: storyIds.join(','),
          limit: 200,
          fields: storyFields,
        },
      }),
      this.callJsonTool('get_related_bugs', {
        workspace_id: tapdWorkspaceId,
        options: { story_id: storyIds.join(',') },
      }),
    ])
    const stories = parseStories(storiesResponse)
    const returnedStoryIds = new Set(stories.map((story) => story.storyId))
    const missingStoryIds = storyIds.filter((storyId) => !returnedStoryIds.has(storyId))
    if (missingStoryIds.length) {
      throw new Error(`TAPD did not return requested Stories: ${missingStoryIds.join(', ')}.`)
    }
    const relatedBugs = parseRelatedBugs(relatedResponse, storyIds)
    const iterationIds = [
      ...new Set(
        stories.flatMap((story) =>
          story.iterationId && !story.iterationName ? [story.iterationId] : [],
        ),
      ),
    ]
    if (iterationIds.length) {
      const iterations = parseIterations(
        await this.callJsonTool('get_iterations', {
          workspace_id: tapdWorkspaceId,
          options: { id: iterationIds.join(','), limit: 200, fields: 'id,name' },
        }),
      )
      const iterationNames = new Map(iterations.map((iteration) => [iteration.id, iteration.name]))
      for (const story of stories) {
        if (!story.iterationName && story.iterationId) {
          story.iterationName = iterationNames.get(story.iterationId)
        }
      }
    }
    const bugIds = [...new Set(relatedBugs.map((bug) => bug.bugId))]
    const bugs = bugIds.length
      ? parseBugResponse(
          await this.callJsonTool('get_bug', {
            workspace_id: tapdWorkspaceId,
            options: {
              id: bugIds.join(','),
              status: 'new|reopened',
              limit: 200,
              fields: bugFields,
            },
          }),
          new Set(bugIds),
        )
      : []

    const storyById = new Map(stories.map((story) => [story.storyId, story]))
    const relatedByStory = new Map<string, Set<string>>()
    for (const related of relatedBugs) {
      if (!related.storyId) continue
      const bugIdsForStory = relatedByStory.get(related.storyId) ?? new Set<string>()
      bugIdsForStory.add(related.bugId)
      relatedByStory.set(related.storyId, bugIdsForStory)
    }
    const bugsById = new Map(bugs.map((bug) => [bug.id, bug]))

    // bug 计数按系统默认处理人口径统计（只统计直接关联本需求的 bugs，不汇总子需求）；
    // bugs 明细仍按需求自己的 owner 过滤，保持快照缺陷列表的既有语义。
    const defaultOwner = await this.resolveDefaultOwner()
    const counts = countBugsByDefaultOwner(bugs, relatedByStory, storyIds, defaultOwner)
    const fetchedAtForSource = new Date().toISOString()
    const result = new Map<
      string,
      { enrichment: StoryEnrichment; bugs: Array<Omit<Bug, 'storyId'>> }
    >()
    const sourceRows: TapdSourceInput[] = []
    for (const storyId of storyIds) {
      const story = storyById.get(storyId)
      const bugIdsForStory = relatedByStory.get(storyId)
      const matchingBugs = bugIds.length
        ? bugs.filter(
            (bug) =>
              bugIdsForStory?.has(bug.id) === true && hasOwnerMatch(bug.currentOwner, story?.owner),
          )
        : []
      const count = counts.get(storyId) ?? { bugNew: 0, bugReopened: 0 }
      // bugs 明细口径（需求自身 owner）与计数口径（默认 owner）不同，分别存储不可混用。
      const bugDetails: Array<Omit<Bug, 'storyId'>> = matchingBugs.flatMap((bug) => {
        const detail = bugsById.get(bug.id)
        return detail
          ? [
              {
                id: detail.id,
                status: detail.status,
                currentOwner: detail.currentOwner,
                ...(detail.title ? { title: detail.title } : {}),
                ...(detail.created ? { created: detail.created } : {}),
                ...(detail.module ? { module: detail.module } : {}),
                ...(detail.description ? { description: detail.description } : {}),
              },
            ]
          : []
      })
      sourceRows.push({
        tapdStoryId: storyId,
        ...(story?.parentId ? { parentTapdStoryId: story.parentId } : {}),
        ...(story?.title ? { title: story.title } : {}),
        ...(story?.status ? { status: story.status } : {}),
        ...(story?.priority ? { priority: story.priority } : {}),
        ...(story?.owner ? { owner: story.owner } : {}),
        ...(story?.iterationName ? { iterationName: story.iterationName } : {}),
        bugNew: count.bugNew,
        bugReopened: count.bugReopened,
        bugsJson: bugDetails,
        fetchedAt: fetchedAtForSource,
      })
      result.set(storyId, {
        enrichment: {
          ...(story?.title ? { title: story.title } : {}),
          ...(story?.status ? { status: story.status } : {}),
          ...(story?.priority ? { priority: story.priority } : {}),
          ...(story?.owner ? { owner: story.owner } : {}),
          ...(story?.iterationName ? { iterationName: story.iterationName } : {}),
          bugNew: count.bugNew,
          bugReopened: count.bugReopened,
        },
        bugs: bugDetails,
      })
    }
    await this.persistSource(sourceRows)
    return result
  }

  /**
   * 用 TAPD 数据增强本地需求（仅返回需求，不返回缺陷）。
   * @param requirements 本地需求
   * @param options 调用选项；force=true 时走 MCP 刷新，否则读 DB
   * @returns 增强后的需求
   */
  async enrichRequirements(
    requirements: Requirement[],
    options: TapdAggregateOptions = {},
  ): Promise<Requirement[]> {
    return (await this.aggregate(requirements, options)).requirements
  }

  /**
   * 按处理人查询 TAPD 需求，作为看板的数据元。
   * 非 force 时完全从 `tapd_source` 读取并本地重建父子聚合，不打 MCP、不刷 fetched_at；
   * force 时才从 MCP 重算并落库。父子关系新鲜度取决于上次手动刷新。
   *
   * 除扁平子需求列表（`stories`）外，额外返回按父需求聚合的 `parentStories`：
   * 每个父需求一行（tapdUrl 指向父），子需求折叠在 `children` 中，
   * 父行的新增/重开缺陷数只统计直接关联该父 TAPD 需求、
   * 且处理人为系统默认处理人（settings.tapdOwner）的 bugs，不汇总子需求。
   *
   * @param owner TAPD 处理人姓名，例如“蔡杰鹏”
   * @param options 调用选项；force=true 时走 MCP 刷新，否则读 DB
   * @returns 扁平需求列表、父子聚合列表与 TAPD 详情链接模板
   * @throws Error 处理人为空、MCP 未配置或响应结构非法
   */
  async listOwnedStories(
    owner: string,
    options: { force?: boolean } = {},
  ): Promise<{
    stories: TapdStory[]
    /** 父子聚合行；未提供时看板降级为扁平 stories */
    parentStories?: TapdParentStory[]
    urlTemplate: string
  }> {
    const normalizedOwner = owner.trim()
    if (!normalizedOwner) throw new Error('TAPD 处理人不能为空。')
    if (options.force !== true) return this.loadOwnedStoriesFromSource(normalizedOwner)
    const value = await this.callJsonTool('get_stories_or_tasks', {
      workspace_id: tapdWorkspaceId,
      options: {
        entity_type: 'stories',
        owner: normalizedOwner,
        limit: 200,
        fields: ownedStoryFields,
      },
    })
    const rows = getDataRows(value, 'get_stories_or_tasks')
    const urlTemplate = readUrlTemplate(value) ?? defaultStoryUrlTemplate
    const statusLabels = await this.loadStoryStatusLabels()
    const { stories, parentIds } = rows.reduce<{
      stories: Array<TapdStory & { parentId?: string }>
      parentIds: Set<string>
    }>(
      (acc, row) => {
        const fields = unwrapEntity(row, 'Story')
        const storyId = requiredText(fields.id, 'story id')
        const title = optionalText(fields.name) ?? storyId
        const status = optionalText(fields.status)
        const statusLabel = status ? statusLabels.get(status) : undefined
        const storyOwner = optionalText(fields.owner)
        const iterationName = optionalText(fields.iteration_name)
        const priority = optionalText(fields.priority_label)
        const createdAt = optionalText(fields.created)
        const parentId = optionalText(fields.parent_id)
        if (parentId && parentId !== '0') acc.parentIds.add(parentId)
        acc.stories.push({
          storyId,
          title,
          tapdUrl: urlTemplate.replace('{id}', storyId),
          ...(status ? { status } : {}),
          ...(statusLabel ? { statusLabel } : {}),
          ...(storyOwner ? { owner: storyOwner } : {}),
          ...(iterationName ? { iterationName } : {}),
          ...(priority ? { priority } : {}),
          ...(createdAt ? { createdAt } : {}),
          ...(parentId && parentId !== '0' ? { parentId } : {}),
        })
        return acc
      },
      { stories: [], parentIds: new Set<string>() },
    )

    let parentDetails = new Map<string, TapdStory>()
    let parentStories: TapdParentStory[]
    try {
      parentDetails = await this.fetchParents([...parentIds], urlTemplate, statusLabels)
      parentStories = this.groupByParent(stories, parentDetails, urlTemplate)
    } catch {
      // 父子分组失败时每个需求自身作为父行，保证看板仍可用
      parentStories = stories.map((story) => ({
        ...story,
        children: [],
        isParentRow: true,
        parentTapdUrl: story.tapdUrl,
      }))
    }
    // 缺陷计数与源数据落库：按系统默认处理人口径，只统计直接关联本需求的 bugs。
    // 父行只用自己的计数，不把子需求的 bugs 汇总到父行。
    try {
      const countedIds = [...new Set([...stories.map((story) => story.storyId), ...parentIds])]
      const ownersByStory = new Map<string, string>()
      for (const story of [...stories, ...parentDetails.values()]) {
        if (story.owner) ownersByStory.set(story.storyId, story.owner)
      }
      const { counts, detailsByStory } = await this.loadBoardBugCounts(countedIds, ownersByStory)
      const sourceRows: TapdSourceInput[] = []
      const seen = new Set<string>()
      for (const story of [...stories, ...parentDetails.values()]) {
        if (seen.has(story.storyId)) continue
        seen.add(story.storyId)
        const count = counts.get(story.storyId) ?? { bugNew: 0, bugReopened: 0 }
        const parentId = (story as TapdStory & { parentId?: string }).parentId
        sourceRows.push({
          tapdStoryId: story.storyId,
          ...(parentId ? { parentTapdStoryId: parentId } : {}),
          ...(story.title ? { title: story.title } : {}),
          ...(story.status ? { status: story.status } : {}),
          ...('priority' in story && typeof story.priority === 'string' && story.priority
            ? { priority: story.priority }
            : {}),
          ...(story.owner ? { owner: story.owner } : {}),
          ...(story.iterationName ? { iterationName: story.iterationName } : {}),
          bugNew: count.bugNew,
          bugReopened: count.bugReopened,
          // 明细与计数口径分离：force 刷新时一并写入，避免清空已有 bugs_json
          bugsJson: detailsByStory.get(story.storyId) ?? [],
          fetchedAt: new Date().toISOString(),
        })
      }
      await this.persistSource(sourceRows)
      applyBoardBugCounts(parentStories, counts)
    } catch {
      // 忽略计数落库失败，父子分组与父链接仍然有效
    }
    // stories 对外保持 TapdStory[] 形态（去掉内部使用的 parentId 附加字段）
    const publicStories: TapdStory[] = stories.map(({ parentId: _parentId, ...story }) => story)
    return { stories: publicStories, parentStories, urlTemplate }
  }

  /**
   * 从 tapd_source 重建看板父子需求行（非 force 读路径）。
   *
   * 完全不打 MCP、不写库、不刷新 fetched_at。利用 parent_tapd_story_id 自关联列分组：
   * 每个有父的行折叠到父行下，无父的行自身即父行；父详情缺失时用父 ID 兜底。
   * 缺陷计数直接取源数据的 bug_new / bug_reopened，不为子需求做父子汇总；
   * URL 模板用缺省模板（DB 未存模板），状态直接展示状态码原值。
   *
   * 只展示当前查询处理人负责的行（owner 可能是 `蔡杰鹏;` 分号形式，用精确匹配）；
   * 命中子需求的父行即使 owner 是别人也保留，避免父子聚合被拆散。
   *
   * @param owner 当前查询的 TAPD 处理人姓名
   * @returns 扁平需求列表、父子聚合行与缺省 URL 模板
   */
  private async loadOwnedStoriesFromSource(owner: string): Promise<{
    stories: TapdStory[]
    parentStories: TapdParentStory[]
    urlTemplate: string
  }> {
    const store = this.options.tapdSourceStore
    const allRows = store?.list ? await store.list() : []
    // 命中处理人的行 + 其子需求指向的父行（父行 owner 可能属于别人，仍需用于分组展示）
    const includedIds = new Set<string>()
    for (const row of allRows) {
      if (row.owner && hasOwnerMatch(row.owner, owner)) {
        includedIds.add(row.tapdStoryId)
        if (row.parentTapdStoryId) includedIds.add(row.parentTapdStoryId)
      }
    }
    const rows = allRows.filter((row) => includedIds.has(row.tapdStoryId))
    const stories: Array<TapdStory & { parentId?: string }> = rows.map((row) => ({
      storyId: row.tapdStoryId,
      title: row.title ?? row.tapdStoryId,
      tapdUrl: defaultStoryUrlTemplate.replace('{id}', row.tapdStoryId),
      ...(row.status ? { status: row.status } : {}),
      ...(row.owner ? { owner: row.owner } : {}),
      ...(row.iterationName ? { iterationName: row.iterationName } : {}),
      ...(row.priority ? { priority: row.priority } : {}),
      ...(row.parentTapdStoryId ? { parentId: row.parentTapdStoryId } : {}),
    }))
    const parentDetails = new Map<string, TapdStory>()
    for (const row of rows) {
      if (row.parentTapdStoryId) continue
      parentDetails.set(row.tapdStoryId, {
        storyId: row.tapdStoryId,
        title: row.title ?? row.tapdStoryId,
        tapdUrl: defaultStoryUrlTemplate.replace('{id}', row.tapdStoryId),
        ...(row.status ? { status: row.status } : {}),
        ...(row.owner ? { owner: row.owner } : {}),
        ...(row.iterationName ? { iterationName: row.iterationName } : {}),
      })
    }
    const parentStories = this.groupByParent(stories, parentDetails, defaultStoryUrlTemplate)
    const counts = new Map<string, BugCounts>(
      rows.map((row) => [
        row.tapdStoryId,
        {
          bugNew: row.bugNew,
          bugReopened: row.bugReopened,
        },
      ]),
    )
    applyBoardBugCounts(parentStories, counts)
    const publicStories: TapdStory[] = stories.map(({ parentId: _parentId, ...story }) => story)
    return { stories: publicStories, parentStories, urlTemplate: defaultStoryUrlTemplate }
  }

  /**
   * 把一个 TAPD 需求 ID 归一化为父需求 ID：
   * 若该需求是子需求（parent_id 非 0）则返回其父需求 ID，否则返回自身。
   * 用于工作区绑定统一挂在父需求上的口径。TAPD 查询失败时返回原 ID，不阻断绑定保存。
   *
   * @param storyId TAPD 需求 ID（纯数字）
   * @returns 父需求 ID，或查询失败时的原 ID
   */
  async resolveParentStoryId(storyId: string): Promise<string> {
    try {
      const value = await this.callJsonTool('get_stories_or_tasks', {
        workspace_id: tapdWorkspaceId,
        options: {
          entity_type: 'stories',
          id: storyId,
          limit: 1,
          fields: 'id,parent_id',
        },
      })
      const rows = getDataRows(value, 'get_stories_or_tasks')
      const parentId = rows.length
        ? optionalText(unwrapEntity(rows[0], 'Story').parent_id)
        : undefined
      return parentId && parentId !== '0' ? parentId : storyId
    } catch {
      return storyId
    }
  }

  /**
   * 批量按 ID 查询父需求详情（标题/状态/链接）。
   * @param parentIds 父需求 ID 列表
   * @param urlTemplate 需求详情链接模板
   * @param statusLabels 状态码到中文名的映射
   * @returns 父需求 ID 到 TapdStory 的映射
   */
  private async fetchParents(
    parentIds: string[],
    urlTemplate: string,
    statusLabels: Map<string, string>,
  ): Promise<Map<string, TapdStory>> {
    const result = new Map<string, TapdStory>()
    if (!parentIds.length) return result
    const fields = `${storyFields},parent_id,children_id`
    // 按 100 分批，避免父需求超过 limit 时响应被截断导致整组降级
    for (let i = 0; i < parentIds.length; i += 100) {
      const slice = parentIds.slice(i, i + 100)
      const value = await this.callJsonTool('get_stories_or_tasks', {
        workspace_id: tapdWorkspaceId,
        options: {
          entity_type: 'stories',
          id: slice.join(','),
          limit: 200,
          fields,
        },
      })
      for (const row of getDataRows(value, 'get_stories_or_tasks')) {
        const f = unwrapEntity(row, 'Story')
        const storyId = requiredText(f.id, 'story id')
        const status = optionalText(f.status)
        result.set(storyId, {
          storyId,
          title: optionalText(f.name) ?? storyId,
          tapdUrl: urlTemplate.replace('{id}', storyId),
          ...(status ? { status } : {}),
          ...(status ? { statusLabel: statusLabels.get(status) } : {}),
          ...(optionalText(f.owner) ? { owner: optionalText(f.owner) } : {}),
          ...(optionalText(f.iteration_name)
            ? { iterationName: optionalText(f.iteration_name) }
            : {}),
        })
      }
    }
    return result
  }

  /**
   * 把子需求按父需求分组为看板父行。
   * 无父的子需求（自身即父，或父详情查询缺失）按自身单独成行。
   *
   * @param stories 扁平需求列表（含内部 parentId）
   * @param parentDetails 父需求详情映射
   * @param urlTemplate 需求详情链接模板（父详情缺失时兜底）
   * @returns 父行列表（按首次出现顺序）
   */
  private groupByParent(
    stories: Array<TapdStory & { parentId?: string }>,
    parentDetails: Map<string, TapdStory>,
    urlTemplate: string,
  ): TapdParentStory[] {
    const parents = new Map<string, TapdParentStory>()
    for (const story of stories) {
      // parent_id 为 0 或未返回时，该需求自身即父行
      if (!story.parentId) parents.set(story.storyId, toParentStory(story, []))
    }
    // groupChildrenByParent 为每个 parentId 都建行（父详情缺失时用 ID 兜底），
    // 因此每个有父的子需求都必然落在其父行中，无需额外兜底分支。
    for (const [parentId, children] of groupChildrenByParent(stories)) {
      const detail = parentDetails.get(parentId)
      const fallback: TapdStory = {
        storyId: parentId,
        title: parentId,
        tapdUrl: urlTemplate.replace('{id}', parentId),
      }
      parents.set(parentId, toParentStory(detail ?? fallback, children))
    }
    return [...parents.values()]
  }

  /**
   * 按 TAPD 需求 ID 列表加载缺陷计数（系统默认处理人口径）。
   *
   * 查询范围严格是传入的 ID 列表——调用方决定传父 ID 还是子 ID，
   * 本方法只统计直接关联每个 ID 的 bugs，不做父子汇总。
   *
   * @param storyIds 需要计数的 TAPD 需求 ID
   * @returns storyId → 缺陷计数（未出现在结果中的 ID 视为 0）
   */
  private async loadBoardBugCounts(
    storyIds: string[],
    ownersByStory: Map<string, string> = new Map(),
  ): Promise<{
    counts: Map<string, BugCounts>
    /** storyId → 按需求自身 owner 过滤的缺陷明细，与计数口径分离 */
    detailsByStory: Map<string, Array<Omit<Bug, 'storyId'>>>
  }> {
    const counts = new Map<string, BugCounts>(
      storyIds.map((storyId) => [storyId, { bugNew: 0, bugReopened: 0 }]),
    )
    const detailsByStory = new Map<string, Array<Omit<Bug, 'storyId'>>>()
    if (!storyIds.length) return { counts, detailsByStory }
    const relatedValue = await this.callJsonTool('get_related_bugs', {
      workspace_id: tapdWorkspaceId,
      options: { story_id: storyIds.join(',') },
    })
    const bugsByStory = new Map<string, Set<string>>()
    const allBugIds = new Set<string>()
    for (const row of getDataRows(relatedValue, 'get_related_bugs')) {
      const fields = unwrapEntity(row, 'Bug')
      const bugId = requiredText(fields.bug_id ?? fields.id, 'related bug id')
      const storyId = optionalText(fields.story_id)
      if (!storyId || !storyIds.includes(storyId)) continue
      const set = bugsByStory.get(storyId) ?? new Set<string>()
      set.add(bugId)
      bugsByStory.set(storyId, set)
      allBugIds.add(bugId)
    }
    if (!allBugIds.size) return { counts, detailsByStory }
    const bugIds = [...allBugIds]
    const fetched: TapdBug[] = []
    // get_bug 每次 limit 200；按 100 切片避免截断
    for (let i = 0; i < bugIds.length; i += 100) {
      const slice = bugIds.slice(i, i + 100)
      const value = await this.callJsonTool('get_bug', {
        workspace_id: tapdWorkspaceId,
        options: {
          id: slice.join(','),
          status: 'new|reopened',
          limit: 200,
          fields: bugFields,
        },
      })
      fetched.push(...parseBoardBugResponse(value, new Set(slice)))
    }
    const defaultOwner = await this.resolveDefaultOwner()
    for (const storyId of storyIds) {
      const ids = bugsByStory.get(storyId)
      const storyOwner = ownersByStory.get(storyId)
      detailsByStory.set(
        storyId,
        fetched
          .filter((bug) => ids?.has(bug.id) === true && hasOwnerMatch(bug.currentOwner, storyOwner))
          .map((bug) => ({
            id: bug.id,
            status: bug.status,
            currentOwner: bug.currentOwner,
            ...(bug.title ? { title: bug.title } : {}),
            ...(bug.created ? { created: bug.created } : {}),
            ...(bug.module ? { module: bug.module } : {}),
            ...(bug.description ? { description: bug.description } : {}),
          })),
      )
    }
    return {
      counts: countBugsByDefaultOwner(fetched, bugsByStory, storyIds, defaultOwner),
      detailsByStory,
    }
  }

  /**
   * 读取 TAPD 需求工作流“状态码 → 中文名”的映射。
   * 结果按实例缓存；读取失败时返回空映射，不阻塞需求列表。
   * @returns 状态码到中文名的映射
   */
  private loadStoryStatusLabels(): Promise<Map<string, string>> {
    this.storyStatusLabels ??= (async () => {
      try {
        const types = await this.callJsonTool('get_workitem_types', {
          workspace_id: tapdWorkspaceId,
        })
        const workitemTypeId = readStoryWorkitemTypeId(types)
        if (!workitemTypeId) return new Map<string, string>()
        const value = await this.callJsonTool('get_workflows_status_map', {
          workspace_id: tapdWorkspaceId,
          options: { system: 'story', workitem_type_id: workitemTypeId },
        })
        return readStatusLabels(value)
      } catch {
        // 状态中文名属于展示增强，失败时退化为显示原始状态码
        return new Map<string, string>()
      }
    })()
    return this.storyStatusLabels
  }

  private async callJsonTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    let result: ToolResult
    try {
      result = await this.tools.callTool('TAPD_MCP_Server', name, args)
    } catch (error) {
      const code = safeErrorCode(error)
      throw new Error(`TAPD ${name} request failed${code ? ` (${code})` : ''}.`, { cause: error })
    }
    if (!result) throw new Error('TAPD MCP is not configured.')
    if (isRecord(result) && result.isError === true)
      throw new Error(`TAPD ${name} returned an error.`)
    const content = isRecord(result) && Array.isArray(result.content) ? result.content : []
    const text = content
      .filter((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
      .map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
      .join('\n')
    if (!text) throw new Error(`TAPD ${name} returned no data.`)
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new Error(`TAPD ${name} returned invalid JSON.`)
    }
  }
}

interface TapdBug {
  id: string
  status: 'new' | 'reopened'
  currentOwner: string
  title?: string
  created?: string
  module?: string
  description?: string
}

function parseStories(value: unknown): StoryDetails[] {
  const rows = getDataRows(value, 'get_stories_or_tasks')
  return rows.map((row) => {
    const fields = unwrapEntity(row, 'Story')
    const storyId = requiredText(fields.id, 'story id')
    return {
      storyId,
      ...(optionalText(fields.iteration_id)
        ? { iterationId: optionalText(fields.iteration_id) }
        : {}),
      ...(optionalText(fields.name) ? { title: optionalText(fields.name) } : {}),
      ...(optionalText(fields.status) ? { status: optionalText(fields.status) } : {}),
      ...(optionalText(fields.priority_label)
        ? { priority: optionalText(fields.priority_label) }
        : {}),
      ...(optionalText(fields.owner) ? { owner: optionalText(fields.owner) } : {}),
      ...(optionalText(fields.iteration_name)
        ? { iterationName: optionalText(fields.iteration_name) }
        : {}),
      ...(optionalText(fields.parent_id) && optionalText(fields.parent_id) !== '0'
        ? { parentId: optionalText(fields.parent_id) }
        : {}),
    }
  })
}

function parseRelatedBugs(value: unknown, storyIds: string[]): RelatedBug[] {
  const rows = getDataRows(value, 'get_related_bugs')
  return rows.map((row) => {
    const fields = unwrapEntity(row, 'Bug')
    const bugId = requiredText(fields.bug_id ?? fields.id, 'related bug id')
    const storyId = optionalText(fields.story_id)
    if (storyId && !storyIds.includes(storyId)) {
      throw new Error('TAPD returned a related bug for an unrequested Story.')
    }
    if (!storyId && storyIds.length !== 1) {
      throw new Error('TAPD related-bug response omitted story_id for a multi-Story query.')
    }
    return { bugId, storyId: storyId ?? storyIds[0] }
  })
}

/**
 * 看板缺陷汇总用的宽松解析：跳过缺少 status/current_owner 的缺陷
 * （TAPD 中新缺陷可能尚未分配处理人），避免单条缺字段导致整个父行降级。
 * 响应结构与截断校验仍与 parseBugResponse 一致。
 *
 * @param value TAPD get_bug 响应
 * @param expectedBugIds 本次请求的缺陷 ID 集合
 * @returns 字段完整的缺陷列表
 */
function parseBoardBugResponse(value: unknown, expectedBugIds: Set<string>): TapdBug[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('TAPD get_bug returned an invalid response.')
  }
  const count = parseCount(value.count)
  if (count === undefined) throw new Error('TAPD get_bug returned an invalid count.')
  if (count > value.data.length) {
    throw new Error(
      `TAPD get_bug response was truncated (${value.data.length} of ${count} records).`,
    )
  }
  const bugs: TapdBug[] = []
  for (const row of value.data) {
    const fields = unwrapEntity(row, 'Bug')
    const id = optionalText(fields.id)
    const status = optionalText(fields.status)
    const currentOwner = optionalText(fields.current_owner)
    if (!id || !status || !currentOwner || !isBugStatus(status)) continue
    if (!expectedBugIds.has(id)) continue
    bugs.push({
      id,
      status,
      currentOwner,
      ...(optionalText(fields.title) ? { title: optionalText(fields.title) } : {}),
    })
  }
  return bugs
}

function parseIterations(value: unknown): Array<{ id: string; name: string }> {
  const rows = getDataRows(value, 'get_iterations')
  return rows.map((row) => {
    const fields = unwrapEntity(row, 'Iteration')
    return {
      id: requiredText(fields.id, 'iteration id'),
      name: requiredText(fields.name, 'iteration name'),
    }
  })
}

function parseBugResponse(value: unknown, expectedBugIds: Set<string>): TapdBug[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('TAPD get_bug returned an invalid response.')
  }
  const count = parseCount(value.count)
  if (count === undefined) throw new Error('TAPD get_bug returned an invalid count.')
  if (count > value.data.length) {
    throw new Error(
      `TAPD get_bug response was truncated (${value.data.length} of ${count} records).`,
    )
  }
  const parsedBugs = value.data.map((row) => {
    const fields = unwrapEntity(row, 'Bug')
    const id = requiredText(fields.id, 'bug id')
    const status = requiredText(fields.status, 'bug status')
    const currentOwner = requiredText(fields.current_owner, 'bug current_owner')
    if (!isBugStatus(status)) {
      throw new Error('TAPD get_bug returned a bug outside the requested status filter.')
    }
    return {
      id,
      status,
      currentOwner,
      ...(optionalText(fields.title) ? { title: optionalText(fields.title) } : {}),
      ...(optionalText(fields.created) ? { created: optionalText(fields.created) } : {}),
      ...(optionalText(fields.module) ? { module: optionalText(fields.module) } : {}),
      ...(optionalText(fields.description)
        ? { description: optionalText(fields.description) }
        : {}),
    }
  })
  const unexpectedBug = parsedBugs.find((bug) => !expectedBugIds.has(bug.id))
  if (unexpectedBug) throw new Error('TAPD get_bug returned an unrequested Bug.')
  return parsedBugs
}

function getDataRows(value: unknown, toolName: string): Record<string, unknown>[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error(`TAPD ${toolName} returned an invalid response.`)
  }
  const rows = value.data.map((row) => {
    if (!isRecord(row)) throw new Error(`TAPD ${toolName} returned an invalid record.`)
    return row
  })
  if (value.count !== undefined) {
    const count = parseCount(value.count)
    if (count === undefined) throw new Error(`TAPD ${toolName} returned an invalid count.`)
    if (count > rows.length) {
      throw new Error(
        `TAPD ${toolName} response was truncated (${rows.length} of ${count} records).`,
      )
    }
  }
  return rows
}

function unwrapEntity(value: Record<string, unknown>, entity: string): Record<string, unknown> {
  const nested = value[entity]
  return isRecord(nested) ? nested : value
}

/**
 * 判断 TAPD 处理人字段中是否包含目标处理人。
 *
 * TAPD 的 current_owner / owner 可能是分号分隔的多人字段（如 `蔡杰鹏;`、`张三;李四;`），
 * 按 `;` 拆分并 trim 后与目标姓名做不区分大小写的**相等**比较，避免
 * `蔡杰鹏test`、`张三;蔡杰鹏test` 这类包含目标子串的姓名被误判为同一人。
 *
 * @param currentOwner TAPD 返回的处理人字段（可能分号分隔）
 * @param storyOwner 目标处理人姓名（settings.tapdOwner 或需求自身 owner）
 * @returns 任一处理人与目标姓名完全相等时返回 true
 */
function hasOwnerMatch(currentOwner: string, storyOwner?: string): boolean {
  const normalizedOwner = storyOwner?.trim().toLocaleLowerCase()
  if (!normalizedOwner) return false
  return currentOwner
    .split(';')
    .map((owner) => owner.trim().toLocaleLowerCase())
    .some((owner) => owner === normalizedOwner)
}

/**
 * 把计数结果写回看板父行：父行只取自己 ID 的计数，不把子需求 bugs 汇总进来。
 * @param parents 看板父行列表（原地写入 bugNew/bugReopened）
 * @param counts storyId → 缺陷计数
 */
function applyBoardBugCounts(parents: TapdParentStory[], counts: Map<string, BugCounts>): void {
  for (const parent of parents) {
    const count = counts.get(parent.storyId) ?? { bugNew: 0, bugReopened: 0 }
    parent.bugNew = count.bugNew
    parent.bugReopened = count.bugReopened
  }
}

/**
 * 把一条 TAPD 需求包装为看板父行。
 * @param story 父需求（或其自身的子需求兜底）
 * @param children 折叠在其下的子需求
 * @returns 看板父行
 */
function toParentStory(story: TapdStory, children: TapdStory[]): TapdParentStory {
  return {
    ...story,
    children,
    isParentRow: true,
    parentTapdUrl: story.tapdUrl,
  }
}

/**
 * 按 parentId 把子需求分组。
 * @param stories 扁平需求列表（含内部 parentId）
 * @returns parentId → 子需求数组
 */
function groupChildrenByParent(
  stories: Array<TapdStory & { parentId?: string }>,
): Map<string, TapdStory[]> {
  const groups = new Map<string, TapdStory[]>()
  for (const story of stories) {
    if (!story.parentId) continue
    const list = groups.get(story.parentId) ?? []
    const { parentId: _parentId, ...child } = story
    list.push(child)
    groups.set(story.parentId, list)
  }
  return groups
}

/**
 * 从需求类别列表中取出 entity_type 为 story 的类别 ID。
 * @param value TAPD get_workitem_types 响应
 * @returns 需求类别 ID；缺省或结构非法时返回 undefined
 */
function readStoryWorkitemTypeId(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.data)) return undefined
  for (const row of value.data) {
    if (!isRecord(row)) continue
    const type = isRecord(row.WorkitemType) ? row.WorkitemType : row
    if (type.entity_type !== 'story') continue
    const id = optionalText(type.id)
    if (id) return id
  }
  return undefined
}

/**
 * 把工作流状态映射响应转成 Map。
 * TAPD 返回形如 `{ status: 1, data: { status_4: '方案中' }, info: 'success' }`。
 * @param value TAPD get_workflows_status_map 响应
 * @returns 状态码到中文名的映射
 */
function readStatusLabels(value: unknown): Map<string, string> {
  const labels = new Map<string, string>()
  if (!isRecord(value)) return labels
  const data = isRecord(value.data) ? value.data : value
  for (const [code, label] of Object.entries(data)) {
    const text = optionalText(label)
    if (text) labels.set(code, text)
  }
  return labels
}

/**
 * 从 TAPD 响应顶层的 url_template 读取需求详情链接模板。
 * @param value TAPD 工具响应
 * @returns 含 `{id}` 占位符的链接模板；缺省或格式不符时返回 undefined
 */
function readUrlTemplate(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const template = value.url_template
  return typeof template === 'string' && template.includes('{id}') ? template : undefined
}

function isBugStatus(value: string): value is TapdBug['status'] {
  return value === 'new' || value === 'reopened'
}

function requiredText(value: unknown, field: string): string {
  const text = optionalText(value)
  if (!text) throw new Error(`TAPD response is missing ${field}.`)
  return text
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const text = String(value).trim()
  return text || undefined
}

/**
 * 从 TAPD MCP 工具响应中解析出记录总数。
 * 支持以下形态：
 * 1. 数字或纯数字字符串，例如 2 或 "2"
 * 2. 计数工具的完整响应对象，例如 {status: 1, data: {count: 17422}, info: "success"}
 * 3. data 为单元素数组且元素内含 count/bug_count/total 字段的对象
 *
 * @param value TAPD 响应中的 count 字段（结构不定）
 * @returns 解析出的非负整数总数；无法识别时返回 undefined
 */
function parseCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  if (isRecord(value)) {
    const directCount = parseCount(value.count)
    if (directCount !== undefined) return directCount
    // TAPD MCP 的列表接口（如 get_stories_or_tasks）会把 count 工具的完整响应对象
    // 原样嵌入 count 字段，此时 data 是 {count: N} 形态的对象而非数组，需递归解析
    if (isRecord(value.data)) {
      const nestedCount = parseCount(value.data)
      if (nestedCount !== undefined) return nestedCount
    }
    if (Array.isArray(value.data) && value.data.length === 1 && isRecord(value.data[0])) {
      for (const key of ['count', 'bug_count', 'total']) {
        const nestedCount = parseCount(value.data[0][key])
        if (nestedCount !== undefined) return nestedCount
      }
    }
  }
  return undefined
}

/**
 * 把已脱敏的错误转成单行可读文本，并限制长度。
 * @param error 捕获到的错误
 * @returns 单行错误信息（最多 400 字符）
 */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 400)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeErrorCode(error: unknown): string | undefined {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]+$/.test(error.code)
  ) {
    return error.code
  }
  return undefined
}
