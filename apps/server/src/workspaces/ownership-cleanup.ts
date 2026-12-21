import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { WorkspaceSummary } from '@devtask/shared'
import { readLocalHarness } from '../aggregator/local-harness.js'
import { messageOf } from '../utils/error-message.js'
import { normalizePathKey } from '../utils/path-key.js'
import type { StoryService, StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import type { WorkspaceBindingStore } from './bindings.js'
import { listWorkspaces } from './registry.js'

/** 工作区实例清理依赖（HTTP 与 MCP 共用） */
export interface WorkspaceCleanupDeps {
  /** 工作区根目录 */
  workspacesRoot: string
  /** 绑定与工作区派生数据存储 */
  bindings: Pick<
    WorkspaceBindingStore,
    'list' | 'findByTapdStory' | 'findByWorkspace' | 'listWorkspaceSummaries'
  >
  /** 实例监督器：按本地需求 ID 查询/停止/注销实例 */
  supervisor: Pick<StoryServiceSupervisor, 'get' | 'stop' | 'remove'>
  /** 可选的本地需求读取器（测试注入用，缺省扫描工作区根目录） */
  readLocal?: typeof readLocalHarness
  /** 可选的路径规范化器（测试注入用，缺省 realpath 回退 resolve） */
  canonicalizePath?: (path: string) => Promise<string>
}

/** 清理目标查询条件：按 TAPD 需求 ID（解绑）或工作区名（删除）定位原绑定 */
export interface WorkspaceCleanupQuery {
  tapdStoryId?: string
  workspaceName?: string
}

/** 清理过程收集的告警与操作日志（不阻断主操作） */
export interface WorkspaceCleanupOutcome {
  /** 告警信息 */
  warnings: string[]
  /** 操作日志 */
  logs: string[]
  /** 是否查询到目标原绑定；读取失败或尚未查询时保持 undefined */
  targetBindingFound?: boolean
}

/** 主操作前捕获的实例清理目标快照（不可变） */
export interface CapturedWorkspaceCleanup {
  /** 原绑定的 TAPD 需求 ID */
  tapdStoryId: string
  /** 原绑定的工作区名 */
  workspaceName: string
  /** 归属核验后唯一确定的本地需求 ID */
  localStoryId: string
  /** 主操作前捕获的实例登记快照 */
  registration: StoryService
}

/**
 * 判断候选路径是否位于目标目录内（按路径段比较，允许相等）。
 * @param candidate 候选路径
 * @param target 目标目录
 * @returns 是否位于目标目录内
 */
export function isPathWithin(candidate: string, target: string): boolean {
  const normalizedCandidate = normalizePathKey(candidate)
  const normalizedTarget = normalizePathKey(target)
  const relativePath = relative(normalizedTarget, normalizedCandidate)
  if (!relativePath) return true
  if (isAbsolute(relativePath)) return false
  return (
    relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !relativePath.startsWith('../')
  )
}

/**
 * 尝试把路径解析为真实路径，失败时回退为绝对路径。
 * @param path 原始路径
 * @returns 规范化后的绝对路径
 */
async function defaultCanonicalizePath(path: string): Promise<string> {
  try {
    return await realpath(resolve(path))
  } catch {
    return resolve(path)
  }
}

/**
 * 把任意路径转成相对工作区根目录的正斜杠路径（用于告警定位）。
 * @param root 工作区根目录
 * @param target 路径
 * @returns 相对路径或原路径
 */
function relativeDisplayPath(root: string, target: string): string {
  return relative(root, target).replaceAll('\\', '/') || '.'
}

/**
 * 读取目标工作区摘要：优先使用数据库派生数据，缺失时再实时扫描一次。
 * @param deps 清理依赖
 * @param workspaceName 目标工作区名
 * @param outcome 告警与日志收集结果
 * @returns 工作区摘要；无法确认时返回 undefined 并写入告警
 */
async function captureWorkspaceSummary(
  deps: WorkspaceCleanupDeps,
  workspaceName: string,
  outcome: WorkspaceCleanupOutcome,
): Promise<WorkspaceSummary | undefined> {
  try {
    const summaries = await deps.bindings.listWorkspaceSummaries()
    const stored = summaries.find((item) => item.name === workspaceName)
    if (stored?.path) return stored
  } catch (error) {
    outcome.warnings.push(
      `读取工作区 ${workspaceName} 派生数据失败，尝试扫描确认路径：${messageOf(error)}`,
    )
  }
  try {
    const scanned = await listWorkspaces(deps.workspacesRoot)
    return scanned.find((item) => item.name === workspaceName)
  } catch (error) {
    outcome.warnings.push(
      `无法确认工作区 ${workspaceName} 的路径与项目（${messageOf(error)}），已保留关联实例注册，请人工核对。`,
    )
    return undefined
  }
}

/**
 * 安全地规范化单个路径：规范化失败时记录告警并返回 undefined，绝不向上抛错。
 *
 * `canonicalizePath` 是外部可注入依赖，抛错只代表「该路径无法确认归属」，
 * 不能因此阻断解绑/删除主操作；调用方拿到 undefined 后应保留实例注册并退出捕获。
 *
 * @param canonicalize 路径规范化实现
 * @param path 待规范化的原始路径
 * @param targetLabel 告警中的目标定位描述（含 TAPD 需求 ID、工作区名与本地需求 ID）
 * @param outcome 告警与日志收集结果
 * @returns 规范化后的绝对路径；失败时返回 undefined 且已写入告警
 */
async function canonicalizeOrWarn(
  canonicalize: (path: string) => Promise<string>,
  path: string,
  targetLabel: string,
  outcome: WorkspaceCleanupOutcome,
): Promise<string | undefined> {
  try {
    return await canonicalize(path)
  } catch (error) {
    outcome.warnings.push(
      `路径规范化失败（${targetLabel} / 路径：${path}）：${messageOf(error)}，已保留实例注册，请人工核对。`,
    )
    return undefined
  }
}

/**
 * 在主操作（解绑绑定或物理删除工作区）之前捕获实例清理目标。
 *
 * 依据原绑定、工作区路径与项目、本地需求身份和实例登记快照做归属核验：
 * 本地需求按声明来源优先、仅 run 模式允许绑定兜底；实例 cwd 必须位于目标
 * 工作区或其声明项目目录内。归属不明、读取失败（含路径规范化失败）或登记
 * 冲突时只记告警并返回 undefined，不阻断主操作。
 *
 * @param deps 清理依赖
 * @param query 目标定位条件
 * @param outcome 告警与日志收集结果
 * @returns 可执行的清理目标快照；无需清理或无法确认时返回 undefined
 */
export async function captureWorkspaceCleanup(
  deps: WorkspaceCleanupDeps,
  query: WorkspaceCleanupQuery,
  outcome: WorkspaceCleanupOutcome,
): Promise<CapturedWorkspaceCleanup | undefined> {
  const canonicalize = deps.canonicalizePath ?? defaultCanonicalizePath
  let binding
  try {
    binding = query.tapdStoryId
      ? await deps.bindings.findByTapdStory(query.tapdStoryId)
      : await deps.bindings.findByWorkspace(query.workspaceName ?? '')
  } catch (error) {
    outcome.warnings.push(`查询工作区绑定失败，关联实例注册可能残留：${messageOf(error)}`)
    return undefined
  }
  outcome.targetBindingFound = Boolean(binding)
  if (!binding) return undefined

  const { tapdStoryId, workspaceName } = binding
  const summary = await captureWorkspaceSummary(deps, workspaceName, outcome)
  if (!summary?.path) return undefined

  let workspaceTapdIds: Map<string, string>
  try {
    const allBindings = await deps.bindings.list()
    workspaceTapdIds = new Map(allBindings.map((item) => [item.workspaceName, item.tapdStoryId]))
  } catch (error) {
    outcome.warnings.push(
      `读取绑定表失败（${messageOf(error)}），无法确认目标需求 ${tapdStoryId} / 工作区 ${workspaceName} 的本地需求归属，已保留实例注册，请人工核对。`,
    )
    return undefined
  }

  let local
  try {
    local = await (deps.readLocal ?? readLocalHarness)(deps.workspacesRoot, workspaceTapdIds)
  } catch (error) {
    outcome.warnings.push(
      `扫描本地需求失败（${messageOf(error)}），无法确认目标需求 ${tapdStoryId} / 工作区 ${workspaceName} 的实例归属，已保留实例注册，请人工核对。`,
    )
    return undefined
  }
  if (local.errors.length > 0) {
    outcome.warnings.push(
      `本地需求读取不完整（${local.errors[0]}），无法确认目标需求 ${tapdStoryId} / 工作区 ${workspaceName} 的实例归属，已保留实例注册，请人工核对。`,
    )
    return undefined
  }

  // 路径规范化失败只记告警并放弃本次捕获：保留实例注册、不阻断主操作
  const targetLabel = `目标需求 ${tapdStoryId} / 工作区 ${workspaceName}`
  const workspacePath = await canonicalizeOrWarn(canonicalize, summary.path, targetLabel, outcome)
  if (!workspacePath) return undefined
  const targetPaths = [workspacePath]
  for (const project of summary.projects) {
    if (!project.path) continue
    const projectPath = await canonicalizeOrWarn(canonicalize, project.path, targetLabel, outcome)
    if (!projectPath) return undefined
    targetPaths.push(projectPath)
  }

  const candidates: string[] = []
  for (const requirement of local.requirements) {
    if (requirement.tapdStoryId !== tapdStoryId) continue
    if (!requirement.workspacePath) continue
    const requirementPath = await canonicalizeOrWarn(
      canonicalize,
      resolve(deps.workspacesRoot, requirement.workspacePath),
      `${targetLabel} / 本地需求 ${requirement.storyId}`,
      outcome,
    )
    if (!requirementPath) return undefined
    if (targetPaths.some((targetPath) => isPathWithin(requirementPath, targetPath))) {
      candidates.push(requirement.storyId)
    }
  }
  if (candidates.length === 0) {
    outcome.logs.push(
      `未找到与需求 ${tapdStoryId} 及工作区 ${workspaceName} 关联的本地需求，跳过实例清理。`,
    )
    return undefined
  }
  if (candidates.length > 1) {
    outcome.warnings.push(
      `需求 ${tapdStoryId} 在工作区 ${workspaceName} 匹配到多个本地需求（${candidates.join(', ')}），无法唯一确认实例归属，已保留注册，请人工核对。`,
    )
    return undefined
  }

  const localStoryId = candidates[0]!
  let registration: StoryService | undefined
  try {
    registration = await deps.supervisor.get(localStoryId)
  } catch (error) {
    outcome.warnings.push(
      `读取本地需求 ${localStoryId}（目标需求 ${tapdStoryId} / 工作区 ${workspaceName}）的实例登记失败：${messageOf(error)}，已保留注册，请人工核对。`,
    )
    return undefined
  }
  if (!registration) {
    outcome.logs.push(
      `本地需求 ${localStoryId}（目标需求 ${tapdStoryId} / 工作区 ${workspaceName}）无服务注册，无需清理。`,
    )
    return undefined
  }

  const cwd = await canonicalizeOrWarn(
    canonicalize,
    registration.cwd,
    `${targetLabel} / 本地需求 ${localStoryId}`,
    outcome,
  )
  if (!cwd) return undefined
  if (!targetPaths.some((targetPath) => isPathWithin(cwd, targetPath))) {
    outcome.warnings.push(
      `本地需求 ${localStoryId} 的实例工作目录 ${registration.cwd} 不属于工作区 ${workspaceName}（${relativeDisplayPath(deps.workspacesRoot, summary.path)}）或其声明项目目录，目标需求 ${tapdStoryId}，已保留注册，请人工核对。`,
    )
    return undefined
  }

  return {
    tapdStoryId,
    workspaceName,
    localStoryId,
    registration: { ...registration },
  }
}

/**
 * 判断当前登记是否仍与捕获快照一致（防止并发启动/停服覆盖目标）。
 * @param current 当前登记
 * @param captured 捕获快照
 * @returns 是否一致
 */
function isSameRegistration(current: StoryService, captured: StoryService): boolean {
  return (
    current.storyId === captured.storyId &&
    current.cwd === captured.cwd &&
    current.port === captured.port &&
    current.pid === captured.pid &&
    current.status === captured.status &&
    current.updatedAt === captured.updatedAt
  )
}

/**
 * 执行已捕获目标的实例清理：复核登记 → 停止（确认端口释放）→ 注销。
 *
 * 复核失败、登记变化、停服失败都保留注册并在 warnings 中给出目标需求、
 * 工作区、本地需求与失败阶段；已停止实例不重复停止。
 *
 * @param deps 清理依赖
 * @param captured 主操作前捕获的清理目标；undefined 时直接返回
 * @param outcome 告警与日志收集结果
 * @returns 无返回值
 */
export async function cleanupCapturedWorkspaceService(
  deps: WorkspaceCleanupDeps,
  captured: CapturedWorkspaceCleanup | undefined,
  outcome: WorkspaceCleanupOutcome,
): Promise<void> {
  if (!captured) return
  const { tapdStoryId, workspaceName, localStoryId, registration } = captured
  let current: StoryService | undefined
  try {
    current = await deps.supervisor.get(localStoryId)
  } catch (error) {
    outcome.warnings.push(
      `复核本地需求 ${localStoryId}（目标需求 ${tapdStoryId} / 工作区 ${workspaceName}）的实例登记失败：${messageOf(error)}，已保留注册，请人工核对。`,
    )
    return
  }
  if (!current) {
    outcome.logs.push(
      `本地需求 ${localStoryId}（目标需求 ${tapdStoryId} / 工作区 ${workspaceName}）的服务注册已不存在，无需清理。`,
    )
    return
  }
  if (!isSameRegistration(current, registration)) {
    outcome.warnings.push(
      `本地需求 ${localStoryId}（目标需求 ${tapdStoryId} / 工作区 ${workspaceName}）的实例登记在清理前发生变化，已保留注册，请人工核对。`,
    )
    return
  }
  if (current.status !== 'stopped') {
    try {
      await deps.supervisor.stop(localStoryId)
      outcome.logs.push(`已停止本地需求 ${localStoryId}（目标需求 ${tapdStoryId}）的服务。`)
    } catch (error) {
      outcome.warnings.push(
        `关联服务清理失败（目标需求 ${tapdStoryId} / 工作区 ${workspaceName} / 本地需求 ${localStoryId} / 阶段：停止实例）：${messageOf(error)}，服务注册已保留，请手动停止/删除。`,
      )
      return
    }
  }
  try {
    await deps.supervisor.remove(localStoryId)
    outcome.logs.push(`已删除本地需求 ${localStoryId}（目标需求 ${tapdStoryId}）的服务注册。`)
  } catch (error) {
    outcome.warnings.push(
      `关联服务清理失败（目标需求 ${tapdStoryId} / 工作区 ${workspaceName} / 本地需求 ${localStoryId} / 阶段：注销实例）：${messageOf(error)}，服务注册可能残留，请手动核对。`,
    )
  }
}
