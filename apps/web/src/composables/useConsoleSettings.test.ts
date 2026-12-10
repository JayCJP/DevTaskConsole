import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { useConsoleSettings } from './useConsoleSettings'

const mockedRequest = vi.mocked(apiRequest)
const fullConfig = {
  mcpConfigPath: 'D:\\mcp.json',
  tapdWorkspaceId: 123,
  workspacesRoot: 'D:\\ws',
  devtaskSourceRoot: 'D:\\source',
  tapdOwner: '蔡杰鹏',
  cacheDirectory: 'D:\\cache',
  storyLauncher: 'app-hc',
  password: '',
}

beforeEach(() => {
  mockedRequest.mockReset()
})

describe('useConsoleSettings 新配置接口', () => {
  it('从 /api/v1/setup-config 读取，不再调用旧 settings', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const settings = useConsoleSettings()
    await settings.load()
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-config')
    expect(mockedRequest.mock.calls.map(([path]) => path)).not.toContain('/api/v1/settings')
    expect(settings.settings.value.devtaskSourceRoot).toBe('D:\\source')
    expect(settings.settings.value.tapdWorkspaceId).toBe(123)
    expect(settings.config.value.mcpConfigPath).toBe('D:\\mcp.json')
  })

  it('保存到 /api/v1/setup-config 并合并结果', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const settings = useConsoleSettings()
    const ok = await settings.update({ tapdOwner: '蔡杰鹏' })
    expect(ok).toBe(true)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-config', {
      method: 'PUT',
      body: JSON.stringify({ tapdOwner: '蔡杰鹏' }),
    })
    expect(mockedRequest.mock.calls.map(([path]) => path)).not.toContain('/api/v1/settings')
  })

  it('改密码走 /api/v1/change-password，携带旧密码与新密码', async () => {
    mockedRequest.mockResolvedValueOnce({ changed: true })
    const settings = useConsoleSettings()
    await expect(settings.changePassword('old', 'new')).resolves.toBe(true)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: 'old', newPassword: 'new' }),
    })
    expect(mockedRequest).toHaveBeenCalledTimes(1)
  })

  it('改密码失败时返回 false 并记录错误，不刷新配置', async () => {
    mockedRequest.mockRejectedValueOnce(new Error('旧密码错误'))
    const settings = useConsoleSettings()
    await expect(settings.changePassword('bad', 'new')).resolves.toBe(false)
    expect(settings.error.value).toBe('旧密码错误')
    expect(mockedRequest).toHaveBeenCalledTimes(1)
  })

  it('未初始化时 GET 返回空对象也能安全解析', async () => {
    mockedRequest.mockResolvedValueOnce({})
    const settings = useConsoleSettings()
    await settings.load()
    expect(settings.error.value).toBe('')
    expect(settings.config.value.tapdWorkspaceId).toBeUndefined()
  })
})
