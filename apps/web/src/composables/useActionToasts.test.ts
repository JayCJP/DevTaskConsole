import { afterEach, describe, expect, it, vi } from 'vitest'
import { useActionToasts } from './useActionToasts'

afterEach(() => {
  vi.useRealTimers()
})

describe('useActionToasts', () => {
  it('adds a toast and removes it after the lifetime', () => {
    vi.useFakeTimers()
    const { toasts, notify } = useActionToasts()

    notify('已暂停实例「demo」', 'success')

    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]).toMatchObject({ kind: 'success', message: '已暂停实例「demo」' })

    vi.advanceTimersByTime(8_000)
    expect(toasts.value).toHaveLength(0)
  })

  it('keeps failure toasts distinguishable and supports manual dismiss', () => {
    vi.useFakeTimers()
    const { toasts, notify, dismiss } = useActionToasts()

    notify('暂停实例失败：HTTP 500', 'error')
    notify('已重启实例「demo」', 'success')

    expect(toasts.value.map((toast) => toast.kind)).toEqual(['error', 'success'])

    dismiss(toasts.value[0]?.id ?? '')
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.kind).toBe('success')
  })

  it('supports an optional undo action and dismisses the toast when it runs', () => {
    vi.useFakeTimers()
    const { toasts, notify, runToastAction } = useActionToasts()
    const onAction = vi.fn()

    notify('已移出会话引用', 'success', { actionLabel: '撤销', onAction })

    expect(toasts.value[0]?.actionLabel).toBe('撤销')
    expect(toasts.value[0]?.onAction).toBe(onAction)

    runToastAction(toasts.value[0]!)
    expect(onAction).toHaveBeenCalledOnce()
    expect(toasts.value).toHaveLength(0)
  })

  it('keeps backward compatibility when no undo action is provided', () => {
    vi.useFakeTimers()
    const { toasts, notify } = useActionToasts()

    notify('已暂停实例', 'success')

    expect(toasts.value[0]?.actionLabel).toBeUndefined()
    expect(toasts.value[0]?.onAction).toBeUndefined()
  })

  it('gives undo toasts a longer lifetime than ordinary toasts', () => {
    vi.useFakeTimers()
    const { toasts, notify } = useActionToasts()

    notify('普通提示', 'success')
    notify('可撤销提示', 'success', { actionLabel: '撤销', onAction: vi.fn() })

    expect(toasts.value).toHaveLength(2)
    vi.advanceTimersByTime(8_000)
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.message).toBe('可撤销提示')

    vi.advanceTimersByTime(7_000)
    expect(toasts.value).toHaveLength(0)
  })
})
