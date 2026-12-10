/**
 * 会话恢复判定：仅在「完成初始化页提交后离开 /setup」时重新校验本地会话。
 *
 * App 的 onMounted 启动守卫在未初始化时会提前返回，不执行 validateSession；
 * SetupView 保存 token 后跳进业务页时 authenticated 仍为 false，会错误地落到登录页。
 * 该判定供路由 watch 使用，让从初始化页进入业务页的用户无感恢复登录态。
 */

/**
 * 判断路由是否因完成初始化而从 /setup 进入业务页，需要重新校验本地会话。
 * @param fromPath 变化前的路由路径
 * @param toPath 变化后的路由路径
 * @returns 为 true 时调用方应重新执行会话校验
 */
export function shouldRevalidateAfterSetup(fromPath: string, toPath: string): boolean {
  return fromPath === '/setup' && toPath !== '/setup'
}
