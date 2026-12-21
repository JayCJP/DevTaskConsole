import type { PageKind } from './snapshot.js'

/** 会触发页面数据缓存失效的业务变更类别 */
export type PageChangeKind = 'workspace' | 'service' | 'cron'

/**
 * 唯一一份「变更类别 → 受影响页面集合」映射。
 * HTTP、MCP 与后台流程只声明业务变更类别，不各自维护页面清单。
 */
export const PAGE_INVALIDATION_MAP: Readonly<Record<PageChangeKind, readonly PageKind[]>> = {
  /** 工作区派生数据/绑定/需求变化：面向需求、流水线与实例的工作区上下文都受影响 */
  workspace: ['inbox', 'instances', 'crons'],
  /** 实例有效状态变化：实例页与依赖运行中服务的定时巡检页 */
  service: ['instances', 'crons'],
  /** 定时巡检有效变化：只影响定时巡检页 */
  cron: ['crons'],
}

/** 变更通知器：业务入口调用具名方法触发对应页面失效 */
export interface PageChangeNotifier {
  /** 工作区同步/绑定/需求发生变化后失效相关页面 */
  workspaceChanged: () => void
  /** 实例启停/注销/恢复后有效状态变化失效相关页面 */
  serviceChanged: () => void
  /** 定时巡检创建/修改/删除/续期/映射/派发或专属会话恢复变化失效相关页面 */
  cronChanged: () => void
}

/**
 * 创建页面变更通知器：把业务变更类别统一映射为页面缓存失效调用。
 * @param invalidate 页面缓存失效函数（接收页面列表）
 * @returns 变更通知器
 */
export function createPageChangeNotifier(
  invalidate: (...pages: PageKind[]) => void,
): PageChangeNotifier {
  const notify = (kind: PageChangeKind): void => {
    invalidate(...PAGE_INVALIDATION_MAP[kind])
  }
  return {
    workspaceChanged: () => notify('workspace'),
    serviceChanged: () => notify('service'),
    cronChanged: () => notify('cron'),
  }
}
