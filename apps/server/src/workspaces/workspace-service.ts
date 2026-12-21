import type { WorkspaceBinding, WorkspaceDeleteResult } from '@devtask/shared'
import type { StoryServiceSupervisor } from '../services/story-service-supervisor.js'
import { normalizeTapdStoryId, type WorkspaceBindingStore } from './bindings.js'
import {
  captureWorkspaceCleanup,
  cleanupCapturedWorkspaceService,
  type WorkspaceCleanupDeps,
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
  const captureWarnings: string[] = []
  const captureLogs: string[] = []
  const captured = await captureWorkspaceCleanup(
    cleanupDeps,
    { workspaceName },
    captureWarnings,
    captureLogs,
  )
  const result = await deleteWorkspace(deps.workspacesRoot, workspaceName)
  result.warnings.push(...captureWarnings)
  result.logs.push(...captureLogs)
  await deps.bindings.deleteWorkspaceByName(workspaceName)
  await cleanupCapturedWorkspaceService(cleanupDeps, captured, result.warnings, result.logs)
  deps.onWorkspaceChanged?.()
  return result
}

/**
 * 解绑需求与工作区绑定完整业务动作：解绑前捕获归属目标 → 移除绑定主操作 →
 * 按捕获目标清理实例 → 仅在实际存在原绑定时通知页面缓存。
 *
 * @param deps 工作区业务动作依赖
 * @param tapdStoryIdInput TAPD 需求链接或纯 ID
 * @returns 解绑结果（bindings/warnings/logs）
 */
export async function unbindWorkspaceStory(
  deps: WorkspaceActionDeps,
  tapdStoryIdInput: string,
  options: { normalize?: boolean } = {},
): Promise<UnbindWorkspaceResult> {
  const tapdStoryId =
    options.normalize === false ? tapdStoryIdInput : normalizeTapdStoryId(tapdStoryIdInput)
  const cleanupDeps = cleanupDepsOf(deps)
  let hadBinding = true
  try {
    hadBinding = (await deps.bindings.list()).some((item) => item.tapdStoryId === tapdStoryId)
  } catch {
    // 读取失败时保持保守：主操作若成功仍失效
  }
  const warnings: string[] = []
  const logs: string[] = []
  const captured = await captureWorkspaceCleanup(cleanupDeps, { tapdStoryId }, warnings, logs)
  const bindings = await deps.bindings.remove(tapdStoryId)
  await cleanupCapturedWorkspaceService(cleanupDeps, captured, warnings, logs)
  if (hadBinding) deps.onWorkspaceChanged?.()
  return { tapdStoryId, bindings, warnings, logs }
}
