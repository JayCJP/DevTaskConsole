/**
 * 小熊 Agent OpenUI 白名单 system prompt 生成。
 *
 * 读取构建期由 `@openuidev/cli generate --spec` 生成并入库的
 * `apps/web/src/lib/openui.spec.json`，用 lang-core 的 `generateSystemPrompt`
 * 产出「模型只能输出白名单组件」的提示词。
 *
 * 设计要点：
 * - spec.json 是组件 props 契约的唯一真源；此处不硬编码组件签名，避免漂移。
 * - 不接 Thesys Gateway / API Key；仅做本地 prompt 生成。
 * - 路径按 `import.meta.url` 解析，dev（tsx 跑 src）与 build（node 跑 dist）层级一致。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateSystemPrompt, type LibrarySpec } from '@openuidev/lang-core'

/** OpenUI 组件白名单 spec 的相对路径（从 apps/server/src/agent 起算，dist 同层级） */
const OPENUI_SPEC_RELATIVE_PATH = join('..', '..', '..', 'web', 'src', 'lib', 'openui.spec.json')

/**
 * 解析 OpenUI spec.json 的绝对路径。
 *
 * @returns spec.json 绝对路径
 * @throws 候选路径均不存在时报错，提示先运行 CLI 生成 spec
 */
function resolveOpenUiSpecPath(): string {
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), OPENUI_SPEC_RELATIVE_PATH),
    join(process.cwd(), OPENUI_SPEC_RELATIVE_PATH),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    throw new Error(
      `OpenUI spec.json 不存在，请先运行 CLI 生成：npx @openuidev/cli generate <library> --spec --out apps/web/src/lib/openui.spec.json（已尝试：${candidates.join(', ')}）`,
    )
  }
  return found
}

/**
 * 小熊 Agent 的 OpenUI 使用约定（追加在 lang-core 通用提示词之后，覆盖其「整条回复必须是 openui-lang」口径）。
 *
 * 背景：lang-core 生成的通用提示词要求模型“整条回复必须是合法 openui-lang”，模型因此会把
 * Markdown 总结也包成 `root = Text("...")`，导致正文以纯文本渲染、Markdown 格式丢失。
 * 这里明确叙述性回复直接输出 Markdown 正文，仅结构化展示 / 交互结果才输出 OpenUI Lang。
 */
const BEAR_AGENT_OPENUI_USAGE_RULES = [
  '## 小熊 Agent 输出约定（优先于上方通用规则）',
  '1. 纯文字回复（说明、总结、方案、问答等叙述性内容）直接输出 Markdown 正文（可用标题、列表、加粗、表格、代码块），不要包裹为 `root = Text(...)` 或其他 openui-lang 程序。',
  '2. 仅当回复主体是结构化展示 / 交互组件（需求卡 StoryCard、指标 Metric、表格 Table、权限确认卡 ApprovalCard）时，才输出完整的 openui-lang 程序。',
  '3. 工具返回的展示类结果已由系统自动渲染为卡片 / 表格，正文中不要重复粘贴原始 JSON。',
].join('\n')

/**
 * 读取并生成 OpenUI 白名单 system prompt 片段（白名单组件说明 + 本应用输出约定）。
 *
 * @returns 供 `systemPrompt.append` 使用的提示词（含白名单组件说明与输出约定）
 */
export function buildOpenUiSystemPrompt(): string {
  const specPath = resolveOpenUiSpecPath()
  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as LibrarySpec
  return `${generateSystemPrompt({ library: spec })}\n\n${BEAR_AGENT_OPENUI_USAGE_RULES}`
}
