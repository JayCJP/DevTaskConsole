import { computed, ref } from 'vue'
import { channelStateSchema, type ChannelState } from '@devtask/shared'
import { apiRequest } from '../api/client'
import { CHANNEL_CATALOG } from '../utils/channels'

/** 通道行的展示状态：接口未返回时为加载中/失败，返回后为就绪或确实未检测 */
export type ChannelRowStatus = 'loading' | 'error' | 'ready' | 'missing'

/** 通道行的展示结构，供设置页模板直接使用 */
export interface ChannelRow {
  key: string
  label: string
  purpose: string
  status: ChannelRowStatus
  channel?: ChannelState
}

/** 通道接口响应结构 */
interface ChannelStatusResponse {
  channels: Record<string, ChannelState>
  fetchedAt: string
  stale: boolean
}

/** 跨组件通知通道状态已变更的事件名（例如配置页保存小熊 Agent 配置后通知顶栏刷新） */
export const CHANNELS_UPDATED_EVENT = 'devtask:channels-updated'

/**
 * 通知顶栏等其他挂载点重新拉取 `/api/v1/channels`。
 */
export function notifyChannelsUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CHANNELS_UPDATED_EVENT))
  }
}

/**
 * 读取独立通道状态接口的轻量 composable。
 *
 * 设置页只读 `/api/v1/channels`（8 小时服务端缓存），不再因刷新页面而重复探测 7 个通道；
 * 「重新检测」通过 refresh=1 强制后端重测并刷新缓存。
 *
 * @returns 7 通道行、加载/错误状态与加载/重新检测动作
 */
export function useChannelStatus() {
  const channels = ref<Record<string, ChannelState>>({})
  const fetchedAt = ref('')
  const stale = ref(false)
  const loading = ref(false)
  const error = ref('')
  /** 是否至少成功加载过一次：区分「首屏未返回」与「接口返回后确实缺失」 */
  const loaded = ref(false)

  /**
   * 按 CHANNEL_CATALOG 顺序构造展示行。
   *
   * 首屏接口未返回前标记为 loading/error，避免把「尚未探测」误显示为「未检测」；
   * 接口返回后按真实结果标记 ready/missing。未知通道追加在末尾。
   */
  const channelRows = computed<ChannelRow[]>(() => {
    const present = channels.value
    const statusOf = (channel?: ChannelState): ChannelRowStatus => {
      // 首次请求未返回前不判定通道缺失：要么在加载，要么首次请求失败
      if (!loaded.value) return error.value ? 'error' : 'loading'
      return channel ? 'ready' : 'missing'
    }
    const known = CHANNEL_CATALOG.map((entry) => {
      const channel = present[entry.key]
      return {
        key: entry.key,
        label: entry.label,
        purpose: entry.purpose,
        status: statusOf(channel),
        ...(channel ? { channel } : {}),
      }
    })
    const extra = Object.entries(present)
      .filter(([key]) => !CHANNEL_CATALOG.some((entry) => entry.key === key))
      .map(([key, channel]) => ({
        key,
        label: key,
        purpose: '',
        status: statusOf(channel),
        channel,
      }))
    return [...known, ...extra]
  })

  /** 接口已返回后，任一已知通道不可用或确实未检测；加载中/失败不参与此判定 */
  const channelUnavailable = computed(() =>
    channelRows.value.some(
      (row) => loaded.value && (row.status === 'missing' || (row.channel && !row.channel.ok)),
    ),
  )

  /**
   * 从后端读取通道状态。
   * @param force 是否强制重测（对应 ?refresh=1）
   * @returns Promise<void>，错误写入 error
   */
  async function load(force = false): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const result: unknown = await apiRequest(
        force ? '/api/v1/channels?refresh=1' : '/api/v1/channels',
      )
      const parsed = parseResponse(result)
      channels.value = parsed.channels
      fetchedAt.value = parsed.fetchedAt
      stale.value = parsed.stale
      loaded.value = true
    } catch (cause) {
      channels.value = {}
      error.value = cause instanceof Error ? cause.message : '通道状态加载失败。'
      // 首次失败保持 loaded=false，让各行显示 error 态而非「未检测」
    } finally {
      loading.value = false
    }
  }

  /**
   * 强制重测 7 通道并刷新缓存。
   * @returns Promise<void>
   */
  async function refresh(): Promise<void> {
    await load(true)
  }

  return {
    channels,
    fetchedAt,
    stale,
    loading,
    loaded,
    error,
    channelRows,
    channelUnavailable,
    load,
    refresh,
  }
}

/** 校验通道接口响应，失败时抛出以便 load 统一处理 */
function parseResponse(result: unknown): ChannelStatusResponse {
  if (typeof result !== 'object' || result === null) throw new Error('通道状态响应格式错误。')
  const record = result as Record<string, unknown>
  if (typeof record.fetchedAt !== 'string' || typeof record.stale !== 'boolean') {
    throw new Error('通道状态响应格式错误。')
  }
  const rawChannels = record.channels
  if (typeof rawChannels !== 'object' || rawChannels === null) {
    throw new Error('通道状态响应格式错误。')
  }
  const channels: Record<string, ChannelState> = {}
  for (const [key, value] of Object.entries(rawChannels)) {
    const parsed = channelStateSchema.safeParse(value)
    if (parsed.success) channels[key] = parsed.data
  }
  return { channels, fetchedAt: record.fetchedAt, stale: record.stale }
}
