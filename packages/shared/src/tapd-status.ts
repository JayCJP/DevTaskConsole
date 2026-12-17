/**
 * TAPD 状态枚举的共享常量与类型定义。
 *
 * 数据来源：workspace 38260062 的工作流配置导出（tapd-status.json）。
 * 用途：让前后端用同一份「状态码 → 中文名 / 阶段分组 / 语义色 / 排序」映射，
 * 前端据此渲染语义色药丸，后端据此统一「已发布 / 已关闭」等判断口径。
 * 注意：group（流程阶段）与 tone（语义色）正交——例如「已发布」属 release 阶段，
 * 但用 neutral 灰色表达终态。
 */

/** 需求状态所属的流程阶段分组 */
export type TapdStoryStatusGroup =
  'planning' | 'design' | 'develop' | 'test' | 'release' | 'terminal'

/** 缺陷状态所属的流程阶段分组（简化为新建/处理中/已解决/已关闭四类） */
export type TapdBugStatusGroup = 'new' | 'active' | 'resolved' | 'closed'

/** 状态药丸的语义色，取值对应 apps/web/src/style.css 的 .tag-* 类 */
export type TapdStatusTone = 'info' | 'success' | 'warning' | 'danger' | 'neutral'

/**
 * 单个 TAPD 状态码的展示元信息。
 */
export interface TapdStatusMeta {
  /** TAPD 原始状态码，如 status_9 / developing / new */
  code: string
  /** 中文展示名，取自工作流配置的 NameAlias / status_map */
  label: string
  /** 流程阶段分组，未知新增状态可归 'other' */
  group: TapdStoryStatusGroup | TapdBugStatusGroup | 'other'
  /** 语义色药丸色调 */
  tone: TapdStatusTone
  /** 组内展示排序，取自工作流配置的 sort，未配置取 999 */
  sort: number
}

/**
 * 需求状态码 → 展示元信息。
 *
 * 完整覆盖 workspace 38260062 的 25 个状态：方案中、交互中、待评审、已评审、
 * 设计中、设计完成、待开发、开发中、待提测、已提测、测试中、修复中、测试通过、
 * 待验收、已验收、已发布、暂缓、已取消，以及预发布/线上验证系列。
 * 色值语义：蓝(#0D68FF)=info、方案中绿(#28AB80)=success、三灰(#7C8597)=neutral、
 * 暂缓=warning、已取消=danger。group 按流程阶段，tone 独立表达语义。
 */
export const STORY_STATUS_META: Readonly<Record<string, TapdStatusMeta>> = Object.freeze({
  status_4: { code: 'status_4', label: '方案中', group: 'planning', tone: 'success', sort: 1 },
  status_19: { code: 'status_19', label: '交互中', group: 'design', tone: 'info', sort: 2 },
  status_5: { code: 'status_5', label: '待评审', group: 'design', tone: 'info', sort: 3 },
  status_6: { code: 'status_6', label: '已评审', group: 'design', tone: 'info', sort: 4 },
  status_12: { code: 'status_12', label: '设计中', group: 'design', tone: 'info', sort: 5 },
  status_16: { code: 'status_16', label: '设计完成', group: 'design', tone: 'neutral', sort: 6 },
  status_13: { code: 'status_13', label: '待开发', group: 'develop', tone: 'info', sort: 7 },
  developing: { code: 'developing', label: '开发中', group: 'develop', tone: 'info', sort: 8 },
  status_14: {
    code: 'status_14',
    label: '待提测（开发完成）',
    group: 'develop',
    tone: 'info',
    sort: 9,
  },
  status_7: { code: 'status_7', label: '已提测', group: 'test', tone: 'info', sort: 10 },
  status_3: { code: 'status_3', label: '测试中', group: 'test', tone: 'info', sort: 11 },
  status_17: { code: 'status_17', label: '修复中', group: 'test', tone: 'info', sort: 12 },
  status_18: { code: 'status_18', label: '测试通过', group: 'test', tone: 'info', sort: 13 },
  status_15: { code: 'status_15', label: '待验收', group: 'release', tone: 'info', sort: 14 },
  status_8: {
    code: 'status_8',
    label: '已验收（待发布）',
    group: 'release',
    tone: 'info',
    sort: 15,
  },
  status_9: { code: 'status_9', label: '已发布', group: 'release', tone: 'neutral', sort: 16 },
  status_10: { code: 'status_10', label: '暂缓', group: 'terminal', tone: 'warning', sort: 17 },
  status_11: { code: 'status_11', label: '已取消', group: 'terminal', tone: 'danger', sort: 18 },
  status_20: { code: 'status_20', label: '待更新预发布', group: 'release', tone: 'info', sort: 19 },
  status_21: { code: 'status_21', label: '预发布测试中', group: 'release', tone: 'info', sort: 20 },
  status_22: { code: 'status_22', label: '预发布修复中', group: 'release', tone: 'info', sort: 21 },
  status_23: {
    code: 'status_23',
    label: '预发布测试通过',
    group: 'release',
    tone: 'info',
    sort: 22,
  },
  status_24: { code: 'status_24', label: '线上验证中', group: 'release', tone: 'info', sort: 23 },
  status_25: {
    code: 'status_25',
    label: '线上开发修复中',
    group: 'release',
    tone: 'info',
    sort: 24,
  },
  status_26: { code: 'status_26', label: '线上验证通过', group: 'release', tone: 'info', sort: 25 },
})

/**
 * 需求状态按 sort 升序排列的元信息列表，供分组展示与状态筛选下拉使用。
 */
export const STORY_STATUS_ORDER: ReadonlyArray<TapdStatusMeta> = Object.freeze(
  Object.values(STORY_STATUS_META).sort((a, b) => a.sort - b.sort),
)

/**
 * 缺陷状态码 → 展示元信息。
 *
 * 覆盖 TAPD 常见缺陷状态（new/in_progress/resolved/verified/reopened/rejected/closed）
 * 以及当前项目 bug 应用实际使用的 new/open/done/suspended。
 */
export const BUG_STATUS_META: Readonly<Record<string, TapdStatusMeta>> = Object.freeze({
  new: { code: 'new', label: '新', group: 'new', tone: 'warning', sort: 1 },
  waiting: { code: 'waiting', label: '等待', group: 'new', tone: 'warning', sort: 2 },
  open: { code: 'open', label: '打开', group: 'active', tone: 'danger', sort: 3 },
  in_progress: {
    code: 'in_progress',
    label: '接受/处理',
    group: 'active',
    tone: 'danger',
    sort: 4,
  },
  reopened: { code: 'reopened', label: '重新打开', group: 'active', tone: 'danger', sort: 5 },
  resolved: { code: 'resolved', label: '已解决', group: 'resolved', tone: 'success', sort: 6 },
  verified: { code: 'verified', label: '已验证', group: 'resolved', tone: 'success', sort: 7 },
  done: { code: 'done', label: '已完成', group: 'resolved', tone: 'success', sort: 8 },
  closed: { code: 'closed', label: '已关闭', group: 'closed', tone: 'success', sort: 9 },
  rejected: { code: 'rejected', label: '已拒绝', group: 'closed', tone: 'neutral', sort: 10 },
  suspended: { code: 'suspended', label: '挂起', group: 'closed', tone: 'neutral', sort: 11 },
})

/**
 * 视为「已发布」终态的需求状态码集合，供后端判断需求是否收敛。
 */
export const RELEASED_STATUS_CODES: ReadonlySet<string> = Object.freeze(new Set(['status_9']))

/**
 * 视为「已关闭 / 非未关闭」的缺陷状态码集合，供后端统计未关闭缺陷数。
 */
export const CLOSED_BUG_STATUS_CODES: ReadonlySet<string> = Object.freeze(
  new Set(['closed', 'verified', 'resolved', 'rejected']),
)
