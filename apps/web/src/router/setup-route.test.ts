import { describe, expect, it } from 'vitest'
import { setupRoute } from './routes'

describe('setup 路由', () => {
  it('存在独立的 /setup 路由，不嵌在 ConsoleShell 下', () => {
    expect(setupRoute.path).toBe('/setup')
    expect(typeof setupRoute.component).toBe('function')
    expect('children' in setupRoute).toBe(false)
    expect(setupRoute.meta).toMatchObject({ standalone: true, title: '初始化配置' })
  })
})
