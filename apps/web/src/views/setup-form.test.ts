import { describe, expect, it } from 'vitest'
import type { SetupConfig } from '@devtask/shared'
import { validateSetupForm, type SetupFormDraft } from './setup-form'

/** 一份通过校验的完整表单草稿，各用例按需要覆盖其中字段 */
const validDraft: SetupFormDraft = {
  password: 'my-secret',
  mcpConfigPath: 'D:\\mcp.json',
  tapdWorkspaceId: '12345',
  workspacesRoot: 'D:\\workfile',
  devtaskSourceRoot: 'D:\\workfile',
  tapdOwner: '蔡杰鹏',
  cacheDirectory: '',
  storyLauncher: 'app-hc',
  agentApiKey: '',
}

describe('setup 表单校验', () => {
  it('完整合法表单无错误并产出正确字段类型', () => {
    const result = validateSetupForm(validDraft)
    expect(result.errors).toEqual({})
    const config = result.config as SetupConfig
    expect(config.tapdWorkspaceId).toBe(12345)
    expect(config.storyLauncher).toBe('app-hc')
    expect(config.password).toBe('my-secret')
  })

  it('必填为空时逐字段报错', () => {
    const result = validateSetupForm({
      ...validDraft,
      password: '',
      mcpConfigPath: '   ',
      tapdWorkspaceId: '',
      workspacesRoot: '',
      devtaskSourceRoot: '',
      tapdOwner: '',
    })
    expect(Object.keys(result.errors).sort()).toEqual(
      [
        'password',
        'mcpConfigPath',
        'tapdWorkspaceId',
        'workspacesRoot',
        'devtaskSourceRoot',
        'tapdOwner',
      ].sort(),
    )
    expect(result.config).toBeNull()
  })

  it('TAPD 项目 id 必须为正整数', () => {
    expect(
      validateSetupForm({ ...validDraft, tapdWorkspaceId: '0' }).errors.tapdWorkspaceId,
    ).toBeTruthy()
    expect(
      validateSetupForm({ ...validDraft, tapdWorkspaceId: '1.5' }).errors.tapdWorkspaceId,
    ).toBeTruthy()
    expect(
      validateSetupForm({ ...validDraft, tapdWorkspaceId: 'abc' }).errors.tapdWorkspaceId,
    ).toBeTruthy()
  })

  it('缓存目录选填，空白不产生错误且不写入字段', () => {
    const result = validateSetupForm({ ...validDraft, cacheDirectory: '   ' })
    expect(result.errors.cacheDirectory).toBeUndefined()
    expect((result.config as SetupConfig).cacheDirectory).toBeUndefined()
  })

  it('连通性失败的通道不影响校验结果', () => {
    const result = validateSetupForm(validDraft, { tapd: false })
    expect(result.errors).toEqual({})
    expect(result.config).not.toBeNull()
  })

  it('CodeBuddykey 选填，填写时 trim 后透传且空白不写入字段', () => {
    const empty = validateSetupForm({ ...validDraft, agentApiKey: '   ' })
    expect(empty.errors).toEqual({})
    expect((empty.config as SetupConfig).agentApiKey).toBeUndefined()

    const filled = validateSetupForm({ ...validDraft, agentApiKey: '  cb_live_key_123  ' })
    expect(filled.errors).toEqual({})
    expect((filled.config as SetupConfig).agentApiKey).toBe('cb_live_key_123')

    const tooLong = validateSetupForm({ ...validDraft, agentApiKey: 'x'.repeat(501) })
    expect(tooLong.errors.agentApiKey).toBeTruthy()
    expect(tooLong.config).toBeNull()
  })
})
