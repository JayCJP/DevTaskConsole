import type { WorkspaceBinding, WorkspaceDeleteResult } from '@devtask/shared'
import type { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { normalizeTapdStoryId, type WorkspaceBindingStore } from './bindings.js'
import {
  captureWorkspaceCleanup,
  cleanupCapturedWorkspaceService,
  type WorkspaceCleanupDeps,
  type WorkspaceCleanupOutcome,
} from './ownership-cleanup.js'
import { deleteWorkspace } from './registry.js'

/** 工作区业务动作依赖（HTTP 与 MCP 共用同一组实例） */
export interface WorkspaceActionDeps {
  /** 工作区根目录 */
  workspacesRoot: string
  /** 绑定/派生数据存储 */
  bindings: WorkspaceBindingStore
  /** 实例监督器：按本地需求清理实例注册 */
  supervisor: Pick<StoryServiceSupervisor, 'get' | 'stop' | 'remove'>
  /** 读取本地需求的实现（测试可注入） */
  readLocal?: WorkspaceCleanupDeps['readLocal']
  /** 规范化路径实现（测试可注入） */
  canonicalizePath?: WorkspaceCleanupDeps['canonicalizePath']
  /** 有效工作区变更提交后的页面失效回调 */
  onWorkspaceChanged?: () => void
}

/** 解绑工作区需求的结果（兼容既有 HTTP/MCP 响应字段） */
export interface UnbindWorkspaceResult {
  /** 归一化后的 TAPD 需求 ID */
  tapdStoryId: string
  /** 解绑后的完整绑定列表 */
  bindings: WorkspaceBinding[]
  /** 清理相关告警 */
  warnings: string[]
  /** 操作日志 */
  logs: string[]
}

/**
 * 把业务依赖适配为归属清理依赖。
 * @param deps 工作区业务动作依赖
 * @returns 清理依赖
 */
function cleanupDepsOf(deps: WorkspaceActionDeps): WorkspaceCleanupDeps {
  return {
    workspacesRoot: deps.workspacesRoot,
    bindings: deps.bindings,
    supervisor: deps.supervisor,
    ...(deps.readLocal ? { readLocal: deps.readLocal } : {}),
    ...(deps.canonicalizePath ? { canonicalizePath: deps.canonicalizePath } : {}),
  }
}

/**
 * 判断一次绑定写入是否真的改变现有绑定（用于「无变化不失效」页面缓存）。
 * 读取既有绑定失败时按已变化处理，避免丢失失效。
 * @param bindings 绑定存储
 * @param input 即将写入的绑定字段
 * @returns 是否存在实际变化
 */
export async function isWorkspaceBindingChanged(
  bindings: Pick<WorkspaceBindingStore, 'findByTapdStory'>,
  input: {
    tapdStoryId: string
    workspaceName: string
    storyTitle?: string
    tapdUrl?: string
  },
): Promise<boolean> {
  try {
    const existing = await bindings.findByTapdStory(input.tapdStoryId)
    if (!existing) return true
    return (
      existing.workspaceName !== input.workspaceName ||
      (existing.storyTitle ?? undefined) !== (input.storyTitle ?? undefined) ||
      (existing.tapdUrl ?? undefined) !== (input.tapdUrl ?? undefined)
    )
  } catch {
    // 读取失败时保持保守：主操作若成功仍失效
    return true
  }
}

/**
 * 删除工作区完整业务动作：主操作前捕获归属目标 → 物理删除目录 → 清理 DB 行 →
 * 按捕获目标清理实例 → 有效变化后通知页面缓存。
 *
 * 预取失败或清理失败只累积告警，不阻断主操作；主操作本身失败时向上抛错由协议层映射。
 *
 * @param deps 工作区业务动作依赖
 * @param workspaceName 工作区名
 * @returns 删除结果（含 warnings/logs/removedWorktrees 等）
 */
export async function deleteWorkspaceStory(
  deps: WorkspaceActionDeps,
  workspaceName: string,
): Promise<WorkspaceDeleteResult> {
  const cleanupDeps = cleanupDepsOf(deps)
  const outcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
  const captured = await captureWorkspaceCleanup(cleanupDeps, { workspaceName }, outcome)
  const result = await deleteWorkspace(deps.workspacesRoot, workspaceName)
  result.warnings.push(...outcome.warnings)
  result.logs.push(...outcome.logs)
  await deps.bindings.deleteWorkspaceByName(workspaceName)
  await cleanupCapturedWorkspaceService(cleanupDeps, captured, {
    warnings: result.warnings,
    logs: result.logs,
  })
  deps.onWorkspaceChanged?.()
  return result
}

/**
 * 解绑需求与工作区绑定完整业务动作：解绑前捕获归属目标 → 移除绑定主操作 →
 * 按捕获目标清理实例 → 仅在实际存在原绑定时通知页面缓存。
 *
 * 解绑允许保留无法解析为数字的既有标识；预取失败或清理失败只累积告警，不阻断主操作。
 *
 * @param deps 工作区业务动作依赖
 * @param tapdStoryIdInput TAPD 需求链接或纯 ID
 * @returns 解绑结果（bindings/warnings/logs）
 */
export async function unbindWorkspaceStory(
  deps: WorkspaceActionDeps,
  tapdStoryIdInput: string,
): Promise<UnbindWorkspaceResult> {
  const tapdStoryId = normalizeTapdStoryId(tapdStoryIdInput, { allowRaw: true })
  const cleanupDeps = cleanupDepsOf(deps)
  const outcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
  const captured = await captureWorkspaceCleanup(cleanupDeps, { tapdStoryId }, outcome)
  const bindings = await deps.bindings.remove(tapdStoryId)
  await cleanupCapturedWorkspaceService(cleanupDeps, captured, outcome)
  // 捕获阶段确认存在原绑定（或无变化操作）时才失效；读取失败不误触发
  if (outcome.targetBindingFound === true) deps.onWorkspaceChanged?.()
  return {
    tapdStoryId,
    bindings,
    warnings: outcome.warnings,
    logs: outcome.logs,
  }
}
