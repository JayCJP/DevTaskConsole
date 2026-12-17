import {
  BUG_STATUS_META,
  STORY_STATUS_META,
  type TapdStatusMeta,
  type TapdStatusTone,
} from '@devtask/shared'

/** 状态类别：story 需求 / bug 缺陷 */
export type TapdStatusKind = 'story' | 'bug'

/** 解析后的状态展示信息 */
export interface ResolvedTapdStatus {
  /** 最终展示文本（优先入参中文名，其次映射表中文名，最后原始 code） */
  text: string
  /** 语义色药丸色调 */
  tone: TapdStatusTone
  /** 流程阶段分组；未知状态为 'other' */
  group: TapdStatusMeta['group']
  /** 展示排序；未知状态为 999 */
  sort: number
}

/**
 * 阶段分组的中文短标签，用于药丸上可选的分组提示。
 */
export const TAPD_GROUP_LABELS: Readonly<Record<TapdStatusMeta['group'], string>> = Object.freeze({
  planning: '方案',
  design: '设计',
  develop: '开发',
  test: '测试',
  release: '发布',
  terminal: '终止',
  new: '新建',
  active: '处理中',
  resolved: '已解决',
  closed: '已关闭',
  other: '其它',
})

/**
 * 把 TAPD 状态码 / 中文名解析为统一的展示元信息。
 *
 * 展示文本优先级：调用方传入的 label（TAPD 实时中文名）> 共享表内置中文名 > 原始 code。
 * 未知 code 回退为 info 色调 + other 分组 + 排序 999，保证数据缺失时也能正常渲染。
 *
 * @param code TAPD 原始状态码，如 status_9 / developing / reopened
 * @param label TAPD 工作流返回的中文状态名（可选，优先展示）
 * @param kind 状态类别，story 需求或 bug 缺陷，默认 story
 * @returns 解析后的 { text, tone, group, sort }
 */
export function resolveTapdStatus(
  code?: string,
  label?: string,
  kind: TapdStatusKind = 'story',
): ResolvedTapdStatus {
  const trimmedCode = code?.trim() ?? ''
  const trimmedLabel = label?.trim() ?? ''
  const table = kind === 'bug' ? BUG_STATUS_META : STORY_STATUS_META
  const meta: TapdStatusMeta | undefined = trimmedCode ? table[trimmedCode] : undefined

  // 未知状态：仍展示调用方给的中文名或原始 code，色调取 info 作为中性兜底
  if (!meta) {
    return {
      text: trimmedLabel || trimmedCode || '未知',
      tone: 'info',
      group: 'other',
      sort: 999,
    }
  }

  return {
    text: trimmedLabel || meta.label,
    tone: meta.tone,
    group: meta.group,
    sort: meta.sort,
  }
}

/**
 * 取某个状态元信息的中文阶段分组名（用于 showGroup 药丸后缀）。
 * @param group TapdStatusMeta 的分组值
 * @returns 分组中文名，未知分组返回 '其它'
 */
export function tapdStatusGroupLabel(group: TapdStatusMeta['group']): string {
  return TAPD_GROUP_LABELS[group] ?? '其它'
}
