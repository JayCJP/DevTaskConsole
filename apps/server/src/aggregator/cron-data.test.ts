import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { Requirement } from '@devtask/shared'
import { CronMappingStore, readLocalCrons } from './cron-data.js'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'

let workspacesRoot: string | undefined
let dataDirectory: string | undefined

afterEach(async () => {
  // 关闭 SQLite 单例后再删除临时目录，避免 Windows 上 db-wal/shm 文件被占用
  resetDatabaseForTests()
  if (workspacesRoot) await rm(workspacesRoot, { recursive: true, force: true })
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  workspacesRoot = undefined
  dataDirectory = undefined
})

describe('local scheduled task aggregation', () => {
  it('requires explicit mode and owner mappings and persists them by task ID', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-cron-workspaces-'))
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-cron-data-'))
    const workspacePath = join(workspacesRoot, 'feature-x')
    const taskDirectory = join(workspacePath, '.codebuddy')
    await mkdir(taskDirectory, { recursive: true })
    await writeFile(
      join(taskDirectory, 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'task-1',
            cron: '7,27,47 * * * *',
            prompt: 'Check TAPD bugs and repair if found.',
            enabled: true,
            expiresAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    )
    const requirements: Requirement[] = [
      {
        storyId: 'STORY-1',
        title: '登录优化',
        phase: 2,
        workspacePath: 'feature-x',
      },
    ]
    const beforeMapping = await readLocalCrons(workspacesRoot, requirements, [])
    expect(beforeMapping.crons[0]).toMatchObject({
      id: 'task-1',
      storyId: 'STORY-1',
      storyTitle: '登录优化',
      enabled: true,
      promptFirstLine: 'Check TAPD bugs and repair if found.',
    })
    expect(beforeMapping.crons[0]?.mode).toBeUndefined()
    expect(beforeMapping.crons[0]?.ownerSessionId).toBeUndefined()

    const mappings = new CronMappingStore(dataDirectory)
    await mappings.save({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-session-1',
      mode: 'query_fix',
    })
    const mapped = await readLocalCrons(workspacesRoot, requirements, await mappings.list())
    expect(mapped.crons[0]).toMatchObject({
      mode: 'query_fix',
      ownerSessionId: 'owner-session-1',
    })
    // 映射持久化在共享数据库，不再写 cron-mappings.json
    const reopened = new CronMappingStore(dataDirectory)
    expect(await reopened.list()).toHaveLength(1)
    expect(await reopened.find('task-1')).toMatchObject({
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-session-1',
      mode: 'query_fix',
    })
  })

  it('cron 映射的 save/find/update/remove 走数据库并保持 public 语义', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-cron-mapping-'))
    const store = new CronMappingStore(dataDirectory)
    expect(await store.list()).toEqual([])
    expect(await store.find('missing')).toBeUndefined()
    expect(await store.update('missing', { mode: 'query_fix' })).toBeUndefined()
    expect(await store.remove('missing')).toBe(false)

    const base = {
      taskId: 'task-1',
      storyId: 'STORY-1',
      ownerSessionId: 'owner-1',
      mode: 'query_only' as const,
    }
    await store.save(base)
    // 未传 ownerOrigin 时落库为存量默认值 legacy
    expect((await store.find('task-1'))?.ownerOrigin).toBe('legacy')
    // 同 taskId 再保存视为覆盖；跨实例可读取，证明落在共享 DB 而非内存
    await new CronMappingStore(dataDirectory).save({
      ...base,
      mode: 'query_fix',
      ownerOrigin: 'console',
      ownerSessionName: 'cron-task-1',
    })
    const reopened = new CronMappingStore(dataDirectory)
    expect((await reopened.list()).filter((item) => item.taskId === 'task-1')).toHaveLength(1)
    expect((await reopened.find('task-1'))?.mode).toBe('query_fix')
    expect(await reopened.find('task-1')).toMatchObject({
      ownerOrigin: 'console',
      ownerSessionName: 'cron-task-1',
    })
    // paused_by_service_stop 非空：新建映射默认未因停服暂停，读出为布尔 false
    expect((await reopened.find('task-1'))?.pausedByServiceStop).toBe(false)
    // owner_verified_at 列已移除：领域对象不再携带该字段
    expect(await reopened.find('task-1')).not.toHaveProperty('ownerVerifiedAt')

    // update 只合并白名单内的字段，不覆盖 taskId / storyId 等身份字段
    const updated = await reopened.update('task-1', {
      pausedByServiceStop: true,
      taskId: ' forged',
      storyId: 'FORGED',
    } as never)
    expect(updated).toMatchObject({
      taskId: 'task-1',
      storyId: 'STORY-1',
      pausedByServiceStop: true,
    })
    // 停服暂停标记可写回 false（停服失败补偿），不再是三态 undefined
    const resumed = await reopened.update('task-1', { pausedByServiceStop: false })
    expect(resumed?.pausedByServiceStop).toBe(false)
    expect(await reopened.remove('task-1')).toBe(true)
    expect(await reopened.find('task-1')).toBeUndefined()
  })

  it('reports malformed task data instead of silently assigning defaults', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-cron-workspaces-'))
    const taskDirectory = join(workspacesRoot, 'feature-x', '.codebuddy')
    await mkdir(taskDirectory, { recursive: true })
    await writeFile(
      join(taskDirectory, 'scheduled_tasks.json'),
      JSON.stringify({ tasks: [{ prompt: 'missing ID and cron' }] }),
    )

    const result = await readLocalCrons(
      workspacesRoot,
      [
        {
          storyId: 'STORY-1',
          title: 'Feature',
          workspacePath: 'feature-x',
        },
      ],
      [],
    )

    expect(result.crons).toEqual([])
    expect(result.errors).toEqual(['STORY-1: scheduled task 1 has an invalid shape.'])
  })

  it('reads tasks straight from workspace projects even without a Story', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-cron-workspaces-'))
    const projectPath = join(workspacesRoot, 'feature-x', 'repo-a')
    await mkdir(join(projectPath, '.codebuddy'), { recursive: true })
    await writeFile(
      join(projectPath, '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [{ id: 'task-workspace', cron: '0 9 * * *', prompt: 'Scan TAPD bugs.' }],
      }),
    )

    const result = await readLocalCrons(
      workspacesRoot,
      [],
      [],
      [
        {
          name: 'feature-x',
          path: join(workspacesRoot, 'feature-x'),
          missingProjects: [],
          projects: [{ name: 'repo-a', path: projectPath, worktree: true }],
        },
      ],
    )

    expect(result.errors).toEqual([])
    expect(result.crons).toEqual([
      expect.objectContaining({
        id: 'task-workspace',
        workspacePath: 'feature-x/repo-a',
      }),
    ])
    // 没有 Story 时不臆造归属，交给项目级展示
    expect(result.crons[0]?.storyId).toBeUndefined()
  })

  it('accepts millisecond timestamps written by CodeBuddy scheduled tasks', async () => {
    workspacesRoot = await mkdtemp(join(tmpdir(), 'devtask-cron-workspaces-'))
    const projectPath = join(workspacesRoot, 'feature-x', 'repo-a')
    await mkdir(join(projectPath, '.codebuddy'), { recursive: true })
    await writeFile(
      join(projectPath, '.codebuddy', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'task-ts',
            cron: '7 */6 * * *',
            enabled: false,
            recurring: true,
            expiryDays: 30,
            expiresAt: 1797124163907,
          },
        ],
      }),
    )

    const result = await readLocalCrons(
      workspacesRoot,
      [],
      [],
      [
        {
          name: 'feature-x',
          path: join(workspacesRoot, 'feature-x'),
          missingProjects: [],
          projects: [{ name: 'repo-a', path: projectPath, worktree: true }],
        },
      ],
    )

    expect(result.errors).toEqual([])
    expect(result.crons).toEqual([
      expect.objectContaining({
        id: 'task-ts',
        enabled: false,
        expiresAt: new Date(1797124163907).toISOString(),
      }),
    ])
  })

  it('旧库 cron_mappings 缺少新列时幂等补列，存量行默认 owner_origin=legacy', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-cron-migration-'))
    // 预先建一张不含 owner_origin / owner_session_name 的旧表并插入存量行
    const legacy = new DatabaseSync(join(dataDirectory, 'devtask.db'))
    legacy.exec(`CREATE TABLE cron_mappings (
      task_id TEXT PRIMARY KEY,
      story_id TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('query_only','query_fix')),
      paused_by_service_stop INTEGER NOT NULL DEFAULT 0 CHECK (paused_by_service_stop IN (0,1))
    )`)
    legacy
      .prepare(
        `INSERT INTO cron_mappings (task_id, story_id, owner_session_id, mode, paused_by_service_stop)
         VALUES ('legacy-task', 'STORY-OLD', 'legacy-session', 'query_only', 0)`,
      )
      .run()
    legacy.close()

    // 首次打开触发补列（列若已存在不再报错）
    const database = getDatabase(dataDirectory)
    // 重复补列应幂等：手动再打开一次数据库无需抛错
    resetDatabaseForTests()
    const reopened = getDatabase(dataDirectory)
    expect(reopened).toBeTruthy()

    const store = new CronMappingStore(dataDirectory)
    expect(await store.find('legacy-task')).toMatchObject({
      taskId: 'legacy-task',
      ownerSessionId: 'legacy-session',
      ownerOrigin: 'legacy',
      pausedByServiceStop: false,
    })
    expect(await store.find('legacy-task')).not.toHaveProperty('ownerSessionName')
    // 控制台新建写 console
    await store.save({
      taskId: 'console-task',
      storyId: 'STORY-NEW',
      ownerSessionId: 'owner-new',
      mode: 'query_fix',
      ownerOrigin: 'console',
      ownerSessionName: 'cron-console-task',
    })
    expect(await store.find('console-task')).toMatchObject({
      ownerOrigin: 'console',
      ownerSessionName: 'cron-console-task',
    })
    expect(database).toBeTruthy()
  })
})
