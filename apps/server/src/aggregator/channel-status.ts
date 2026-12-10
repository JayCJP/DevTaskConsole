import type { ChannelState, ViewerIdentity } from '@devtask/shared'

/** 通道状态缓存有效期：8 小时，手动刷新（force）立即失效 */
export const CHANNEL_STATUS_TTL_MS = 8 * 60 * 60 * 1000

/** 通道键名：与前端 CHANNEL_CATALOG 一一对应 */
export const CHANNEL_STATUS_KEYS = [
  'tapd',
  'gitlab',
  'devops',
  'codebuddy',
  'crons',
  'localHarness',
  'agent',
] as const

/** 通道键联合类型 */
export type ChannelStatusKey = (typeof CHANNEL_STATUS_KEYS)[number]

/** 通道探针集合：每个探针只负责一条通道的状态判定 */
export interface ChannelStatusDeps {
  /** TAPD 连通性（tapd.checkConnection） */
  tapd: (fetchedAt: string) => Promise<ChannelState>
  /** GitLab 连通性 */
  gitlab: (fetchedAt: string) => Promise<ChannelState>
  /** DevOps 连通性 */
  devops: (fetchedAt: string) => Promise<ChannelState>
  /** 本机 CodeBuddy CLI 是否已安装 */
  codebuddy: (fetchedAt: string) => Promise<ChannelState>
  /** 定时任务数据源状态 */
  crons: (fetchedAt: string) => Promise<ChannelState>
  /** 本地 Harness 工作区扫描状态 */
  localHarness: (fetchedAt: string) => Promise<ChannelState>
  /** 小熊 Agent 凭证与模型就绪状态（可选，兼容既有 6 通道测试桩） */
  agent?: (fetchedAt: string) => Promise<ChannelState>
  /** 当前查看者身份（可选）；与通道状态一起缓存，避免重复识别 */
  viewer?: () => Promise<ViewerIdentity | undefined>
}

/** 缓存值：记录探测时间、通道状态与可选 viewer */
interface ChannelStatusCache {
  at: number
  fetchedAt: string
  channels: Record<string, ChannelState>
  viewer?: ViewerIdentity
}

/** 对外返回值：stale 为 true 表示来自缓存而非本次探测 */
export interface ChannelStatusResult {
  channels: Record<string, ChannelState>
  fetchedAt: string
  stale: boolean
  viewer?: ViewerIdentity
}

let cache: ChannelStatusCache | undefined
const dirtyKeys = new Set<ChannelStatusKey>()

/**
 * 标记单条通道缓存失效：下次读取通道状态时仅重测该通道，不触发其它昂贵远端探测。
 * @param key 需要刷新的通道键
 */
export function invalidateCachedChannel(key: ChannelStatusKey): void {
  if (!cache) return
  dirtyKeys.add(key)
}

/**
 * 读取通道状态：缓存有效时直接返回，force 或过期时并行重测所有通道。
 * 若单条本地通道被标记为脏（如修改小熊 Agent 配置后），仅局部重测该条通道。
 *
 * 探针由调用方注入（来自 snapshot.ts 已有的探测函数），本模块只负责缓存与编排，
 * 不重复实现任何通道探测逻辑，避免两份真相源。
 *
 * @param fetchedAt 本次请求时间（仅探测时使用）
 * @param force 是否强制重测并刷新缓存
 * @param deps 通道探针与可选 viewer 探针
 * @returns 通道状态、探测时间与是否来自缓存
 */
export async function loadChannelStatus(
  fetchedAt: string,
  force: boolean,
  deps: ChannelStatusDeps,
): Promise<ChannelStatusResult> {
  const now = Date.now()
  if (!force && cache && now - cache.at < CHANNEL_STATUS_TTL_MS) {
    if (dirtyKeys.size > 0) {
      const updated = { ...cache.channels }
      const pending = Array.from(dirtyKeys)
      dirtyKeys.clear()
      await Promise.all(
        pending.map(async (key) => {
          const probe = deps[key]
          if (probe) updated[key] = await probe(fetchedAt)
        }),
      )
      cache = { ...cache, channels: updated }
    }
    return {
      channels: cache.channels,
      fetchedAt: cache.fetchedAt,
      stale: true,
      ...(cache.viewer ? { viewer: cache.viewer } : {}),
    }
  }

  const [tapd, gitlab, devops, codebuddy, crons, localHarness, agent, viewer] = await Promise.all([
    deps.tapd(fetchedAt),
    deps.gitlab(fetchedAt),
    deps.devops(fetchedAt),
    deps.codebuddy(fetchedAt),
    deps.crons(fetchedAt),
    deps.localHarness(fetchedAt),
    deps.agent ? deps.agent(fetchedAt) : Promise.resolve(undefined),
    deps.viewer ? deps.viewer() : Promise.resolve(undefined),
  ])

  const channels: Record<string, ChannelState> = {
    tapd,
    gitlab,
    devops,
    codebuddy,
    crons,
    localHarness,
    ...(agent ? { agent } : {}),
  }
  dirtyKeys.clear()
  cache = {
    at: now,
    fetchedAt,
    channels,
    ...(viewer ? { viewer } : {}),
  }
  return { channels, fetchedAt, stale: false, ...(viewer ? { viewer } : {}) }
}

/**
 * 清空通道状态缓存，仅供测试隔离使用。
 */
export function resetChannelStatusCacheForTests(): void {
  cache = undefined
  dirtyKeys.clear()
}
