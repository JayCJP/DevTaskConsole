import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createSdkMcpServer, tool, type SdkMcpServerResult } from '@tencent-ai/agent-sdk'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  agentSseEventSchema,
  type AgentSseEvent,
  type Snapshot,
  type StoryContextCard,
} from '@devtask/shared'
import { DEVTASK_MCP_TOOL_RISKS, createDevtaskMcpServer } from './agent/devtask-mcp.js'
import type { DevtaskMcpDeps } from './agent/devtask-mcp.js'
import type { AgentSdkQueryHandle, AgentSdkQueryRequest, AgentSdkRuntime } from './agent/runtime.js'
import { classifyAgentTool } from './agent/tool-policy.js'
import type { DevOpsAdapter } from './integrations/devops.js'
import type { GitLabAdapter } from './integrations/gitlab.js'
import type { TapdAdapter } from './integrations/tapd.js'
import { buildServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import type { CodeBuddyApi } from './services/codebuddy-api.js'
import { CronService } from './services/cron/cron-service.js'
import type { CronExecutionReader } from './services/cron-executions.js'
import type { ScheduledTaskClient } from './services/scheduled-tasks.js'
import type { StoryService, StoryServiceSupervisor } from './services/story-service-supervisor.js'
import { resetDatabaseForTests } from './storage/database.js'
import { TapdSourceStore } from './storage/tapd-source-store.js'
import { WorkspaceBindingStore } from './workspaces/bindings.js'
import type { WorkspaceInitializer } from './workspaces/initializer.js'

const TOKEN = 'test-agent-mcp-token'
const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function createTempDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-agent-mcp-'))
  directories.push(directory)
  return directory
}

async function seedApiKey(dataDirectory: string): Promise<void> {
  const store = new AppSettingsStore(dataDirectory)
  await store.set('agentApiKey', 'sk-test-mcp-key')
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'x-devtask-token': TOKEN, ...extra }
}

async function startLoopback(app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to obtain loopback server address')
  }
  return `http://127.0.0.1:${address.port}`
}

async function readSseEvents(
  response: Response,
  onEvent?: (event: AgentSseEvent) => void | Promise<void>,
): Promise<AgentSseEvent[]> {
  if (!response.body) throw new Error('SSE response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events: AgentSseEvent[] = []

  const processFrame = async (frame: string): Promise<void> => {
    const lines = frame.split(/\r?\n/)
    let eventName = ''
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) return
    const parsed = agentSseEventSchema.parse(JSON.parse(dataLines.join('\n')) as unknown)
    if (eventName) expect(parsed.type).toBe(eventName)
    events.push(parsed)
    await onEvent?.(parsed)
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (;;) {
      const separatorIndex = buffer.indexOf('\n\n')
      if (separatorIndex === -1) break
      const frame = buffer.slice(0, separatorIndex)
      buffer = buffer.slice(separatorIndex + 2)
      await processFrame(frame)
    }
  }
  const trailing = buffer.trim()
  if (trailing) await processFrame(trailing)
  return events
}

async function connectDevtaskMcpClient(request: AgentSdkQueryRequest): Promise<{
  client: Client
  close: () => Promise<void>
}> {
  const serverConfig = request.mcpServers?.devtask as SdkMcpServerResult | undefined
  if (!serverConfig || serverConfig.type !== 'sdk') {
    throw new Error('Expected in-process devtask SDK MCP server to be mounted by default')
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await serverConfig.instance.connect(serverTransport)
  const client = new Client({ name: 'test-bear-agent-client', version: '1.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await serverConfig.instance.close()
    },
  }
}

function parseMcpJson(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  const text = content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  return JSON.parse(text) as unknown
}

function emptySnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    snapshotAt: '2026-12-10T09:00:00.000Z',
    channels: {},
    requirements: [],
    bugs: [],
    harnessBugs: [],
    openQuestions: [],
    harnessActive: [],
    inbox: [],
    crons: [],
    ...overrides,
  }
}

function sampleCard(overrides: Partial<StoryContextCard> = {}): StoryContextCard {
  return {
    cardId: 'tapd:1138260062001098412',
    kind: 'full_story',
    tapd: {
      tapdStoryId: '1138260062001098412',
      title: '直播间弱网重连优化',
      status: '开发中',
      iterationName: '2026-W50',
      owner: '张三',
      priority: 'High',
      bugNew: 1,
      bugReopened: 0,
      hierarchy: 'standalone',
    },
    workspace: {
      name: 'ws-live-reconnect',
      localPath: 'D:/worktrees/ws-live-reconnect',
      repos: [{ name: 'web-live', branch: 'feat/reconnect' }],
      missingProjects: [],
    },
    story: {
      storyId: 'live-reconnect',
      mode: 'run',
      phase: 2,
      harnessActive: false,
    },
    instance: {
      status: 'stopped',
    },
    crons: [],
    snapshotAt: '2026-12-10T09:00:00.000Z',
    ...overrides,
  }
}

describe('Bear Agent in-process devtask MCP server & safety gates', () => {
  it('mounts in-process devtask MCP server by default, excludes out-of-scope tools, and auto-allows read_auto and local_low tools', async () => {
    const dataDirectory = await createTempDataDirectory()
    await seedApiKey(dataDirectory)
    const workspacesRoot = join(dataDirectory, 'workspaces')

    const startedService: StoryService = {
      storyId: 'live-reconnect',
      port: 4321,
      cwd: join(workspacesRoot, 'ws-live-reconnect/web-live'),
      pid: 99999,
      status: 'running',
      updatedAt: '2026-12-10T09:01:00.000Z',
    }
    const ensureRunning = vi.fn().mockResolvedValue(startedService)
    const fakeSupervisor = {
      ensureRunning,
      inspectAll: vi.fn().mockResolvedValue([]),
      inspect: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      remove: vi.fn(),
      list: vi.fn().mockResolvedValue([]),
    } as unknown as StoryServiceSupervisor

    let listedToolNames: string[] = []
    let cardsToolOutput: unknown
    let startToolOutput: unknown

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const { client, close } = await connectDevtaskMcpClient(request)
            try {
              const listed = await client.listTools()
              listedToolNames = listed.tools.map((t) => t.name)

              const readPerm = await request.canUseTool(
                'mcp__devtask__list_story_context_cards',
                { query: '弱网' },
                { signal: request.abortController.signal, toolUseID: 'tu-read-1' },
              )
              expect(readPerm.behavior).toBe('allow')
              const cardsResult = await client.callTool({
                name: 'list_story_context_cards',
                arguments: { query: '弱网' },
              })
              expect(cardsResult.isError).not.toBe(true)
              cardsToolOutput = parseMcpJson(cardsResult)

              const startPerm = await request.canUseTool(
                'mcp__devtask__start_instance',
                { storyId: 'live-reconnect' },
                { signal: request.abortController.signal, toolUseID: 'tu-start-1' },
              )
              expect(startPerm.behavior).toBe('allow')
              const startResult = await client.callTool({
                name: 'start_instance',
                arguments: { storyId: 'live-reconnect' },
              })
              expect(startResult.isError).not.toBe(true)
              startToolOutput = parseMcpJson(startResult)

              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-1',
                session_id: 'sdk-mcp-1',
                duration_ms: 10,
                duration_api_ms: 5,
                is_error: false,
                num_turns: 1,
                result: '查询并启动实例完成。',
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
                permission_denials: [],
              }
            } finally {
              await close()
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentRuntime: fakeRuntime,
      storyServiceSupervisor: fakeSupervisor,
      storyContextCardsProvider: async () => ({
        cards: [sampleCard()],
        snapshotAt: '2026-12-10T09:00:00.000Z',
      }),
      snapshotProvider: async () =>
        emptySnapshot({
          requirements: [
            {
              storyId: 'live-reconnect',
              title: '直播间弱网重连优化',
              workspacePath: 'ws-live-reconnect/web-live',
            },
          ],
        }),
    })

    try {
      const baseUrl = await startLoopback(app)
      const sessionRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: 'MCP 冒烟' }),
      })
      const session = (await sessionRes.json()) as { id: string }

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '查下弱网需求并启动实例' }),
      })
      expect(sseRes.status).toBe(200)
      const events = await readSseEvents(sseRes)

      // No approval prompt for read_auto / local_low（新协议下审批挂起通过 tool part 的 status 表达）
      expect(
        events.some(
          (event) =>
            event.type === 'part' &&
            event.part.type === 'tool' &&
            event.part.toolCall.status === 'awaiting_approval',
        ),
      ).toBe(false)
      expect(events.some((event) => event.type === 'turn_done')).toBe(true)

      // Verify core tools registered and out-of-scope tools absent
      expect(listedToolNames).toContain('list_story_context_cards')
      expect(listedToolNames).toContain('start_instance')
      expect(listedToolNames).toContain('trigger_devops_build')
      expect(listedToolNames).toContain('deploy_devops_multiple')
      expect(listedToolNames).toContain('create_workspace_merge_requests')

      const forbiddenPatterns = [
        /job/i,
        /transcript/i,
        /merge_mr/i,
        /approve_mr/i,
        /comment_mr/i,
        /pipeline/i,
        /create_branch/i,
        /delete_branch/i,
      ]
      for (const name of listedToolNames) {
        if (name === 'get_workspace_init_job') continue
        for (const pattern of forbiddenPatterns) {
          expect(name).not.toMatch(pattern)
        }
      }

      // Verify read_auto & local_low results came from real handlers (and pid stripped from instance)
      expect(cardsToolOutput).toMatchObject({
        total: 1,
        cards: [{ cardId: 'tapd:1138260062001098412' }],
      })
      expect(ensureRunning).toHaveBeenCalledTimes(1)
      expect(startToolOutput).toEqual({
        storyId: 'live-reconnect',
        port: 4321,
        cwd: startedService.cwd,
        status: 'running',
        updatedAt: startedService.updatedAt,
      })
      expect(startToolOutput).not.toHaveProperty('pid')
    } finally {
      await app.close()
    }
  })

  it('requires approval for confirm_required tools: executes real MCP handler when approved and causes zero side effects when rejected', async () => {
    const dataDirectory = await createTempDataDirectory()
    await seedApiKey(dataDirectory)
    const workspacesRoot = join(dataDirectory, 'workspaces')

    const workspaceBindings = new WorkspaceBindingStore(dataDirectory)
    await workspaceBindings.upsertScan({
      name: 'ws-release',
      path: join(workspacesRoot, 'ws-release'),
      projectsJson: JSON.stringify([
        {
          name: 'web-live',
          path: join(workspacesRoot, 'ws-release', 'web-live'),
          branch: 'feat/reconnect',
          worktree: true,
        },
      ]),
      missingProjectsJson: JSON.stringify([]),
    })

    const createMergeRequest = vi.fn().mockResolvedValue({
      projectId: 101,
      id: '42',
      title: 'feat/reconnect -> pre',
      sourceBranch: 'feat/reconnect',
      targetBranch: 'pre',
      state: 'opened',
      webUrl: 'https://gitlab.example.com/group/web-live/-/merge_requests/42',
    })
    const fakeGitLab = {
      findProjects: vi
        .fn()
        .mockResolvedValue([{ id: 101, name: 'web-live', pathWithNamespace: 'group/web-live' }]),
      listMergeRequests: vi.fn().mockResolvedValue([]),
      createMergeRequest,
      getMergeRequestDetails: vi.fn(),
      getMergeRequestDiffSummary: vi.fn(),
    } as unknown as GitLabAdapter

    const triggerBuild = vi.fn().mockResolvedValue({ number: '9001' })
    const fakeDevOps = {
      getGroups: vi.fn().mockResolvedValue([]),
      getApplications: vi.fn().mockResolvedValue([]),
      getBranches: vi.fn().mockResolvedValue([]),
      getBuildRecords: vi.fn().mockResolvedValue([]),
      triggerBuild,
      deployMultiple: vi.fn(),
    } as unknown as DevOpsAdapter

    let mrToolResult: unknown
    let rejectedDecision: string | undefined

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const { client, close } = await connectDevtaskMcpClient(request)
            try {
              // 1) Approved confirm_required tool -> executes real MCP handler
              const approvePerm = await request.canUseTool(
                'mcp__devtask__create_workspace_merge_requests',
                { workspaceName: 'ws-release', targetBranch: 'pre' },
                { signal: request.abortController.signal, toolUseID: 'tu-mr-1' },
              )
              expect(approvePerm.behavior).toBe('allow')
              const callResult = await client.callTool({
                name: 'create_workspace_merge_requests',
                arguments: { workspaceName: 'ws-release', targetBranch: 'pre' },
              })
              expect(callResult.isError).not.toBe(true)
              mrToolResult = parseMcpJson(callResult)

              // 2) Rejected confirm_required tool -> must NOT invoke handler or DevOps adapter
              const rejectPerm = await request.canUseTool(
                'mcp__devtask__trigger_devops_build',
                { group: 'JenkinsFrontweb', app: 'web-live', env: 'pre' },
                { signal: request.abortController.signal, toolUseID: 'tu-build-1' },
              )
              rejectedDecision = rejectPerm.behavior
              if (rejectPerm.behavior === 'allow') {
                await client.callTool({
                  name: 'trigger_devops_build',
                  arguments: { group: 'JenkinsFrontweb', app: 'web-live', env: 'pre' },
                })
              }

              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-2',
                session_id: 'sdk-mcp-2',
                duration_ms: 10,
                duration_api_ms: 5,
                is_error: false,
                num_turns: 1,
                result: 'MR 已创建，构建已被用户拒绝跳过。',
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
                permission_denials: [],
              }
            } finally {
              await close()
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentRuntime: fakeRuntime,
      workspaceBindingStore: workspaceBindings,
      gitLabAdapter: fakeGitLab,
      devOpsAdapter: fakeDevOps,
      snapshotProvider: async () => emptySnapshot(),
    })

    try {
      const baseUrl = await startLoopback(app)
      const sessionRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '审批门控测试' }),
      })
      const session = (await sessionRes.json()) as { id: string }

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '建 MR 并触发构建' }),
      })

      const approvalsSeen: Array<{ toolName: string; risk: string; targetLabel?: string }> = []
      const toolSourcesSeen: Array<{ toolName: string; source: string; risk: string }> = []
      const seenToolIds = new Set<string>()
      const seenAwaitingIds = new Set<string>()
      const events = await readSseEvents(sseRes, async (event) => {
        if (event.type !== 'part' || event.part.type !== 'tool') return
        const toolCall = event.part.toolCall
        // 等价于原 tool_start 断言：每个 tool 首次出现时记录其来源与风险
        if (!seenToolIds.has(toolCall.id)) {
          seenToolIds.add(toolCall.id)
          toolSourcesSeen.push({
            toolName: toolCall.toolName,
            source: toolCall.source,
            risk: toolCall.risk,
          })
        }
        if (toolCall.status === 'awaiting_approval' && toolCall.approval?.status === 'pending') {
          // 同一 tool 可能多次收到 part 快照，只处理首次挂起
          if (seenAwaitingIds.has(toolCall.id)) return
          seenAwaitingIds.add(toolCall.id)
          approvalsSeen.push({
            toolName: toolCall.approval.toolName,
            risk: toolCall.approval.risk,
            ...(toolCall.approval.targetLabel
              ? { targetLabel: toolCall.approval.targetLabel }
              : {}),
          })
          const decision = toolCall.approval.toolName.includes('create_workspace_merge_requests')
            ? 'approve'
            : 'reject'
          const decideRes = await fetch(
            `${baseUrl}/api/v1/agent/approvals/${toolCall.approval.approvalId}`,
            {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({
                decision,
                ...(decision === 'reject' ? { reason: '暂不触发构建' } : {}),
              }),
            },
          )
          expect(decideRes.status).toBe(200)
        }
      })

      expect(events.some((event) => event.type === 'turn_done')).toBe(true)
      expect(approvalsSeen).toEqual([
        {
          toolName: 'mcp__devtask__create_workspace_merge_requests',
          risk: 'confirm_required',
          targetLabel: 'ws-release → pre',
        },
        {
          toolName: 'mcp__devtask__trigger_devops_build',
          risk: 'confirm_required',
          targetLabel: 'web-live → pre',
        },
      ])
      expect(toolSourcesSeen).toEqual([
        {
          toolName: 'mcp__devtask__create_workspace_merge_requests',
          source: 'devtask_mcp',
          risk: 'confirm_required',
        },
        {
          toolName: 'mcp__devtask__trigger_devops_build',
          source: 'devtask_mcp',
          risk: 'confirm_required',
        },
      ])
      expect(createMergeRequest).toHaveBeenCalledTimes(1)
      expect(mrToolResult).toMatchObject({
        workspace: 'ws-release',
        targetBranch: 'pre',
        items: [{ project: 'web-live', status: 'created', mergeRequestIid: '42' }],
      })
      expect(rejectedDecision).toBe('deny')
      expect(triggerBuild).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('enforces HARNESS_PHASE_GATE, fail-closed GATE_CHECK_FAILED, buildEnvironmentSpecs, and deployEnvironments whitelist on DevOps write tools', async () => {
    const dataDirectory = await createTempDataDirectory()
    await seedApiKey(dataDirectory)
    const workspacesRoot = join(dataDirectory, 'workspaces')

    let snapshotMode: 'phase5' | 'throw' | 'idle' = 'phase5'
    const triggerBuild = vi.fn().mockResolvedValue({ number: '888' })
    const deployMultiple = vi.fn().mockResolvedValue({ code: 0, msg: 'accepted' })
    const fakeDevOps = {
      getGroups: vi.fn().mockResolvedValue(['JenkinsFrontweb']),
      getApplications: vi.fn().mockResolvedValue(['web-live']),
      getBranches: vi.fn().mockResolvedValue([]),
      getBuildRecords: vi.fn().mockResolvedValue([]),
      triggerBuild,
      deployMultiple,
    } as unknown as DevOpsAdapter

    const results: Record<string, { isError?: boolean; body: unknown }> = {}

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const { client, close } = await connectDevtaskMcpClient(request)
            try {
              // 1) Active Harness Phase 5 blocks both build and deploy even after user approval
              snapshotMode = 'phase5'
              const gatedBuild = await client.callTool({
                name: 'trigger_devops_build',
                arguments: { group: 'JenkinsFrontweb', app: 'web-live', env: 'pre' },
              })
              results.gatedBuild = {
                isError: Boolean(gatedBuild.isError),
                body: parseMcpJson(gatedBuild),
              }

              const gatedDeploy = await client.callTool({
                name: 'deploy_devops_multiple',
                arguments: {
                  urls: ['https://artifacts.example.com/web-live-1.tar.gz'],
                  env: 'pre',
                },
              })
              results.gatedDeploy = {
                isError: Boolean(gatedDeploy.isError),
                body: parseMcpJson(gatedDeploy),
              }

              // 2) Snapshot failure -> fail-closed GATE_CHECK_FAILED
              snapshotMode = 'throw'
              const failClosedBuild = await client.callTool({
                name: 'trigger_devops_build',
                arguments: { group: 'JenkinsFrontweb', app: 'web-live', env: 'dev' },
              })
              results.failClosedBuild = {
                isError: Boolean(failClosedBuild.isError),
                body: parseMcpJson(failClosedBuild),
              }

              // 3) Harness idle -> deploy whitelist blocks prod/test/prod-txnj, allows pre-txnj
              snapshotMode = 'idle'
              for (const forbiddenEnv of ['prod', 'test', 'prod-txnj']) {
                const blocked = await client.callTool({
                  name: 'deploy_devops_multiple',
                  arguments: {
                    urls: ['https://artifacts.example.com/web-live-1.tar.gz'],
                    env: forbiddenEnv,
                  },
                })
                results[`forbidden_${forbiddenEnv}`] = {
                  isError: Boolean(blocked.isError),
                  body: (blocked.content as Array<{ text?: string }>)[0]?.text,
                }
              }

              const allowedDeploy = await client.callTool({
                name: 'deploy_devops_multiple',
                arguments: {
                  urls: ['https://artifacts.example.com/web-live-1.tar.gz'],
                  env: 'pre-txnj',
                },
              })
              results.allowedDeploy = {
                isError: Boolean(allowedDeploy.isError),
                body: parseMcpJson(allowedDeploy),
              }

              // 4) Build uses fixed backend specs: prod -> origin/master + buildOther=build (no env), dev -> env=dev
              const prodBuild = await client.callTool({
                name: 'trigger_devops_build',
                arguments: { group: 'JenkinsFrontweb', app: 'web-live', env: 'prod' },
              })
              results.prodBuild = {
                isError: Boolean(prodBuild.isError),
                body: parseMcpJson(prodBuild),
              }

              const devBuild = await client.callTool({
                name: 'trigger_devops_build',
                arguments: { group: 'JenkinsFrontweb', app: 'web-live', env: 'dev' },
              })
              results.devBuild = {
                isError: Boolean(devBuild.isError),
                body: parseMcpJson(devBuild),
              }

              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-3',
                session_id: 'sdk-mcp-3',
                duration_ms: 10,
                duration_api_ms: 5,
                is_error: false,
                num_turns: 1,
                result: '闸门测试完成。',
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
                permission_denials: [],
              }
            } finally {
              await close()
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentRuntime: fakeRuntime,
      devOpsAdapter: fakeDevOps,
      snapshotProvider: async () => {
        if (snapshotMode === 'throw') throw new Error('disk snapshot failed')
        if (snapshotMode === 'phase5') {
          return emptySnapshot({
            harnessActive: [
              {
                storyId: 'live-reconnect',
                title: '直播间弱网重连优化',
                phase: 5,
                workspacePath: 'ws-live-reconnect/web-live',
              },
            ],
          })
        }
        return emptySnapshot()
      },
    })

    try {
      const baseUrl = await startLoopback(app)
      const sessionRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: 'DevOps 闸门测试' }),
      })
      const session = (await sessionRes.json()) as { id: string }

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '测试构建与发布安全闸门' }),
      })
      const events = await readSseEvents(sseRes)
      expect(events.some((event) => event.type === 'turn_done')).toBe(true)

      expect(results.gatedBuild).toMatchObject({
        isError: true,
        body: { ok: false, error: { code: 'HARNESS_PHASE_GATE', phase: 5 } },
      })
      expect(results.gatedDeploy).toMatchObject({
        isError: true,
        body: { ok: false, error: { code: 'HARNESS_PHASE_GATE', phase: 5 } },
      })
      expect(results.failClosedBuild).toMatchObject({
        isError: true,
        body: { ok: false, error: { code: 'GATE_CHECK_FAILED' } },
      })

      for (const forbiddenEnv of ['prod', 'test', 'prod-txnj']) {
        expect(results[`forbidden_${forbiddenEnv}`]?.isError).toBe(true)
      }

      expect(deployMultiple).toHaveBeenCalledTimes(1)
      expect(deployMultiple).toHaveBeenCalledWith({
        urls: ['https://artifacts.example.com/web-live-1.tar.gz'],
        env: 'pre-txnj',
        force: '0',
        timeout: 300,
      })
      expect(results.allowedDeploy).toMatchObject({
        isError: false,
        body: { env: 'pre-txnj', force: '0', timeout: 300 },
      })

      expect(triggerBuild).toHaveBeenCalledTimes(2)
      expect(triggerBuild).toHaveBeenNthCalledWith(1, {
        group: 'JenkinsFrontweb',
        app: 'web-live',
        branch: 'origin/master',
        buildOther: 'build',
      })
      expect(triggerBuild).toHaveBeenNthCalledWith(2, {
        group: 'JenkinsFrontweb',
        app: 'web-live',
        branch: 'origin/dev',
        buildOther: 'dev',
        env: 'dev',
      })
      expect(results.prodBuild).toMatchObject({
        isError: false,
        body: { env: 'prod', branch: 'origin/master', buildOther: 'build', number: '888' },
      })
      expect(results.devBuild).toMatchObject({
        isError: false,
        body: { env: 'dev', branch: 'origin/dev', buildOther: 'dev', number: '888' },
      })
    } finally {
      await app.close()
    }
  })

  it('exercises all 6 domain tool groups (TAPD, Workspaces/Bindings, Instances, Crons, GitLab reads, DevOps reads) and verifies complete risk-policy alignment', async () => {
    const dataDirectory = await createTempDataDirectory()
    await seedApiKey(dataDirectory)
    const workspacesRoot = join(dataDirectory, 'workspaces')
    const sourceRoot = join(dataDirectory, 'sources')
    await mkdir(join(workspacesRoot, 'ws-demo'), { recursive: true })
    await writeFile(
      join(workspacesRoot, 'ws-demo', 'ws-demo.code-workspace'),
      JSON.stringify({ folders: [] }),
      'utf8',
    )
    await mkdir(join(sourceRoot, 'web-live', '.git'), { recursive: true })

    const appSettings = new AppSettingsStore(dataDirectory)
    await appSettings.set('devtaskSourceRoot', sourceRoot)

    const tapdSource = new TapdSourceStore(dataDirectory)
    await tapdSource.upsertMany([
      {
        tapdStoryId: '1138260062001098412',
        title: '直播间弱网重连优化',
        status: '开发中',
        owner: '张三',
        bugNew: 1,
        bugReopened: 0,
        fetchedAt: '2026-12-10T09:00:00.000Z',
      },
    ])

    const workspaceBindings = new WorkspaceBindingStore(dataDirectory)
    await workspaceBindings.upsertScan({
      name: 'ws-demo',
      path: join(workspacesRoot, 'ws-demo'),
      workspaceFile: join(workspacesRoot, 'ws-demo', 'ws-demo.code-workspace'),
      projectsJson: JSON.stringify([]),
      missingProjectsJson: JSON.stringify([]),
    })

    const fakeTapd: Pick<
      TapdAdapter,
      'listOwnedStories' | 'listStoryBugs' | 'getStoryDetail' | 'getBugDetail'
    > = {
      listOwnedStories: vi.fn().mockResolvedValue({
        stories: [
          {
            storyId: '1138260062001098412',
            title: '直播间弱网重连优化',
            tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098412',
          },
        ],
        parentStories: [
          {
            storyId: '1138260062001098412',
            title: '直播间弱网重连优化',
            tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098412',
            parentTapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098412',
            isParentRow: true,
            bugNew: 1,
            bugReopened: 0,
            children: [
              {
                storyId: '1138260062001098999',
                title: '音频弱网重连子任务',
                tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098999',
              },
            ],
          },
        ],
        urlTemplate: 'https://www.tapd.cn/38260062/prong/stories/view/{storyId}',
      }),
      getStoryDetail: vi.fn().mockResolvedValue({
        tapdStoryId: '1138260062001098412',
        source: 'live',
        story: {
          tapdStoryId: '1138260062001098412',
          title: '直播间弱网重连优化',
          description: '方案图 data:image/png;base64,AAAA== 需在 3 秒内自动恢复',
          status: 'status_7',
          statusLabel: '开发中',
          childStoryIds: ['1138260062001098999'],
          tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098412',
        },
        children: [
          {
            tapdStoryId: '1138260062001098999',
            title: '音频弱网重连子任务',
            status: 'status_7',
            statusLabel: '开发中',
            tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001098999',
          },
        ],
        urlTemplate: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
      }),
      listStoryBugs: vi.fn().mockResolvedValue({
        tapdStoryId: '1138260062001098412',
        queriedStoryIds: ['1138260062001098412'],
        childStoryIds: [],
        source: 'live',
        bugs: [
          {
            id: '1138260062009999001',
            tapdStoryId: '1138260062001098412',
            title: '弱网重连后未恢复音频',
            status: 'reopened',
            statusLabel: '重新打开',
            currentOwner: '张三;',
            description: '复现截图：data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== 重连失败',
            tapdUrl: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/1138260062009999001',
          },
        ],
        total: 1,
        statusCounts: { reopened: 1 },
        openCount: 1,
        urlTemplate: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/{id}',
      }),
      getBugDetail: vi.fn().mockResolvedValue({
        id: '1138260062009999001',
        title: '弱网重连后未恢复音频',
        status: 'reopened',
        statusLabel: '重新打开',
        severity: 'serious',
        currentOwner: '张三;',
        description: '截图 data:image/jpeg;base64,/9j/4AAQ== 复现步骤详述',
        tapdUrl: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/1138260062009999001',
      }),
    }

    const fakeInitJob = {
      id: '11111111-1111-4111-8111-111111111111',
      workspaceName: 'ws-new',
      status: 'running' as const,
      stage: 'worktree' as const,
      logs: [],
      startedAt: '2026-12-10T09:00:00.000Z',
      updatedAt: '2026-12-10T09:00:00.000Z',
      exitCode: null,
    }
    const fakeInitializer = {
      preview: vi.fn().mockResolvedValue({ logs: ['dry-run ok'], exitCode: 0 }),
      start: vi.fn().mockResolvedValue(fakeInitJob),
      startRemoval: vi.fn().mockResolvedValue({ ...fakeInitJob, workspaceName: 'ws-demo' }),
      getJob: vi.fn().mockResolvedValue(fakeInitJob),
      flush: vi.fn().mockResolvedValue(undefined),
    } as unknown as WorkspaceInitializer

    const runningService: StoryService = {
      storyId: 'live-reconnect',
      port: 4555,
      cwd: join(workspacesRoot, 'ws-demo'),
      pid: 77777,
      status: 'running',
      updatedAt: '2026-12-10T09:00:00.000Z',
    }
    const stoppedService: StoryService = { ...runningService, status: 'stopped' }
    const fakeSupervisor = {
      inspectAll: vi.fn().mockResolvedValue([runningService]),
      inspect: vi.fn().mockResolvedValue(runningService),
      get: vi.fn().mockResolvedValue(undefined),
      ensureRunning: vi.fn().mockResolvedValue(runningService),
      stop: vi.fn().mockResolvedValue(stoppedService),
      remove: vi.fn().mockResolvedValue(stoppedService),
    } as unknown as StoryServiceSupervisor

    const fakeScheduledTasks = {
      resolveSessionId: vi.fn().mockResolvedValue('sess-cron-1'),
      list: vi.fn().mockResolvedValue([
        {
          id: 'cron-1',
          cron: '15 * * * *',
          enabled: true,
          ownerSessionId: 'sess-cron-1',
        },
      ]),
      create: vi.fn().mockResolvedValue({ id: 'cron-new-1' }),
      update: vi.fn().mockResolvedValue({ updated: true }),
      remove: vi.fn().mockResolvedValue(undefined),
      renew: vi.fn().mockResolvedValue({ renewed: true }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      listSessionIds: vi.fn().mockResolvedValue(['sess-cron-1']),
    } as unknown as ScheduledTaskClient

    const fakeCronExecutions = {
      read: vi.fn().mockResolvedValue({
        executions: [
          {
            id: 'exec-1',
            taskId: 'cron-1',
            status: 'succeeded',
            startedAt: '2026-12-10T08:15:00.000Z',
            source: 'api',
          },
        ],
        hasMore: false,
        source: 'api',
      }),
    } as unknown as CronExecutionReader

    const fakeCodeBuddyApi = {
      request: vi.fn(
        async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
          if (path === '/api/v1/acp/connect' && method === 'POST') {
            return { connectionId: 'conn-mcp-1', sessionToken: 'tok-mcp-1' }
          }
          if (path === '/api/v1/acp' && method === 'POST') {
            const record = body as Record<string, unknown>
            return {
              jsonrpc: '2.0',
              id: record.id,
              result:
                record.method === 'session/new'
                  ? { sessionId: 'sess-cron-owner-new' }
                  : { protocolVersion: 1 },
            }
          }
          if (method === 'DELETE') return undefined
          return { data: { id: 'job-dispatch-1', sessionId: 'sess-d1' } }
        },
      ),
    } as unknown as CodeBuddyApi

    const fakeGitLab = {
      findProjects: vi.fn().mockResolvedValue([{ id: 101, name: 'web-live' }]),
      listMergeRequests: vi.fn().mockResolvedValue([
        {
          projectId: 101,
          id: '12',
          title: 'MR 12',
          sourceBranch: 'feat/reconnect',
          targetBranch: 'pre',
          state: 'opened',
        },
      ]),
      getMergeRequestDetails: vi.fn().mockResolvedValue({
        projectId: 101,
        id: '12',
        title: 'MR 12',
        sourceBranch: 'feat/reconnect',
        targetBranch: 'pre',
        state: 'opened',
      }),
      getMergeRequestDiffSummary: vi.fn().mockResolvedValue({
        filesChanged: 3,
        additions: 40,
        deletions: 12,
        hotFiles: ['src/reconnect.ts'],
        truncated: false,
      }),
    } as unknown as GitLabAdapter

    const fakeDevOps = {
      getGroups: vi.fn().mockResolvedValue(['JenkinsFrontweb']),
      getApplications: vi.fn().mockResolvedValue(['web-live']),
      getBranches: vi.fn().mockResolvedValue([{ app: 'web-live', name: 'origin/pre' }]),
      getBuildRecords: vi.fn().mockResolvedValue([{ id: 'b-1', app: 'web-live', succeed: true }]),
    } as unknown as DevOpsAdapter

    const observations: Record<string, unknown> = {}

    const fakeRuntime: AgentSdkRuntime = {
      startQuery(request): AgentSdkQueryHandle {
        return {
          async interrupt() {},
          async setModel() {},
          async *[Symbol.asyncIterator]() {
            const { client, close } = await connectDevtaskMcpClient(request)
            try {
              // Risk policy completeness & consistency check
              const listed = await client.listTools()
              const names = listed.tools.map((t) => t.name)
              expect(new Set(names)).toEqual(new Set(Object.keys(DEVTASK_MCP_TOOL_RISKS)))
              for (const name of names) {
                const expectedRisk = DEVTASK_MCP_TOOL_RISKS[name]
                const classified = classifyAgentTool(`mcp__devtask__${name}`)
                expect(classified.source).toBe('devtask_mcp')
                expect(classified.risk).toBe(expectedRisk)
                expect(classified.requiresApproval).toBe(expectedRisk === 'confirm_required')
              }

              // StoryContextCard single lookup + Refresh tools
              observations.singleCard = parseMcpJson(
                await client.callTool({
                  name: 'get_story_context_card',
                  arguments: { cardId: 'tapd:1138260062001098412' },
                }),
              )
              observations.refreshedWs = parseMcpJson(
                await client.callTool({ name: 'refresh_workspaces', arguments: {} }),
              )
              observations.refreshedChannels = parseMcpJson(
                await client.callTool({ name: 'refresh_channels', arguments: { force: true } }),
              )

              // 内置系统提示词必须明确注入 devtask MCP TAPD 能力引导
              observations.systemPrompt = request.systemPrompt

              // TAPD tools
              observations.tapdBoard = parseMcpJson(
                await client.callTool({ name: 'get_tapd_board', arguments: { owner: '张三' } }),
              )
              observations.tapdStories = parseMcpJson(
                await client.callTool({
                  name: 'list_tapd_stories',
                  arguments: { owner: '张三', query: '音频弱网' },
                }),
              )
              observations.tapdStory = parseMcpJson(
                await client.callTool({
                  name: 'get_tapd_story',
                  arguments: { tapdStoryId: 'tapd:1138260062001098412' },
                }),
              )
              observations.tapdStoryBugs = parseMcpJson(
                await client.callTool({
                  name: 'list_tapd_story_bugs',
                  arguments: {
                    tapdStoryId: 'tapd:1138260062001098412',
                    status: 'new|reopened',
                  },
                }),
              )
              observations.tapdStoryBugsByCard = parseMcpJson(
                await client.callTool({
                  name: 'list_tapd_story_bugs',
                  arguments: {
                    tapdStoryId: 'live-reconnect',
                    includeDescription: false,
                  },
                }),
              )
              observations.tapdBugDetail = parseMcpJson(
                await client.callTool({
                  name: 'get_tapd_bug',
                  arguments: {
                    bugId: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/1138260062009999001',
                  },
                }),
              )

              // Workspace & Binding tools
              observations.wsList = parseMcpJson(
                await client.callTool({ name: 'list_workspaces', arguments: {} }),
              )
              observations.wsCandidates = parseMcpJson(
                await client.callTool({ name: 'list_workspace_candidates', arguments: {} }),
              )
              observations.wsPreview = parseMcpJson(
                await client.callTool({
                  name: 'preview_workspace_init',
                  arguments: { workspaceName: 'ws-new', repositoryNames: ['web-live'] },
                }),
              )
              observations.wsInit = parseMcpJson(
                await client.callTool({
                  name: 'init_workspace',
                  arguments: { workspaceName: 'ws-new', repositoryNames: ['web-live'] },
                }),
              )
              observations.wsJob = parseMcpJson(
                await client.callTool({
                  name: 'get_workspace_init_job',
                  arguments: { jobId: fakeInitJob.id },
                }),
              )
              observations.wsRemoveProject = parseMcpJson(
                await client.callTool({
                  name: 'remove_workspace_project',
                  arguments: { workspaceName: 'ws-demo', repositoryNames: ['web-live'] },
                }),
              )
              observations.wsBind = parseMcpJson(
                await client.callTool({
                  name: 'bind_workspace',
                  arguments: {
                    tapdStoryId: '1138260062001098412',
                    workspaceName: 'ws-demo',
                  },
                }),
              )
              observations.wsUnbind = parseMcpJson(
                await client.callTool({
                  name: 'unbind_workspace',
                  arguments: { tapdStoryId: '1138260062001098412' },
                }),
              )
              observations.wsDelete = parseMcpJson(
                await client.callTool({
                  name: 'delete_workspace',
                  arguments: { workspaceName: 'ws-demo' },
                }),
              )

              // Instance lifecycle & events
              observations.instances = parseMcpJson(
                await client.callTool({ name: 'list_instances', arguments: {} }),
              )
              observations.instanceStatus = parseMcpJson(
                await client.callTool({
                  name: 'get_instance_status',
                  arguments: { storyId: 'live-reconnect' },
                }),
              )
              observations.serviceEvents = parseMcpJson(
                await client.callTool({ name: 'list_service_events', arguments: { limit: 10 } }),
              )
              observations.stopInstance = parseMcpJson(
                await client.callTool({
                  name: 'stop_instance',
                  arguments: { storyId: 'live-reconnect' },
                }),
              )
              observations.removeInstance = parseMcpJson(
                await client.callTool({
                  name: 'remove_instance',
                  arguments: { storyId: 'live-reconnect' },
                }),
              )

              // Crons read + write + forbidden minute 0 validation
              observations.cronsList = parseMcpJson(
                await client.callTool({
                  name: 'list_crons',
                  arguments: { storyId: 'live-reconnect' },
                }),
              )
              observations.cronExecs = parseMcpJson(
                await client.callTool({
                  name: 'list_cron_executions',
                  arguments: { taskId: 'cron-1' },
                }),
              )
              const badCron = await client.callTool({
                name: 'create_cron',
                arguments: {
                  storyId: 'live-reconnect',
                  cron: '0 * * * *',
                  prompt: 'check bugs',
                },
              })
              observations.badCron = {
                isError: Boolean(badCron.isError),
                body: parseMcpJson(badCron),
              }
              observations.cronCreated = parseMcpJson(
                await client.callTool({
                  name: 'create_cron',
                  arguments: {
                    storyId: 'live-reconnect',
                    cron: '15 * * * *',
                    prompt: 'check bugs',
                    mode: 'query_only',
                  },
                }),
              )
              observations.cronUpdated = parseMcpJson(
                await client.callTool({
                  name: 'update_cron',
                  arguments: { taskId: 'cron-1', enabled: false },
                }),
              )
              observations.cronRenewed = parseMcpJson(
                await client.callTool({ name: 'renew_cron', arguments: { taskId: 'cron-1' } }),
              )
              observations.cronDispatched = parseMcpJson(
                await client.callTool({ name: 'dispatch_cron', arguments: { taskId: 'cron-1' } }),
              )
              observations.cronDeleted = parseMcpJson(
                await client.callTool({ name: 'delete_cron', arguments: { taskId: 'cron-1' } }),
              )

              // GitLab reads
              observations.glProjects = parseMcpJson(
                await client.callTool({
                  name: 'find_gitlab_projects',
                  arguments: { search: 'web-live' },
                }),
              )
              observations.glMrs = parseMcpJson(
                await client.callTool({
                  name: 'list_gitlab_merge_requests',
                  arguments: { projectId: 101, sourceBranch: 'feat/reconnect' },
                }),
              )
              observations.glMrDetail = parseMcpJson(
                await client.callTool({
                  name: 'get_gitlab_merge_request',
                  arguments: { projectId: 101, iid: '12' },
                }),
              )
              observations.glMrDiff = parseMcpJson(
                await client.callTool({
                  name: 'get_gitlab_merge_request_diff',
                  arguments: { projectId: 101, iid: '12' },
                }),
              )

              // DevOps reads
              observations.doGroups = parseMcpJson(
                await client.callTool({ name: 'list_devops_groups', arguments: {} }),
              )
              observations.doApps = parseMcpJson(
                await client.callTool({
                  name: 'list_devops_applications',
                  arguments: { group: 'JenkinsFrontweb' },
                }),
              )
              observations.doBranches = parseMcpJson(
                await client.callTool({
                  name: 'list_devops_branches',
                  arguments: { app: 'web-live' },
                }),
              )
              observations.doBuilds = parseMcpJson(
                await client.callTool({
                  name: 'list_devops_builds',
                  arguments: { app: 'web-live' },
                }),
              )

              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-4',
                session_id: 'sdk-mcp-4',
                duration_ms: 20,
                duration_api_ms: 10,
                is_error: false,
                num_turns: 1,
                result: '全领域工具验证完成。',
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
                permission_denials: [],
              }
            } finally {
              await close()
            }
          },
        }
      },
    }

    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      appSettingsStore: appSettings,
      workspaceBindingStore: workspaceBindings,
      tapdAdapter: fakeTapd,
      workspaceInitializer: fakeInitializer,
      storyServiceSupervisor: fakeSupervisor,
      scheduledTaskClient: fakeScheduledTasks,
      cronExecutionReader: fakeCronExecutions,
      codeBuddyApi: fakeCodeBuddyApi,
      gitLabAdapter: fakeGitLab,
      devOpsAdapter: fakeDevOps,
      serviceMonitor: {
        list: () => [
          {
            id: 'ev-1',
            storyId: 'live-reconnect',
            level: 'info',
            kind: 'recovered',
            message: '实例已恢复健康',
            createdAt: '2026-12-10T09:00:00.000Z',
          },
        ],
        dismiss: () => true,
      } as unknown as Parameters<typeof buildServer>[0]['serviceMonitor'],
      storyContextCardsProvider: async () => ({
        cards: [sampleCard()],
        snapshotAt: '2026-12-10T09:00:00.000Z',
      }),
      channelStatusProvider: async () => ({
        channels: {
          agent: { fetchedAt: '2026-12-10T09:00:00.000Z', ok: true, stale: false },
        },
        fetchedAt: '2026-12-10T09:00:00.000Z',
        stale: false,
      }),
      cronFactsProvider: async () => ({
        fetchedAt: '2026-12-10T09:00:00.000Z',
        channel: { fetchedAt: '2026-12-10T09:00:00.000Z', ok: true, stale: false },
        workspaces: [],
        requirements: [
          {
            storyId: 'live-reconnect',
            title: '直播间弱网重连优化',
            workspacePath: 'ws-demo',
          },
        ],
        crons: [
          {
            id: 'cron-1',
            storyId: 'live-reconnect',
            storyTitle: '直播间弱网重连优化',
            workspacePath: 'ws-demo',
            cron: '15 * * * *',
            enabled: true,
            ownerSessionId: 'sess-cron-1',
          },
        ],
      }),
      agentRuntime: fakeRuntime,
    })

    try {
      const baseUrl = await startLoopback(app)
      const sessionRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: '全领域 MCP 验证' }),
      })
      const session = (await sessionRes.json()) as { id: string }

      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: '跑一遍全领域工具' }),
      })
      const events = await readSseEvents(sseRes)
      expect(events.some((event) => event.type === 'turn_done')).toBe(true)

      expect(observations.singleCard).toMatchObject({
        card: { cardId: 'tapd:1138260062001098412' },
      })
      expect(observations.refreshedWs).toMatchObject({ count: 1 })
      expect(observations.refreshedChannels).toMatchObject({ stale: false })
      expect(observations.systemPrompt).toMatchObject({
        append: expect.stringContaining('list_tapd_story_bugs'),
      })
      expect(observations.tapdBoard).toMatchObject({ owner: '张三', ok: true })
      expect(observations.tapdStories).toMatchObject({
        owner: '张三',
        total: 1,
        stories: [{ storyId: '1138260062001098412', bugNew: 1 }],
      })
      expect(observations.tapdStory).toMatchObject({
        tapdStoryId: '1138260062001098412',
        source: 'live',
        story: {
          title: '直播间弱网重连优化',
          description: '方案图 [内嵌图片已省略] 需在 3 秒内自动恢复',
          bugNew: 1,
        },
        children: [{ tapdStoryId: '1138260062001098999' }],
      })
      expect(observations.tapdStoryBugs).toMatchObject({
        tapdStoryId: '1138260062001098412',
        source: 'live',
        total: 1,
        openCount: 1,
        bugs: [
          {
            id: '1138260062009999001',
            status: 'reopened',
            description: '复现截图：[内嵌图片已省略] 重连失败',
          },
        ],
      })
      expect(observations.tapdStoryBugsByCard).toMatchObject({
        tapdStoryId: '1138260062001098412',
        total: 1,
      })
      expect(
        (observations.tapdStoryBugsByCard as { bugs: Array<Record<string, unknown>> }).bugs[0],
      ).not.toHaveProperty('description')
      expect(fakeTapd.listStoryBugs).toHaveBeenCalledWith('1138260062001098412', {
        status: 'new|reopened',
      })
      expect(observations.tapdBugDetail).toMatchObject({
        bugId: '1138260062009999001',
        bug: {
          id: '1138260062009999001',
          statusLabel: '重新打开',
          description: '截图 [内嵌图片已省略] 复现步骤详述',
        },
      })
      expect(observations.wsList).toMatchObject({ total: 1 })
      expect(observations.wsCandidates).toMatchObject({ total: 1 })
      expect(observations.wsPreview).toEqual({ logs: ['dry-run ok'], exitCode: 0 })
      expect(observations.wsInit).toMatchObject({ id: fakeInitJob.id })
      expect(observations.wsJob).toMatchObject({ id: fakeInitJob.id })
      expect(observations.wsRemoveProject).toMatchObject({ workspaceName: 'ws-demo' })
      expect(observations.wsBind).toMatchObject({
        tapdStoryId: '1138260062001098412',
        workspaceName: 'ws-demo',
      })
      expect(observations.wsUnbind).toMatchObject({ tapdStoryId: '1138260062001098412' })
      expect(observations.wsDelete).toMatchObject({ name: 'ws-demo' })
      expect(observations.instances).toMatchObject({ total: 1 })
      expect(observations.instanceStatus).toMatchObject({ storyId: 'live-reconnect', port: 4555 })
      expect(observations.serviceEvents).toMatchObject({ total: 1 })
      expect(observations.stopInstance).toMatchObject({
        storyId: 'live-reconnect',
        status: 'stopped',
      })
      expect(observations.removeInstance).toMatchObject({
        storyId: 'live-reconnect',
        removed: true,
      })
      expect(observations.cronsList).toMatchObject({ source: 'api', total: 1 })
      expect(observations.cronExecs).toMatchObject({ source: 'api' })
      expect(observations.badCron).toMatchObject({
        isError: true,
        body: { ok: false, error: { code: 'CRON_EXPRESSION_INVALID' } },
      })
      expect(observations.cronCreated).toMatchObject({
        taskId: 'cron-new-1',
        ownerSessionId: 'sess-cron-owner-new',
      })
      expect(observations.cronUpdated).toEqual({ taskId: 'cron-1', updated: true })
      expect(observations.cronRenewed).toEqual({ renewed: true })
      // MCP dispatch_cron 与 HTTP 一致：ACP 直发专属会话，返回 dispatchId 而不是 Job
      expect(observations.cronDispatched).toMatchObject({
        taskId: 'cron-1',
        storyId: 'live-reconnect',
        ownerSessionId: 'sess-cron-1',
        dispatchId: expect.any(String),
      })
      expect(observations.cronDispatched).not.toHaveProperty('jobId')
      expect(observations.cronDispatched).not.toHaveProperty('sessionId')
      expect(observations.cronDeleted).toEqual({ taskId: 'cron-1', deleted: true })
      expect(observations.glProjects).toMatchObject({ total: 1 })
      expect(observations.glMrs).toMatchObject({ total: 1 })
      expect(observations.glMrDetail).toMatchObject({ id: '12' })
      expect(observations.glMrDiff).toMatchObject({ filesChanged: 3 })
      expect(observations.doGroups).toMatchObject({ groups: ['JenkinsFrontweb'] })
      expect(observations.doApps).toMatchObject({ applications: ['web-live'] })
      expect(observations.doBranches).toMatchObject({ total: 1 })
      expect(observations.doBuilds).toMatchObject({ total: 1 })
    } finally {
      await app.close()
    }
  })

  it('supports ServerOptions.agentMcpServers override and isolates concurrent sessions with distinct in-process McpServer instances', async () => {
    const dataDirectory = await createTempDataDirectory()
    await seedApiKey(dataDirectory)
    const workspacesRoot = join(dataDirectory, 'workspaces')

    // 1) Override test
    const customServer = createSdkMcpServer({
      name: 'custom',
      tools: [
        tool('ping', 'custom ping', {}, async () => ({
          content: [{ type: 'text', text: 'pong' }],
        })),
      ],
    })
    let seenOverrideKeys: string[] = []
    const overrideApp = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentMcpServers: { custom: customServer },
      agentRuntime: {
        startQuery(request): AgentSdkQueryHandle {
          seenOverrideKeys = Object.keys(request.mcpServers ?? {})
          return {
            async interrupt() {},
            async setModel() {},
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'res-ov',
                session_id: 'sdk-ov',
                duration_ms: 5,
                duration_api_ms: 2,
                is_error: false,
                num_turns: 1,
                result: 'ok',
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
                permission_denials: [],
              }
            },
          }
        },
      },
    })
    try {
      const baseUrl = await startLoopback(overrideApp)
      const sRes = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ title: 'Override' }),
      })
      const s = (await sRes.json()) as { id: string }
      const sseRes = await fetch(`${baseUrl}/api/v1/agent/sessions/${s.id}/messages`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ content: 'test override' }),
      })
      await readSseEvents(sseRes)
      expect(seenOverrideKeys).toEqual(['custom'])
    } finally {
      await overrideApp.close()
    }

    // 2) Concurrent sessions get independent devtask McpServer instances without transport collision
    const capturedInstances: unknown[] = []
    const concurrentApp = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      storyContextCardsProvider: async () => ({
        cards: [sampleCard()],
        snapshotAt: '2026-12-10T09:00:00.000Z',
      }),
      agentRuntime: {
        startQuery(request): AgentSdkQueryHandle {
          capturedInstances.push((request.mcpServers?.devtask as SdkMcpServerResult)?.instance)
          return {
            async interrupt() {},
            async setModel() {},
            async *[Symbol.asyncIterator]() {
              const { client, close } = await connectDevtaskMcpClient(request)
              try {
                const res = await client.callTool({
                  name: 'list_story_context_cards',
                  arguments: {},
                })
                expect(res.isError).not.toBe(true)
                yield {
                  type: 'result',
                  subtype: 'success',
                  uuid: 'res-c',
                  session_id: 'sdk-c',
                  duration_ms: 5,
                  duration_api_ms: 2,
                  is_error: false,
                  num_turns: 1,
                  result: 'ok',
                  total_cost_usd: 0,
                  usage: { input_tokens: 1, output_tokens: 1 },
                  permission_denials: [],
                }
              } finally {
                await close()
              }
            },
          }
        },
      },
    })

    try {
      const baseUrl = await startLoopback(concurrentApp)
      const [s1, s2] = await Promise.all(
        ['会话A', '会话B'].map(async (title) => {
          const r = await fetch(`${baseUrl}/api/v1/agent/sessions`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ title }),
          })
          return (await r.json()) as { id: string }
        }),
      )

      const [e1, e2] = await Promise.all(
        [s1.id, s2.id].map(async (id) => {
          const r = await fetch(`${baseUrl}/api/v1/agent/sessions/${id}/messages`, {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ content: '并发查卡片' }),
          })
          return readSseEvents(r)
        }),
      )

      expect(e1.some((e) => e.type === 'turn_done')).toBe(true)
      expect(e2.some((e) => e.type === 'turn_done')).toBe(true)
      expect(capturedInstances).toHaveLength(2)
      expect(capturedInstances[0]).not.toBe(capturedInstances[1])
    } finally {
      await concurrentApp.close()
    }
  })

  it('create_cron 通过 ACP 新建专属会话；传入 ownerSessionId 时忽略并回 warning', async () => {
    const dataDirectory = await createTempDataDirectory()
    const workspacesRoot = join(dataDirectory, 'workspaces')
    const supervisor = {
      inspect: vi.fn().mockResolvedValue({
        storyId: 'live-reconnect',
        port: 4555,
        cwd: join(workspacesRoot, 'ws-demo'),
        status: 'running',
        updatedAt: '2026-12-10T09:00:00.000Z',
      }),
    } as unknown as StoryServiceSupervisor
    const acpPosts: Array<Record<string, unknown>> = []
    const apiRequest = vi.fn(
      async (_port: number, path: string, method: string, body?: unknown): Promise<unknown> => {
        if (path === '/api/v1/acp/connect' && method === 'POST') {
          return { connectionId: 'conn-1', sessionToken: 'tok-1' }
        }
        if (path === '/api/v1/acp' && method === 'POST') {
          const record = body as Record<string, unknown>
          acpPosts.push(record)
          return {
            jsonrpc: '2.0',
            id: record.id,
            result:
              record.method === 'session/new'
                ? { sessionId: 'cron-owner-from-mcp' }
                : { protocolVersion: 1 },
          }
        }
        if (method === 'DELETE') return undefined
        return {}
      },
    )
    const scheduledTasks = {
      create: vi.fn().mockResolvedValue({ id: 'cron-new-1' }),
      update: vi.fn().mockResolvedValue({ updated: true }),
      renameSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([]),
      listSessionIds: vi.fn().mockResolvedValue([]),
      resolveSessionId: vi.fn().mockResolvedValue('sess-should-not-use'),
      remove: vi.fn().mockResolvedValue(undefined),
    } as unknown as ScheduledTaskClient
    const cronService = new CronService({
      cronFacts: async () => ({
        fetchedAt: '2026-12-10T09:00:00.000Z',
        channel: { fetchedAt: '2026-12-10T09:00:00.000Z', ok: true, stale: false },
        crons: [],
        requirements: [],
        workspaces: [],
      }),
      workspacesRoot,
      supervisor,
      client: scheduledTasks,
      api: { request: apiRequest } as unknown as CodeBuddyApi,
      executions: { read: vi.fn() } as unknown as CronExecutionReader,
      mappings: {
        list: vi.fn().mockResolvedValue([]),
        find: vi.fn().mockResolvedValue(undefined),
        save: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      } as unknown as DevtaskMcpDeps['cronMappings'],
    })
    const deps = {
      cronService,
      storyServiceSupervisor: supervisor,
      scheduledTasks,
      codeBuddyApi: { request: apiRequest } as unknown as CodeBuddyApi,
      cronExecutions: { read: vi.fn() } as unknown as CronExecutionReader,
      cronMappings: {
        list: vi.fn().mockResolvedValue([]),
      } as unknown as DevtaskMcpDeps['cronMappings'],
      logWarn: vi.fn(),
    } as unknown as DevtaskMcpDeps
    const serverConfig = createDevtaskMcpServer(deps)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await serverConfig.instance.connect(serverTransport)
    const client = new Client({ name: 'test-mcp-cron-owner', version: '1.0.0' })
    try {
      await client.connect(clientTransport)
      const result = parseMcpJson(
        await client.callTool({
          name: 'create_cron',
          arguments: {
            storyId: 'live-reconnect',
            cron: '15 * * * *',
            prompt: 'check bugs',
            mode: 'query_only',
            ownerSessionId: 'caller-session-forged',
          },
        }),
      ) as {
        taskId: string
        ownerSessionId: string
        warnings: string[]
      }
      expect(result.taskId).toBe('cron-new-1')
      // 控制台看门：忽略调用方 owner，改用 ACP 新建的专属会话
      expect(result.ownerSessionId).toBe('cron-owner-from-mcp')
      expect(result.warnings.join('')).toContain('ownerSessionId')
      expect(result.warnings.join('')).toContain('已忽略')
      expect(acpPosts.map((post) => post.method)).toEqual([
        'initialize',
        'session/new',
        'initialize',
        'session/resume',
        'session/prompt',
      ])
      expect(acpPosts[1]).toMatchObject({
        method: 'session/new',
        params: { cwd: join(workspacesRoot, 'ws-demo'), mcpServers: [] },
      })
      expect(scheduledTasks.create).toHaveBeenCalledWith(
        4555,
        expect.objectContaining({
          ownerSessionId: 'cron-owner-from-mcp',
          durable: true,
          expiryDays: 30,
        }),
      )
      expect(scheduledTasks.renameSession).toHaveBeenLastCalledWith(
        4555,
        'cron-owner-from-mcp',
        'cron-cron-new-1',
      )
    } finally {
      await client.close()
      await serverConfig.instance.close()
    }
  })
})
