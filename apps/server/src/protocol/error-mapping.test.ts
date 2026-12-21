import { describe, expect, it } from 'vitest'
import { mapWorkspaceDomainError } from './error-mapping.js'
import {
  WorkspaceBindingConflictError,
  WorkspaceBindingInputError,
} from '../workspaces/bindings.js'
import {
  WorkspaceConflictError,
  WorkspaceDependencyError,
  WorkspaceInputError,
} from '../workspaces/initializer.js'
import { WorkspaceNotFoundError, WorkspaceRegistryInputError } from '../workspaces/registry.js'

describe('workspace domain error mapping at protocol boundary', () => {
  it('maps initialization errors to shared HTTP/MCP codes', () => {
    expect(mapWorkspaceDomainError('initialize', new WorkspaceInputError('invalid'))).toEqual({
      status: 400,
      code: 'INVALID_WORKSPACE_REQUEST',
      mcpCode: 'INVALID_WORKSPACE_REQUEST',
      message: 'invalid',
    })
    expect(
      mapWorkspaceDomainError('initialize', new WorkspaceConflictError('conflict')),
    ).toMatchObject({
      status: 409,
      code: 'WORKSPACE_JOB_CONFLICT',
      mcpCode: 'WORKSPACE_JOB_CONFLICT',
    })
    expect(
      mapWorkspaceDomainError('initialize', new WorkspaceDependencyError('dep')),
    ).toMatchObject({
      status: 503,
      code: 'WORKSPACE_DEPENDENCY_UNAVAILABLE',
      mcpCode: 'WORKSPACE_DEPENDENCY_UNAVAILABLE',
    })
    expect(mapWorkspaceDomainError('initialize', new Error('other'))).toBeUndefined()
  })

  it('maps delete, bind and unbind errors without changing protocol codes', () => {
    expect(mapWorkspaceDomainError('delete', new WorkspaceNotFoundError('gone'))).toMatchObject({
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      mcpCode: 'WORKSPACE_NOT_FOUND',
    })
    expect(
      mapWorkspaceDomainError('delete', new WorkspaceRegistryInputError('bad input')),
    ).toMatchObject({ status: 400, code: 'INVALID_WORKSPACE_REQUEST' })

    expect(
      mapWorkspaceDomainError('bind', new WorkspaceBindingConflictError('taken')),
    ).toMatchObject({ status: 409, code: 'WORKSPACE_BINDING_CONFLICT' })
    expect(
      mapWorkspaceDomainError('bind', new WorkspaceBindingInputError('invalid')),
    ).toMatchObject({ status: 400, code: 'INVALID_WORKSPACE_BINDING' })
    expect(
      mapWorkspaceDomainError('bind', new WorkspaceRegistryInputError('unavailable')),
    ).toMatchObject({
      status: 503,
      code: 'WORKSPACE_LIST_UNAVAILABLE',
      mcpCode: 'WORKSPACE_BINDING_SAVE_FAILED',
    })
    expect(
      mapWorkspaceDomainError('unbind', new WorkspaceBindingInputError('invalid')),
    ).toMatchObject({ status: 400, code: 'INVALID_WORKSPACE_BINDING' })
    expect(mapWorkspaceDomainError('unbind', new Error('other'))).toBeUndefined()
  })
})
