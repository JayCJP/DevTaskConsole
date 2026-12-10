import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { AppSettingsStore, resolveConfigSync } from '../settings/app-settings-store.js'

const serverConfigSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** 子进程握手超时（毫秒），缺省由客户端使用内置默认值 */
  timeout: z.number().int().positive().max(600_000).optional(),
})

export type McpServerConfig = z.infer<typeof serverConfigSchema>

/**
 * 解析 mcp.json 路径（启动期读取，改动后需重启服务生效）。
 *
 * 优先级：app_settings.mcpConfigPath → 环境变量 DEVTASK_MCP_CONFIG → 用户目录下默认路径。
 * @param store 全局配置表 store；缺省时按默认数据目录构造，测试可注入隔离实例
 * @returns 生效的 mcp.json 路径
 */
export function getMcpConfigPath(store: AppSettingsStore = new AppSettingsStore()): string {
  return (
    resolveConfigSync('mcpConfigPath', process.env.DEVTASK_MCP_CONFIG, store) ??
    join(homedir(), '.codebuddy', 'mcp.json')
  )
}

export async function loadMcpServerConfig(
  name: string,
  configPath = getMcpConfigPath(),
): Promise<McpServerConfig | null> {
  let contents: string
  try {
    contents = await readFile(configPath, 'utf8')
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null
    throw error
  }

  let config: unknown
  try {
    config = JSON.parse(contents)
  } catch {
    throw new Error('The MCP configuration file is not valid JSON.')
  }

  if (!isRecord(config) || !isRecord(config.mcpServers)) {
    throw new Error('The MCP configuration file must contain an mcpServers object.')
  }
  const entry = config.mcpServers[name]
  if (entry === undefined) return null

  const parsed = serverConfigSchema.safeParse(entry)
  if (!parsed.success) {
    throw new Error(`The MCP server configuration "${name}" is invalid.`)
  }
  return parsed.data
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code
}
