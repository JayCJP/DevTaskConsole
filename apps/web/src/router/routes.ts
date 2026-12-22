import ConsoleShell from '../views/ConsoleShell.vue'

/** 各页面视图的懒加载映射，按 navItems.icon 取值 */
const views: Record<string, () => Promise<unknown>> = {
  inbox: () => import('../views/InboxView.vue'),
  board: () => import('../views/BoardView.vue'),
  instances: () => import('../views/InstancesView.vue'),
  crons: () => import('../views/CronsView.vue'),
  releases: () => import('../views/ReleasesView.vue'),
  agent: () => import('../views/AgentView.vue'),
  tools: () => import('../views/ToolsView.vue'),
}

/** 主导航项，顺序与侧边栏一致 */
export const navItems = [
  { path: '/inbox', title: '收件箱', shortcut: 'g i', icon: 'inbox' },
  { path: '/board', title: '需求', shortcut: 'g d', icon: 'board' },
  { path: '/instances', title: 'WorkBuddy', shortcut: 'g c', icon: 'instances' },
  { path: '/crons', title: '定时', shortcut: 'g t', icon: 'crons' },
  { path: '/releases', title: '发布', shortcut: 'g r', icon: 'releases' },
  { path: '/agent', title: '小熊 Agent', shortcut: 'g a', icon: 'agent' },
] as const

/**
 * 初始化页路由：独立布局，不挂 ConsoleShell（此时尚无登录态与共享上下文）。
 */
export const setupRoute = {
  path: '/setup',
  component: () => import('../views/SetupView.vue'),
  meta: { standalone: true, title: '初始化配置' },
}

/** 应用路由表：未初始化时由 App 守卫 replace 到 /setup */
export const routes = [
  { path: '/', redirect: '/inbox' },
  setupRoute,
  {
    path: '/',
    component: ConsoleShell,
    children: [
      ...navItems.map((item) => ({
        path: item.path.slice(1),
        component: views[item.icon],
        meta: { title: item.title, page: item.icon },
      })),
      { path: 'tools', component: views.tools, meta: { title: '连接与配置', page: 'tools' } },
    ],
  },
]
