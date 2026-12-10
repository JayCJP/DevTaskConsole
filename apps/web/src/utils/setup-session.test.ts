import { describe, expect, it } from 'vitest'
import { shouldRevalidateAfterSetup } from './setup-session'

describe('shouldRevalidateAfterSetup', () => {
  it('从 /setup 跳到业务页时返回 true（初始化完成后恢复会话）', () => {
    expect(shouldRevalidateAfterSetup('/setup', '/inbox')).toBe(true)
    expect(shouldRevalidateAfterSetup('/setup', '/tools')).toBe(true)
  })

  it('从设置页入口 /setup?from=settings 保存后回 /tools 也返回 true', () => {
    // watch 监听的是 route.path，查询参数不计入；path 仍是 /setup
    expect(shouldRevalidateAfterSetup('/setup', '/tools')).toBe(true)
  })

  it('其它路由变化不触发重复校验', () => {
    expect(shouldRevalidateAfterSetup('/inbox', '/setup')).toBe(false)
    expect(shouldRevalidateAfterSetup('/inbox', '/board')).toBe(false)
    expect(shouldRevalidateAfterSetup('/setup', '/setup')).toBe(false)
  })
})
