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
      return {
        status: 400,
        code: 'INVALID_WORKSPACE_REQUEST',
        mcpCode: 'INVALID_WORKSPACE_REQUEST',
        message,
      }
    }
    if (error instanceof WorkspaceConflictError) {
      return {
        status: 409,
        code: 'WORKSPACE_JOB_CONFLICT',
        mcpCode: 'WORKSPACE_JOB_CONFLICT',
        message,
      }
    }
    if (error instanceof WorkspaceDependencyError) {
      return {
        status: 503,
        code: 'WORKSPACE_DEPENDENCY_UNAVAILABLE',
        mcpCode: 'WORKSPACE_DEPENDENCY_UNAVAILABLE',
        message,
      }
    }
    return undefined
  }
  if (operation === 'delete') {
    if (error instanceof WorkspaceNotFoundError) {
      return { status: 404, code: 'WORKSPACE_NOT_FOUND', mcpCode: 'WORKSPACE_NOT_FOUND', message }
    }
    if (error instanceof WorkspaceRegistryInputError) {
      return {
        status: 400,
        code: 'INVALID_WORKSPACE_REQUEST',
        mcpCode: 'INVALID_WORKSPACE_REQUEST',
        message,
      }
    }
    return undefined
  }
  if (operation === 'bind') {
    if (error instanceof WorkspaceBindingConflictError) {
      return {
        status: 409,
        code: 'WORKSPACE_BINDING_CONFLICT',
        mcpCode: 'WORKSPACE_BINDING_CONFLICT',
        message,
      }
    }
    if (error instanceof WorkspaceBindingInputError) {
      return {
        status: 400,
        code: 'INVALID_WORKSPACE_BINDING',
        mcpCode: 'INVALID_WORKSPACE_BINDING',
        message,
      }
    }
    if (error instanceof WorkspaceRegistryInputError) {
      return {
        status: 503,
        code: 'WORKSPACE_LIST_UNAVAILABLE',
        mcpCode: 'WORKSPACE_BINDING_SAVE_FAILED',
        message,
      }
    }
    return undefined
  }
  if (error instanceof WorkspaceBindingInputError) {
    return {
      status: 400,
      code: 'INVALID_WORKSPACE_BINDING',
      mcpCode: 'INVALID_WORKSPACE_BINDING',
      message,
    }
  }
  return undefined
}
