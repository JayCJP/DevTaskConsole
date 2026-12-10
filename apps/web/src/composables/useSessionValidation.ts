import { ApiError, apiRequest, clearConsoleToken, readConsoleToken } from '../api/client'

/**
 * 刷新页面后的会话恢复校验。
 *
 * 必须用一个「服务端会校验 token」的接口判定，不能用 /api/v1/health 白名单接口：
 * 后者无 token 校验，只要 localStorage 残留任意 token 就会误进主界面，
 * 随后所有业务请求 401。这里选 GET /api/v1/setup-config：已初始化时路由内部
 * 调用 requireCurrentToken，旧密码/重置后的令牌会得到 401。
 *
 * 返回值仅在接口成功时为 true；401 时清除本地令牌；其他错误保留令牌，
 * 由调用方决定是否展示错误信息（服务暂时不可达不等于会话失效）。
 *
 * @returns Promise<boolean> 会话是否有效（有效时调用方才置 authenticated）
 */
export async function useSessionValidation(): Promise<boolean> {
  const savedToken = readConsoleToken()
  if (!savedToken) return false
  try {
    await apiRequest('/api/v1/setup-config')
    return true
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) {
      clearConsoleToken()
      return false
    }
    return false
  }
}
