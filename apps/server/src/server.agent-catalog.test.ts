import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentCatalogResponseSchema } from '@devtask/shared'
import { DEVTASK_MCP_PREFIX, DEVTASK_MCP_TOOL_RISKS } from './agent/tool-policy.js'
import { buildServer } from './server.js'

const TOKEN = 'c'.repeat(64)
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('agent prompt templates', () => {
  it('init-and-bind-workspace 模板要求轮询到 succeeded 并保留刷新兜底', async () => {
    const { AGENT_PROMPT_TEMPLATES } = await import('./agent/devtask-catalog.js')
    const template = AGENT_PROMPT_TEMPLATES.find((item) => item.id === 'init-and-bind-workspace')
    expect(template?.toolNames).toContain('get_workspace_init_job')
    expect(template?.toolNames).toContain('refresh_workspaces')
    expect(template?.prompt).toContain('不要跳过轮询直接 bind')
  })
})

describe('GET /api/v1/agent/catalog', () => {
  it('requires console authentication', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-catalog-auth-'))
    tempDirs.push(dataDirectory)
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/agent/catalog' })
      expect(res.statusCode).toBe(401)
    } finally {
      await app.close()
    }
  })

  it('returns all 42 devtask MCP tools synced 1:1 with DEVTASK_MCP_TOOL_RISKS and valid prompt templates', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-agent-catalog-'))
    tempDirs.push(dataDirectory)
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/agent/catalog',
        headers: { 'x-devtask-token': TOKEN },
      })
      expect(res.statusCode).toBe(200)
      const parsed = agentCatalogResponseSchema.parse(res.json())

      const expectedNames = Object.keys(DEVTASK_MCP_TOOL_RISKS).sort()
      const actualNames = parsed.tools.map((item) => item.name).sort()
      expect(actualNames).toEqual(expectedNames)
      expect(parsed.tools).toHaveLength(42)
      expect(parsed.tools.find((t) => t.name === 'list_tapd_story_bugs')).toMatchObject({
        category: 'tapd',
        risk: 'read_auto',
        requiresApproval: false,
      })
      expect(parsed.tools.find((t) => t.name === 'get_tapd_bug')).toMatchObject({
        category: 'tapd',
        risk: 'read_auto',
        requiresApproval: false,
      })

      for (const tool of parsed.tools) {
        expect(tool.fullName).toBe(`${DEVTASK_MCP_PREFIX}${tool.name}`)
        expect(tool.risk).toBe(DEVTASK_MCP_TOOL_RISKS[tool.name])
        expect(tool.requiresApproval).toBe(
          tool.risk === 'confirm_required' || tool.risk === 'native_confirm',
        )
        // 遵守 GLOSSARY.md：避免使用禁用同义词「定时任务」
        expect(tool.labelZh).not.toContain('定时任务')
        expect(tool.description).not.toContain('定时任务')
      }

      expect(parsed.templates.length).toBeGreaterThanOrEqual(8)
      const validToolSet = new Set([...expectedNames, 'Bash'])
      for (const tpl of parsed.templates) {
        for (const name of tpl.toolNames) {
          expect(validToolSet.has(name)).toBe(true)
        }
        expect(tpl.title).not.toContain('定时任务')
        expect(tpl.summary).not.toContain('定时任务')
        expect(tpl.prompt).not.toContain('定时任务')
      }
    } finally {
      await app.close()
    }
  })
})
