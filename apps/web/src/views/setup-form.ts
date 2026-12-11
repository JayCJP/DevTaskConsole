import { setupConfigSchema, type SetupConfig, type StoryLauncher } from '@devtask/shared'

/**
 * 初始化表单草稿：输入框的值统一用字符串表示，提交前再转成目标类型。
 * tapdWorkspaceId 用字符串是为了保留用户原始输入，便于校验时给出精确错误。
 */
export interface SetupFormDraft {
  /** 登录密码 */
  password: string
  /** mcp.json 路径 */
  mcpConfigPath: string
  /** TAPD 项目 id，纯数字字符串 */
  tapdWorkspaceId: string
  /** 工作区根目录 */
  workspacesRoot: string
  /** Git workfile 候选根目录 */
  devtaskSourceRoot: string
  /** TAPD 处理人 */
  tapdOwner: string
  /** 缓存目录（选填） */
  cacheDirectory: string
  /** 进程托管方式 */
  storyLauncher: StoryLauncher
  /** CodeBuddykey（选填） */
  agentApiKey: string
}

/** 表单字段级错误信息，键为字段名 */
export type SetupFormErrors = Partial<Record<keyof SetupFormDraft, string>>

/** 连通性检测结果，键为通道名，值为是否可用 */
export type ConnectivityResult = Record<string, boolean>

/** 校验结果：错误集合与合法的初始化配置（校验失败时为 null） */
export interface SetupFormValidation {
  errors: SetupFormErrors
  config: SetupConfig | null
}

/**
 * 校验初始化表单草稿。
 * 必填项非空即可，连通性失败只标黄不影响保存（Q9）。
 * @param draft 表单草稿
 * @param connectivity 各通道连通性结果，仅用于提示不影响校验
 * @returns 字段错误与合法的 SetupConfig；校验失败时 config 为 null
 */
export function validateSetupForm(
  draft: SetupFormDraft,
  connectivity: ConnectivityResult = {},
): SetupFormValidation {
  void connectivity // 连通性失败允许保存，仅由调用方标黄提示
  const errors: SetupFormErrors = {}
  if (!draft.password) errors.password = '请输入登录密码'
  if (!draft.mcpConfigPath.trim()) errors.mcpConfigPath = '请输入 mcp.json 路径'
  if (!draft.workspacesRoot.trim()) errors.workspacesRoot = '请输入工作区根目录'
  if (!draft.devtaskSourceRoot.trim()) errors.devtaskSourceRoot = '请输入候选根目录'
  if (!draft.tapdOwner.trim()) errors.tapdOwner = '请输入 TAPD 处理人'

  const workspaceId = draft.tapdWorkspaceId.trim()
  const workspaceIdNumber = Number(workspaceId)
  if (!workspaceId) {
    errors.tapdWorkspaceId = '请输入 TAPD 项目 id'
  } else if (
    !/^\d+$/.test(workspaceId) ||
    !Number.isSafeInteger(workspaceIdNumber) ||
    workspaceIdNumber <= 0
  ) {
    errors.tapdWorkspaceId = 'TAPD 项目 id 必须为正整数'
  }

  const cacheDirectory = draft.cacheDirectory.trim()
  const agentApiKey = draft.agentApiKey.trim()
  if (agentApiKey.length > 500) {
    errors.agentApiKey = 'CodeBuddykey 长度不能超过 500 个字符'
  }

  if (Object.keys(errors).length > 0) return { errors, config: null }

  const parsed = setupConfigSchema.safeParse({
    password: draft.password,
    mcpConfigPath: draft.mcpConfigPath.trim(),
    tapdWorkspaceId: workspaceIdNumber,
    workspacesRoot: draft.workspacesRoot.trim(),
    devtaskSourceRoot: draft.devtaskSourceRoot.trim(),
    tapdOwner: draft.tapdOwner.trim(),
    ...(cacheDirectory ? { cacheDirectory } : {}),
    storyLauncher: draft.storyLauncher,
    ...(agentApiKey ? { agentApiKey } : {}),
  })
  if (!parsed.success) {
    // schema 失败说明前端与 schema 不同步，给出通用的拦截错误，避免脏数据入库
    return { errors: { tapdWorkspaceId: '配置校验失败，请检查输入' }, config: null }
  }
  return { errors: {}, config: parsed.data }
}
