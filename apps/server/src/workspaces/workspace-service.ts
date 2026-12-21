import type { WorkspaceBinding, WorkspaceDeleteResult } from '@devtask/shared'
import {
  normalizeTapdStoryId,
  type WorkspaceBindingStore,
  type WorkspaceBindingWriteInput,
} from './bindings.js'
import {
  captureWorkspaceCleanup,
  cleanupCapturedWorkspaceService,
  type WorkspaceCleanupDeps,
  type WorkspaceCleanupOutcome,
} from './ownership-cleanup.js'
import { deleteWorkspace } from './registry.js'

/**
 * 工作区业务动作依赖（HTTP 与 MCP 共用同一组实例）。
 *
 * 字段覆盖归属清理依赖（`WorkspaceCleanupDeps`）的全部能力（清理路径只需
 * 绑定只读查询），再补充主操作本身需要的完整绑定存储（含 `remove` /
 * `deleteWorkspaceByName`）与页面失效回调。`WorkspaceCleanupDeps` 是它的
 * 结构子类型，因此可直接把 `deps` 传给 `captureWorkspaceCleanup` /
 * `cleanupCapturedWorkspaceService`，无需再做字段透传适配。
 */
export interface WorkspaceActionDeps extends WorkspaceCleanupDeps {
  /** 绑定/派生数据存储（主操作需要写能力，比清理依赖的只读查询更宽） */
  bindings: WorkspaceBindingStore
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
 * 判断一次绑定写入是否真的改变现有绑定（用于「无变化不失效」页面缓存）。
 * 读取既有绑定失败时按已变化处理，避免丢失失效。
 * @param bindings 绑定存储
 * @param input 即将写入的绑定字段
 * @returns 是否存在实际变化
 */
export async function isWorkspaceBindingChanged(
  bindings: Pick<WorkspaceBindingStore, 'findByTapdStory'>,
  input: WorkspaceBindingWriteInput,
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
  const outcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
  const captured = await captureWorkspaceCleanup(deps, { workspaceName }, outcome)
  const result = await deleteWorkspace(deps.workspacesRoot, workspaceName)
  result.warnings.push(...outcome.warnings)
  result.logs.push(...outcome.logs)
  await deps.bindings.deleteWorkspaceByName(workspaceName)
  await cleanupCapturedWorkspaceService(deps, captured, {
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
  const outcome: WorkspaceCleanupOutcome = { warnings: [], logs: [] }
  const captured = await captureWorkspaceCleanup(deps, { tapdStoryId }, outcome)
  const bindings = await deps.bindings.remove(tapdStoryId)
  await cleanupCapturedWorkspaceService(deps, captured, outcome)
  // 捕获阶段确认存在原绑定（或无变化操作）时才失效；读取失败不误触发
  if (outcome.targetBindingFound === true) deps.onWorkspaceChanged?.()
  return {
    tapdStoryId,
    bindings,
    warnings: outcome.warnings,
    logs: outcome.logs,
  }
}
