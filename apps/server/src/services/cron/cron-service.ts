import { isAbsolute, relative, resolve } from 'node:path'
import type {
  Cron,
  CronCreateRequest,
  CronExecutionPage,
  CronUpdateRequest,
  Snapshot,
} from '@devtask/shared'
import { mergeCronFacts } from '../../aggregator/cron-merge.js'
import type { CronMappingStore, CronTaskMapping } from '../../aggregator/cron-data.js'
import type { CronFacts } from '../../aggregator/snapshot.js'
import type { AcpConnectionOwner } from '../acp-connection-owner.js'
import type { CodeBuddyApi } from '../codebuddy-api.js'
import type { CronExecutionReader, ExecutionReadOptions } from '../cron-executions.js'
import type { RemoteScheduledTask, ScheduledTaskClient } from '../scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from '../story-service-supervisor.js'
import { randomUUID } from 'node:crypto'
import {
  CRON_OWNER_BUSY_CODE,
  CronError,
  cronOwnerSessionName,
  deleteCronOwnerSession,
  dispatchPromptViaAcp,
  ensureCronOwnerSession,
  isCronOwnerSessionBusy,
  ownerSessionIdOf,
  primeCronOwnerSession,
  renameCronOwnerSession,
  type CronAcpChannel,
} from './cron-owner.js'

export { CronError }

/** 任务定位结果 */
export interface LocatedCron {
  /** 快照中的任务事实 */
  cron: Cron
  /** 任务所在目录绝对路径；无法定位时缺省 */
  directory?: string
  /** 归属 Story */
  storyId?: string
}

/** 定时巡检列表结果 */
export interface CronListResult {
  source: 'api' | 'file'
  tasks: Cron[]
  warning?: string
}

/** 创建任务结果 */
export interface CronCreateResult {
  taskId: string | null
  ownerSessionId: string
  result: unknown
  warnings: string[]
}

/** 写操作结果：写路径发现专属会话缺失并重建时带 rebuilt 与新 ownerSessionId */
export interface CronWriteResult {
  taskId: string
  updated: boolean
  rebuilt?: true
  ownerSessionId?: string
}

/** 写路径 owner 解析结果：ownerSessionId 为最终用于绑定的归属会话，rebuilt 表示本次重建过 */
export interface ResolvedCronOwner {
  ownerSessionId: string
  rebuilt: boolean
}

/** 派发结果（202 已接受：后台 ACP 直发专属会话，不创建 Job、不落派发记录） */
export interface CronDispatchResult {
  /** 任务 ID */
  taskId: string
  /** 任务归属 Story */
  storyId: string
  /** 本次派发的唯一标识（仅用于即时回执/排障，不持久化） */
  dispatchId: string
  /** 专属归属会话 ID（ACP session/resume + session/prompt 的目标） */
  ownerSessionId: string
  /** 写路径发现专属会话缺失并重建时为 true */
  rebuilt?: true
}

/**
 * 执行记录查询条件（HTTP/MCP 传入，去掉 taskId 后的部分）。
 * 执行记录按任务 ID 查询；sessionId 仅为兼容旧调用方保留，服务层会忽略它，
 * 只使用映射里的 owner（只读、不兜底解析、不重建）。
 */
export interface CronExecutionsQuery {
  limit?: number
  status?: 'queued' | 'running' | 'succeeded' | 'failed'
  from?: number
  to?: number
  query?: string
  cursor?: string
  sessionId?: string
}

/** 定时巡检用例层依赖 */
export interface CronServiceDeps {
  /** 只读定时任务事实：不触发 TAPD/GitLab/DevOps 聚合 */
  cronFacts: () => Promise<CronFacts>
  /** 用户可见快照，仅供 locate 在事实层找不到任务时兜底 */
  snapshotProvider?: (force?: boolean) => Promise<Snapshot>
  /** 快照兜底读取失败时的日志回调 */
  logSnapshotError?: (message: string) => void
  /** 工作区根目录 */
  workspacesRoot: string
  /** Story 服务注册表 */
  supervisor: StoryServiceSupervisor
  /** CodeBuddy 定时任务客户端 */
  client: ScheduledTaskClient
  /** CodeBuddy 原始 API（用于 ACP 直发、专属会话重建与恢复等直连调用） */
  api: CodeBuddyApi
  /** 执行记录读取器 */
  executions: CronExecutionReader
  /** 本地 owner/模式映射 */
  mappings: CronMappingStore
  /** 可选：Story 级共享 ACP 连接所有者（注入后复用连接并避免超过单连接上限） */
  connectionOwner?: Pick<AcpConnectionOwner, 'withConnection' | 'runWithConnection'> &
    Partial<
      Pick<
        AcpConnectionOwner,
        'setActiveSession' | 'beginCronSession' | 'tryAcquireBusyOwner' | 'isInstanceBusy'
      >
    >
  /** 可选：判断某 Story 当前是否有交互式 ACP 在途轮次（true 时让路返回 409 CRON_OWNER_BUSY） */
  isStoryAcpBusy?: (storyId: string) => boolean
  /** 错误与补偿日志回调（缺省静默） */
  log?: (message: string) => void
  /**
   * 后台 ACP 交互（派发 / 专属会话重建与改名）结束或新增会话后的回调。
   * 用于失效该 Story 的会话缓存（这链路绕过 HTTP 路由，路由层无法感知）。
   * @param input storyId、涉及的会话 ID 与是否新建了会话
   * @returns 无返回值
   */
  onSessionMutated?: (input: { storyId: string; sessionId?: string; created?: boolean }) => void
}

/**
 * 定时巡检用例服务：承载创建、更新、启停、删除、续期、派发、列表、执行记录与归属映射保存。
 * HTTP 路由与 MCP 工具只做参数校验与错误映射，不再各自实现业务逻辑。
 */
export class CronService {
  /**
   * 派发回执 `dispatchId → 后台 resume 占用冲突` 的短暂标记（不持久化、不落派发记录）。
   * 仅在「同步探测时 writer 尚未置位、后台 resume 却返回 409」的并发窗口写回 409 给调用方。
   */
  private readonly pendingDispatchConflicts = new Map<string, { at: number; message: string }>()

  constructor(private readonly deps: CronServiceDeps) {}

  /**
   * 列出定时巡检任务；指定 storyId 且服务运行中时合并实时运行态。
   * @param storyId 可选 Story 过滤
   * @returns 来源、任务列表与可选告警
   */
  async listTasks(storyId?: string): Promise<CronListResult> {
    const facts = await this.deps.cronFacts()
    const localCrons = storyId
      ? facts.crons.filter((cron) => cron.storyId === storyId)
      : facts.crons
    if (!storyId) return { source: 'file', tasks: localCrons }
    const service = await this.deps.supervisor.inspect(storyId)
    if (!service || service.status !== 'running') {
      return {
        source: 'file',
        tasks: localCrons,
        warning: '该 Story 的 CodeBuddy 服务未运行，展示的是本地任务文件中的数据。',
      }
    }
    try {
      const mappings = await this.deps.mappings.list()
      const { tasks, missingTaskIds } = await this.queryTasksByOwner(service, localCrons, mappings)
      const workspacePath = facts.requirements.find(
        (item) => item.storyId === storyId,
      )?.workspacePath
      const merged = mergeCronFacts(
        localCrons,
        [{ storyId, ...(workspacePath ? { workspacePath } : {}), tasks }],
        mappings,
      ).map((cron) =>
        missingTaskIds.has(cron.id) ? { ...cron, ownerState: 'owner_missing' as const } : cron,
      )
      return { source: 'api', tasks: merged }
    } catch (error) {
      return {
        source: 'file',
        tasks: localCrons,
        warning: `任务列表接口不可用，已回退本地文件：${messageOf(error)}`,
      }
    }
  }

  /**
   * 只读查询：按每个任务映射的归属会话分别向上游取任务后合并，不调用兜底式 resolveSessionId。
   *
   * 规则：
   * - 没有映射的任务不带 session 过滤查询（只读、不兜底）；
   * - 映射的 owner 已不在该 Story 会话列表时，该任务标 missing 且不查、不重建；
   * - 多个任务共用同一 owner 时只查一次。
   * @param service 运行中的 Story 服务
   * @param localCrons 本地事实中的任务（提供缺失 owner 时的合并基线）
   * @param mappings 全部本地归属映射
   * @returns 合并后的实时任务与 owner 缺失的任务 ID 集合
   */
  private async queryTasksByOwner(
    service: StoryService,
    localCrons: Cron[],
    mappings: CronTaskMapping[],
  ): Promise<{ tasks: RemoteScheduledTask[]; missingTaskIds: Set<string> }> {
    const mappingByTask = new Map(mappings.map((mapping) => [mapping.taskId, mapping]))
    const localTaskIds = new Set(localCrons.map((cron) => cron.id))
    // 本地文件没有但已有映射的任务（例如非持久化临时任务）：仍需按映射 owner 查询，
    // 否则在本地已有其它定时任务时会漏掉新任务，列表与定位都看不到。
    const mappingOnlyTasks = mappings.filter(
      (mapping) => mapping.storyId === service.storyId && !localTaskIds.has(mapping.taskId),
    )
    const mappedTasks = localCrons.filter((cron) => mappingByTask.has(cron.id))
    const missingTaskIds = new Set<string>()
    // 只读路径仅在有映射归属时列会话做存在性判断；无映射任务不带会话过滤查询（不兜底主会话）
    let known = new Set<string>()
    if (mappedTasks.length > 0 || mappingOnlyTasks.length > 0) {
      const knownSessionIds = await this.deps.client.listSessionIds(service.port, service.cwd)
      known = new Set(knownSessionIds)
    }
    const requests = new Map<string, Promise<RemoteScheduledTask[]>>()
    /** 按 owner 去重发起一次列表查询；owner 为空时不做会话过滤 */
    const listByOwner = (sessionId?: string): Promise<RemoteScheduledTask[]> => {
      const key = sessionId ?? ''
      const existing = requests.get(key)
      if (existing) return existing
      const request = sessionId
        ? this.deps.client.list(service.port, { sessionId })
        : this.deps.client.list(service.port, {})
      requests.set(key, request)
      return request
    }
    const results = await Promise.all([
      ...localCrons.map(async (cron) => {
        const mapping = mappingByTask.get(cron.id)
        if (!mapping) return listByOwner()
        if (!known.has(mapping.ownerSessionId)) {
          missingTaskIds.add(cron.id)
          return []
        }
        return listByOwner(mapping.ownerSessionId)
      }),
      ...mappingOnlyTasks.map(async (mapping) => {
        if (!known.has(mapping.ownerSessionId)) {
          missingTaskIds.add(mapping.taskId)
          return []
        }
        const batch = await listByOwner(mapping.ownerSessionId)
        // 仅保留该映射对应的任务，避免把同一 owner 返回的其它任务误并入
        return batch.filter((task) => task.id === mapping.taskId)
      }),
    ])
    const seen = new Set<string>()
    const tasks: RemoteScheduledTask[] = []
    for (const batch of results) {
      for (const task of batch) {
        if (seen.has(task.id)) continue
        seen.add(task.id)
        tasks.push(task)
      }
    }
    return { tasks, missingTaskIds }
  }

  /**
   * 创建定时巡检任务并登记 owner 映射（未指定 mode 时按 query_only 落库并告警）。
   *
   * 控制台看门：owner 一律由 `ensureCronOwnerSession` 通过 ACP 新建专属会话产生，
   * 调用方传入的 `ownerSessionId` 被忽略并回告 warning，不再兜底当前活会话/最近会话。
   * 补偿规则：`client.create` 失败 → 删除刚建的专属会话；映射保存失败 → 删除刚建的任务与会话，
   * 若补偿本身也失败则抛出 `CRON_CREATE_ROLLBACK_FAILED` 并记录日志。
   * 任务与映射写入成功后把临时名 `_creating-{uuid}` 重命名为 `cron-{taskId}`，重命名失败不视为创建失败。
   * @param body 创建参数
   * @returns 任务 ID、owner、上游原始响应与告警
   */
  async createTask(body: CronCreateRequest): Promise<CronCreateResult> {
    const service = await this.requireService(body.storyId)
    const warnings: string[] = []
    if (body.ownerSessionId) {
      warnings.push(
        `调用方传入的 ownerSessionId（${body.ownerSessionId}）已忽略，专属会话由控制台自动创建。`,
      )
    }
    const busyLease = this.acquireCronBusy(service.storyId, {
      sessionId: '',
      operation: 'create',
    })
    const acpChannel = this.acpChannelFor(service.storyId, {
      ...(busyLease.leaseId ? { busyLeaseId: busyLease.leaseId } : {}),
    })
    let ownerSessionId: string
    try {
      ownerSessionId = (
        await ensureCronOwnerSession(this.deps.api, service, this.deps.client, acpChannel)
      ).ownerSessionId
      busyLease.setSessionId(ownerSessionId)
      // ACP session/new 建的是空白会话：CodeBuddy 会话列表会过滤掉没有用户消息的空会话，
      // 因此先发一条初始化 prompt 写入真实用户消息，专属会话才会出现在实例页会话列表中。
      // 初始化失败不阻断任务创建（会话仍可用，只是暂时不在列表），但记 warning 便于排查。
      try {
        await primeCronOwnerSession(this.deps.api, service, ownerSessionId, acpChannel)
      } catch (primeError) {
        warnings.push(
          `专属会话初始化失败，可能暂不显示在会话列表：${primeError instanceof Error ? primeError.message : String(primeError)}`,
        )
      }
    } finally {
      busyLease.release()
    }
    let result: unknown
    try {
      // 上游创建接口默认 durable=false（仅内存、随会话结束丢失）；控制台按规格
      // M4-9 默认持久化 30 天，若调用方（如 MCP/HTTP）未显式指定则在服务层补齐。
      const request: CronCreateRequest = {
        ...body,
        durable: body.durable ?? true,
        expiryDays: body.expiryDays === undefined ? 30 : body.expiryDays,
      }
      // 上游创建任务（owner 使用控制台新建的专属会话）
      const payload: CronCreateRequest = { ...request, ownerSessionId }
      result = await this.deps.client.create(service.port, payload)
    } catch (error) {
      // 任务创建失败：回滚删除刚建的专属会话，避免留下孤儿会话
      await deleteCronOwnerSession(this.deps.client, service, ownerSessionId, this.deps.log)
      throw error
    }
    const taskId = extractTaskId(result)
    if (!taskId) {
      // 无法确认任务归属：同样回滚删除专属会话
      await deleteCronOwnerSession(this.deps.client, service, ownerSessionId, this.deps.log)
      warnings.push('上游未返回任务 ID，无法登记 owner 映射。')
      return { taskId: null, ownerSessionId, result, warnings }
    }
    // 映射必须始终落库：否则任务没有本地 owner 映射，后续写路径无 candidate 可用，
    // 虽会自动补建专属会话，但仍缺少 mode 无法保存映射。缺省给保守模式 query_only。
    try {
      await this.deps.mappings.save({
        taskId,
        storyId: body.storyId,
        ownerSessionId,
        mode: body.mode ?? 'query_only',
        ownerOrigin: 'console',
      })
    } catch (saveError) {
      // 映射保存失败：补偿删除刚建的任务与专属会话；补偿失败给出明确错误码并记日志
      const rollbackErrors = await this.rollbackCreatedTask(
        service,
        taskId,
        ownerSessionId,
        body.ownerSessionId,
      )
      if (rollbackErrors.length > 0) {
        const message = `定时任务 ${taskId} 创建后映射保存失败，且补偿未完全成功：${rollbackErrors.join('；')}`
        this.deps.log?.(`CRON_CREATE_ROLLBACK_FAILED ${message}`)
        throw new CronError('CRON_CREATE_ROLLBACK_FAILED', message, 500)
      }
      throw saveError
    }
    if (!body.mode) {
      warnings.push('任务模式未指定，已按默认 query_only 保存，可在「归属设置」中修改。')
    }
    // 任务与映射写入成功：把临时名重命名为 cron-{taskId}（失败不视为创建失败）
    const renamed = await renameCronOwnerSession(this.deps.client, service, ownerSessionId, taskId)
    if (!renamed) {
      warnings.push(`专属会话重命名为 cron-${taskId} 失败，当前保留临时名，后续可重试。`)
    }
    // 专属会话是通过 ACP session/new 新建的：失效该 Story 的会话列表缓存，
    // 否则实例页会话列表在 TTL 内读旧缓存，看不到刚创建的定时会话。
    this.deps.onSessionMutated?.({
      storyId: service.storyId,
      sessionId: ownerSessionId,
      created: true,
    })
    return { taskId, ownerSessionId, result, warnings }
  }

  /**
   * 映射保存失败后的补偿：删除刚建的任务与专属会话。
   * 返回补偿过程中的失败原因列表；空数组表示补偿全部成功。
   * @param service 运行中的 Story 服务
   * @param taskId 刚创建的任务 ID
   * @param ownerSessionId 刚创建的专属会话 ID
   * @param ownerSessionIdHint 调用方可能传入的 owner（用于删除任务时的 session 限定）
   * @returns 失败原因列表
   */
  private async rollbackCreatedTask(
    service: StoryService,
    taskId: string,
    ownerSessionId: string,
    ownerSessionIdHint: string | undefined,
  ): Promise<string[]> {
    const errors: string[] = []
    try {
      await this.deps.client.remove(service.port, taskId, ownerSessionIdHint ?? ownerSessionId)
    } catch (error) {
      errors.push(`删除任务失败：${messageOf(error)}`)
    }
    const deletedSession = await deleteCronOwnerSession(
      this.deps.client,
      service,
      ownerSessionId,
      this.deps.log,
    )
    if (!deletedSession) errors.push(`删除专属会话 ${ownerSessionId} 失败`)
    return errors
  }

  /**
   * 更新定时巡检任务（含启停、调度、提示词、归属/模式变更）。
   * 写路径发现专属会话缺失时会先重建并改绑，返回 rebuilt: true 与新 ownerSessionId。
   * @param taskId 任务 ID
   * @param body 更新字段
   * @returns 更新结果（含是否重建）
   */
  async updateTask(taskId: string, body: CronUpdateRequest): Promise<CronWriteResult> {
    const located = await this.locate(taskId)
    const storyId = this.requireStory(located)
    const service = await this.requireService(storyId)
    const current = await this.deps.mappings.find(taskId)
    // 写路径严格解析 owner：只认映射/传入值，映射绑定的专属会话缺失时惰性重建全新专属会话，不兜底主会话。
    // 显式传入的 ownerSessionId 不触发重建（仍走既有校验/不完整提示语义）。
    const { ownerSessionId, rebuilt } = await this.resolveOwnerForWrite({
      service,
      taskId,
      cron: located.cron,
      mapping: current,
    })
    await this.deps.client.update(service.port, taskId, { ...body, ownerSessionId })
    if (body.ownerSessionId || body.mode || rebuilt) {
      // 映射不存在时必须新建：CronMappingStore.update 找不到记录会直接返回 undefined，
      // 只调 update 会造成「接口成功但归属没保存」的静默失败。
      // 重建/补建场景（尤其从未绑定过的任务可能没有映射，也没有 body.mode）落库时给默认模式 query_only，
      // 保证归属先落库生效，后续可在「归属设置」里改成期望模式。
      const nextOwnerSessionId =
        body.ownerSessionId ?? (rebuilt ? ownerSessionId : current?.ownerSessionId)
      const nextMode = body.mode ?? current?.mode ?? (rebuilt ? 'query_only' : undefined)
      if (!nextOwnerSessionId || !nextMode) {
        throw new CronError(
          'CRON_MAPPING_INCOMPLETE',
          '该任务还没有完整的 owner session 与任务模式，请在「归属设置」中一次性填写后保存。',
        )
      }
      await this.deps.mappings.save({
        taskId,
        storyId,
        // 重建已把映射改绑到新专属会话，这里保持同一新值（不能再用重建前的旧映射）
        ownerSessionId: rebuilt ? ownerSessionId : nextOwnerSessionId,
        mode: nextMode,
        // 非 nullable 列：缺省显式写 false，避免覆盖已有的停服暂停标记
        pausedByServiceStop: current?.pausedByServiceStop ?? false,
        // 重建后的专属会话来源为控制台；普通保存沿用已有来源
        ...(rebuilt
          ? { ownerOrigin: 'console' as const, ownerSessionName: cronOwnerSessionName(taskId) }
          : current?.ownerOrigin
            ? { ownerOrigin: current.ownerOrigin }
            : {}),
      })
    }
    return {
      taskId,
      updated: true,
      ...(rebuilt ? { rebuilt: true as const, ownerSessionId } : {}),
    }
  }

  /**
   * 删除定时巡检任务并移除本地归属映射。
   * @param taskId 任务 ID
   * @returns 无返回值
   */
  async deleteTask(taskId: string): Promise<void> {
    const located = await this.locate(taskId)
    const storyId = this.requireStory(located)
    const service = await this.requireService(storyId)
    // 同 Story 正有交互式 ACP 在途轮次或其他巡检占锁时，同步直接让路（409 CRON_OWNER_BUSY）
    if (
      this.deps.isStoryAcpBusy?.(storyId) ||
      this.deps.connectionOwner?.isInstanceBusy?.(storyId)
    ) {
      throw new CronError(
        CRON_OWNER_BUSY_CODE,
        '专属会话正忙（该 Story 当前有在途 ACP 操作），请稍后重试。',
        409,
      )
    }
    const mapping = await this.deps.mappings.find(taskId)
    const { ownerSessionId } = await this.resolveOwnerForWrite({
      service,
      taskId,
      cron: located.cron,
      mapping,
    })
    await this.deps.client.remove(service.port, taskId, ownerSessionId)
    await this.deps.mappings.remove(taskId)
  }

  /**
   * 为定时巡检任务续期。
   * @param taskId 任务 ID
   * @returns 上游返回的续期结果；缺省时为 renewed
   */
  async renewTask(taskId: string): Promise<unknown> {
    const located = await this.locate(taskId)
    const storyId = this.requireStory(located)
    const service = await this.requireService(storyId)
    // 同 Story 正有交互式 ACP 在途轮次或其他巡检占锁时，同步直接让路（409 CRON_OWNER_BUSY）
    if (
      this.deps.isStoryAcpBusy?.(storyId) ||
      this.deps.connectionOwner?.isInstanceBusy?.(storyId)
    ) {
      throw new CronError(
        CRON_OWNER_BUSY_CODE,
        '专属会话正忙（该 Story 当前有在途 ACP 操作），请稍后重试。',
        409,
      )
    }
    const mapping = await this.deps.mappings.find(taskId)
    const { ownerSessionId, rebuilt } = await this.resolveOwnerForWrite({
      service,
      taskId,
      cron: located.cron,
      mapping,
    })
    const result = await this.deps.client.renew(service.port, taskId, ownerSessionId)
    const base =
      typeof result === 'object' && result !== null && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : { renewed: true }
    return {
      ...base,
      ...(rebuilt ? { rebuilt: true, ownerSessionId } : {}),
    }
  }

  /**
   * 查询指定任务的执行记录（API 优先、本地文件兜底）。
   * @param taskId 任务 ID
   * @param query 过滤与分页条件
   * @returns 执行记录分页结果
   */
  async listExecutions(taskId: string, query: CronExecutionsQuery): Promise<CronExecutionPage> {
    const located = await this.locate(taskId)
    const service = located.storyId
      ? await this.deps.supervisor.inspect(located.storyId)
      : undefined
    const port = service?.status === 'running' ? service.port : undefined
    // 票 04：执行记录查询（含按任务查）属写路径——服务运行中发现归属会话缺失时先重建再查询，不兜底主会话；
    // 调用方传入的 sessionId 一律忽略（票 05），只使用映射解析出的 owner
    let sessionId: string | undefined
    if (service?.status === 'running' && located.storyId) {
      const mapping = await this.deps.mappings.find(taskId)
      sessionId = (
        await this.resolveOwnerForWrite({
          service,
          taskId,
          cron: located.cron,
          mapping,
        })
      ).ownerSessionId
    }
    const { sessionId: _ignoredCallerSessionId, ...restQuery } = query
    const options: ExecutionReadOptions = {
      taskId,
      ...(port !== undefined ? { port } : {}),
      ...(located.directory ? { taskDirectory: located.directory } : {}),
      query: { ...restQuery, ...(sessionId ? { sessionId } : {}) },
    }
    return this.deps.executions.read(options)
  }

  /**
   * 批量删除已完成执行记录。
   * @param taskId 任务 ID
   * @param executionIds 待删除的执行记录 ID 列表
   * @param sessionId 可选的 session 限定
   * @returns 上游返回的删除结果；缺省时回显 executionIds
   */
  async deleteExecutions(
    taskId: string,
    executionIds: string[],
    _sessionId?: string,
  ): Promise<unknown> {
    const located = await this.locate(taskId)
    const storyId = this.requireStory(located)
    const service = await this.requireService(storyId)
    // 票 04：服务运行中发现归属会话缺失时先重建再删除（不兜底主会话）；
    // 调用方传入的 sessionId 一律忽略（票 05），只使用映射里的 owner
    const mapping = await this.deps.mappings.find(taskId)
    const { ownerSessionId, rebuilt } = await this.resolveOwnerForWrite({
      service,
      taskId,
      cron: located.cron,
      mapping,
      preferredOwnerSessionId: mapping?.ownerSessionId,
    })
    const result = await this.deps.client.deleteExecutions(
      service.port,
      taskId,
      executionIds,
      ownerSessionId,
    )
    const base =
      typeof result === 'object' && result !== null && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : { deleted: executionIds }
    return {
      ...base,
      ...(rebuilt ? { rebuilt: true, ownerSessionId } : {}),
    }
  }

  /**
   * 手动单次派发定时巡检任务：对专属归属会话做 ACP 直发（session/resume + session/prompt）。
   *
   * 规则（Q3/Q15/Q10）：
   * - 不再创建 Job、不调用 `POST /api/v1/jobs`，不落派发记录；
   * - 派发属写路径：映射绑定的专属会话缺失时先经 ACP 重建并改绑任务与映射（不兜底主会话）；
   * - 专属会话正被占用（writerOccupied 或 resume 返回 409）时抛 `CRON_OWNER_BUSY`（409），
   *   不取消其它会话的生成、不建 Job、不兜底主会话；
   * - 后台异步执行 resume + prompt（不阻塞调用方），立即返回 202 + dispatchId；
   *   异步直发失败只记日志，进展可通过会话回看接口查看。
   * @param taskId 任务 ID
   * @param prompt 可选派发提示词；缺省为 `/start fixbugs <storyId>`
   * @returns 派发已受理回执（taskId/storyId/dispatchId/ownerSessionId 与可选 rebuilt）
   */
  async dispatchTask(taskId: string, prompt?: string): Promise<CronDispatchResult> {
    const located = await this.locate(taskId)
    const storyId = this.requireStory(located)
    const service = await this.requireService(storyId)
    // 同 Story 正有交互式 ACP 在途轮次或其他巡检占锁时，同步直接让路（409 CRON_OWNER_BUSY）
    const busyLease = this.acquireCronBusy(storyId, {
      sessionId: '',
      taskId,
      operation: 'dispatch',
    })
    let ownerSessionId: string
    let rebuilt: boolean
    const dispatchId = randomUUID()
    const promptText = prompt ?? `/start fixbugs ${storyId}`
    try {
      const mapping = await this.deps.mappings.find(taskId)
      // 派发属写路径：映射绑定的专属会话缺失时先重建并改绑（不兜底主会话）
      const resolved = await this.resolveOwnerForWrite({
        service,
        taskId,
        cron: located.cron,
        mapping,
        ...(busyLease.leaseId ? { busyLeaseId: busyLease.leaseId } : {}),
      })
      ownerSessionId = resolved.ownerSessionId
      rebuilt = resolved.rebuilt
      busyLease.setSessionId(ownerSessionId)
      // 派发前同步探测：专属会话正被占用（writerOccupied）直接 409，不发起任何 ACP 调用、不取消别人
      // 该探测只读 sessions/live；接口不可用或其它会话被占用时不阻断
      if (await isCronOwnerSessionBusy(this.deps.api, service, ownerSessionId)) {
        throw new CronError(
          CRON_OWNER_BUSY_CODE,
          '专属会话正忙（writer 被占用），请稍后重试。',
          409,
        )
      }
    } catch (error) {
      busyLease.release()
      throw error
    }
    // 后台异步直发：不阻塞 HTTP；resume 返回占用冲突时写回 dispatchConflict 供重试者读取
    this.pendingDispatchConflicts.delete(dispatchId)
    void this.runDispatch(service, taskId, ownerSessionId, promptText, dispatchId, busyLease)
    return {
      taskId,
      storyId,
      dispatchId,
      ownerSessionId,
      ...(rebuilt ? { rebuilt: true } : {}),
    }
  }

  /**
   * 读取并清理某次派发在后台被判定为占用冲突（`CRON_OWNER_BUSY`）的临时标记。
   * 仅用于并发占用的短暂窗口（连接建立前 writerOccupied 尚未置位、resume 返回 409）回写 409；
   * 标记不持久化，读取即删除，最多保留 `DISPATCH_CONFLICT_TTL_MS`。
   * @param dispatchId 派发回执中的 dispatchId
   * @returns 命中占用冲突返回 CRON_OWNER_BUSY 的 CronError；否则 undefined
   */
  consumeDispatchConflict(dispatchId: string): CronError | undefined {
    const conflict = this.pendingDispatchConflicts.get(dispatchId)
    if (!conflict) return undefined
    this.pendingDispatchConflicts.delete(dispatchId)
    if (Date.now() - conflict.at > DISPATCH_CONFLICT_TTL_MS) return undefined
    return new CronError(CRON_OWNER_BUSY_CODE, conflict.message, 409)
  }

  /**
   * 后台执行一次 ACP 直发：connect → initialize → session/resume → session/prompt → 断开。
   * 捕获全部异常仅记日志，不向调用方抛出；resume 报占用冲突时写回临时 409 标记供路由层覆盖回执。
   * @param service 运行中的 Story 服务（端口与 cwd 快照）
   * @param taskId 任务 ID
   * @param ownerSessionId 专属归属会话 ID
   * @param prompt 提示词文本
   * @param dispatchId 本次派发标识（仅日志与回执用）
   * @returns 无返回值（完成后 resolve）
   */
  private async runDispatch(
    service: StoryService,
    taskId: string,
    ownerSessionId: string,
    prompt: string,
    dispatchId: string,
    busyLease?: { leaseId?: string; release: () => void },
  ): Promise<void> {
    try {
      await dispatchPromptViaAcp(
        this.deps.api,
        service,
        ownerSessionId,
        prompt,
        this.acpChannelFor(service.storyId, {
          taskId,
          ...(busyLease?.leaseId ? { busyLeaseId: busyLease.leaseId } : {}),
        }),
      )
    } catch (error) {
      if (isAcpBusyConflict(error)) {
        this.pendingDispatchConflicts.set(dispatchId, {
          at: Date.now(),
          message: '专属会话正忙（writer 被占用），请稍后重试。',
        })
      }
      this.deps.log?.(
        isAcpBusyConflict(error)
          ? `CRON_OWNER_BUSY 派发 ${dispatchId} 目标专属会话 ${ownerSessionId} 正忙：${messageOf(error)}`
          : `CRON_DISPATCH_FAILED 派发 ${dispatchId}（任务 ${taskId}，会话 ${ownerSessionId}）失败：${messageOf(error)}`,
      )
    } finally {
      busyLease?.release()
      // 无论成功/失败/冲突，后台 ACP 直发已可能改变该会话回放与用量：通知失效会话缓存
      this.deps.onSessionMutated?.({ storyId: service.storyId, sessionId: ownerSessionId })
    }
  }

  /**
   * 写路径严格解析任务的专属归属会话：无绑定时补建专属会话，已绑定但会话丢失时惰性重建。
   *
   * 解析优先级只认真实映射：已保存映射的 ownerSessionId → 调用方传入的 ownerSessionId（仅用于尚无映射的旧调用）→
   * 现有绑定值（存量映射/上游任务回显）。绝不读取当前活会话或最近会话，不兜底主会话。
   *
   * - 完全没有候选 owner（从未绑定、也没有存量回显）时：直接经 ACP 新建专属会话并改绑任务，
   *   而不是报错拒绝写操作。这样上游导入/历史遗留的无 owner 任务在首次写操作时即可自动补齐归属。
   * - 候选 owner 存在但已不在该工作区会话列表时：同样新建专属会话 → 改绑上游任务
   *   （client.update 的 ownerSessionId=新会话）→ 更新映射（owner_origin=console）。
   * 重建失败时保持上游任务与映射原样，抛出 CRON_OWNER_SESSION_MISSING。
   *
   * @param input 解析上下文
   * @param input.service 运行中的 Story 服务
   * @param input.taskId 定时任务 ID
   * @param input.cron 定位到的任务事实（提供存量绑定与 cron 表达式）
   * @param input.mapping 当前映射（若有）
   * @param input.preferredOwnerSessionId 调用方显式传入的 owner（仅无映射时参与）
   * @returns 最终归属会话与是否重建
   */
  private async resolveOwnerForWrite(input: {
    service: StoryService
    taskId: string
    cron: LocatedCron['cron']
    mapping?: CronTaskMapping
    preferredOwnerSessionId?: string
    busyLeaseId?: string
  }): Promise<ResolvedCronOwner> {
    const { service, taskId, cron, mapping, preferredOwnerSessionId, busyLeaseId } = input
    const savedOwner = ownerSessionIdOf(cron, mapping)
    const candidate = mapping?.ownerSessionId ?? preferredOwnerSessionId ?? savedOwner
    if (!candidate) {
      // 从未绑定过 owner：补建全新专属会话并改绑，不再因缺少 owner 拒绝写操作
      return this.rebuildOwnerSession({
        service,
        taskId,
        cron: cron.cron,
        mapping,
        previousOwner: '(未绑定)',
        ...(busyLeaseId ? { busyLeaseId } : {}),
      })
    }
    const sessionIds = await this.deps.client.listSessionIds(service.port, service.cwd)
    if (sessionIds.includes(candidate)) {
      return { ownerSessionId: candidate, rebuilt: false }
    }
    // 只有「已保存的归属会话」缺失才自动重建；尚未落映射的偶发候选值仍按原语义拒绝
    if (!mapping && savedOwner !== candidate) {
      throw new CronError(
        'CRON_OWNER_INVALID',
        `会话 ${candidate} 不属于该 Story 工作区（共检测到 ${sessionIds.length} 个会话）。`,
      )
    }
    return this.rebuildOwnerSession({
      service,
      taskId,
      cron: cron.cron,
      mapping,
      previousOwner: candidate,
      ...(busyLeaseId ? { busyLeaseId } : {}),
    })
  }

  /**
   * 写路径专属会话缺失时重建全新专属会话并改绑任务与映射（不兜底主会话）。
   *
   * 新会话先以临时名创建，改绑上游任务与保存映射后重命名为 cron-{taskId}；
   * 重命名失败不视为重建失败。任一步失败时清理已建会话并抛出 CRON_OWNER_SESSION_MISSING。
   * @param input 重建上下文
   * @param input.service 运行中的 Story 服务
   * @param input.taskId 定时任务 ID
   * @param input.storyId 任务归属 Story
   * @param input.mapping 当前映射（若有，重建后 owner_origin 写 console）
   * @param input.previousOwner 已缺失的旧归属会话 ID
   * @returns 新专属会话 ID
   */
  private async rebuildOwnerSession(input: {
    service: StoryService
    taskId: string
    /** 任务当前 cron 表达式（上游 PATCH 要求至少携带一个 task field，单传 sessionId 会 400） */
    cron?: string
    mapping?: CronTaskMapping
    previousOwner: string
    busyLeaseId?: string
  }): Promise<ResolvedCronOwner> {
    const { service, taskId, cron, mapping, previousOwner, busyLeaseId } = input
    let newOwner: string
    try {
      newOwner = (
        await ensureCronOwnerSession(
          this.deps.api,
          service,
          this.deps.client,
          this.acpChannelFor(service.storyId, {
            taskId,
            ...(busyLeaseId ? { busyLeaseId } : {}),
          }),
        )
      ).ownerSessionId
    } catch (error) {
      this.deps.log?.(`CRON_OWNER_SESSION_MISSING 重建专属会话 ${taskId} 失败：${messageOf(error)}`)
      throw new CronError(
        'CRON_OWNER_SESSION_MISSING',
        `定时任务 ${taskId} 的专属会话已丢失，自动重建失败：${messageOf(error)}。请稍后重试。`,
      )
    }
    try {
      // 改绑上游任务到新专属会话（下一次调度即落在新会话，不落到主会话）；
      // 上游 PATCH 自身会校验 sessionId 归属工作区，不在此重复列会话（会与新会话可见性时序冲突）
      await this.deps.client.update(service.port, taskId, {
        ownerSessionId: newOwner,
        // 上游 PATCH 要求至少一个 task field：单传 sessionId 会返回 400 At least one task field is required
        ...(cron ? { cron } : {}),
      })
      if (mapping) {
        await this.deps.mappings.save({
          ...mapping,
          ownerSessionId: newOwner,
          ownerOrigin: 'console',
          ownerSessionName: cronOwnerSessionName(taskId),
        })
      }
    } catch (error) {
      await deleteCronOwnerSession(this.deps.client, service, newOwner, this.deps.log)
      this.deps.log?.(
        `CRON_OWNER_SESSION_MISSING 改绑专属会话 ${taskId} 失败（${previousOwner} → ${newOwner}）：${messageOf(error)}`,
      )
      throw new CronError(
        'CRON_OWNER_SESSION_MISSING',
        `定时任务 ${taskId} 的专属会话已丢失，自动重建失败：${messageOf(error)}。请稍后重试。`,
      )
    }
    // 任务与映射写入成功后重命名为 cron-{taskId}；失败不视为重建失败
    await renameCronOwnerSession(this.deps.client, service, newOwner, taskId)
    // 新建并改名了专属会话：列表里会多出一条且名字变化，通知失效该 Story 的会话缓存
    this.deps.onSessionMutated?.({ storyId: service.storyId, sessionId: newOwner, created: true })
    return { ownerSessionId: newOwner, rebuilt: true }
  }

  /**
   * 保存任务归属映射（可先校验 owner 属于工作区并同步上游绑定）。
   * @param taskId 任务 ID
   * @param input 保存参数：Story、owner、模式与是否校验
   * @returns 保存后的映射
   */
  async saveMapping(
    taskId: string,
    input: {
      storyId: string
      ownerSessionId: string
      mode: CronTaskMapping['mode']
      verify?: boolean
    },
  ): Promise<CronTaskMapping> {
    const located = await this.locate(taskId)
    if (located.cron.storyId && located.cron.storyId !== input.storyId) {
      throw new CronError('CRON_TASK_NOT_FOUND', '该任务不属于所选的 Story。', 404)
    }
    const shouldVerify = input.verify !== false
    if (shouldVerify) {
      const service = await this.requireService(input.storyId)
      await this.verifyOwner(service, input.ownerSessionId)
      await this.deps.client.update(service.port, taskId, { ownerSessionId: input.ownerSessionId })
    }
    const previous = await this.deps.mappings.find(taskId)
    const mapping: CronTaskMapping = {
      taskId,
      storyId: input.storyId,
      ownerSessionId: input.ownerSessionId,
      mode: input.mode,
      pausedByServiceStop: previous?.pausedByServiceStop ?? false,
    }
    await this.deps.mappings.save(mapping)
    return mapping
  }

  /**
   * 解析 Story 的运行中服务；未登记或不可用时抛出领域错误。
   * @param storyId Story 标识
   * @returns 运行中的服务登记
   */
  private async requireService(storyId: string): Promise<StoryService> {
    const service = await this.deps.supervisor.inspect(storyId)
    if (!service) {
      throw new CronError(
        'STORY_SERVICE_NOT_STARTED',
        `Story ${storyId} 尚未登记 CodeBuddy 服务，请先在实例页启动服务再操作定时任务。`,
      )
    }
    if (service.status !== 'running') {
      throw new CronError(
        'STORY_SERVICE_UNAVAILABLE',
        service.error ?? `Story ${storyId} 的 CodeBuddy 服务当前不可用（状态 ${service.status}）。`,
      )
    }
    return service
  }

  private acquireCronBusy(
    storyId: string,
    input: {
      sessionId: string
      taskId?: string
      operation: 'create' | 'prime' | 'dispatch' | 'rebuild'
    },
  ): { leaseId?: string; release: () => void; setSessionId: (sessionId: string) => void } {
    if (this.deps.isStoryAcpBusy?.(storyId)) {
      throw new CronError(
        CRON_OWNER_BUSY_CODE,
        '专属会话正忙（该 Story 当前有交互式 ACP 对话在途），请稍后重试。',
        409,
      )
    }
    if (!this.deps.connectionOwner?.tryAcquireBusyOwner) {
      return { release: () => undefined, setSessionId: () => undefined }
    }
    const result = this.deps.connectionOwner.tryAcquireBusyOwner({
      kind: 'cron',
      storyId,
      ...input,
    })
    if (!result.acquired) {
      throw new CronError(
        CRON_OWNER_BUSY_CODE,
        '专属会话正忙（该 Story 当前有在途 ACP 操作），请稍后重试。',
        409,
      )
    }
    return {
      leaseId: result.leaseId,
      release: result.release,
      setSessionId: result.setSessionId,
    }
  }

  /**
   * 构造绑定到指定 Story 的共享 ACP 通道配置；未注入共享通道或忙守卫时返回 undefined（保留兼容旧链路）。
   */
  private acpChannelFor(
    storyId: string,
    extra: { busyLeaseId?: string; taskId?: string } = {},
  ): CronAcpChannel | undefined {
    if (!this.deps.connectionOwner && !this.deps.isStoryAcpBusy) return undefined
    return {
      storyId,
      ...(this.deps.connectionOwner ? { connectionOwner: this.deps.connectionOwner } : {}),
      ...(this.deps.isStoryAcpBusy ? { isStoryBusy: this.deps.isStoryAcpBusy } : {}),
      ...(extra.busyLeaseId ? { busyLeaseId: extra.busyLeaseId } : {}),
      ...(extra.taskId ? { taskId: extra.taskId } : {}),
    }
  }

  /**
   * 校验 owner session 确实属于该 Story 工作区的会话列表。
   * @param service 运行中的服务
   * @param ownerSessionId 待校验的 session ID
   */
  private async verifyOwner(service: StoryService, ownerSessionId: string): Promise<void> {
    const sessionIds = await this.deps.client.listSessionIds(service.port, service.cwd)
    if (!sessionIds.includes(ownerSessionId)) {
      throw new CronError(
        'CRON_OWNER_INVALID',
        `会话 ${ownerSessionId} 不属于该 Story 工作区（共检测到 ${sessionIds.length} 个会话）。`,
      )
    }
  }

  /**
   * 在事实层与用户可见快照中定位任务并解析工作区目录。
   * @param taskId 任务 ID
   * @returns 定位结果
   */
  private async locate(taskId: string): Promise<LocatedCron> {
    const facts = await this.deps.cronFacts()
    let cron = facts.crons.find((item) => item.id === taskId)
    let fromSnapshot = false
    if (!cron && this.deps.snapshotProvider) {
      try {
        // 显式传 false：与快照接口共用缓存，不 force 重扫、不触 TAPD
        const snapshot = await this.deps.snapshotProvider(false)
        cron = snapshot.crons.find((item) => item.id === taskId)
        fromSnapshot = Boolean(cron)
      } catch (cause) {
        // 快照读取失败不应静默：记录结构化原因，但保持原有 404 语义避免暴露上游故障细节
        this.deps.logSnapshotError?.(
          `读取快照定位任务 ${taskId} 失败：${cause instanceof Error ? cause.message : String(cause)}`,
        )
      }
    }
    if (!cron) {
      // 兜底：本地任务文件不含仅存在于实例内存的临时任务，且实时聚合可能因超时缺失；
      // 若有本地映射，则按映射 owner 直查一次实例任务（只认映射 owner，不兜底主会话）。
      const mapping = await this.deps.mappings.find(taskId)
      if (mapping) {
        const service = await this.deps.supervisor.inspect(mapping.storyId)
        if (service?.status === 'running') {
          try {
            const sessionIds = await this.deps.client.listSessionIds(service.port, service.cwd)
            if (sessionIds.includes(mapping.ownerSessionId)) {
              const tasks = await this.deps.client.list(service.port, {
                sessionId: mapping.ownerSessionId,
              })
              const remote = tasks.find((item) => item.id === taskId)
              if (remote) {
                const workspacePath = facts.requirements.find(
                  (item) => item.storyId === mapping.storyId,
                )?.workspacePath
                cron = mergeCronFacts(
                  [],
                  [
                    {
                      storyId: mapping.storyId,
                      ...(workspacePath ? { workspacePath } : {}),
                      tasks: [remote],
                    },
                  ],
                  [mapping],
                )[0]
              }
            }
          } catch (cause) {
            this.deps.logSnapshotError?.(
              `按映射实时定位任务 ${taskId} 失败：${cause instanceof Error ? cause.message : String(cause)}`,
            )
          }
        }
      }
    }
    if (!cron) {
      throw new CronError(
        'CRON_TASK_NOT_FOUND',
        `定时任务 ${taskId} 不存在或不在任何已登记工作区中。`,
        404,
      )
    }
    const directory = cron.workspacePath
      ? safeJoin(this.deps.workspacesRoot, cron.workspacePath)
      : undefined
    // 快照里的纯实时任务可能缺少本地归属，用已保存的映射补齐；无归属仍交给 requireStory 抛错
    const storyId =
      cron.storyId ?? (fromSnapshot ? (await this.deps.mappings.find(taskId))?.storyId : undefined)
    return {
      cron,
      ...(directory ? { directory } : {}),
      ...(storyId ? { storyId } : {}),
    }
  }

  /**
   * 要求任务已显式归属 Story。
   * @param located 定位结果
   * @returns 归属的 Story ID
   */
  private requireStory(located: LocatedCron): string {
    if (!located.storyId) {
      throw new CronError('CRON_STORY_UNMAPPED', '该任务尚未显式归属 Story，请先保存 owner 映射。')
    }
    return located.storyId
  }
}

/**
 * 把相对工作区路径解析为绝对路径，越界时返回 undefined。
 * @param root 工作区根目录
 * @param relativePath 相对路径
 * @returns 绝对路径；越界或非法时返回 undefined
 */
function safeJoin(root: string, relativePath: string): string | undefined {
  const absolute = resolve(root, relativePath)
  if (!isAbsolute(absolute)) return undefined
  const fromRoot = relative(resolve(root), absolute)
  if (
    fromRoot === '..' ||
    fromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(fromRoot)
  ) {
    return undefined
  }
  return absolute
}

/**
 * 从创建任务的响应中提取任务 ID。
 * @param payload 上游响应
 * @returns 任务 ID；无法识别时返回 undefined
 */
function extractTaskId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  if (typeof record.id === 'string') return record.id
  if (typeof record.taskId === 'string') return record.taskId
  const task = record.task
  if (
    typeof task === 'object' &&
    task !== null &&
    typeof (task as Record<string, unknown>).id === 'string'
  ) {
    return (task as Record<string, unknown>).id as string
  }
  const data = record.data
  if (typeof data === 'object' && data !== null) return extractTaskId(data)
  return undefined
}

/** 派发占用冲突临时标记的有效期（毫秒）：只覆盖后台 resume 返回 409 的短暂窗口 */
const DISPATCH_CONFLICT_TTL_MS = 10_000

/**
 * 判断一次 ACP 直发错误是否属于专属会话 writer 被占用（resume/prompt 报 409 或 busy/occupied）。
 * @param error 原始异常（可能是 Error、CodeBuddyApiError 或 JSON-RPC 错误文本）
 * @returns 命中占用冲突返回 true
 */
function isAcpBusyConflict(error: unknown): boolean {
  if (error instanceof CronError && error.code === CRON_OWNER_BUSY_CODE) return true
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined
  const text = error instanceof Error ? error.message : String(error ?? '')
  if (status === 409) return true
  return /409|busy|writer|occupied|in use/i.test(text)
}

/**
 * 提取错误消息文本。
 * @param error 原始异常
 * @returns 错误消息
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}
