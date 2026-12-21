import { onUnmounted, ref } from 'vue'

/** 操作结果提示 */
export interface ActionToast {
  /** 提示 ID */
  id: string
  /** 展示文案 */
  message: string
  /** 成功或失败，决定配色与图标语义 */
  kind: 'success' | 'error'
  /** 可选撤销按钮文案；提供 `onAction` 时用于展示一次可逆操作 */
  actionLabel?: string
  /** 可选撤销动作；点击撤销按钮时触发，触发后自动关闭该提示 */
  onAction?: () => void
}

/** 普通提示自动消失时间（毫秒） */
const toastLifetimeMs = 8_000
/** 携带撤销动作的提示自动消失时间（毫秒）：留出更充足的可点击窗口 */
const undoToastLifetimeMs = 15_000

/**
 * 通用的操作结果提示。
 * 用于「暂停/重启/删除」这类没有后续表单的写操作：
 * 成功与失败都给出明确反馈，避免用户只能看到按钮 loading 一闪。
 * @returns 提示列表、新增与关闭方法
 */
export function useActionToasts() {
  /** 当前提示，最新的在最后（右下角向上堆叠） */
  const toasts = ref<ActionToast[]>([])
  /** 各提示的自动消失定时器 */
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 提示序号 */
  let sequence = 0

  /**
   * 关闭一条提示并清理它的定时器。
   * @param id 提示 ID
   */
  function dismiss(id: string): void {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
    toasts.value = toasts.value.filter((toast) => toast.id !== id)
  }

  /**
   * 新增一条提示：普通提示 8 秒后自动消失，带撤销动作的提示 15 秒后消失。
   * @param message 展示文案
   * @param kind 成功或失败
   * @param options 可选撤销动作（文案与回调）；不传时行为与旧版一致
   */
  function notify(
    message: string,
    kind: ActionToast['kind'],
    options?: { actionLabel?: string; onAction?: () => void },
  ): void {
    sequence += 1
    const id = `action-toast-${sequence}`
    toasts.value = [
      ...toasts.value,
      {
        id,
        message,
        kind,
        ...(options?.onAction
          ? { actionLabel: options.actionLabel, onAction: options.onAction }
          : {}),
      },
    ]
    const lifetime = options?.onAction ? undoToastLifetimeMs : toastLifetimeMs
    const timer = setTimeout(() => dismiss(id), lifetime)
    timers.set(id, timer)
  }

  /**
   * 执行提示上的撤销动作并关闭提示。
   * @param toast 携带撤销动作的目标提示
   */
  function runToastAction(toast: ActionToast): void {
    dismiss(toast.id)
    toast.onAction?.()
  }

  onUnmounted(() => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  })

  return { toasts, notify, dismiss, runToastAction }
}
