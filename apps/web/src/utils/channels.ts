import type { ChannelState } from '@devtask/shared'

/**
 * 已知数据通道的展示顺序与中文名。
 * 快照里完全没有该 key 时仍然要列出来并标注「未检测」，
 * 否则用户看到的是一句兜底话，而不是「哪条通道没接」。
 */
export const CHANNEL_CATALOG = [
  { key: 'tapd', label: 'TAPD', purpose: '需求与缺陷' },
  { key: 'gitlab', label: 'GitLab', purpose: '合并请求' },
  { key: 'devops', label: 'DevOps', purpose: '构建与部署' },
  { key: 'codebuddy', label: 'CodeBuddy', purpose: '实例与轮次' },
  { key: 'crons', label: '定时任务', purpose: 'scheduled_tasks.json' },
  { key: 'localHarness', label: '本地 Harness', purpose: 'e2e-state 与工作区' },
  { key: 'agent', label: '小熊 Agent', purpose: '对话编排与模型' },
] as const

/** 已知通道 key 列表，供顶栏连接状态与工具页共用 */
export const KNOWN_CHANNEL_KEYS: readonly string[] = CHANNEL_CATALOG.map((entry) => entry.key)

/**
 * 判断顶栏连接状态是否应显示告警。
 * 快照未加载、全局错误、任一已知通道失败或缺失，都按需检查处理，
 * 避免出现「看板报错、顶栏却写连接正常」的矛盾。
 *
 * @param channels 快照或通道接口中的通道状态
 * @param hasGlobalError 是否已有全局错误
 * @returns 任一已知通道不可用时返回 true
 */
export function hasChannelWarning(
  channels: Record<string, { ok: boolean } | undefined> | undefined,
  hasGlobalError: boolean,
): boolean {
  if (hasGlobalError || !channels) return true
  return KNOWN_CHANNEL_KEYS.some((key) => !channels[key]?.ok)
}

/**
 * 格式化小熊 Agent 通道的摘要信息（凭证来源、生效模型与网络环境）。
 * @param channel agent 通道状态
 * @returns 面向开发者的可读摘要文本
 */
export function formatAgentChannelSummary(channel: ChannelState): string {
  if (!channel.ok) return channel.error || '小熊 Agent 未配置 CODEBUDDY_API_KEY。'
  const parts: string[] = []
  const source = channel.meta?.source
  if (source === 'settings') parts.push('来源：配置表')
  else if (source === 'env') parts.push('来源：环境变量')
  else parts.push('已配置凭证')

  const model = channel.meta?.model?.trim()
  parts.push(model ? `模型：${model}` : '默认模型')

  const internetEnv = channel.meta?.internetEnv
  if (internetEnv === '') parts.push('海外版')
  else if (internetEnv) parts.push(`环境：${internetEnv}`)
  return parts.join(' · ')
}
