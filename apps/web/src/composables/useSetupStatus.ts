import { ref } from 'vue'
import { apiRequest } from '../api/client'

/**
 * 初始化状态检查：App 挂载时调用，未初始化时由调用方重定向到 /setup。
 * 白名单接口，无需 token；失败时保守按未初始化处理，避免半配置状态直接进入业务页。
 * @returns 初始化状态、错误与检查动作
 */
export function useSetupStatus() {
  /** 是否已完成初始化 */
  const initialized = ref(false)
  /** 检查失败时的错误信息 */
  const error = ref('')

  /**
   * 拉取 GET /api/v1/setup-status 并更新状态。
   * @returns 是否已完成初始化；失败时返回 false
   */
  async function check(): Promise<boolean> {
    error.value = ''
    try {
      const result = await apiRequest<{ initialized: boolean }>('/api/v1/setup-status')
      initialized.value = result.initialized === true
    } catch (cause) {
      initialized.value = false
      error.value = cause instanceof Error ? cause.message : '初始化状态检查失败。'
    }
    return initialized.value
  }

  return { initialized, error, check }
}
