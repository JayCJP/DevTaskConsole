import { describe, expect, it } from 'vitest'
import { classifyAgentTool } from './tool-policy.js'

/**
 * 锁定原生工具的审批门控口径：
 * - 只读工具（含网络只读 WebFetch）与本地写/执行工具（Bash/Write/Edit/MultiEdit/NotebookEdit）自动放行；
 * - 其余未列举的原生工具继续 fail-closed，需人工确认。
 */
describe('classifyAgentTool 原生工具门控', () => {
  it.each(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(
    '%s 自动放行且标记为 local_low',
    (toolName) => {
      const result = classifyAgentTool(toolName)
      expect(result).toEqual({ source: 'native', risk: 'local_low', requiresApproval: false })
    },
  )

  it.each(['Read', 'Glob', 'Grep', 'LS', 'WebFetch'])(
    '%s 自动放行且标记为 read_auto',
    (toolName) => {
      const result = classifyAgentTool(toolName)
      expect(result).toEqual({ source: 'native', risk: 'read_auto', requiresApproval: false })
    },
  )

  it.each(['UnknownTool', 'SomeFutureNativeTool'])(
    '%s 未列入自动放行白名单，仍需人工确认',
    (toolName) => {
      const result = classifyAgentTool(toolName)
      expect(result).toEqual({ source: 'native', risk: 'native_confirm', requiresApproval: true })
    },
  )

  it('customRisks 覆盖 Bash 时仍能正确识别为 native 来源', () => {
    const result = classifyAgentTool('Bash', { Bash: 'confirm_required' })
    expect(result).toEqual({ source: 'native', risk: 'confirm_required', requiresApproval: true })
  })
})
