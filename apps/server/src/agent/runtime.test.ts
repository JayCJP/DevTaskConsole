import { describe, expect, it } from 'vitest'
import type { McpServerConfig, Options } from '@tencent-ai/agent-sdk'
import { createDefaultAgentSdkRuntime, type AgentSdkQueryHandle } from './runtime.js'

describe('createDefaultAgentSdkRuntime', () => {
  it('forwards CODEBUDDY env, settingSources: [], cwd, maxTurns, resume, mcpServers, and canUseTool while keeping native tools enabled', () => {
    const captured: Array<{ prompt?: string; options?: Options }> = []
    const stubHandle: AgentSdkQueryHandle = {
      async interrupt() {},
      async setModel() {},
      async *[Symbol.asyncIterator]() {},
    }

    const runtime = createDefaultAgentSdkRuntime((params) => {
      captured.push(params)
      return stubHandle
    })

    const controller = new AbortController()
    const canUseTool = async () => ({ behavior: 'allow' as const })
    const devtaskServer: McpServerConfig = {
      type: 'sdk',
      name: 'devtask',
      instance: {},
    }

    const handle = runtime.startQuery({
      prompt: '检查工作区',
      cwd: 'D:/worktrees',
      apiKey: 'cb-secret-123',
      internetEnv: 'internal',
      model: 'claude-sonnet-4',
      maxTurns: 18,
      resumeSessionId: 'sdk-prev-1',
      mcpServers: { devtask: devtaskServer },
      canUseTool,
      abortController: controller,
    })

    expect(handle).toBe(stubHandle)
    expect(captured).toHaveLength(1)
    expect(captured[0]?.prompt).toBe('检查工作区')
    const opts = captured[0]?.options
    expect(opts).toBeDefined()
    expect(opts?.cwd).toBe('D:/worktrees')
    expect(opts?.settingSources).toEqual([])
    expect(opts?.maxTurns).toBe(18)
    expect(opts?.model).toBe('claude-sonnet-4')
    expect(opts?.resume).toBe('sdk-prev-1')
    expect(opts?.env).toEqual({
      CODEBUDDY_API_KEY: 'cb-secret-123',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
    })
    expect(opts?.mcpServers).toEqual({ devtask: devtaskServer })
    expect(opts?.canUseTool).toBe(canUseTool)
    expect(opts?.abortController).toBe(controller)
    expect(opts?.includePartialMessages).toBe(true)
    expect(opts?.permissionMode).toBe('default')
    // 保留原生文件/Shell 工具（不得限制 tools 或设置 disallowedTools）
    expect(opts?.tools).toBeUndefined()
    expect(opts?.disallowedTools).toBeUndefined()
    // 未传 thinking 时不显式写入 Options.thinking（沿用 SDK 默认）
    expect(opts?.thinking).toBeUndefined()
  })

  it('forwards thinking config to SDK Options.thinking when provided', () => {
    const captured: Array<{ prompt?: string; options?: Options }> = []
    const runtime = createDefaultAgentSdkRuntime((params) => {
      captured.push(params)
      return {
        async interrupt() {},
        async setModel() {},
        async *[Symbol.asyncIterator]() {},
      }
    })

    runtime.startQuery({
      prompt: 'hello',
      cwd: 'D:/worktrees',
      apiKey: 'cb-thinking-key',
      internetEnv: 'internal',
      maxTurns: 10,
      thinking: { type: 'adaptive' },
      canUseTool: async () => ({ behavior: 'allow' }),
      abortController: new AbortController(),
    })

    expect(captured[0]?.options?.thinking).toEqual({ type: 'adaptive' })
  })

  it('passes empty CODEBUDDY_INTERNET_ENVIRONMENT explicitly when cleared for overseas mode', () => {
    const captured: Array<{ prompt?: string; options?: Options }> = []
    const runtime = createDefaultAgentSdkRuntime((params) => {
      captured.push(params)
      return {
        async interrupt() {},
        async setModel() {},
        async *[Symbol.asyncIterator]() {},
      }
    })

    runtime.startQuery({
      prompt: 'hello',
      cwd: 'D:/worktrees',
      apiKey: 'cb-overseas-key',
      internetEnv: '',
      maxTurns: 10,
      canUseTool: async () => ({ behavior: 'allow' }),
      abortController: new AbortController(),
    })

    expect(captured[0]?.options?.env).toEqual({
      CODEBUDDY_API_KEY: 'cb-overseas-key',
      CODEBUDDY_INTERNET_ENVIRONMENT: '',
    })
    expect(captured[0]?.options?.resume).toBeUndefined()
    expect(captured[0]?.options?.mcpServers).toBeUndefined()
  })
})
