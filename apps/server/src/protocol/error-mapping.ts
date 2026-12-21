import { WorkspaceNotFoundError, WorkspaceRegistryInputError } from '../workspaces/registry.js'
import {
  WorkspaceBindingConflictError,
  WorkspaceBindingInputError,
} from '../workspaces/bindings.js'
import {
  WorkspaceConflictError,
  WorkspaceDependencyError,
  WorkspaceInputError,
} from '../workspaces/initializer.js'

/** 协议边界统一的错误映射结果（HTTP 状态、机器码与可选 MCP 机器码） */
export interface ProtocolErrorMapping {
  /** HTTP 状态码 */
  status: number
  /** HTTP 机器码（也是 MCP 缺省机器码） */
  code: string
  /** MCP 机器码（缺省与 code 相同，用于保留两端历史差异） */
  mcpCode: string
  /** 可读错误信息 */
  message: string
}

/** 工作区领域操作类别（映射规则按动作在协议边界集中维护） */
export type WorkspaceErrorOperation = 'initialize' | 'delete' | 'bind' | 'unbind'

/**
 * 构造协议错误映射；`mcpCode` 缺省与 HTTP 机器码 `code` 相同，仅在两端历史码不同时显式传入。
 * @param status HTTP 状态码
 * @param code HTTP 机器码
 * @param message 可读错误信息
 * @param mcpCode MCP 机器码；缺省复用 `code`
 * @returns 协议错误映射
 */
function mapping(
  status: number,
  code: string,
  message: string,
  mcpCode: string = code,
): ProtocolErrorMapping {
  return { status, code, mcpCode, message }
}

/**
 * 把工作区领域错误映射为协议边界错误；未匹配的错误返回 undefined，
 * 由调用方按既有兜底错误码处理。
 *
 * 这里统一维护 HTTP 与 MCP 两端共用领域错误的机器码与状态码，
 * 不改动各操作既有的兜底文案和成功语义。
 *
 * @param operation 工作区操作类别
 * @param error 捕获到的领域错误
 * @returns 协议错误映射或 undefined
 */
export function mapWorkspaceDomainError(
  operation: WorkspaceErrorOperation,
  error: unknown,
): ProtocolErrorMapping | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (operation === 'initialize') {
    if (error instanceof WorkspaceInputError) {
      return mapping(400, 'INVALID_WORKSPACE_REQUEST', message)
    }
    if (error instanceof WorkspaceConflictError) {
      return mapping(409, 'WORKSPACE_JOB_CONFLICT', message)
    }
    if (error instanceof WorkspaceDependencyError) {
      return mapping(503, 'WORKSPACE_DEPENDENCY_UNAVAILABLE', message)
    }
    return undefined
  }
  if (operation === 'delete') {
    if (error instanceof WorkspaceNotFoundError) {
      return mapping(404, 'WORKSPACE_NOT_FOUND', message)
    }
    if (error instanceof WorkspaceRegistryInputError) {
      return mapping(400, 'INVALID_WORKSPACE_REQUEST', message)
    }
    return undefined
  }
  if (operation === 'bind') {
    if (error instanceof WorkspaceBindingConflictError) {
      return mapping(409, 'WORKSPACE_BINDING_CONFLICT', message)
    }
    if (error instanceof WorkspaceBindingInputError) {
      return mapping(400, 'INVALID_WORKSPACE_BINDING', message)
    }
    if (error instanceof WorkspaceRegistryInputError) {
      // 两端历史机器码不同：HTTP 为 WORKSPACE_LIST_UNAVAILABLE，MCP 为 WORKSPACE_BINDING_SAVE_FAILED
      return mapping(503, 'WORKSPACE_LIST_UNAVAILABLE', message, 'WORKSPACE_BINDING_SAVE_FAILED')
    }
    return undefined
  }
  if (error instanceof WorkspaceBindingInputError) {
    return mapping(400, 'INVALID_WORKSPACE_BINDING', message)
  }
  return undefined
}
