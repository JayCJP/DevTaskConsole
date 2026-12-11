import { describe, expect, it } from 'vitest'
import {
  resetPasswordResultSchema,
  setupConfigSchema,
  setupStatusSchema,
  storyLauncherSchema,
} from '@devtask/shared'

/** 构造一份合法的初始化配置，供各用例局部覆写。 */
function validConfig(): Record<string, unknown> {
  return {
    password: 'secret',
    mcpConfigPath: '/tmp/mcp.json',
    tapdWorkspaceId: 38260062,
    workspacesRoot: '/tmp/workspaces',
    devtaskSourceRoot: '/tmp/devtask',
    tapdOwner: '蔡杰鹏',
  }
}

describe('setupConfigSchema', () => {
  it('accepts a complete config and applies the app-hc default for storyLauncher', () => {
    const parsed = setupConfigSchema.parse(validConfig())
    expect(parsed.storyLauncher).toBe('app-hc')
    expect(parsed.tapdWorkspaceId).toBe(38260062)
  })

  it('rejects an empty password', () => {
    expect(() => setupConfigSchema.parse({ ...validConfig(), password: '' })).toThrow()
  })

  it('rejects a non-positive tapdWorkspaceId', () => {
    expect(() => setupConfigSchema.parse({ ...validConfig(), tapdWorkspaceId: 0 })).toThrow()
  })

  it('accepts optional cacheDirectory, agentApiKey, and every storyLauncher enum value', () => {
    expect(() =>
      setupConfigSchema.parse({
        ...validConfig(),
        cacheDirectory: '/tmp/cache',
        agentApiKey: 'cb_live_1234',
      }),
    ).not.toThrow()
    for (const value of ['app-hc', 'herdr', 'spawn']) {
      expect(storyLauncherSchema.parse(value)).toBe(value)
    }
    expect(() => setupConfigSchema.parse({ ...validConfig(), storyLauncher: 'other' })).toThrow()
  })
})

describe('setupStatusSchema and resetPasswordResultSchema', () => {
  it('parses setup status and reset results', () => {
    expect(setupStatusSchema.parse({ initialized: true })).toEqual({ initialized: true })
    expect(resetPasswordResultSchema.parse({ reset: true })).toEqual({ reset: true })
  })
})
