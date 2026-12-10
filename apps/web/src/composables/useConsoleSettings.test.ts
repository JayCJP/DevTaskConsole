import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), saveConsoleToken: vi.fn() }))

import { apiRequest, saveConsoleToken } from '../api/client'
import { startupFieldsChanged } from '../views/restart-hint'
import type { SetupConfig } from '@devtask/shared'

const mockedRequest = vi.mocked(apiRequest)
const mockedSaveToken = vi.mocked(saveConsoleToken)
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

/** 每个用例都重新加载模块，隔离模块级的启动快照。 */
async function createSettings() {
  const { useConsoleSettings } = await import('./useConsoleSettings')
  return useConsoleSettings()
}

beforeEach(() => {
  vi.resetModules()
  mockedRequest.mockReset()
  mockedSaveToken.mockReset()
})

describe('useConsoleSettings 新配置接口', () => {
  it('从 /api/v1/setup-config 读取，不再调用旧 settings', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const settings = await createSettings()
    await settings.load()
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-config')
    expect(mockedRequest.mock.calls.map(([path]) => path)).not.toContain('/api/v1/settings')
    expect(settings.settings.value.devtaskSourceRoot).toBe('D:\\source')
    expect(settings.settings.value.tapdWorkspaceId).toBe(123)
    expect(settings.config.value.mcpConfigPath).toBe('D:\\mcp.json')
  })

  it('保存到 /api/v1/setup-config 并合并结果', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const settings = await createSettings()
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
    const settings = await createSettings()
    await expect(settings.changePassword('old', 'new')).resolves.toBe(true)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: 'old', newPassword: 'new' }),
    })
    expect(mockedRequest).toHaveBeenCalledTimes(1)
    // 新密码即新 token，改密成功后本地令牌必须同步，否则当前会话业务请求全部 401
    expect(mockedSaveToken).toHaveBeenCalledWith('new')
  })

  it('改密码失败时返回 false 并记录错误，不刷新令牌', async () => {
    mockedRequest.mockRejectedValueOnce(new Error('旧密码错误'))
    const settings = await createSettings()
    await expect(settings.changePassword('bad', 'new')).resolves.toBe(false)
    expect(settings.error.value).toBe('旧密码错误')
    expect(mockedRequest).toHaveBeenCalledTimes(1)
    expect(mockedSaveToken).not.toHaveBeenCalled()
  })

  it('未初始化时 GET 返回空对象也能安全解析', async () => {
    mockedRequest.mockResolvedValueOnce({})
    const settings = await createSettings()
    await settings.load()
    expect(settings.error.value).toBe('')
    expect(settings.config.value.tapdWorkspaceId).toBeUndefined()
  })

  it('启动快照只捕获一次：二次 load 与 update 后仍保留最初配置，改动启动期字段能被识别', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const settings = await createSettings()
    await settings.load()
    expect(settings.savedConfig.value.workspacesRoot).toBe('D:\\ws')

    const changedConfig = { ...fullConfig, workspacesRoot: 'D:\\ws-changed', tapdOwner: '其他人' }
    mockedRequest.mockResolvedValueOnce(changedConfig)
    await settings.load()
    expect(settings.config.value.workspacesRoot).toBe('D:\\ws-changed')
    // savedConfig 仍是启动时快照，不被二次 load 覆盖
    expect(settings.savedConfig.value.workspacesRoot).toBe('D:\\ws')

    const restarted = { ...changedConfig, mcpConfigPath: 'D:\\mcp-changed.json' }
    mockedRequest.mockResolvedValueOnce(restarted)
    await settings.update({ mcpConfigPath: restarted.mcpConfigPath })
    expect(settings.savedConfig.value.mcpConfigPath).toBe('D:\\mcp.json')
    expect(settings.config.value.mcpConfigPath).toBe('D:\\mcp-changed.json')

    const changedFields = startupFieldsChanged(
      settings.savedConfig.value as SetupConfig,
      settings.config.value as SetupConfig,
    )
    expect(changedFields).toContain('工作区根目录')
    expect(changedFields).toContain('mcp.json 路径')
    expect(changedFields).not.toContain('TAPD 处理人')
  })

  it('组件重建（模拟从 setup 回 tools）仍沿用模块级快照，横幅判定不被重置', async () => {
    mockedRequest.mockResolvedValueOnce(fullConfig)
    const firstInstance = await createSettings()
    await firstInstance.load()

    // 同一页面会话内重新构造 composable，并加载已修改的配置
    const changedConfig = { ...fullConfig, workspacesRoot: 'D:\\ws-changed' }
    mockedRequest.mockResolvedValueOnce(changedConfig)
    const secondInstance = await createSettings()
    await secondInstance.load()

    expect(secondInstance.savedConfig.value.workspacesRoot).toBe('D:\\ws')
    expect(secondInstance.config.value.workspacesRoot).toBe('D:\\ws-changed')
    expect(
      startupFieldsChanged(
        secondInstance.savedConfig.value as SetupConfig,
        secondInstance.config.value as SetupConfig,
      ),
    ).toContain('工作区根目录')
  })

  it('空配置（未初始化）不捕获快照，后续拿到配置才捕获', async () => {
    mockedRequest.mockResolvedValueOnce({})
    const settings = await createSettings()
    await settings.load()
    // storyLauncher 有默认值，但 mcpConfigPath 缺失，不应固化快照
    expect(settings.savedConfig.value.mcpConfigPath).toBeUndefined()

    mockedRequest.mockResolvedValueOnce(fullConfig)
    await settings.load()
    expect(settings.savedConfig.value.workspacesRoot).toBe('D:\\ws')
  })

  it('读取与保存小熊 Agent 脱敏配置，且改动 Agent 字段不触发重启提示', async () => {
    mockedRequest.mockResolvedValueOnce({
      ...fullConfig,
      hasAgentApiKey: true,
      agentApiKeyMask: 'cb_l****9988',
      agentApiKeySource: 'settings',
      agentInternetEnv: 'internal',
      agentModel: 'claude-sonnet-4',
      agentMaxTurns: 25,
    })
    const settings = await createSettings()
    await settings.load()

    expect(settings.config.value.hasAgentApiKey).toBe(true)
    expect(settings.config.value.agentApiKeyMask).toBe('cb_l****9988')
    expect(settings.config.value.agentApiKeySource).toBe('settings')
    expect(settings.config.value.agentInternetEnv).toBe('internal')
    expect(settings.config.value.agentModel).toBe('claude-sonnet-4')
    expect(settings.config.value.agentMaxTurns).toBe(25)

    // 显式清空网络环境切海外版并清除已存 Key
    mockedRequest.mockResolvedValueOnce({
      ...fullConfig,
      hasAgentApiKey: false,
      agentApiKeySource: 'none',
      agentInternetEnv: '',
      agentModel: 'claude-opus-4',
    })
    const ok = await settings.update({
      clearAgentApiKey: true,
      agentInternetEnv: '',
      agentModel: 'claude-opus-4',
      agentMaxTurns: null,
    })
    expect(ok).toBe(true)
    expect(mockedRequest).toHaveBeenLastCalledWith('/api/v1/setup-config', {
      method: 'PUT',
      body: JSON.stringify({
        clearAgentApiKey: true,
        agentInternetEnv: '',
        agentModel: 'claude-opus-4',
        agentMaxTurns: null,
      }),
    })
    expect(settings.config.value.hasAgentApiKey).toBe(false)
    expect(settings.config.value.agentApiKeyMask).toBeUndefined()
    expect(settings.config.value.agentInternetEnv).toBe('')
    expect(settings.config.value.agentModel).toBe('claude-opus-4')
    expect(settings.config.value.agentMaxTurns).toBeUndefined()
    expect(
      startupFieldsChanged(
        settings.savedConfig.value as SetupConfig,
        settings.config.value as SetupConfig,
      ),
    ).toEqual([])
  })
})
