<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ChatDotRound,
  DArrowLeft,
  DArrowRight,
  Grid,
  MessageBox,
  Monitor,
  Moon,
  Promotion,
  Search,
  Setting,
  Sunny,
  SwitchButton,
  Timer,
} from '@element-plus/icons-vue'
import { apiRequest, clearConsoleToken, readConsoleToken, saveConsoleToken } from './api/client'
import { navItems } from './router'
import { CHANNELS_UPDATED_EVENT, useChannelStatus } from './composables/useChannelStatus'
import { useConsoleStore } from './stores/console'
import { CHANNEL_CATALOG, formatAgentChannelSummary, hasChannelWarning } from './utils/channels'
import { useSetupStatus } from './composables/useSetupStatus'
import { useSessionValidation } from './composables/useSessionValidation'
import { shouldRevalidateAfterSetup } from './utils/setup-session'

const router = useRouter()
const route = useRoute()
const store = useConsoleStore()
/** 顶栏连接状态读独立通道接口（8 小时缓存），不再等整份快照返回 */
const channelStatus = useChannelStatus()
/** 初始化状态：挂载时先检查，未初始化则跳转 /setup */
const setupStatus = useSetupStatus()
const icons = {
  inbox: MessageBox,
  board: Grid,
  instances: Monitor,
  crons: Timer,
  releases: Promotion,
  agent: ChatDotRound,
}
const token = ref('')
const authenticated = ref(false)
/**
 * 会话校验中：本地已有令牌时需要异步请求服务端确认有效性。
 * 此期间渲染空白占位，避免默认落入登录卡片再被切走造成「闪一下登录页」。
 * 无令牌时初始为 false，直接进入登录页。
 */
const sessionPending = ref(Boolean(readConsoleToken()))
const loginError = ref('')
const commandOpen = ref(false)
const commandQuery = ref('')
const commandInput = ref<HTMLInputElement | null>(null)
const darkMode = ref(localStorage.getItem('devtask-theme') !== 'light')
/** 左侧菜单是否收起（图标模式）；本地持久化，刷新与重开页面保持一致 */
const navCollapsed = ref(localStorage.getItem('devtask-nav-collapsed') === '1')
const pendingG = ref(false)
let pendingGTimeout: ReturnType<typeof setTimeout> | undefined

const commandItems = computed(() => {
  const query = commandQuery.value.trim().toLocaleLowerCase()
  return navItems.filter(
    (item) => !query || item.title.toLocaleLowerCase().includes(query) || item.path.includes(query),
  )
})
const pageTitle = computed(() => String(route.meta.title ?? 'DevTask Console'))
/** 初始化页独立渲染：此时尚无登录态，不能落入登录卡片或 ConsoleShell */
const showSetup = computed(() => route.path === '/setup')
/**
 * 顶栏连接状态。
 * 数据来自独立通道接口 /api/v1/channels（8 小时缓存），与快照聚合解耦，
 * 刷新页面时不再因为等快照而先闪一段「尚未加载快照」。
 * 通道未加载完成前不判定告警；接口已返回后任一已知通道失败或缺失才告警。
 * 快照失败仍独立提示，避免出现「看板报错、顶栏却写连接正常」的矛盾。
 */
const connectionWarning = computed(
  () =>
    Boolean(channelStatus.error.value || store.error) ||
    (channelStatus.loaded.value && hasChannelWarning(channelStatus.channels.value, false)),
)
/** 顶栏状态的说明文案，供 title 与无障碍标签使用 */
const connectionLabel = computed(() => {
  if (store.error) return '快照加载失败'
  if (channelStatus.error.value) return '连接检查失败'
  if (!channelStatus.loaded.value) {
    return channelStatus.loading.value ? '正在检查连接…' : '尚未加载快照'
  }
  return connectionWarning.value ? '需检查连接' : '连接正常'
})
/** 顶栏连接提示悬浮详情：点名异常通道（含小熊 Agent）或展示当前小熊 Agent 模型状态 */
const connectionTooltip = computed(() => {
  if (store.error) return `快照加载失败：${store.error}`
  if (channelStatus.error.value) return `连接检查失败：${channelStatus.error.value}`
  if (!channelStatus.loaded.value) return connectionLabel.value
  const failed = CHANNEL_CATALOG.filter((entry) => !channelStatus.channels.value[entry.key]?.ok)
  if (failed.length > 0) {
    return `以下通道需检查：${failed.map((entry) => entry.label).join('、')}`
  }
  const agent = channelStatus.channels.value.agent
  return agent
    ? `全部 ${CHANNEL_CATALOG.length} 条通道正常 · 小熊 Agent（${formatAgentChannelSummary(agent)}）`
    : `全部 ${CHANNEL_CATALOG.length} 条通道正常`
})
const shortcutLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'

/**
 * 使用初始化时设置的密码登录控制台。
 * 密码同时作为访问凭据写入 localStorage；页面数据由各页面挂载后按接口加载，不再拉全量快照。
 * @returns Promise<void>，失败时把错误写入 loginError
 */
async function login(): Promise<void> {
  loginError.value = ''
  try {
    await apiRequest('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token: token.value.trim() }),
    })
    saveConsoleToken(token.value.trim())
    authenticated.value = true
  } catch (cause) {
    loginError.value = cause instanceof Error ? cause.message : 'Authentication failed.'
  }
}

/**
 * 刷新页面后恢复登录态。
 * 用需要 token 校验的 setup-config 判定会话有效性：只有接口成功才置 authenticated，
 * 避免残留的旧 token（改密/重置后）凭无校验的 health 接口误入主界面。
 * 401 时清理本地令牌，落到登录页；其他错误保留令牌，由页面接口自行报错。
 * @returns Promise<void>
 */
async function validateSession(): Promise<void> {
  try {
    const valid = await useSessionValidation()
    // 只有服务端确认令牌有效才进入主界面；401（令牌已失效）会由 composable 清除本地令牌
    authenticated.value = valid
  } finally {
    // 无论成功失败都结束挂起态：成功进主界面，失败落登录页
    sessionPending.value = false
  }
}

function openCommand(): void {
  commandOpen.value = true
  commandQuery.value = ''
  void nextTick(() => commandInput.value?.focus())
}

function navigateTo(path: string): void {
  commandOpen.value = false
  void router.push(path)
}

/**
 * 把当前主题同时写入 data-theme 与 .dark 类。
 * data-theme 驱动本项目的语义令牌，.dark 类驱动 Element Plus 内置的暗色变量，
 * 两者同时存在才能保证弹窗、下拉等 EP 组件与页面主题一致。
 * @param dark 是否为暗色主题
 */
function applyTheme(dark: boolean): void {
  const root = document.documentElement
  root.dataset.theme = dark ? 'dark' : 'light'
  root.classList.toggle('dark', dark)
}

function toggleTheme(): void {
  darkMode.value = !darkMode.value
  localStorage.setItem('devtask-theme', darkMode.value ? 'dark' : 'light')
  applyTheme(darkMode.value)
}

/**
 * 切换左侧菜单的收起/展开状态，并写入 localStorage。
 * @returns 无返回值
 */
function toggleNav(): void {
  navCollapsed.value = !navCollapsed.value
  localStorage.setItem('devtask-nav-collapsed', navCollapsed.value ? '1' : '0')
}

/**
 * 退出登录：清除本地令牌与内存中的快照，回到登录界面。
 * 令牌为本机控制台访问凭据，校验在服务端完成，因此前端清理即可生效；
 * 同步重置 store 防止残留数据被下一个登录者看到。
 */
function logout(): void {
  clearConsoleToken()
  store.reset()
  token.value = ''
  loginError.value = ''
  authenticated.value = false
  commandOpen.value = false
}

function onKeydown(event: KeyboardEvent): void {
  const target = event.target
  const editing =
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    openCommand()
    return
  }
  if (event.key === 'Escape' && commandOpen.value) {
    commandOpen.value = false
    return
  }
  if (editing || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === '/') {
    event.preventDefault()
    openCommand()
    return
  }
  if (pendingG.value) {
    const item = navItems.find((navItem) => navItem.shortcut.endsWith(event.key.toLowerCase()))
    pendingG.value = false
    if (pendingGTimeout) clearTimeout(pendingGTimeout)
    if (item) navigateTo(item.path)
    return
  }
  if (event.key.toLowerCase() === 'g') {
    pendingG.value = true
    pendingGTimeout = setTimeout(() => {
      pendingG.value = false
    }, 800)
  } else if (event.key.toLowerCase() === 't') {
    toggleTheme()
  }
}

// 不做快照定时自动刷新：每次刷新都会触发后端聚合 TAPD/GitLab/DevOps，
// 既消耗上游接口配额（TAPD 易触发 429），也会把用户正在看的状态刷掉。
// 数据只在登录、进入页面、手动点「刷新/重新检测/重试」以及写操作完成后更新。

/**
 * 启动守卫：先检查初始化状态，未完成则跳转初始化页并停止后续业务加载。
 * 已在 /setup 页时不重复跳转，避免自我重定向循环。
 * @returns Promise<void>
 */
async function guardSetup(): Promise<void> {
  try {
    const initialized = await setupStatus.check()
    if (!initialized) {
      if (route.path !== '/setup') await router.replace('/setup')
      return
    }
    if (route.path === '/setup' && route.query.from !== 'settings') {
      // 已初始化且非设置页入口：回主界面，避免重复初始化
      await router.replace('/inbox')
      return
    }
  } catch {
    // check 内部已记录错误；接口不可达时仍继续加载页面，由页面自身展示错误
  }
  // 顶栏连接状态走独立接口，命中服务端缓存时毫秒级返回，不与快照聚合互相等待
  void channelStatus.load()
  void validateSession()
}

// 完成初始化后从 /setup 进入业务页时，onMounted 的启动守卫早已提前返回、
// 没有恢复登录态；SetupView 已同步写入本地 token，这里重新校验让会话无感生效。
// validateSession 幂等，重复调用只会依据服务端校验结果刷新 authenticated。
watch(
  () => route.path,
  (toPath, fromPath) => {
    if (shouldRevalidateAfterSetup(fromPath, toPath)) void validateSession()
  },
)

function onChannelsUpdated(): void {
  void channelStatus.load()
}

onMounted(() => {
  applyTheme(darkMode.value)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)
  void guardSetup()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener(CHANNELS_UPDATED_EVENT, onChannelsUpdated)
  if (pendingGTimeout) clearTimeout(pendingGTimeout)
})
</script>

<template>
  <RouterView v-if="showSetup" />
  <!-- 会话校验挂起：本地有令牌但尚未确认有效性。渲染同背景占位，避免闪登录页 -->
  <div v-else-if="sessionPending" class="session-pending" />
  <div v-else-if="!authenticated" class="login-screen">
    <form class="login-card" @submit.prevent="login">
      <div class="brand-mark">DT</div>
      <div>
        <h1>DevTask Console</h1>
        <p class="muted">输入初始化时设置的登录密码以继续。</p>
      </div>
      <el-input
        v-model="token"
        type="password"
        show-password
        autocomplete="current-password"
        placeholder="登录密码"
      />
      <p v-if="loginError" class="error-text">{{ loginError }}</p>
      <el-button type="primary" native-type="submit" :disabled="!token.trim()" class="login-button"
        >解锁控制台</el-button
      >
      <p class="login-help">密码在初始化页设置；遗忘时可运行重置脚本后重新初始化。</p>
    </form>
  </div>

  <div v-else class="app-shell" :class="{ 'light-theme': !darkMode }">
    <aside class="nav-rail" :class="{ 'is-collapsed': navCollapsed }">
      <div class="rail-head">
        <el-tooltip content="DevTask Console 首页" placement="right" :disabled="!navCollapsed">
          <button
            class="brand-lockup"
            type="button"
            aria-label="DevTask Console 首页"
            @click="navigateTo('/inbox')"
          >
            <span class="brand-mark">DT</span>
          </button>
        </el-tooltip>
      </div>
      <nav class="primary-nav" aria-label="主导航">
        <el-tooltip
          v-for="item in navItems"
          :key="item.path"
          :content="item.title"
          placement="right"
          :disabled="!navCollapsed"
        >
          <RouterLink :to="item.path" class="nav-link" :title="item.title">
            <el-icon><component :is="icons[item.icon]" /></el-icon>
            <span class="nav-label">{{ item.title }}</span>
            <span v-if="route.path === item.path" class="nav-active-mark" />
          </RouterLink>
        </el-tooltip>
      </nav>
      <div class="rail-bottom">
        <el-tooltip content="连接与配置" placement="right">
          <RouterLink
            to="/tools"
            class="tool-link"
            :class="{ active: route.path === '/tools' }"
            aria-label="连接与配置"
          >
            <el-icon><Setting /></el-icon>
          </RouterLink>
        </el-tooltip>
        <el-tooltip :content="navCollapsed ? '展开菜单' : '收起菜单'" placement="right">
          <button
            class="icon-button rail-toggle"
            type="button"
            :aria-label="navCollapsed ? '展开菜单' : '收起菜单'"
            :aria-expanded="!navCollapsed"
            @click="toggleNav"
          >
            <el-icon><component :is="navCollapsed ? DArrowRight : DArrowLeft" /></el-icon>
          </button>
        </el-tooltip>
      </div>
    </aside>

    <div class="workspace-shell">
      <header class="topbar">
        <div class="breadcrumb">
          <span>DevTask</span><span class="breadcrumb-separator">/</span
          ><strong>{{ pageTitle }}</strong>
        </div>
        <div class="topbar-actions">
          <button class="search-trigger" type="button" @click="openCommand">
            <el-icon><Search /></el-icon><span>搜索或执行命令</span><kbd>{{ shortcutLabel }}</kbd>
          </button>
          <button
            class="icon-button"
            type="button"
            :aria-label="darkMode ? '切换亮色主题' : '切换暗色主题'"
            @click="toggleTheme"
          >
            <el-icon><component :is="darkMode ? Sunny : Moon" /></el-icon>
          </button>
          <RouterLink
            to="/tools"
            class="connection-chip"
            :class="connectionWarning ? 'connection-warning' : 'connection-unknown'"
            :title="connectionTooltip"
            :aria-label="connectionTooltip"
          >
            <span class="status-dot" :class="connectionWarning ? 'is-error' : ''" />{{
              connectionLabel
            }}
          </RouterLink>
          <el-tooltip content="退出登录" placement="bottom">
            <button
              class="icon-button logout-button"
              type="button"
              aria-label="退出登录"
              @click="logout"
            >
              <el-icon><SwitchButton /></el-icon>
            </button>
          </el-tooltip>
        </div>
      </header>

      <main class="page-scroll">
        <RouterView />
      </main>
    </div>

    <div v-if="commandOpen" class="command-overlay" @click.self="commandOpen = false">
      <section class="command-panel" role="dialog" aria-modal="true" aria-label="命令面板">
        <div class="command-input-row">
          <el-icon><Search /></el-icon>
          <input
            ref="commandInput"
            v-model="commandQuery"
            placeholder="跳转页面…"
            @keydown.down.prevent="commandInput?.blur()"
            @keydown.enter="commandItems[0] && navigateTo(commandItems[0].path)"
          />
          <kbd>ESC</kbd>
        </div>
        <p class="command-caption">导航</p>
        <button
          v-for="item in commandItems"
          :key="item.path"
          class="command-result"
          type="button"
          @click="navigateTo(item.path)"
        >
          <el-icon><component :is="icons[item.icon]" /></el-icon>
          <span>{{ item.title }}</span>
          <kbd>{{ item.shortcut }}</kbd>
        </button>
        <button v-if="commandItems.length === 0" class="command-empty" type="button" disabled>
          没有匹配页面
        </button>
      </section>
    </div>
  </div>
</template>
