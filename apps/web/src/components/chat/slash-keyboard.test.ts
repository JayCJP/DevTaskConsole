import { describe, expect, it } from 'vitest'
import { computed, defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { ElInput } from 'element-plus'
import SlashCommandMenu from './SlashCommandMenu.vue'
import { filterAvailableCommands } from '../../utils/slash-command'
import type { AcpAvailableCommand } from '../../utils/acp-events'

const COMMANDS: AcpAvailableCommand[] = [
  { name: 'clear', description: 'Clear' },
  { name: 'compact', description: 'Compact' },
  { name: 'code-review', description: 'Review' },
]

type MenuExposed = { handleKeydown: (e: KeyboardEvent) => boolean }

/**
 * 最小宿主：ElInput(textarea) + SlashCommandMenu，把输入框 keydown 转发给菜单。
 * 复现 InstancesView 的接线方式，验证键盘上下键能移动高亮。
 */
const Host = defineComponent({
  setup() {
    const text = ref('/')
    const menuRef = ref<InstanceType<typeof SlashCommandMenu> | null>(null)
    const matches = COMMANDS.map((command) => ({ command, rank: 0 as const }))
    function onKeydown(event: Event): void {
      menuRef.value?.handleKeydown(event as KeyboardEvent)
    }
    return () =>
      h('div', [
        h(SlashCommandMenu, { ref: menuRef, matches, query: '', open: true }),
        h(ElInput, {
          modelValue: text.value,
          'onUpdate:modelValue': (v: string) => (text.value = v),
          type: 'textarea',
          onKeydown,
        } as Record<string, unknown>),
      ])
  },
})

/** 读取当前高亮项的命令文本 */
function highlightedName(wrapper: ReturnType<typeof mount>): string {
  return wrapper.find('.slash-item.highlighted .slash-item-name').text()
}

describe('SlashCommandMenu 键盘上下键', () => {
  it('el-input 转发的 ArrowDown/ArrowUp 可移动高亮', async () => {
    const wrapper = mount(Host)
    await nextTick()
    const textarea = wrapper.find('textarea')
    expect(highlightedName(wrapper)).toContain('clear')

    await textarea.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')

    await textarea.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('code-review')

    await textarea.trigger('keydown', { key: 'ArrowUp' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')
  })

  it('keyup 触发父组件重算 matches（新数组引用）后高亮保持不动', async () => {
    // 真实链路：keydown 移动高亮 → keyup → onComposerCursorMove → syncSlashContext
    // 重新赋值 slashContext 对象 → slashMatches computed 产出新数组。
    // 若菜单在 props.matches 引用变化时无条件重置高亮，用户会看到「上下键无法移动」。
    const text = ref('/')
    const commands = ref(COMMANDS)
    const slashContext = ref<{ query: string } | null>({ query: '' })
    const matches = computed(() => {
      const context = slashContext.value
      if (!context) return []
      return filterAvailableCommands(commands.value, context.query)
    })
    const HostWithKeyup = defineComponent({
      setup() {
        const menuRef = ref<MenuExposed | null>(null)
        function onKeydown(event: Event): void {
          menuRef.value?.handleKeydown(event as KeyboardEvent)
        }
        function onKeyup(): void {
          slashContext.value = { query: '' }
        }
        return () =>
          h('div', [
            h(SlashCommandMenu, {
              ref: menuRef,
              matches: matches.value,
              query: slashContext.value?.query ?? '',
              open: true,
            }),
            h(ElInput, {
              modelValue: text.value,
              'onUpdate:modelValue': (v: string) => (text.value = v),
              type: 'textarea',
              onKeydown,
              onKeyup,
            } as Record<string, unknown>),
          ])
      },
    })
    const wrapper = mount(HostWithKeyup)
    await nextTick()
    const textarea = wrapper.find('textarea')

    await textarea.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')

    await textarea.trigger('keyup', { key: 'ArrowDown' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')
  })

  it('查询文本变化后高亮回到第一项', async () => {
    const matches = COMMANDS.map((command) => ({ command, rank: 0 as const }))
    const wrapper = mount(SlashCommandMenu, {
      props: { matches, query: '', open: true },
    })
    const handleKeydown = (wrapper.vm as unknown as MenuExposed).handleKeydown
    handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')

    await wrapper.setProps({ query: 'co' })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('clear')
  })

  it('候选数量缩减后越界高亮钳制到末尾项', async () => {
    const matches = COMMANDS.map((command) => ({ command, rank: 0 as const }))
    const wrapper = mount(SlashCommandMenu, {
      props: { matches, query: '', open: true },
    })
    const handleKeydown = (wrapper.vm as unknown as MenuExposed).handleKeydown
    handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await nextTick()
    expect(highlightedName(wrapper)).toContain('code-review')

    await wrapper.setProps({ matches: matches.slice(0, 2) })
    await nextTick()
    expect(highlightedName(wrapper)).toContain('compact')
  })
})
