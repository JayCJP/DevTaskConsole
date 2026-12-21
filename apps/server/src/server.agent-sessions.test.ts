import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentSessionDeleteResponseSchema,
  agentSessionDetailSchema,
  agentSessionListResponseSchema,
  agentSessionSchema,
  collectMessageText,
  collectMessageToolCalls,
  defaultAgentModel,
  type AgentCitedCard,
  type AgentMessagePart,
  type AgentToolCall,
} from '@devtask/shared'
import { buildServer, startConsoleServer } from './server.js'
import { AppSettingsStore } from './settings/app-settings-store.js'
import {
  AgentSessionStore,
  MAX_PARTS_JSON_BYTES,
  protectPartsForPersistence,
} from './storage/agent-sessions-store.js'
import {
  ensureAgentMessagesPartsSchema,
  getDatabase,
  initializeStorage,
  resetDatabaseForTests,
} from './storage/database.js'

const TOKEN = 'test-agent-session-token'
const directories: string[] = []
const originalModel = process.env.CODEBUDDY_MODEL

afterEach(async () => {
  if (originalModel === undefined) delete process.env.CODEBUDDY_MODEL
  else process.env.CODEBUDDY_MODEL = originalModel
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function createTempDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-agent-sessions-'))
  directories.push(directory)
  return directory
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'x-devtask-token': TOKEN, ...extra }
}

describe('Bear Agent sessions API', () => {
  it('requires authentication and creates/lists sessions ordered by updatedAt desc with default model', async () => {
    delete process.env.CODEBUDDY_MODEL
    const dataDirectory = await createTempDataDirectory()
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })

    try {
      const unauth = await app.inject({ method: 'GET', url: '/api/v1/agent/sessions' })
      expect(unauth.statusCode).toBe(401)

      const initial = await app.inject({
        method: 'GET',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
      })
      expect(initial.statusCode).toBe(200)
      expect(agentSessionListResponseSchema.parse(initial.json())).toEqual({ sessions: [] })

      const firstCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders({ 'content-type': 'application/json' }),
        payload: '',
      })
      expect(firstCreate.statusCode).toBe(201)
      const first = agentSessionSchema.parse(firstCreate.json())
      expect(first.model).toBe(defaultAgentModel)
      expect(first.status).toBe('idle')
      expect(first.pinnedCardIds).toEqual([])

      // 配置默认模型后，新建未显式指定模型的会话应自动沿用配置值
      const appSettings = new AppSettingsStore(dataDirectory)
      await appSettings.set('agentModel', 'claude-opus-4')

      await new Promise((resolve) => setTimeout(resolve, 10))
      const secondCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '批量发预发', pinnedCardIds: ['tapd:1001'] },
      })
      expect(secondCreate.statusCode).toBe(201)
      const second = agentSessionSchema.parse(secondCreate.json())
      expect(second.title).toBe('批量发预发')
      expect(second.model).toBe('claude-opus-4')
      expect(second.pinnedCardIds).toEqual(['tapd:1001'])

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
      })
      expect(listed.statusCode).toBe(200)
      const parsedList = agentSessionListResponseSchema.parse(listed.json())
      expect(parsedList.sessions.map((item) => item.id)).toEqual([second.id, first.id])
    } finally {
      await app.close()
    }
  })

  it('falls back to CODEBUDDY_MODEL env when app_settings.agentModel is unset and prioritizes app_settings.agentModel', async () => {
    process.env.CODEBUDDY_MODEL = 'deepseek-v3'
    const dataDirectory = await createTempDataDirectory()
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })

    try {
      const envFallbackRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '环境变量默认模型' },
      })
      expect(envFallbackRes.statusCode).toBe(201)
      const envSession = agentSessionSchema.parse(envFallbackRes.json())
      expect(envSession.model).toBe('deepseek-v3')

      const appSettings = new AppSettingsStore(dataDirectory)
      await appSettings.set('agentModel', 'claude-opus-4')

      const settingsOverrideRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '配置表覆盖模型' },
      })
      expect(settingsOverrideRes.statusCode).toBe(201)
      const settingsSession = agentSessionSchema.parse(settingsOverrideRes.json())
      expect(settingsSession.model).toBe('claude-opus-4')
    } finally {
      await app.close()
    }
  })

  it('returns session detail with ordered messages, frozen cited cards, tool calls, and approval records, or 404 when missing', async () => {
    const dataDirectory = await createTempDataDirectory()
    const store = new AgentSessionStore(dataDirectory)
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentSessionStore: store,
    })

    try {
      const missing = await app.inject({
        method: 'GET',
        url: '/api/v1/agent/sessions/does-not-exist',
        headers: authHeaders(),
      })
      expect(missing.statusCode).toBe(404)

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '核对预发发布状态' },
      })
      const session = agentSessionSchema.parse(created.json())

      const citedCard: AgentCitedCard = {
        cardId: 'tapd:1138260062001098412',
        kind: 'full_story',
        tapd: {
          tapdStoryId: '1138260062001098412',
          title: '直播间弱网重连优化',
          status: '开发中',
          iterationName: '2026-W50',
          owner: '张三',
          priority: 'High',
          bugNew: 2,
          bugReopened: 1,
          hierarchy: 'parent',
          childrenSummary: [
            { tapdStoryId: '1138260062001098999', title: '子需求：音频重连', status: '实现中' },
          ],
        },
        workspace: {
          name: 'ws-live-reconnect',
          localPath: 'D:/worktrees/ws-live-reconnect',
          repos: [{ name: 'web-live', branch: 'feat/reconnect', dirty: true }],
          missingProjects: [],
        },
        story: {
          storyId: 'live-reconnect',
          mode: 'run',
          phase: 3,
          harnessActive: false,
        },
        instance: {
          status: 'running',
          port: 4100,
        },
        crons: [
          {
            taskId: 'cron-1',
            name: '缺陷巡检',
            schedule: '15 * * * *',
            enabled: true,
            mode: 'query_only',
          },
        ],
        snapshotAt: '2026-12-10T08:00:00.000Z',
      }

      const toolCall: AgentToolCall = {
        id: 'tc-1',
        toolName: 'devops_deploy_multiple',
        source: 'devtask_mcp',
        risk: 'confirm_required',
        status: 'approved',
        summary: '批量部署到 pre',
        targetLabel: 'web-live → pre',
        paramsPreview: '{"env":"pre","urls":["https://build/1"]}',
        resultPreview: '部署任务已触发',
        approvalId: 'appr-1',
        approval: {
          approvalId: 'appr-1',
          toolCallId: 'tc-1',
          toolName: 'devops_deploy_multiple',
          risk: 'confirm_required',
          status: 'approved',
          targetLabel: 'web-live → pre',
          paramsPreview: '{"env":"pre","urls":["https://build/1"]}',
          requestedAt: '2026-12-10T08:01:00.000Z',
          decidedAt: '2026-12-10T08:01:12.000Z',
          decision: 'approve',
        },
        startedAt: '2026-12-10T08:01:00.000Z',
        finishedAt: '2026-12-10T08:01:20.000Z',
      }

      await store.appendMessage(session.id, {
        role: 'user',
        parts: [{ type: 'text', id: 'u:1', text: '帮我看下这个需求能不能发 pre' }],
        citedCards: [citedCard],
        createdAt: '2026-12-10T08:00:05.000Z',
      })
      await store.appendMessage(session.id, {
        role: 'assistant',
        parts: [
          { type: 'text', id: 't:1', text: '已确认不在 Harness Phase 4-6，且已获批触发预发部署。' },
          { type: 'tool', id: toolCall.id, toolCall },
        ],
        status: 'done',
        createdAt: '2026-12-10T08:01:20.000Z',
      })

      const detailRes = await app.inject({
        method: 'GET',
        url: `/api/v1/agent/sessions/${session.id}`,
        headers: authHeaders(),
      })
      expect(detailRes.statusCode).toBe(200)
      const detail = agentSessionDetailSchema.parse(detailRes.json())
      expect(detail.id).toBe(session.id)
      expect(detail.messages).toHaveLength(2)
      expect(detail.messages[0]?.role).toBe('user')
      expect(detail.messages[0]?.citedCards).toEqual([citedCard])
      expect(detail.messages[0]?.parts[0]).toEqual({
        type: 'text',
        id: 'u:1',
        text: '帮我看下这个需求能不能发 pre',
      })
      expect(detail.messages[1]?.role).toBe('assistant')
      expect(collectMessageToolCalls(detail.messages[1]!)).toEqual([toolCall])
      expect(collectMessageText(detail.messages[1]!)).toBe(
        '已确认不在 Harness Phase 4-6，且已获批触发预发部署。',
      )
    } finally {
      await app.close()
    }
  })

  it('updates title/model via PATCH, rejects invalid inputs with 400, and returns 404 for unknown sessions', async () => {
    const dataDirectory = await createTempDataDirectory()
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })

    try {
      const badCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '   ' },
      })
      expect(badCreate.statusCode).toBe(400)

      const first = agentSessionSchema.parse(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/agent/sessions',
            headers: authHeaders(),
            payload: { title: '会话一' },
          })
        ).json(),
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
      const second = agentSessionSchema.parse(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/agent/sessions',
            headers: authHeaders(),
            payload: { title: '会话二' },
          })
        ).json(),
      )

      const emptyPatch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agent/sessions/${first.id}`,
        headers: authHeaders(),
        payload: {},
      })
      expect(emptyPatch.statusCode).toBe(400)

      const blankTitlePatch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agent/sessions/${first.id}`,
        headers: authHeaders(),
        payload: { title: '' },
      })
      expect(blankTitlePatch.statusCode).toBe(400)

      const missingPatch = await app.inject({
        method: 'PATCH',
        url: '/api/v1/agent/sessions/missing-id',
        headers: authHeaders(),
        payload: { title: '新名字' },
      })
      expect(missingPatch.statusCode).toBe(404)

      await new Promise((resolve) => setTimeout(resolve, 10))
      const patchedRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agent/sessions/${first.id}`,
        headers: authHeaders(),
        payload: {
          title: '重构后的会话一',
          model: 'deepseek-v3',
          pinnedCardIds: ['ws:ws-demo'],
        },
      })
      expect(patchedRes.statusCode).toBe(200)
      const patched = agentSessionSchema.parse(patchedRes.json())
      expect(patched.title).toBe('重构后的会话一')
      expect(patched.model).toBe('deepseek-v3')
      expect(patched.pinnedCardIds).toEqual(['ws:ws-demo'])
      expect(patched.updatedAt > first.updatedAt).toBe(true)

      // 更新后会话一应排在会话二之前
      const listed = agentSessionListResponseSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/agent/sessions',
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(listed.sessions.map((item) => item.id)).toEqual([first.id, second.id])
    } finally {
      await app.close()
    }
  })

  it('ignores garbled titles containing replacement characters on create and PATCH', async () => {
    const dataDirectory = await createTempDataDirectory()
    const app = buildServer({ token: TOKEN, logger: false, dataDirectory })

    try {
      // 模拟客户端以非 UTF-8 编码提交标题：解码后包含 U+FFFD 替换字符，应回退为默认标题
      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '\uFFFD\u0F2D\u0637-API\uFFFD' },
      })
      expect(createdRes.statusCode).toBe(201)
      const created = agentSessionSchema.parse(createdRes.json())
      expect(created.title).toBe('新会话')

      const validRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agent/sessions',
        headers: authHeaders(),
        payload: { title: '正常中文标题' },
      })
      expect(validRes.statusCode).toBe(201)
      const valid = agentSessionSchema.parse(validRes.json())
      expect(valid.title).toBe('正常中文标题')

      // 已命名会话收到乱码标题补丁时保持原标题不变
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agent/sessions/${valid.id}`,
        headers: authHeaders(),
        payload: { title: '\uFFFD\u0F2D\u0637-API\uFFFD' },
      })
      expect(patchRes.statusCode).toBe(200)
      expect(agentSessionSchema.parse(patchRes.json()).title).toBe('正常中文标题')
    } finally {
      await app.close()
    }
  })

  it('deletes a session and cascades deletion to its messages without affecting other sessions', async () => {
    const dataDirectory = await createTempDataDirectory()
    const store = new AgentSessionStore(dataDirectory)
    const app = buildServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      agentSessionStore: store,
    })

    try {
      const missingDelete = await app.inject({
        method: 'DELETE',
        url: '/api/v1/agent/sessions/missing-id',
        headers: authHeaders(),
      })
      expect(missingDelete.statusCode).toBe(404)

      const target = agentSessionSchema.parse(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/agent/sessions',
            headers: authHeaders(),
            payload: { title: '待删除会话' },
          })
        ).json(),
      )
      const keeper = agentSessionSchema.parse(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/agent/sessions',
            headers: authHeaders(),
            payload: { title: '保留会话' },
          })
        ).json(),
      )

      await store.appendMessage(target.id, {
        role: 'user',
        parts: [{ type: 'text', id: 'u:t1', text: 'target msg 1' }],
      })
      await store.appendMessage(target.id, {
        role: 'assistant',
        parts: [{ type: 'text', id: 't:t2', text: 'target msg 2' }],
      })
      await store.appendMessage(keeper.id, {
        role: 'user',
        parts: [{ type: 'text', id: 'u:k1', text: 'keeper msg 1' }],
      })

      const deletedRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/agent/sessions/${target.id}`,
        headers: authHeaders(),
      })
      expect(deletedRes.statusCode).toBe(200)
      expect(agentSessionDeleteResponseSchema.parse(deletedRes.json())).toEqual({
        deleted: true,
        sessionId: target.id,
      })

      const afterDeleteGet = await app.inject({
        method: 'GET',
        url: `/api/v1/agent/sessions/${target.id}`,
        headers: authHeaders(),
      })
      expect(afterDeleteGet.statusCode).toBe(404)

      // 验证 SQLite 中从属消息已随会话一并级联清空，且不影响其他会话的消息
      const db = getDatabase(dataDirectory)
      const remainingTargetMessages = db
        .prepare('SELECT COUNT(*) AS count FROM agent_messages WHERE session_id = ?')
        .get(target.id) as { count: number }
      expect(remainingTargetMessages.count).toBe(0)

      const keeperDetail = agentSessionDetailSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/agent/sessions/${keeper.id}`,
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(keeperDetail.messages).toHaveLength(1)
      expect(collectMessageText(keeperDetail.messages[0]!)).toBe('keeper msg 1')
    } finally {
      await app.close()
    }
  })

  it('recovers leftover streaming and awaiting_approval sessions/messages as aborted on server startup without touching idle sessions', async () => {
    const dataDirectory = await createTempDataDirectory()
    initializeStorage(dataDirectory)
    const seedStore = new AgentSessionStore(dataDirectory)

    const streamingSession = await seedStore.createSession({
      title: '重启前流式输出中',
      model: 'claude-sonnet-4',
      status: 'streaming',
    })
    await seedStore.appendMessage(streamingSession.id, {
      role: 'user',
      parts: [{ type: 'text', id: 'u:sw1', text: '巡检所有工作区状态' }],
      status: 'done',
      createdAt: '2026-12-10T07:50:00.000Z',
    })
    await seedStore.appendMessage(streamingSession.id, {
      role: 'assistant',
      parts: [
        { type: 'text', id: 't:sw1', text: '正在检查工作区状态…' },
        {
          type: 'tool',
          id: 'tc-running',
          toolCall: {
            id: 'tc-running',
            toolName: 'list_workspaces',
            source: 'devtask_mcp',
            risk: 'read_auto',
            status: 'running',
            paramsPreview: '{}',
          },
        },
      ],
      status: 'streaming',
      createdAt: '2026-12-10T07:50:01.000Z',
    })

    const approvalSession = await seedStore.createSession({
      title: '重启前等待审批',
      model: 'claude-sonnet-4',
      status: 'awaiting_approval',
    })
    await seedStore.appendMessage(approvalSession.id, {
      role: 'user',
      parts: [{ type: 'text', id: 'u:ap1', text: '帮我部署 pre' }],
      status: 'done',
      createdAt: '2026-12-10T07:51:00.000Z',
    })
    await seedStore.appendMessage(approvalSession.id, {
      role: 'assistant',
      parts: [
        {
          type: 'tool',
          id: 'tc-pending',
          toolCall: {
            id: 'tc-pending',
            toolName: 'devops_deploy_multiple',
            source: 'devtask_mcp',
            risk: 'confirm_required',
            status: 'awaiting_approval',
            paramsPreview: '{"env":"pre"}',
            approvalId: 'appr-pending',
            approval: {
              approvalId: 'appr-pending',
              toolCallId: 'tc-pending',
              toolName: 'devops_deploy_multiple',
              risk: 'confirm_required',
              status: 'pending',
              paramsPreview: '{"env":"pre"}',
              requestedAt: '2026-12-10T07:51:02.000Z',
            },
          },
        },
      ],
      status: 'awaiting_approval',
      createdAt: '2026-12-10T07:51:02.000Z',
    })

    const idleSession = await seedStore.createSession({
      title: '已完成会话',
      model: 'claude-sonnet-4',
      status: 'idle',
    })
    await seedStore.appendMessage(idleSession.id, {
      role: 'assistant',
      parts: [
        { type: 'text', id: 't:id1', text: '一切正常。' },
        {
          type: 'tool',
          id: 'tc-done',
          toolCall: {
            id: 'tc-done',
            toolName: 'list_workspaces',
            source: 'devtask_mcp',
            risk: 'read_auto',
            status: 'done',
            paramsPreview: '{}',
            resultPreview: '3 个工作区',
          },
        },
      ],
      status: 'done',
      createdAt: '2026-12-10T07:40:00.000Z',
    })

    // 模拟进程重启：断开原数据库连接后通过启动生命周期恢复（单独 buildServer 不恢复会话）
    resetDatabaseForTests()
    const restarted = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      port: 0,
      backgroundTasks: false,
    })
    const restartedApp = restarted.app

    try {
      const streamingDetail = agentSessionDetailSchema.parse(
        (
          await restartedApp.inject({
            method: 'GET',
            url: `/api/v1/agent/sessions/${streamingSession.id}`,
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(streamingDetail.status).toBe('aborted')
      expect(streamingDetail.messages[0]?.status).toBe('done')
      expect(streamingDetail.messages[1]?.status).toBe('aborted')
      const streamingText = collectMessageText(streamingDetail.messages[1]!)
      expect(streamingText).toContain('正在检查工作区状态…')
      expect(
        streamingDetail.messages[1]?.parts.some(
          (part) => part.type === 'notice' && part.text.includes('因服务重启已中断'),
        ),
      ).toBe(true)
      expect(collectMessageToolCalls(streamingDetail.messages[1]!)[0]).toMatchObject({
        id: 'tc-running',
        status: 'aborted',
      })

      const approvalDetail = agentSessionDetailSchema.parse(
        (
          await restartedApp.inject({
            method: 'GET',
            url: `/api/v1/agent/sessions/${approvalSession.id}`,
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(approvalDetail.status).toBe('aborted')
      expect(approvalDetail.messages[1]?.status).toBe('aborted')
      const approvalTools = collectMessageToolCalls(approvalDetail.messages[1]!)
      expect(approvalTools[0]?.status).toBe('aborted')
      expect(approvalTools[0]?.approval?.status).toBe('aborted')
      expect(approvalTools[0]?.approval?.reason).toContain('因服务重启已中断')
      expect(approvalTools[0]?.approval?.decidedAt).toBeDefined()

      const idleDetail = agentSessionDetailSchema.parse(
        (
          await restartedApp.inject({
            method: 'GET',
            url: `/api/v1/agent/sessions/${idleSession.id}`,
            headers: authHeaders(),
          })
        ).json(),
      )
      expect(idleDetail.status).toBe('idle')
      expect(idleDetail.messages[0]?.status).toBe('done')
      expect(collectMessageText(idleDetail.messages[0]!)).toBe('一切正常。')
      expect(collectMessageToolCalls(idleDetail.messages[0]!)[0]?.status).toBe('done')
    } finally {
      await restarted.close()
    }

    // 再次重启应完全幂等，不重复追加中断说明
    resetDatabaseForTests()
    const restartedAgainHandle = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      port: 0,
      backgroundTasks: false,
    })
    const restartedAgain = restartedAgainHandle.app
    try {
      const streamingAgain = agentSessionDetailSchema.parse(
        (
          await restartedAgain.inject({
            method: 'GET',
            url: `/api/v1/agent/sessions/${streamingSession.id}`,
            headers: authHeaders(),
          })
        ).json(),
      )
      const noticeCount =
        streamingAgain.messages[1]?.parts.filter(
          (part) => part.type === 'notice' && part.text.includes('因服务重启已中断'),
        ).length ?? 0
      expect(noticeCount).toBe(1)
    } finally {
      await restartedAgainHandle.close()
    }
  })

  it('migrates legacy agent_messages table (content/tool_calls_json) to parts_json schema idempotently and drops legacy messages', async () => {
    const dataDirectory = await createTempDataDirectory()
    const db = getDatabase(dataDirectory)
    // 构造旧表结构并写入一条旧消息，模拟历史库
    db.exec('DROP TABLE agent_messages')
    db.exec(`CREATE TABLE agent_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      cited_cards_json TEXT NOT NULL DEFAULT '[]',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'done',
      created_at TEXT NOT NULL
    )`)
    db.prepare(
      `INSERT INTO agent_sessions (id, title, model, status, created_at, updated_at)
       VALUES ('s-legacy', '旧会话', 'claude-sonnet-4', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run()
    db.exec(
      `INSERT INTO agent_messages (id, session_id, role, content, status, created_at)
       VALUES ('m-legacy-1', 's-legacy', 'user', '旧消息内容', 'done', '2026-01-01T00:00:00.000Z')`,
    )

    // 再次打开数据库触发迁移
    resetDatabaseForTests()
    const migrated = getDatabase(dataDirectory)
    const columns = (
      migrated.prepare("SELECT name FROM pragma_table_info('agent_messages')").all() as Array<{
        name: string
      }>
    ).map((row) => row.name)
    expect(columns).toEqual([
      'id',
      'session_id',
      'role',
      'parts_json',
      'cited_cards_json',
      'status',
      'created_at',
    ])
    // 旧消息数据被丢弃（不兼容历史数据）
    expect(
      (migrated.prepare('SELECT COUNT(*) AS count FROM agent_messages').get() as { count: number })
        .count,
    ).toBe(0)
    // 会话元数据表不受影响
    expect(
      (
        migrated.prepare("SELECT title FROM agent_sessions WHERE id = 's-legacy'").get() as {
          title: string
        }
      ).title,
    ).toBe('旧会话')

    // 幂等：重复执行迁移不报错，且不会清掉迁移后新写入的消息
    const store = new AgentSessionStore(dataDirectory)
    await store.appendMessage('s-legacy', {
      role: 'assistant',
      parts: [{ type: 'text', id: 't:1', text: '迁移后新消息' }],
    })
    expect(() => ensureAgentMessagesPartsSchema(migrated)).not.toThrow()
    const detail = await store.getSessionDetail('s-legacy')
    expect(detail?.messages).toHaveLength(1)
    expect(collectMessageText(detail!.messages[0]!)).toBe('迁移后新消息')
  })

  it('rejects writing a legacy content column into the new agent_messages schema', async () => {
    const dataDirectory = await createTempDataDirectory()
    const db = getDatabase(dataDirectory)
    expect(() =>
      db.exec(
        `INSERT INTO agent_messages (id, session_id, role, content, status, created_at)
         VALUES ('m-x', 's-x', 'user', 'hi', 'done', '2026-01-01T00:00:00.000Z')`,
      ),
    ).toThrow()
  })
})

describe('protectPartsForPersistence 体积保护', () => {
  it('truncates oversized reasoning text to keep JSON within limit', () => {
    const huge = 'a'.repeat(200_000)
    const parts: AgentMessagePart[] = [
      {
        type: 'reasoning',
        id: 'r:1',
        text: huge,
        status: 'done',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
      { type: 'text', id: 't:1', text: '正文保留' },
    ]
    const protectedParts = protectPartsForPersistence(parts)
    const reasoning = protectedParts.find((part) => part.type === 'reasoning')
    expect(reasoning?.type).toBe('reasoning')
    if (reasoning?.type === 'reasoning') {
      expect(reasoning.text.length).toBeLessThan(huge.length)
      expect(reasoning.text).toContain('已截断')
    }
    expect(protectedParts.some((part) => part.type === 'text' && part.text === '正文保留')).toBe(
      true,
    )
    expect(Buffer.byteLength(JSON.stringify(protectedParts), 'utf8')).toBeLessThanOrEqual(
      MAX_PARTS_JSON_BYTES,
    )
  })

  it('replaces oversized base64 image parts with notice while keeping structured tool/openui/task parts', () => {
    const hugeBase64 = 'A'.repeat(600_000)
    const parts: AgentMessagePart[] = [
      {
        type: 'tool',
        id: 'tc-1',
        toolCall: {
          id: 'tc-1',
          toolName: 'list_workspaces',
          source: 'devtask_mcp',
          risk: 'read_auto',
          status: 'done',
          paramsPreview: '{}',
        },
      },
      {
        type: 'image',
        id: 'img:1',
        mediaType: 'image/png',
        source: { type: 'base64', data: hugeBase64 },
      },
      { type: 'openui', id: 'tool:tc-1', text: 'root = Text("ok")', status: 'done' },
      { type: 'task', id: 'task:t1', taskId: 't1', title: '后台任务', status: 'running' },
    ]
    const protectedParts = protectPartsForPersistence(parts)
    expect(protectedParts.some((part) => part.type === 'image')).toBe(false)
    const notice = protectedParts.find((part) => part.type === 'notice')
    expect(notice?.type).toBe('notice')
    if (notice?.type === 'notice') {
      expect(notice.id).toMatch(/^notice:image-omitted:/)
      expect(notice.kind).toBe('info')
      expect(notice.text).toContain('图片过大已省略')
    }
    expect(protectedParts.some((part) => part.type === 'tool')).toBe(true)
    expect(protectedParts.some((part) => part.type === 'openui' && part.status === 'done')).toBe(
      true,
    )
    expect(protectedParts.some((part) => part.type === 'task' && part.taskId === 't1')).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(protectedParts), 'utf8')).toBeLessThanOrEqual(
      MAX_PARTS_JSON_BYTES,
    )
  })

  it('keeps small url images and normal parts untouched', () => {
    const parts: AgentMessagePart[] = [
      {
        type: 'image',
        id: 'img:url',
        mediaType: 'image/webp',
        source: { type: 'url', url: 'https://example.com/a.webp' },
      },
      { type: 'text', id: 't:small', text: '小文本' },
    ]
    expect(protectPartsForPersistence(parts)).toEqual(parts)
  })
})
