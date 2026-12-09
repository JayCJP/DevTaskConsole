import { defineStore } from 'pinia'
import { ref } from 'vue'
import { snapshotSchema, type Snapshot } from '@devtask/shared'
import { apiRequest } from '../api/client'

export const useConsoleStore = defineStore('console', () => {
  const snapshot = ref<Snapshot | null>(null)
  const loading = ref(false)
  const error = ref('')
  const refreshedAt = ref('')
  /** 首次加载标记：用于区分“尚未加载”与“加载完成但确实没有数据” */
  const loaded = ref(false)
  /** 在途请求：按 force 分 key 去重，普通刷新与手动全量刷新互不吞掉 */
  const inflight = new Map<string, Promise<void>>()
  /** 已落地快照的时间戳：多请求并发时丢弃迟到的旧响应，避免覆盖刚同步的新数据 */
  let appliedSnapshotAt = ''

  /**
   * 拉取统一快照的内部实现。
   * @param force 是否全量强制重建（含 TAPD/连通性）
   * @param key inflight 去重键
   * @returns Promise<void>，失败信息写入 error 并保留上一次成功的快照
   */
  async function fetchSnapshot(force: boolean, key: string): Promise<void> {
    const existing = inflight.get(key)
    if (existing) return existing
    const task = (async () => {
      loading.value = true
      error.value = ''
      try {
        const query = force ? '?refresh=1' : ''
        const payload: unknown = await apiRequest(`/api/v1/snapshot${query}`)
        const parsed = snapshotSchema.parse(payload)
        // 不同 force 的请求可并发：只接受不早于已落地快照的响应
        if (parsed.snapshotAt < appliedSnapshotAt) return
        snapshot.value = parsed
        appliedSnapshotAt = parsed.snapshotAt
        refreshedAt.value = new Date().toISOString()
      } catch (cause) {
        error.value = cause instanceof Error ? cause.message : 'Snapshot request failed.'
        if (snapshot.value) {
          error.value = `${error.value} Showing the last successful snapshot.`
        }
      } finally {
        loading.value = false
        loaded.value = true
        inflight.delete(key)
      }
    })()
    inflight.set(key, task)
    return task
  }

  /**
   * 全量刷新快照（兼容原行为）。
   * @param force 为 true 时重建全部缓存段并刷新连通性（用户手动刷新时使用）
   * @returns Promise<void>
   */
  async function refresh(force = false): Promise<void> {
    await fetchSnapshot(force, `force:${force}`)
  }

  /**
   * 确保快照至少加载过一次。
   * 刷新页面或直接进入深链接时由页面调用，保证首屏有数据。
   * @returns Promise<void>
   */
  async function ensureLoaded(): Promise<void> {
    if (snapshot.value || loading.value) return
    await refresh()
  }

  /**
   * 退出登录时清空本地快照与请求状态。
   * 防止下一个登录者从内存态残留中看到上一个令牌拉取的数据。
   */
  function reset(): void {
    snapshot.value = null
    loading.value = false
    error.value = ''
    refreshedAt.value = ''
    loaded.value = false
    inflight.clear()
    appliedSnapshotAt = ''
  }

  return {
    snapshot,
    loading,
    error,
    refreshedAt,
    loaded,
    refresh,
    ensureLoaded,
    reset,
  }
})
