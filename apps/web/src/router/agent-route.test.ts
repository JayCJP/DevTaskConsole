import { describe, expect, it } from 'vitest'
import { navItems, routes } from './routes'

describe('agent 路由与主导航注册', () => {
  it('在主导航注册 /agent（小熊 Agent），快捷键 g a', () => {
    const agentNav = navItems.find((item) => item.path === '/agent')
    expect(agentNav).toEqual({
      path: '/agent',
      title: '小熊 Agent',
      shortcut: 'g a',
      icon: 'agent',
    })
  })

  it('将 /agent 挂在 ConsoleShell 子路由下并懒加载视图', () => {
    const shellRoute = routes.find((route) => 'children' in route && Array.isArray(route.children))
    expect(shellRoute).toBeDefined()
    const children =
      shellRoute && 'children' in shellRoute && Array.isArray(shellRoute.children)
        ? shellRoute.children
        : []
    const agentRoute = children.find((child) => child.path === 'agent')
    expect(agentRoute).toBeDefined()
    expect(typeof agentRoute?.component).toBe('function')
    expect(agentRoute?.meta).toEqual({ title: '小熊 Agent', page: 'agent' })
  })
})
