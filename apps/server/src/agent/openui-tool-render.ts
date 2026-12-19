/**
 * 展示类 MCP 工具结果 → 结构化 OpenUI Lang 生成器。
 *
 * 背景：此前 `buildOpenUiLangForToolResult` 把工具结果统一包装为
 * `root = Text("<工具名>：<1200 字截断原始 JSON>")`，导致：
 * - 需求上下文卡等结构化结果退化为一行被转义的 JSON 原文（需求卡片缺失）；
 * - 模型/用户都难以阅读，前端 Renderer 也拿不到可复用组件。
 *
 * 本模块按工具语义把工具载荷（MCP `content[].text` 里的 JSON）映射到白名单组件：
 * - 需求上下文卡（`list_story_context_cards` / `get_story_context_card`）→ `StoryCard`；
 * - 列表类查询（工作区 / 分组 / 定时巡检 / 实例 / 构建 …）→ `Table`；
 * - TAPD 详情类（`get_tapd_story` / `get_tapd_bug` 等）→ `Text`（前端按 Markdown 渲染）；
 * - 其他载荷：找到主数组则生成 `Table`，否则生成 Markdown/JSON 代码块 `Text` 兜底。
 *
 * 所有输出均限制数量（卡片数 / 表格行数 / 文本长度），避免超大工具结果撑爆 SSE 与
 * SQLite `parts_json`（512KB 保护线）。
 */

import { STORY_STATUS_META } from '@devtask/shared'

/** devtask MCP 工具名前缀（与 tool-policy 保持一致） */
const DEVTASK_MCP_PREFIX = 'mcp__devtask__'

/** 需求卡最多渲染数量（超出以 Text 提示汇总） */
const MAX_STORY_CARDS = 8

/** 表格最多展示行数 */
const MAX_TABLE_ROWS = 20

/** 表格最多展示列数 */
const MAX_TABLE_COLUMNS = 6

/** 兜底 Markdown / JSON 文本最大字符数 */
const MAX_MARKDOWN_CHARS = 4_000

/** 常见字段名 → 表头中文标签（未命中保留原字段名） */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: '名称',
  title: '标题',
  status: '状态',
  path: '路径',
  branch: '分支',
  port: '端口',
  cwd: '目录',
  updatedAt: '更新时间',
  createdAt: '创建时间',
  tapdStoryId: 'TAPD 需求',
  owner: '处理人',
  priority: '优先级',
  error: '错误',
  id: 'ID',
  taskId: '任务ID',
  schedule: '调度',
  cron: '调度',
  enabled: '启用',
  kind: '类型',
  description: '描述',
  storyId: '需求',
  bugId: '缺陷',
  app: '应用',
  group: '分组',
  stage: '阶段',
  workflow: '工作流',
}

/** 单值数组工具的首列表头（未命中时用「值」） */
const SINGLE_VALUE_HEADERS: Readonly<Record<string, string>> = {
  list_devops_groups: '分组',
  list_devops_branches: '分支',
  list_devops_applications: '应用',
  list_cron_executions: '执行记录',
}

/** 详情类工具短名：载荷为单个业务对象，优先按 Markdown 文档展示（保留描述正文） */
const DETAIL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'get_tapd_story',
  'get_tapd_bug',
  'get_instance_status',
  'get_workspace_init_job',
  'get_gitlab_merge_request',
  'get_gitlab_merge_request_diff',
])

/** `findMainArray` 优先查找的载荷数组字段（按常见程度排序） */
const PREFERRED_ARRAY_KEYS = [
  'cards',
  'workspaces',
  'groups',
  'applications',
  'branches',
  'builds',
  'tasks',
  'instances',
  'events',
  'stories',
  'bugs',
  'items',
  'mergeRequests',
  'candidates',
  'executions',
  'records',
  'projects',
  'services',
]

/** 详情类 Markdown 输出中展示的标量字段（中文标签 → 取值字段名集合） */
const DETAIL_FIELDS: ReadonlyArray<{ label: string; keys: readonly string[] }> = [
  { label: '状态', keys: ['statusLabel', 'status'] },
  { label: '处理人', keys: ['owner'] },
  { label: '优先级', keys: ['priority'] },
  { label: '迭代', keys: ['iterationName'] },
  { label: 'TAPD 需求', keys: ['tapdStoryId', 'tapdId'] },
  { label: '缺陷 ID', keys: ['bugId'] },
  { label: '需求', keys: ['storyId'] },
  { label: '端口', keys: ['port'] },
  { label: '目录', keys: ['cwd'] },
  { label: '数据来源', keys: ['source'] },
  { label: '更新时间', keys: ['updatedAt'] },
]

/**
 * 判定值是否为普通对象（排除 null 与数组）。
 * @param value 任意值
 * @returns 是普通对象返回 true
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把未知值归一化为可读字符串（仅处理标量；对象/数组返回空串，由调用方另行处理）。
 * @param value 任意值
 * @returns 字符串；非标量返回空串
 */
function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * 去除 `mcp__devtask__` 前缀，得到 MCP 工具短名。
 * @param toolName SDK 工具名
 * @returns 工具短名
 */
function shortToolName(toolName: string): string {
  return toolName.startsWith(DEVTASK_MCP_PREFIX)
    ? toolName.slice(DEVTASK_MCP_PREFIX.length)
    : toolName
}

/**
 * 将文本转义为 OpenUI Lang 双引号字符串字面量（支持 `\n` / `\t` / `\"` / `\\` 转义）。
 * @param value 原始文本
 * @returns 可嵌入 OpenUI Lang 的带引号字面量
 */
export function quoteOpenUiString(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\r', '\\n')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
  return `"${escaped}"`
}

/**
 * 从工具结果原文中提取实际载荷文本。
 *
 * MCP 工具返回的 `content` 在某些 SDK 版本中会被序列化为
 * `[{"type":"text","text":"<JSON>"}]` 字符串，此时应脱掉外层内容块、拼接各 `text`；
 * 已经是普通 JSON 文本时原样返回。
 *
 * @param raw 工具结果原文
 * @returns 载荷文本（可能是 JSON 字符串或普通文本）
 */
export function extractMcpPayloadText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (!trimmed.startsWith('[')) return raw
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(
        (item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string',
      )
    ) {
      return parsed.map((item) => (item as { text: string }).text).join('\n')
    }
  } catch {
    // 非 JSON 数组：按原始文本处理
  }
  return raw
}

/** 需求卡展示字段（由后端按 StoryCard 签名归一化） */
interface StoryCardView {
  cardId: string
  title: string
  status: string
  tapdStoryId: string
  workspaceName: string
  phase: string
  kind: string
}

/**
 * TAPD 状态码 → 中文状态名（复用共享状态映射；未知状态回退原始 code）。
 * @param code TAPD 状态码（如 status_9）
 * @returns 中文状态名或原始状态码
 */
function tapdStatusLabel(code: string): string {
  if (!code) return ''
  return STORY_STATUS_META[code]?.label ?? code
}

/**
 * 把单张需求上下文卡归一化为 StoryCard 所需字段。
 * @param raw 原始卡片对象
 * @returns 归一化视图；缺少 cardId 时返回 undefined
 */
function toStoryCardView(raw: unknown): StoryCardView | undefined {
  if (!isRecord(raw)) return undefined
  const cardId = asString(raw.cardId)
  if (!cardId) return undefined
  const tapd = isRecord(raw.tapd) ? raw.tapd : undefined
  const workspace = isRecord(raw.workspace) ? raw.workspace : undefined
  const story = isRecord(raw.story) ? raw.story : undefined
  const statusCode = tapd ? asString(tapd.status) : ''
  const title = (tapd && asString(tapd.title)) || (story && asString(story.storyId)) || cardId
  const phase = story
    ? `${asString(story.mode) || 'run'} · Phase ${asString(story.phase) || '0'}`
    : ''
  return {
    cardId,
    title,
    status: tapdStatusLabel(statusCode),
    tapdStoryId: tapd ? asString(tapd.tapdStoryId) : '',
    workspaceName: workspace ? asString(workspace.name) : '',
    phase,
    kind: asString(raw.kind),
  }
}

/**
 * 生成一条 StoryCard 组件语句。
 * @param varName 语句变量名（root 或 card0…）
 * @param card 归一化需求卡
 * @returns OpenUI Lang 语句
 */
function storyCardStatement(varName: string, card: StoryCardView): string {
  return `${varName} = StoryCard(${quoteOpenUiString(card.cardId)}, ${quoteOpenUiString(card.title)}, ${quoteOpenUiString(card.status)}, ${quoteOpenUiString(card.tapdStoryId)}, ${quoteOpenUiString(card.workspaceName)}, ${quoteOpenUiString(card.phase)})`
}

/**
 * 构建需求上下文卡列表的 OpenUI Lang 程序（Stack + 最多 N 张 StoryCard + 汇总 Text）。
 * @param payload 工具载荷（{ cards, total, snapshotAt }）
 * @returns OpenUI Lang 程序
 */
function buildStoryCardsProgram(payload: Record<string, unknown>): string {
  const rawCards = Array.isArray(payload.cards) ? payload.cards : []
  const cards = rawCards
    .map(toStoryCardView)
    .filter((card): card is StoryCardView => card !== undefined)
  if (cards.length === 0) {
    return `root = Text(${quoteOpenUiString('未找到需求上下文卡。')})`
  }

  const shown = cards.slice(0, MAX_STORY_CARDS)
  const total = typeof payload.total === 'number' ? payload.total : cards.length
  const snapshotAt = asString(payload.snapshotAt)
  const statements: string[] = []
  const childNames: string[] = []
  shown.forEach((card, idx) => {
    const name = `card${idx}`
    childNames.push(name)
    statements.push(storyCardStatement(name, card))
  })
  if (total > shown.length || snapshotAt) {
    const note =
      total > shown.length
        ? `共 ${total} 张需求上下文卡${snapshotAt ? `（快照 ${snapshotAt}）` : ''}，仅展示前 ${shown.length} 张；可按关键词或 cardId 过滤后查看。`
        : `快照时间 ${snapshotAt}`
    statements.push(`note = Text(${quoteOpenUiString(note)})`)
    childNames.push('note')
  }
  return [`root = Stack("vertical", 8, [${childNames.join(', ')}])`, ...statements].join('\n')
}

/**
 * 构建单张需求上下文卡（get_story_context_card）的 OpenUI Lang 程序。
 * @param payload 工具载荷（{ card, snapshotAt }）
 * @returns OpenUI Lang 程序；载荷结构不符返回 undefined
 */
function buildSingleStoryCardProgram(payload: Record<string, unknown>): string | undefined {
  if (!isRecord(payload.card)) return undefined
  const card = toStoryCardView(payload.card)
  if (!card) return undefined
  return storyCardStatement('root', card)
}

/**
 * 格式化表格单元格值（标量直接转字符串；数组/对象返回摘要）。
 * @param value 原始单元格值
 * @returns 单元格文本
 */
function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `${value.length} 项`
  if (isRecord(value)) {
    const title = asString(value.title) || asString(value.name) || asString(value.label)
    return title || `${Object.keys(value).length} 个字段`
  }
  return ''
}

/**
 * 生成 Table 程序（超出截断行数时补充说明 Text，使用 Stack 承载）。
 * @param columns 表头
 * @param rows 行数据（键为表头）
 * @param note 可选底部说明
 * @returns OpenUI Lang 程序
 */
function tableProgram(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, string>>,
  note?: string,
): string {
  const columnsLiteral = `[${columns.map((column) => quoteOpenUiString(column)).join(', ')}]`
  const rowsLiteral = `[${rows
    .map(
      (row) =>
        `{ ${columns
          .map((column) => `${quoteOpenUiString(column)}: ${quoteOpenUiString(row[column] ?? '')}`)
          .join(', ')} }`,
    )
    .join(', ')}]`
  const tableStatement = `table = Table(${columnsLiteral}, ${rowsLiteral})`
  if (!note) return `root = Table(${columnsLiteral}, ${rowsLiteral})`
  return [
    `root = Stack("vertical", 8, [table, note])`,
    tableStatement,
    `note = Text(${quoteOpenUiString(note)})`,
  ].join('\n')
}

/**
 * 把工作区列表载荷转换为专用表格（工作区 / 项目数 / 分支 / 绑定 TAPD / 路径）。
 * @param payload 工具载荷（{ workspaces, total }）
 * @returns OpenUI Lang 程序
 */
function buildWorkspacesProgram(payload: Record<string, unknown>): string | undefined {
  if (!Array.isArray(payload.workspaces)) return undefined
  const workspaces = payload.workspaces.filter(isRecord)
  if (workspaces.length === 0) return undefined
  const columns = ['工作区', '项目数', '分支', '绑定 TAPD', '路径']
  const rows = workspaces.slice(0, MAX_TABLE_ROWS).map((workspace) => {
    const projects = Array.isArray(workspace.projects) ? workspace.projects.filter(isRecord) : []
    const branches = projects
      .map((project) => asString(project.branch) || asString(project.name))
      .filter(Boolean)
    const tapdStoryId = asString(workspace.tapdStoryId)
    return {
      工作区: asString(workspace.name),
      项目数: `${projects.length} 个`,
      分支: Array.from(new Set(branches)).join(', '),
      '绑定 TAPD': tapdStoryId || '未绑定',
      路径: asString(workspace.path),
    }
  })
  const total = typeof payload.total === 'number' ? payload.total : workspaces.length
  const note =
    total > rows.length ? `共 ${total} 个工作区，仅展示前 ${rows.length} 个。` : undefined
  return tableProgram(columns, rows, note)
}

/**
 * 在主载荷中查找可表格化展示的主数组。
 * @param payload 工具载荷对象
 * @returns 命中的数组字段与内容；未找到返回 undefined
 */
function findMainArray(
  payload: Record<string, unknown>,
): { key: string; items: unknown[] } | undefined {
  for (const key of PREFERRED_ARRAY_KEYS) {
    const value = payload[key]
    if (Array.isArray(value) && value.length > 0) return { key, items: value }
  }
  for (const [key, value] of Object.entries(payload)) {
    if (Array.isArray(value) && value.some((item) => isRecord(item))) {
      return { key, items: value }
    }
  }
  return undefined
}

/**
 * 把任意数组载荷转换为通用 Table 程序（对象数组按首项键推导列；标量数组用单列）。
 * @param shortName 工具短名（用于单值列表表头）
 * @param items 数组数据
 * @param total 载荷中的总数（缺省为数组长度）
 * @returns OpenUI Lang 程序；数组为空返回 undefined
 */
function buildGenericTableProgram(
  shortName: string,
  items: readonly unknown[],
  total: number,
): string | undefined {
  if (items.length === 0) return undefined
  const first = items[0]
  if (isRecord(first)) {
    const keys = Object.keys(first).slice(0, MAX_TABLE_COLUMNS)
    const columns = keys.map((key) => FIELD_LABELS[key] ?? key)
    const rows = items.slice(0, MAX_TABLE_ROWS).map((item) => {
      const record = isRecord(item) ? item : {}
      const row: Record<string, string> = {}
      keys.forEach((key, index) => {
        row[columns[index]!] = formatCellValue(record[key])
      })
      return row
    })
    const note = total > rows.length ? `共 ${total} 条，仅展示前 ${rows.length} 条。` : undefined
    return tableProgram(columns, rows, note)
  }
  const header = SINGLE_VALUE_HEADERS[shortName] ?? '值'
  const rows = items.slice(0, MAX_TABLE_ROWS).map((item) => ({ [header]: formatCellValue(item) }))
  const note = total > rows.length ? `共 ${total} 条，仅展示前 ${rows.length} 条。` : undefined
  return tableProgram([header], rows, note)
}

/**
 * 截断长文本并附带截断说明。
 * @param text 原始文本
 * @param maxLength 最大字符数
 * @returns 截断后的文本
 */
function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength)}…（已截断，原 ${text.length} 字符）`
}

/**
 * 把详情类载荷（无主数组）转换为 Markdown 文档文本。
 * @param payload 载荷
 * @param shortName 工具短名
 * @returns Markdown 文本
 */
function buildMarkdownDocument(payload: Record<string, unknown>, shortName: string): string {
  const detail = isRecord(payload.story)
    ? payload.story
    : isRecord(payload.bug)
      ? payload.bug
      : isRecord(payload.card)
        ? payload.card
        : payload
  const title =
    asString(detail.title) || asString(detail.name) || asString(payload.title) || shortName
  const lines: string[] = [`## ${title}`]

  const metaLines: string[] = []
  const seen = new Set<string>()
  for (const field of DETAIL_FIELDS) {
    if (seen.has(field.label)) continue
    for (const key of field.keys) {
      const rawText = asString(detail[key]) || asString(payload[key])
      if (!rawText) continue
      // 状态优先把 TAPD 状态码翻译为中文名（未知码原样保留）
      const text = field.label === '状态' ? tapdStatusLabel(rawText) : rawText
      seen.add(field.label)
      metaLines.push(`- **${field.label}**：${text}`)
      break
    }
  }
  if (metaLines.length > 0) {
    lines.push('', ...metaLines)
  }

  const description = asString(detail.description)
  if (description) {
    lines.push('', '### 描述', '', clampText(description, MAX_MARKDOWN_CHARS))
  }

  const children = Array.isArray(payload.children)
    ? payload.children
    : Array.isArray(detail.children)
      ? detail.children
      : []
  if (children.length > 0) {
    const childLines = children
      .filter(isRecord)
      .slice(0, MAX_TABLE_ROWS)
      .map((child) => {
        const childTitle = asString(child.title) || asString(child.storyId) || asString(child.name)
        const childId = asString(child.tapdStoryId) || asString(child.storyId) || asString(child.id)
        const status = tapdStatusLabel(asString(child.status))
        return `- ${childTitle || childId}${childId && childTitle ? `（${childId}）` : ''}${status ? ` · ${status}` : ''}`
      })
    if (childLines.length > 0) {
      lines.push('', '### 子需求', '', ...childLines)
    }
  }

  // 没有任何可读字段时，把结构化载荷以 JSON 代码块呈现，至少保留缩进与换行
  if (metaLines.length === 0 && !description && children.length === 0) {
    const compact = JSON.stringify(detail, null, 2)
    lines.push('', '```json', clampText(compact, MAX_MARKDOWN_CHARS), '```')
  }
  return lines.join('\n')
}

/**
 * 生成兜底 Text（Markdown 或 JSON 代码块），替代原始截断字符串。
 * @param shortName 工具短名
 * @param payloadText 载荷 JSON 文本
 * @param payload 解析后的载荷对象（解析失败为 undefined）
 * @returns OpenUI Lang 程序
 */
function buildFallbackTextProgram(
  shortName: string,
  payloadText: string,
  payload: unknown,
): string {
  if (isRecord(payload)) {
    const markdown = buildMarkdownDocument(payload, shortName)
    return `root = Text(${quoteOpenUiString(markdown)})`
  }
  const trimmed = payloadText.trim()
  if (!trimmed) {
    return `root = Text(${quoteOpenUiString(`${shortName}：无返回内容`)})`
  }
  const markdown = `## ${shortName}\n\n\`\`\`text\n${clampText(trimmed, MAX_MARKDOWN_CHARS)}\n\`\`\``
  return `root = Text(${quoteOpenUiString(markdown)})`
}

/**
 * 把展示类 MCP 工具结果构建为结构化 OpenUI Lang 程序。
 *
 * 工具载荷优先按工具语义映射为 `StoryCard` / `Table` / `Text`；无法识别时回退为
 * 通用 `Table`（找到主数组）或 Markdown/JSON 代码块 `Text`（详情或未知载荷）。
 *
 * @param toolName SDK 传入的工具名（原生名或 `mcp__devtask__<name>`）
 * @param rawResult 工具结果原文（原始 content 文本或 MCP content-block 数组序列化串）
 * @returns 一段合法的 OpenUI Lang 程序文本
 */
export function buildOpenUiLangForToolResult(toolName: string, rawResult: string): string {
  const shortName = shortToolName(toolName)
  const payloadText = extractMcpPayloadText(rawResult)
  let payload: unknown
  try {
    payload = JSON.parse(payloadText.trim())
  } catch {
    payload = undefined
  }

  if (isRecord(payload)) {
    // 1) 需求上下文卡（列表 / 单张）
    if (shortName === 'list_story_context_cards' || Array.isArray(payload.cards)) {
      if (Array.isArray(payload.cards)) return buildStoryCardsProgram(payload)
    }
    if (shortName === 'get_story_context_card' || (isRecord(payload.card) && payload.card.cardId)) {
      const single = buildSingleStoryCardProgram(payload)
      if (single) return single
    }

    // 2) 工作区专用表格
    if (shortName === 'list_workspaces') {
      const workspaces = buildWorkspacesProgram(payload)
      if (workspaces) return workspaces
    }

    // 3) 详情类工具（载荷含 story / bug 详情对象等）→ Markdown 文档，避免被 children 等数组误判为表格
    const hasDetailRecord = isRecord(payload.story) || isRecord(payload.bug)
    if (DETAIL_TOOL_NAMES.has(shortName) || hasDetailRecord) {
      return buildFallbackTextProgram(shortName, payloadText, payload)
    }

    // 4) 通用数组 → Table（分组 / 应用 / 分支 / 构建 / 定时巡检 / 实例 / TAPD 列表 …）
    const mainArray = findMainArray(payload)
    if (mainArray) {
      const total = typeof payload.total === 'number' ? payload.total : mainArray.items.length
      const table = buildGenericTableProgram(shortName, mainArray.items, total)
      if (table) return table
    }
  }

  // 5) 未知载荷 → Markdown/JSON 代码块 Text 兜底
  return buildFallbackTextProgram(shortName, payloadText, payload)
}
