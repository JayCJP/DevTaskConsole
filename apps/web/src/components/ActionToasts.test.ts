import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import ActionToasts from './ActionToasts.vue'
import { useActionToasts } from '../composables/useActionToasts'

/** element-plus 全局注册，使 el-button 以真实组件渲染 */
const mountOptions = { global: { plugins: [ElementPlus] } }

/**
 * 渲染链探测器：把 composable 的响应式提示列表直接喂给 ActionToasts 组件，
 * 验证「notify → 提示列表 → DOM 撤销按钮 → 点击回调 → 提示关闭」全链路可用。
 */
describe('ActionToasts 撤销按钮渲染链路', () => {
  it('渲染带撤销动作的提示，点击后触发回调并关闭提示', async () => {
    const { toasts, notify, dismiss } = useActionToasts()
    const onAction = vi.fn()
    notify('已移出会话引用', 'success', { actionLabel: '撤销', onAction })
    const toastId = toasts.value[0]!.id

    const wrapper = mount(ActionToasts, {
      props: {
        actionToastItems: toasts.value,
        cronNotices: [],
      },
      attrs: {
        onDismissActionToast: (id: string) => dismiss(id),
      },
      ...mountOptions,
    })

    const undoButton = wrapper.find('.undo-toast-action')
    expect(undoButton.exists()).toBe(true)
    expect(undoButton.text()).toBe('撤销')

    await undoButton.trigger('click')
    expect(onAction).toHaveBeenCalledOnce()
    expect(toasts.value).toHaveLength(0)
    expect(wrapper.emitted('dismissActionToast')?.[0]).toEqual([toastId])
  })
})
