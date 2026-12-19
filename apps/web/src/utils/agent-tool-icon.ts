import {
  Brain,
  FileText,
  Globe,
  Move,
  Search,
  Send,
  SquarePen,
  Terminal,
  Trash2,
  Wrench,
  type LucideIcon,
} from '@lucide/vue'

/** 工具语义图标键（与实例页 ACP 的思考链图标分组同构，但独立实现、不复用 acp-events） */
export type AgentToolIconKey =
  'read' | 'edit' | 'search' | 'fetch' | 'execute' | 'send' | 'delete' | 'move' | 'think' | 'other'

/** 图标键 → lucide 组件映射 */
export const AGENT_TOOL_ICON_MAP: Record<AgentToolIconKey, LucideIcon> = {
  read: FileText,
  edit: SquarePen,
  search: Search,
  fetch: Globe,
  execute: Terminal,
  send: Send,
  delete: Trash2,
  move: Move,
  think: Brain,
  other: Wrench,
}

/**
 * 将图标键解析为 lucide 图标组件；未知/非法键统一兜底 `other`（Wrench），渲染侧永远有图标。
 * @param key 图标键（可能来自外部数据，未知值安全兜底）
 * @returns lucide 图标组件
 */
export function resolveToolIconComponent(key: unknown): LucideIcon {
  return AGENT_TOOL_ICON_MAP[key as AgentToolIconKey] ?? AGENT_TOOL_ICON_MAP.other
}

/** 精确匹配的工具名 → 图标键（键均为小写；覆盖原生工具、展示类工具与常见 MCP 短名） */
const EXACT_TOOL_ICON: Record<string, AgentToolIconKey> = {
  // 读取类
  read: 'read',
  readfile: 'read',
  get_file: 'read',
  getfile: 'read',
  get_story: 'read',
  get_story_context_card: 'read',
  get_story_context_snapshot: 'read',
  get_board: 'read',
  // 编辑 / 写入类
  edit: 'edit',
  write: 'edit',
  multiedit: 'edit',
  notebookedit: 'edit',
  replace: 'edit',
  create_file: 'edit',
  // 检索类
  grep: 'search',
  glob: 'search',
  ls: 'search',
  search: 'search',
  list_files: 'search',
  // 网络获取类
  webfetch: 'fetch',
  websearch: 'fetch',
  fetch: 'fetch',
  // 执行类
  bash: 'execute',
  powershell: 'execute',
  execute: 'execute',
  execute_command: 'execute',
  run_command: 'execute',
  // 发送类
  sendmessage: 'send',
  send_message: 'send',
  message: 'send',
  notify: 'send',
  // 删除类
  delete: 'delete',
  delete_file: 'delete',
  remove: 'delete',
  // 移动 / 重命名类
  move: 'move',
  move_file: 'move',
  rename: 'move',
  sync: 'move',
  // 思考 / 交互类
  askuserquestion: 'think',
  ask_user_question: 'think',
  think: 'think',
  skill: 'think',
  agent: 'think',
  task: 'think',
  // 部署 / 发布 / 构建（控制台 MCP 典型写操作，语义归入执行）
  build: 'execute',
  deploy: 'execute',
  release: 'execute',
  trigger_build: 'execute',
  publish: 'execute',
  // 查询类 MCP 工具
  list_stories: 'search',
  list_workspaces: 'search',
  search_repositories: 'search',
  list_projects: 'search',
  list_issues: 'search',
  list_merge_requests: 'search',
  search_code: 'search',
  list_branches: 'search',
}

/** 关键词 → 图标键（精确匹配未命中时按后缀/包含判断，顺序即优先级） */
const KEYWORD_TOOL_ICON: ReadonlyArray<readonly [RegExp, AgentToolIconKey]> = [
  [/^(?:get|read|fetch_file|cat|view)\b|(?:^|_)(?:get|read)_/i, 'read'],
  // 控制台 MR / 分支同步类写操作：明确动词（含 server 前缀后的动词）优先于通用 create_* 的 edit 归类
  [/^(?:create_merge|merge_|sync_|move_|rename_|copy_|upload_|download_|export_|import_)/i, 'move'],
  [/(?:^|_)(?:create_merge|merge_requests?|sync_|move_|rename_|copy_|upload_|download_)/i, 'move'],
  [
    /^(?:edit|write|replace|update|create|patch|modify|insert)\b|(?:^|_)(?:edit|write|update|create)_/i,
    'edit',
  ],
  [/^(?:grep|glob|search|find|list|query|lookup|scan|locate)\b|search/i, 'search'],
  [/^(?:web_?fetch|web_?search|http|fetch|curl|url)/i, 'fetch'],
  [
    /^(?:bash|powershell|sh|shell|exec|execute|run|build|trigger|invoke|start|deploy|release|publish|cron)\b|(?:^|_)(?:run|exec|build|trigger|deploy|release)/i,
    'execute',
  ],
  [
    /^(?:move|rename|sync|copy|upload|download|export|import|checkout|push|rebase)|(?:^|_)(?:move|sync|rename)_/i,
    'move',
  ],
  [/^(?:send|notify|message|post|reply)|send_?message/i, 'send'],
  [/^(?:delete|remove|drop|clean|purge|destroy)|(?:^|_)delete_/i, 'delete'],
  [/^(?:ask|think|skill|agent|plan|task)/i, 'think'],
]

/**
 * 归一化工具名为用于规则匹配的短名。
 * 与 `agent-catalog.ts` 的 `resolveToolDisplayName` 去前缀口径对齐：
 * - 剥离控制台内 MCP 前缀 `mcp__devtask__`；
 * - 其余 MCP 工具 `mcp__<server>__<tool>` 只取最后一段工具名；
 * - 下划线/短横线统一为下划线并转小写。
 *
 * @param toolName SDK 报告的工具名（如 `Read`、`mcp__devtask__get_board`、`mcp__GitLab__gitlab_list_projects`）
 * @returns 归一化后的短名（小写、下划线）
 */
export function normalizeAgentToolName(toolName: string): string {
  const raw = (toolName ?? '').trim()
  if (!raw) return ''
  const withoutDevtask = raw.startsWith('mcp__devtask__') ? raw.slice('mcp__devtask__'.length) : raw
  // 任意 MCP 前缀 `mcp__<server>__`：仅保留最后的工具名段
  const mcpMatch = /^mcp__.+?__(.+)$/i.exec(withoutDevtask)
  const short = mcpMatch ? mcpMatch[1]! : withoutDevtask
  return short.trim().replace(/-/g, '_').toLowerCase()
}

/**
 * 按 SDK / 展示工具名推导图标语义键（大小写不敏感，支持 MCP 前缀）。
 * 先按归一化短名精确匹配常见原生/展示/MCP 工具，再按关键词归类，最后兜底 `other`。
 *
 * @param toolName SDK 报告的工具名（如 `Read`、`mcp__devtask__get_story`）
 * @returns 图标语义键（永远是合法键，未知工具返回 `other`）
 */
export function resolveAgentToolIconKey(toolName: string): AgentToolIconKey {
  const normalized = normalizeAgentToolName(toolName)
  if (!normalized) return 'other'
  const exact = EXACT_TOOL_ICON[normalized]
  if (exact) return exact
  for (const [pattern, key] of KEYWORD_TOOL_ICON) {
    if (pattern.test(normalized)) return key
  }
  return 'other'
}
