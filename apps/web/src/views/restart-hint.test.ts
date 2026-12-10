import { describe, expect, it } from 'vitest'
import { startupFieldsChanged, startupFieldLabels } from './restart-hint'
import type { SetupConfig } from '@devtask/shared'

const base: SetupConfig = {
  password: 'p',
  mcpConfigPath: 'D:\\a\\mcp.json',
  tapdWorkspaceId: 1,
  workspacesRoot: 'D:\\ws',
  devtaskSourceRoot: 'D:\\source',
  tapdOwner: '蔡杰鹏',
  storyLauncher: 'app-hc',
}

describe('重启生效提示', () => {
  it('未修改启动期字段时无需重启', () => {
    expect(startupFieldsChanged(base, { ...base })).toEqual([])
  })

  it('只列出被修改的启动期字段，请求期字段不触发', () => {
    const changed = startupFieldsChanged(base, {
      ...base,
      mcpConfigPath: 'D:\\b\\mcp.json',
      tapdOwner: '其他人',
      devtaskSourceRoot: 'D:\\other',
    })
    expect(changed).toContain(startupFieldLabels.mcpConfigPath)
    expect(changed).toContain(startupFieldLabels.devtaskSourceRoot)
    expect(changed).not.toContain('TAPD 处理人')
  })

  it('列出缓存目录与进程托管方式的变化', () => {
    const changed = startupFieldsChanged(base, {
      ...base,
      cacheDirectory: 'D:\\cache',
      storyLauncher: 'herdr',
    })
    expect(changed).toContain(startupFieldLabels.cacheDirectory)
    expect(changed).toContain(startupFieldLabels.storyLauncher)
  })
})
