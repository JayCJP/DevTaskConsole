<script setup lang="ts">
/**
 * tools 页面视图。
 * 从 ConsolePage.vue 拆分而来，共享状态由 ConsoleShell 通过 provide 下发。
 * 展示数据源通道状态，并承载控制台可编辑配置（源仓库根目录 / TAPD 处理人 / 缓存目录）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  defaultAgentInternetEnv,
  defaultAgentMaxTurns,
  defaultAgentModel,
  type SetupConfig,
  type StoryLauncher,
} from '@devtask/shared'
import { useConsoleContext } from '../composables/useConsoleContext'
import { notifyChannelsUpdated, useChannelStatus } from '../composables/useChannelStatus'
import { formatAgentChannelSummary } from '../utils/channels'
import { startupFieldsChanged } from './restart-hint'

const router = useRouter()
const {
  codebuddyChannelView,
  describeChannelError,
  settings,
  settingsConfig,
  settingsSavedConfig,
  settingsSaving,
  settingsError,
  saveSettings,
  changePassword,
  actionToasts,
} = useConsoleContext()

// 通道状态改读独立接口（8 小时服务端缓存），刷新页面不再重复探测 6 个通道
const channelStatus = useChannelStatus()
const {
  channelRows,
  channelUnavailable,
  loading: channelsLoading,
  error: channelsError,
  load: loadChannels,
  refresh: recheckChannels,
} = channelStatus

onMounted(() => {
  void loadChannels()
})

/**
 * 点击「重新检测」：强制后端重测 7 通道并刷新缓存。
 * @returns Promise<void>
 */
async function onRecheckChannels(): Promise<void> {
  await recheckChannels()
  notifyChannelsUpdated()
  actionToasts.notify(
    channelsError.value ? `通道状态重新检测失败：${channelsError.value}` : '通道状态已重新检测。',
    channelsError.value ? 'error' : 'success',
  )
}

/** 源仓库根目录草稿 */
const sourceRootDraft = ref('')
/** TAPD 默认处理人草稿 */
const tapdOwnerDraft = ref('')
/** 缓存数据目录草稿 */
const cacheDirectoryDraft = ref('')

/** 启动期字段草稿：改动后需重启服务生效 */
const startupDraft = reactive({
  mcpConfigPath: '',
  tapdWorkspaceId: '',
  workspacesRoot: '',
  storyLauncher: 'app-hc' as StoryLauncher,
})

// 后端配置加载完成后同步到表单草稿；保存成功后 settings 更新也会同步回来
watch(
  settings,
  (value) => {
    sourceRootDraft.value = value.devtaskSourceRoot ?? ''
    tapdOwnerDraft.value = value.tapdOwner ?? ''
    cacheDirectoryDraft.value = value.cacheDirectory ?? ''
  },
  { immediate: true },
)

/** 小熊 Agent 配置草稿：运行时读取，保存后即时生效，无需重启 */
const agentDraft = reactive({
  apiKey: '',
  internetEnv: defaultAgentInternetEnv,
  model: defaultAgentModel,
  maxTurns: String(defaultAgentMaxTurns),
})
/** 小熊 Agent 配置保存中 */
const agentSaving = ref(false)
/** 小熊 Agent 本地校验错误 */
const agentValidationError = ref('')

// 完整配置加载后同步启动期字段与小熊 Agent 字段草稿
watch(
  settingsConfig,
  (value) => {
    startupDraft.mcpConfigPath = value.mcpConfigPath ?? ''
    startupDraft.tapdWorkspaceId = value.tapdWorkspaceId ? String(value.tapdWorkspaceId) : ''
    startupDraft.workspacesRoot = value.workspacesRoot ?? ''
    startupDraft.storyLauncher = value.storyLauncher ?? 'app-hc'
    agentDraft.internetEnv =
      value.agentInternetEnv !== undefined ? value.agentInternetEnv : defaultAgentInternetEnv
    agentDraft.model = value.agentModel?.trim() || defaultAgentModel
    agentDraft.maxTurns = String(value.agentMaxTurns ?? defaultAgentMaxTurns)
  },
  { immediate: true },
)

/** 小熊 Agent API Key 脱敏状态提示文案 */
const agentApiKeyStatusText = computed(() => {
  const source = settingsConfig.value.agentApiKeySource
  const mask = settingsConfig.value.agentApiKeyMask
  if (source === 'settings') {
    return mask ? `已保存（配置表，${mask}）` : '已保存（配置表）'
  }
  return '未配置 CodeBuddykey'
})

/** 是否存在保存在配置表中的 API Key（仅配置表来源支持显式清除） */
const hasStoredAgentApiKey = computed(() => settingsConfig.value.agentApiKeySource === 'settings')

/** 小熊 Agent 配置区是否有未保存改动 */
const agentDirty = computed(() => {
  const savedInternetEnv =
    settingsConfig.value.agentInternetEnv !== undefined
      ? settingsConfig.value.agentInternetEnv
      : defaultAgentInternetEnv
  const savedModel = settingsConfig.value.agentModel?.trim() || defaultAgentModel
  const savedMaxTurns = String(settingsConfig.value.agentMaxTurns ?? defaultAgentMaxTurns)
  return (
    agentDraft.apiKey.trim().length > 0 ||
    agentDraft.internetEnv.trim() !== savedInternetEnv ||
    agentDraft.model.trim() !== savedModel ||
    agentDraft.maxTurns.trim() !== savedMaxTurns
  )
})

/**
 * 保存小熊 Agent 配置：空 API Key 不会覆盖已存 Key，保存成功后立即刷新通道状态。
 * @returns Promise<void>
 */
async function onSaveAgentSettings(): Promise<void> {
  agentValidationError.value = ''
  const rawMaxTurns = agentDraft.maxTurns.trim()
  let parsedMaxTurns: number | null = null
  if (rawMaxTurns !== '') {
    if (!/^\d+$/.test(rawMaxTurns)) {
      agentValidationError.value = '最大轮数须为 1 到 200 之间的正整数。'
      return
    }
    const numeric = Number(rawMaxTurns)
    if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 200) {
      agentValidationError.value = '最大轮数须为 1 到 200 之间的正整数。'
      return
    }
    parsedMaxTurns = numeric
  }

  agentSaving.value = true
  try {
    const newKey = agentDraft.apiKey.trim()
    const ok = await saveSettings({
      ...(newKey ? { agentApiKey: newKey } : {}),
      agentInternetEnv: agentDraft.internetEnv.trim(),
      agentModel: agentDraft.model.trim(),
      agentMaxTurns: parsedMaxTurns,
    })
    if (ok) {
      agentDraft.apiKey = ''
      await loadChannels()
      actionToasts.notify('小熊 Agent 配置已保存，通道状态已同步更新。', 'success')
    } else {
      actionToasts.notify(settingsError.value || '小熊 Agent 配置保存失败。', 'error')
    }
  } catch (error) {
    actionToasts.notify(
      `小熊 Agent 配置保存失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    )
  } finally {
    agentSaving.value = false
  }
}

/**
 * 显式清除配置表中已保存的 API Key（清除后小熊 Agent 需重新配置方可使用）。
 * @returns Promise<void>
 */
async function onClearAgentApiKey(): Promise<void> {
  agentValidationError.value = ''
  agentSaving.value = true
  try {
    const ok = await saveSettings({ clearAgentApiKey: true })
    if (ok) {
      agentDraft.apiKey = ''
      await loadChannels()
      actionToasts.notify('已清除配置表中的小熊 Agent API Key。', 'success')
    } else {
      actionToasts.notify(settingsError.value || '清除 API Key 失败。', 'error')
    }
  } catch (error) {
    actionToasts.notify(
      `清除 API Key 失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    )
  } finally {
    agentSaving.value = false
  }
}

/** 是否有未保存的修改 */
const settingsDirty = computed(
  () =>
    sourceRootDraft.value.trim() !== (settings.value.devtaskSourceRoot ?? '') ||
    tapdOwnerDraft.value.trim() !== (settings.value.tapdOwner ?? '') ||
    cacheDirectoryDraft.value.trim() !== (settings.value.cacheDirectory ?? '') ||
    startupDraft.mcpConfigPath.trim() !== (settingsConfig.value.mcpConfigPath ?? '') ||
    startupDraft.tapdWorkspaceId.trim() !==
      (settingsConfig.value.tapdWorkspaceId ? String(settingsConfig.value.tapdWorkspaceId) : '') ||
    startupDraft.workspacesRoot.trim() !== (settingsConfig.value.workspacesRoot ?? '') ||
    startupDraft.storyLauncher !== (settingsConfig.value.storyLauncher ?? 'app-hc'),
)

/**
 * 顶部重启提示横幅的字段列表。
 * 只在「已保存的配置」相对启动时快照发生改动时展示，直到后端重启。
 */
const restartRequiredFields = computed(() => {
  const before = settingsSavedConfig.value
  const after = settingsConfig.value
  if (!before.mcpConfigPath && !before.workspacesRoot) return []
  return startupFieldsChanged(before as SetupConfig, after as SetupConfig)
})

/**
 * 保存配置草稿到后端。
 * 保存后的业务联动（刷新候选 / 看板、缓存目录重启提示）由 saveSettings 统一处理。
 * @returns Promise<void>
 */
async function onSaveSettings(): Promise<void> {
  // 保存前判断是否改动缓存目录：该配置需重启服务，合并进一条提示，避免双重 toast
  const cacheDirectoryChanged =
    cacheDirectoryDraft.value.trim() !== (settings.value.cacheDirectory ?? '')
  const workspaceId = Number(startupDraft.tapdWorkspaceId.trim())
  try {
    const ok = await saveSettings({
      devtaskSourceRoot: sourceRootDraft.value.trim(),
      tapdOwner: tapdOwnerDraft.value.trim(),
      cacheDirectory: cacheDirectoryDraft.value.trim(),
      mcpConfigPath: startupDraft.mcpConfigPath.trim(),
      tapdWorkspaceId:
        Number.isSafeInteger(workspaceId) && workspaceId > 0 ? workspaceId : undefined,
      workspacesRoot: startupDraft.workspacesRoot.trim(),
      storyLauncher: startupDraft.storyLauncher,
    })
    if (ok) {
      actionToasts.notify(
        cacheDirectoryChanged ? '配置已保存，缓存目录需重启服务后生效。' : '配置已保存。',
        'success',
      )
    } else {
      actionToasts.notify('配置保存失败。', 'error')
    }
  } catch (error) {
    actionToasts.notify(
      `配置保存失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    )
  }
}

/**
 * 跳转初始化页重新配置；from=settings 让初始化页保存后回到设置页。
 * @returns 无返回值
 */
function goToSetup(): void {
  void router.push('/setup?from=settings')
}

/** 当前密码草稿 */
const oldPasswordDraft = ref('')
/** 新密码草稿 */
const newPasswordDraft = ref('')
/** 密码修改中 */
const passwordSaving = ref(false)

/**
 * 修改登录密码：校验当前密码后写入新密码，成功后清空草稿。
 * @returns Promise<void>
 */
async function onChangePassword(): Promise<void> {
  if (!oldPasswordDraft.value || !newPasswordDraft.value) return
  passwordSaving.value = true
  try {
    const ok = await changePassword(oldPasswordDraft.value, newPasswordDraft.value)
    if (ok) {
      oldPasswordDraft.value = ''
      newPasswordDraft.value = ''
      actionToasts.notify('密码已修改，当前会话已自动更新。', 'success')
    } else {
      actionToasts.notify(settingsError.value || '密码修改失败。', 'error')
    }
  } catch (error) {
    actionToasts.notify(
      `密码修改失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    )
  } finally {
    passwordSaving.value = false
  }
}
</script>

<template>
  <div class="tool-grid">
    <div v-if="restartRequiredFields.length > 0" class="restart-banner" role="status">
      以下配置需重启服务后生效：{{ restartRequiredFields.join('、') }}。
    </div>

    <section class="surface">
      <div class="section-heading">
        <div>
          <h2>初始化配置</h2>
          <p>重新进入初始化页可修改全部配置；保存后将回到本页。</p>
        </div>
        <el-button @click="goToSetup">重新初始化</el-button>
      </div>
    </section>

    <section class="surface">
      <div class="section-heading">
        <div>
          <h2>通道状态</h2>
          <p>读取独立通道状态接口（8 小时内复用，不随页面刷新重复探测）</p>
        </div>
        <el-button :loading="channelsLoading" @click="onRecheckChannels">重新检测</el-button>
      </div>
      <div
        v-for="row in channelRows"
        :key="row.key"
        class="channel-row"
        :title="row.channel?.error || ''"
      >
        <span
          class="status-dot"
          :class="!row.channel ? '' : row.channel.ok ? 'is-active' : 'is-error'"
        />
        <strong>{{ row.label }}</strong>
        <span>
          <template v-if="row.status === 'loading'">加载中…</template>
          <template v-else-if="row.status === 'error'"
            >检测失败 · {{ channelsError || '请稍后重试' }}</template
          >
          <template v-else-if="row.status === 'missing'">未检测 · 该通道暂无状态</template>
          <template v-else-if="row.channel">
            <template v-if="row.key === 'codebuddy'">
              <template v-if="row.channel.ok"
                >已安装 · {{ codebuddyChannelView(row.channel.error || '').text }}</template
              >
              <template v-else>
                <div>{{ codebuddyChannelView(row.channel.error || '').text }}</div>
                <a
                  v-if="codebuddyChannelView(row.channel.error || '').installUrl"
                  :href="codebuddyChannelView(row.channel.error || '').installUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="channel-install-link"
                  >前往安装</a
                >
              </template>
            </template>
            <template v-else-if="row.key === 'agent'">
              <template v-if="row.channel.ok"
                >已就绪<small class="channel-purpose">{{
                  formatAgentChannelSummary(row.channel)
                }}</small></template
              >
              <template v-else>
                <div>
                  未配置 —— 请在下方「小熊 Agent」配置区填写 CODEBUDDY_API_KEY
                  或在服务端配置环境变量。
                </div>
                <small v-if="row.channel.error" class="channel-error-raw"
                  >原始信息：{{ row.channel.error }}</small
                >
              </template>
            </template>
            <template v-else-if="row.channel.ok"
              >连接正常<small class="channel-purpose">{{ row.purpose }}</small></template
            >
            <template v-else>
              <div>
                不可用 —— {{ describeChannelError(row.channel.error || '').reason }}。{{
                  describeChannelError(row.channel.error || '').action
                }}。
              </div>
              <small v-if="row.channel.error" class="channel-error-raw"
                >原始信息：{{ row.channel.error }}</small
              >
            </template>
          </template>
        </span>
        <small
          >{{
            row.channel?.fetchedAt ? new Date(row.channel.fetchedAt).toLocaleString() : '尚未检测'
          }}{{ row.channel?.stale ? ' · 缓存' : '' }}</small
        >
      </div>
      <p v-if="channelsError" class="mapping-footnote">通道状态读取失败：{{ channelsError }}</p>
      <p v-else-if="channelUnavailable" class="mapping-footnote">
        以上任一通道不可用都会影响对应页面的数据；控制台不会用旧数据冒充新数据。
      </p>
    </section>

    <section class="surface">
      <div class="section-heading">
        <div>
          <h2>控制台配置</h2>
          <p>配置保存在配置表；标记「需重启」的字段保存后必须重启后端服务才生效</p>
        </div>
        <el-button
          type="primary"
          :loading="settingsSaving"
          :disabled="!settingsDirty"
          @click="onSaveSettings"
          >保存配置</el-button
        >
      </div>
      <div class="settings-fields">
        <label class="settings-field">
          <span>源仓库根目录</span>
          <el-input
            v-model="sourceRootDraft"
            placeholder="例如 D:\workfile；留空则回退环境变量或默认目录"
          />
          <small
            >工作区候选项目的扫描根目录，其下每个含 .git
            的子目录会作为可选项目。修改后候选列表会自动刷新。</small
          >
        </label>
        <label class="settings-field">
          <span>TAPD 默认处理人</span>
          <el-input v-model="tapdOwnerDraft" placeholder="例如 蔡杰鹏；留空则回退默认值" />
          <small>看板默认查询的处理人，以及 Bug 修复任务口径中的处理人。看板页仍可手动切换。</small>
        </label>
        <label class="settings-field">
          <span>缓存数据目录</span>
          <el-input v-model="cacheDirectoryDraft" placeholder="留空则使用默认数据目录" />
          <small
            >候选项目 / 看板 /
            快照缓存文件的存放目录。此配置需重启后端服务后生效；留空则回退默认数据目录。</small
          >
        </label>
        <label class="settings-field">
          <span>mcp.json 路径 <em class="restart-mark">（需重启）</em></span>
          <el-input v-model="startupDraft.mcpConfigPath" placeholder="例如 D:\mcp.json" />
        </label>
        <label class="settings-field">
          <span>TAPD 项目 id</span>
          <el-input v-model="startupDraft.tapdWorkspaceId" placeholder="正整数" />
        </label>
        <label class="settings-field">
          <span>工作区根目录 <em class="restart-mark">（需重启）</em></span>
          <el-input v-model="startupDraft.workspacesRoot" placeholder="例如 D:\workspaces" />
        </label>
        <label class="settings-field">
          <span>进程托管方式 <em class="restart-mark">（需重启）</em></span>
          <el-select v-model="startupDraft.storyLauncher">
            <el-option label="app-hc（默认）" value="app-hc" />
            <el-option label="herdr" value="herdr" />
            <el-option label="spawn" value="spawn" />
          </el-select>
        </label>
      </div>
      <p v-if="settingsError" class="mapping-footnote">配置读取失败：{{ settingsError }}</p>
    </section>

    <section class="surface">
      <div class="section-heading">
        <div>
          <h2>小熊 Agent</h2>
          <p>
            配置 <code>CODEBUDDY_API_KEY</code> 与默认推理参数；已保存的 API Key 永不回传明文，
            保存后立即生效并同步刷新 <code>agent</code> 通道状态
          </p>
        </div>
        <div class="agent-actions">
          <el-button v-if="hasStoredAgentApiKey" :loading="agentSaving" @click="onClearAgentApiKey"
            >清除已存 Key</el-button
          >
          <el-button
            type="primary"
            :loading="agentSaving"
            :disabled="!agentDirty"
            @click="onSaveAgentSettings"
            >保存 Agent 配置</el-button
          >
        </div>
      </div>
      <div class="agent-key-status" role="status">
        <span
          class="status-dot"
          :class="settingsConfig.hasAgentApiKey ? 'is-active' : 'is-error'"
        />
        <span>当前凭据状态：{{ agentApiKeyStatusText }}</span>
      </div>
      <div class="settings-fields">
        <label class="settings-field">
          <span>CodeBuddykey（CODEBUDDY_API_KEY）</span>
          <el-input
            v-model="agentDraft.apiKey"
            type="password"
            show-password
            autocomplete="new-password"
            placeholder="留空保持现有 Key 不变；输入新 Key 将覆盖保存"
          />
          <small>仅读取配置表中的 CodeBuddykey，不回退服务端环境变量。</small>
        </label>
        <label class="settings-field">
          <span>网络环境标识（CODEBUDDY_INTERNET_ENVIRONMENT）</span>
          <el-input
            v-model="agentDraft.internetEnv"
            clearable
            placeholder="默认 internal（国内版）；清空后保存切换海外版"
          />
          <small
            >默认
            <code>{{
              defaultAgentInternetEnv
            }}</code>（国内版）；如需使用海外版请清空该输入框后保存。</small
          >
        </label>
        <label class="settings-field">
          <span>默认模型</span>
          <el-input
            v-model="agentDraft.model"
            clearable
            :placeholder="`默认 ${defaultAgentModel}；留空回退环境变量或默认模型`"
          />
          <small
            >新会话默认使用的模型标识（默认
            <code>{{ defaultAgentModel }}</code>），对话顶栏仍可按会话随时切换。</small
          >
        </label>
        <label class="settings-field">
          <span>单轮最大轮数</span>
          <el-input
            v-model="agentDraft.maxTurns"
            clearable
            :placeholder="`默认 ${defaultAgentMaxTurns}（允许 1-200）`"
          />
          <small
            >单次用户消息触发工具调用的最大推理轮数（默认
            {{ defaultAgentMaxTurns }}）；留空回退环境变量或默认值。</small
          >
        </label>
      </div>
      <p v-if="agentValidationError" class="mapping-footnote">{{ agentValidationError }}</p>
    </section>

    <section class="surface">
      <h2>修改登录密码</h2>
      <p class="muted">需先校验当前密码；修改后请用新密码重新登录。</p>
      <div class="settings-fields">
        <label class="settings-field">
          <span>当前密码</span>
          <el-input
            v-model="oldPasswordDraft"
            type="password"
            show-password
            autocomplete="current-password"
          />
        </label>
        <label class="settings-field">
          <span>新密码</span>
          <el-input
            v-model="newPasswordDraft"
            type="password"
            show-password
            autocomplete="new-password"
          />
        </label>
      </div>
      <el-button
        type="primary"
        class="password-submit"
        :loading="passwordSaving"
        :disabled="!oldPasswordDraft || !newPasswordDraft"
        @click="onChangePassword"
        >修改密码</el-button
      >
    </section>

    <section class="surface">
      <h2>本机信任边界</h2>
      <p class="muted">
        控制台 API 由本地访问令牌保护。CodeBuddy 服务使用
        <code>--auth none</code> 时，本机其他进程仍可能访问其高权限 API；Loopback
        和请求标记不构成上游认证。
      </p>
    </section>
  </div>
</template>

<style scoped>
.agent-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.agent-key-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--bg-inset);
  border: 1px solid var(--line-subtle);
  color: var(--text-muted);
  font-size: 12px;
}
</style>
