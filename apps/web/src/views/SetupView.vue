<script setup lang="ts">
/**
 * 首次启动初始化页。
 * 一次性填写密码与运行参数并写入配置表；连通性测试复用 /api/v1/channels，
 * 通道失败只标黄不阻止保存。保存成功后回到主界面；从设置页进入（?from=settings）则回设置页。
 */
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { SetupConfigPublic, StoryLauncher } from '@devtask/shared'
import { apiRequest, saveConsoleToken } from '../api/client'
import { useChannelStatus } from '../composables/useChannelStatus'
import { CHANNEL_CATALOG } from '../utils/channels'
import { validateSetupForm, type SetupFormDraft, type SetupFormErrors } from './setup-form'

const router = useRouter()
const route = useRoute()
const channelStatus = useChannelStatus()
/** 模板使用顶层 ref，避免嵌套 ref 在模板中不自动解包 */
const {
  channels: detectedChannels,
  channelRows,
  loading: channelsLoading,
  error: channelsError,
  load: loadChannels,
} = channelStatus

/** 表单草稿，字段与 shared 的 setupConfigSchema 一一对应（id 用字符串保留输入） */
const draft = reactive<SetupFormDraft>({
  password: '',
  mcpConfigPath: '',
  tapdWorkspaceId: '',
  workspacesRoot: '',
  devtaskSourceRoot: '',
  tapdOwner: '',
  cacheDirectory: '',
  storyLauncher: 'app-hc',
  agentApiKey: '',
})
const errors = ref<SetupFormErrors>({})
const submitting = ref(false)
const submitError = ref('')
/** 从设置页进入时记录配置表中是否已保存 CodeBuddykey 及其脱敏摘要 */
const hasStoredAgentApiKey = ref(false)
const storedAgentApiKeyMask = ref('')
/** 是否已执行过连通性测试；未测试前不展示黄条 */
const connectivityChecked = ref(false)

/** 进程托管方式下拉选项 */
const launcherOptions: { label: string; value: StoryLauncher }[] = [
  { label: 'app-hc（默认）', value: 'app-hc' },
  { label: 'herdr', value: 'herdr' },
  { label: 'spawn', value: 'spawn' },
]

/** 连通性测试完成后不可用的通道中文名 */
const failedChannels = computed(() =>
  CHANNEL_CATALOG.filter((entry) => {
    const channel = detectedChannels.value[entry.key]
    return !channel || !channel.ok
  }).map((entry) => entry.label),
)

/** 是否显示连通性失败提示：已测试且存在不可用通道（超过 2 个条件，改用计算属性） */
const showConnectivityWarning = computed(
  () => connectivityChecked.value && failedChannels.value.length > 0,
)

/**
 * 测试全部通道连通性，结果直接展示在页内。
 * @returns Promise<void>
 */
async function testConnectivity(): Promise<void> {
  connectivityChecked.value = true
  await loadChannels(true)
}

/**
 * 提交初始化表单：先校验，通过后写配置表，成功后按来源跳转。
 * 连通性失败不阻止提交，仅以黄色提示告知用户。
 * @returns Promise<void>
 */
async function submitSetup(): Promise<void> {
  submitError.value = ''
  const validation = validateSetupForm(draft)
  errors.value = validation.errors
  if (!validation.config) {
    submitError.value = '请修正标红的必填项后再完成初始化。'
    return
  }
  submitting.value = true
  try {
    await apiRequest('/api/v1/setup', {
      method: 'POST',
      body: JSON.stringify(validation.config),
    })
    // 初始化密码即当前访问凭据，写入 localStorage 后无需再单独登录
    saveConsoleToken(draft.password.trim())
    const fromSettings = route.query.from === 'settings'
    await router.replace(fromSettings ? '/tools' : '/inbox')
  } catch (cause) {
    submitError.value = cause instanceof Error ? cause.message : '初始化保存失败。'
  } finally {
    submitting.value = false
  }
}

/**
 * 从设置页进入时用当前配置预填表单；首次初始化时接口返回空对象，保留默认草稿。
 * @returns Promise<void>
 */
async function prefillFromSettings(): Promise<void> {
  try {
    const current = await apiRequest<SetupConfigPublic>('/api/v1/setup-config')
    hasStoredAgentApiKey.value = current.agentApiKeySource === 'settings'
    storedAgentApiKeyMask.value =
      current.agentApiKeySource === 'settings' ? (current.agentApiKeyMask ?? '') : ''
    if (!current.mcpConfigPath) return
    draft.mcpConfigPath = current.mcpConfigPath
    draft.tapdWorkspaceId = current.tapdWorkspaceId ? String(current.tapdWorkspaceId) : ''
    draft.workspacesRoot = current.workspacesRoot ?? ''
    draft.devtaskSourceRoot = current.devtaskSourceRoot ?? ''
    draft.tapdOwner = current.tapdOwner ?? ''
    draft.cacheDirectory = current.cacheDirectory ?? ''
    draft.storyLauncher = current.storyLauncher ?? 'app-hc'
    // 密码不会从服务端回传，保留空字符串由用户决定是否重设
  } catch {
    // 预填失败不阻塞填写：用户仍可手工输入全部字段
  }
}

onMounted(() => {
  void loadChannels()
  if (route.query.from === 'settings') void prefillFromSettings()
})
</script>

<template>
  <div class="setup-screen">
    <form class="setup-card" @submit.prevent="submitSetup">
      <div class="setup-heading">
        <div class="brand-mark">DT</div>
        <div>
          <h1>初始化 DevTask Console</h1>
          <p class="muted">首次使用请填写以下配置，保存后即可进入主界面。</p>
        </div>
      </div>

      <div class="setup-fields">
        <label class="setup-field">
          <span>登录密码 <em>*</em></span>
          <el-input
            v-model="draft.password"
            type="password"
            show-password
            autocomplete="new-password"
            placeholder="自定义控制台登录密码"
          />
          <small>从设置页重新初始化时也需重新填写密码（服务端不回传旧密码）。</small>
          <small v-if="errors.password" class="field-error">{{ errors.password }}</small>
        </label>
        <label class="setup-field">
          <span>mcp.json 路径 <em>*</em></span>
          <el-input v-model="draft.mcpConfigPath" placeholder="例如 D:\\mcp.json" />
          <small v-if="errors.mcpConfigPath" class="field-error">{{ errors.mcpConfigPath }}</small>
        </label>
        <label class="setup-field">
          <span>TAPD 项目 id <em>*</em></span>
          <el-input v-model="draft.tapdWorkspaceId" placeholder="正整数，例如 12345" />
          <small v-if="errors.tapdWorkspaceId" class="field-error">{{
            errors.tapdWorkspaceId
          }}</small>
        </label>
        <label class="setup-field">
          <span>工作区根目录 <em>*</em></span>
          <el-input v-model="draft.workspacesRoot" placeholder="例如 D:\\workspaces" />
          <small v-if="errors.workspacesRoot" class="field-error">{{
            errors.workspacesRoot
          }}</small>
        </label>
        <label class="setup-field">
          <span>Git workfile 候选根目录 <em>*</em></span>
          <el-input v-model="draft.devtaskSourceRoot" placeholder="例如 D:\\workfile" />
          <small v-if="errors.devtaskSourceRoot" class="field-error">{{
            errors.devtaskSourceRoot
          }}</small>
        </label>
        <label class="setup-field">
          <span>TAPD 处理人 <em>*</em></span>
          <el-input v-model="draft.tapdOwner" placeholder="例如 蔡杰鹏" />
          <small v-if="errors.tapdOwner" class="field-error">{{ errors.tapdOwner }}</small>
        </label>
        <label class="setup-field">
          <span>缓存目录（选填）</span>
          <el-input v-model="draft.cacheDirectory" placeholder="留空则使用默认数据目录" />
        </label>
        <label class="setup-field">
          <span>进程托管方式</span>
          <el-select v-model="draft.storyLauncher">
            <el-option
              v-for="option in launcherOptions"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </el-select>
          <small>启动期读取，改动需重启服务后生效。</small>
        </label>
        <label class="setup-field">
          <span>CodeBuddykey（选填）</span>
          <el-input
            v-model="draft.agentApiKey"
            type="password"
            show-password
            autocomplete="new-password"
            :placeholder="
              hasStoredAgentApiKey
                ? '留空保持现有 Key 不变；输入新 Key 将覆盖保存'
                : '输入 CodeBuddykey（供小熊 Agent 使用）'
            "
          />
          <small v-if="hasStoredAgentApiKey">
            当前已保存（{{ storedAgentApiKeyMask || '配置表' }}），留空则保持现有 Key 不变。
          </small>
          <small v-else>仅写入配置表供小熊 Agent 使用（不读取服务端环境变量）。</small>
          <small v-if="errors.agentApiKey" class="field-error">{{ errors.agentApiKey }}</small>
        </label>
      </div>

      <section class="connectivity-panel">
        <div class="section-heading">
          <div>
            <h2>连通性检测</h2>
            <p>检测失败也可以完成初始化，但相关页面可能无法显示数据。</p>
          </div>
          <el-button :loading="channelsLoading" @click="testConnectivity">测试全部连通性</el-button>
        </div>
        <div v-if="channelsError" class="connectivity-error">{{ channelsError }}</div>
        <div v-else class="connectivity-grid">
          <div v-for="row in channelRows" :key="row.key" class="connectivity-row">
            <span class="status-dot" :class="row.channel?.ok ? 'is-active' : 'is-error'" />
            <span>{{ row.label }}</span>
            <small>{{ row.channel?.ok ? '连接正常' : '不可用' }}</small>
          </div>
        </div>
        <p v-if="showConnectivityWarning" class="connectivity-warning">
          以下通道不可用，配置仍可保存：{{ failedChannels.join('、') }}。
        </p>
      </section>

      <p v-if="submitError" class="field-error">{{ submitError }}</p>
      <el-button type="primary" native-type="submit" :loading="submitting" class="setup-submit"
        >完成初始化</el-button
      >
    </form>
  </div>
</template>

<style scoped>
.setup-screen {
  min-height: 100vh;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 48px 20px;
}
.setup-card {
  width: min(760px, 100%);
  background: var(--surface, #fff);
  border-radius: 14px;
  padding: 32px;
  box-shadow: 0 12px 40px rgb(0 0 0 / 12%);
}
.setup-heading {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 24px;
}
.setup-heading h1 {
  margin: 0;
  font-size: 22px;
}
.brand-mark {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: #2c6ecb;
  color: #fff;
  font-weight: 700;
}
.setup-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.setup-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.setup-field em {
  color: #d74747;
  font-style: normal;
}
.setup-field small {
  color: var(--muted, #888);
  font-size: 12px;
}
.field-error {
  color: #d74747;
}
.connectivity-panel {
  margin-top: 28px;
  border-top: 1px solid var(--border, #e5e5e5);
  padding-top: 20px;
}
.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.section-heading h2 {
  margin: 0;
  font-size: 16px;
}
.section-heading p {
  margin: 4px 0 0;
  color: var(--muted, #888);
  font-size: 12px;
}
.connectivity-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.connectivity-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.connectivity-row small {
  margin-left: auto;
  color: var(--muted, #888);
}
.connectivity-warning {
  color: #b8860b;
}
.connectivity-error {
  color: #d74747;
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #999;
}
.status-dot.is-active {
  background: #2e9b62;
}
.status-dot.is-error {
  background: #d74747;
}
.setup-submit {
  margin-top: 24px;
  width: 100%;
}
@media (max-width: 640px) {
  .setup-fields,
  .connectivity-grid {
    grid-template-columns: 1fr;
  }
}
</style>
