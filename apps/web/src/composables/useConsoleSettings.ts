import { ref } from 'vue'
import {
  setupConfigPublicSchema,
  type ConsoleSettings,
  type SetupConfigPublic,
  type SetupConfigUpdate,
} from '@devtask/shared'
import { apiRequest, saveConsoleToken } from '../api/client'

/**
 * 本次页面会话的启动配置快照。
 * 模块级变量在 SPA 路由切换/组件重建时保留，整页刷新时随模块重新加载而清空，
 * 正好满足「改配置后横幅出现、刷新页面后横幅消失」的语义。
 */
let startupConfigSnapshot: SetupConfigPublic | undefined

/**
 * 控制台配置与密码的加载/保存。
 * 读写走新的 /api/v1/setup-config，改密码走 /api/v1/change-password；
 * 旧 /api/v1/settings 仅在后端兼容存量测试，前端不再调用，避免两套配置并存。
 * @returns 配置状态、加载/保存/改密码动作
 */
export function useConsoleSettings() {
  /** 设置页可直接编辑的配置（SetupConfigPublic 的子集，tapdWorkspaceId 也在此暴露） */
  const settings = ref<SetupConfigPublic>({})
  /** 完整的公开配置（含启动期字段与小熊 Agent 脱敏状态，密码与 API Key 永不回传明文） */
  const config = ref<SetupConfigPublic>({})
  /**
   * 本次会话启动时的配置快照，用于判断重启生效字段是否被改动。
   * 从模块级快照初始化，同一次页面会话内多次 load()/update() 都不会覆盖它；
   * 整页刷新后模块重新加载，快照随之更新为当前值，横幅消失。
   */
  const savedConfig = ref<SetupConfigPublic>(startupConfigSnapshot ?? {})
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  // 请求序号：并发的 load/update 只有最后发起者能写 settings，
  // 避免后台 load 的旧响应覆盖用户刚保存的新值
  let requestSequence = 0

  /**
   * 把接口返回的配置拆成「设置页子集」与「完整配置」。
   * 服务端不回传密码与小熊 Agent API Key 明文，返回的 password 恒为空字符串。
   * @param result 接口原始响应
   * @returns 解析后的公开配置
   */
  function parseConfig(result: unknown): SetupConfigPublic {
    // 服务端 password 恒为空字符串；setupConfigPublicSchema 已排除 password，解析前先剔除
    const { password: _password, ...publicConfig } = (result ?? {}) as Record<string, unknown>
    void _password
    const parsed = setupConfigPublicSchema.parse(publicConfig)
    config.value = parsed
    // 启动快照只捕获一次：后续 load/update 只改 config，保留改动前的字段用于重启提示。
    // storyLauncher 有默认值 'app-hc'，空配置经 schema 解析后也会带该键，
    // 因此用必填的 mcpConfigPath 判断"已初始化"，避免空响应提前固化快照。
    if (!startupConfigSnapshot && parsed.mcpConfigPath !== undefined) {
      startupConfigSnapshot = { ...parsed }
      savedConfig.value = { ...startupConfigSnapshot }
    }
    settings.value = {
      devtaskSourceRoot: parsed.devtaskSourceRoot,
      tapdOwner: parsed.tapdOwner,
      cacheDirectory: parsed.cacheDirectory,
      tapdWorkspaceId: parsed.tapdWorkspaceId,
    }
    return parsed
  }

  /**
   * 从后端加载配置。
   * @returns Promise<void>，错误写入 error
   */
  async function load(): Promise<void> {
    const sequence = ++requestSequence
    loading.value = true
    error.value = ''
    try {
      const result: unknown = await apiRequest('/api/v1/setup-config')
      if (sequence === requestSequence) parseConfig(result)
    } catch (cause) {
      if (sequence === requestSequence) {
        error.value = cause instanceof Error ? cause.message : '配置加载失败。'
      }
    } finally {
      if (sequence === requestSequence) loading.value = false
    }
  }

  /**
   * 保存配置（合并更新，只提交传入字段）。
   * @param patch 要更新的配置字段（不含密码）
   * @returns 是否保存成功
   */
  async function update(patch: ConsoleSettings | SetupConfigUpdate): Promise<boolean> {
    const sequence = ++requestSequence
    saving.value = true
    error.value = ''
    try {
      const result: unknown = await apiRequest('/api/v1/setup-config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      })
      if (sequence === requestSequence) parseConfig(result)
      return true
    } catch (cause) {
      if (sequence === requestSequence) {
        error.value = cause instanceof Error ? cause.message : '配置保存失败。'
      }
      return false
    } finally {
      if (sequence === requestSequence) saving.value = false
    }
  }

  /**
   * 修改登录密码：服务端校验旧密码与当前 token 一致后写入新密码。
   * 新密码即新的访问凭据，成功后用 saveConsoleToken 同步本地令牌，
   * 当前会话后续请求继续携带新 token，不再出现「提示重新登录却仍在登录态」的 401。
   * 失败分支不触碰本地令牌，旧 token 仍有效。
   * @param oldPassword 当前密码
   * @param newPassword 新密码
   * @returns 是否修改成功
   */
  async function changePassword(oldPassword: string, newPassword: string): Promise<boolean> {
    error.value = ''
    try {
      await apiRequest('/api/v1/change-password', {
        method: 'POST',
        body: JSON.stringify({ oldPassword, newPassword }),
      })
      saveConsoleToken(newPassword)
      return true
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '密码修改失败。'
      return false
    }
  }

  return {
    settings,
    config,
    savedConfig,
    loading,
    saving,
    error,
    load,
    update,
    changePassword,
  }
}
