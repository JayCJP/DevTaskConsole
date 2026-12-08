import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { workspaceInitializationJobSchema, type WorkspaceInitializationJob } from '@devtask/shared'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'
import { WorkspaceInitializer } from './initializer.js'

let dataDirectory: string | undefined

afterEach(async () => {
  resetDatabaseForTests()
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

/**
 * 创建临时数据目录并在 workspace_jobs / workspace_job_logs 中写入任务 fixture。
 * 用数据库行模拟服务重启前残留的 running 任务（空库自然不会产生这种状态）。
 */
async function seedJob(input: {
  id: string
  workspaceName: string
  status: string
  stage: string
  logs?: string[]
  startedAt?: string
  updatedAt?: string
  exitCode?: number | null
  pid?: number | null
  resumeCount?: number
  request?: unknown
}): Promise<string> {
  if (!dataDirectory) dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
  const database = getDatabase(dataDirectory)
  database
    .prepare(
      `INSERT INTO workspace_jobs
        (id, workspace_name, status, stage, started_at, updated_at, exit_code, pid, resume_count, request_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.workspaceName,
      input.status,
      input.stage,
      input.startedAt ?? '2026-01-01T00:00:00.000Z',
      input.updatedAt ?? '2026-01-01T00:00:00.000Z',
      input.exitCode ?? null,
      input.pid ?? null,
      input.resumeCount ?? 0,
      input.request === undefined ? null : JSON.stringify(input.request),
    )
  const insertLog = database.prepare(
    'INSERT INTO workspace_job_logs (job_id, line, seq) VALUES (?, ?, ?)',
  )
  ;(input.logs ?? []).forEach((line, index) => insertLog.run(input.id, line, index))
  return dataDirectory
}

/** 读取数据库里某任务的行，用于断言持久化字段 */
function readJobRow(id: string): Record<string, unknown> | undefined {
  return getDatabase(dataDirectory!)
    .prepare('SELECT * FROM workspace_jobs WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined
}

/** 读取数据库里某任务的日志行 */
function readLogLines(id: string): string[] {
  return (
    getDatabase(dataDirectory!)
      .prepare('SELECT line FROM workspace_job_logs WHERE job_id = ? ORDER BY seq')
      .all(id) as Array<{ line: string }>
  ).map((row) => row.line)
}

describe('workspace initialization job persistence', () => {
  it('restores job history and marks running jobs without a live process as interrupted', async () => {
    await seedJob({
      id: '00e3f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-one',
      status: 'running',
      stage: 'install',
      logs: ['Installing dependencies.'],
      exitCode: 42,
      pid: 999999,
    })

    const initializer = new WorkspaceInitializer({ dataDirectory })
    const job = await initializer.getJob('00e3f7b8-5cc0-444e-9ca0-708dc19324b2')

    expect(job).toMatchObject({
      status: 'interrupted',
      stage: 'failed',
      exitCode: null,
      logs: [
        'Installing dependencies.',
        'The server restarted while this job was running and its process is gone; the job can be resumed.',
      ],
    })
    expect(readJobRow('00e3f7b8-5cc0-444e-9ca0-708dc19324b2')).toMatchObject({
      status: 'interrupted',
      stage: 'failed',
      exit_code: null,
    })
  })

  it('marks a still-running process as orphaned instead of interrupted', async () => {
    await seedJob({
      id: '1143f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-two',
      status: 'running',
      stage: 'graphify',
      // 当前测试进程一定存活，用它模拟「服务重启时子进程仍在跑」
      pid: process.pid,
    })

    const initializer = new WorkspaceInitializer({ dataDirectory })
    const job = await initializer.getJob('1143f7b8-5cc0-444e-9ca0-708dc19324b2')

    expect(job?.status).toBe('orphaned')
    expect(job?.logs.at(-1)).toContain('still alive but detached')
    expect(readJobRow('1143f7b8-5cc0-444e-9ca0-708dc19324b2')?.status).toBe('orphaned')
  })

  it('refuses to resume a job without original parameters', async () => {
    await seedJob({
      id: '2243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-three',
      status: 'failed',
      stage: 'failed',
      exitCode: 1,
    })
    const initializer = new WorkspaceInitializer({ dataDirectory })

    await expect(initializer.resume('2243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '原始参数',
    )
    await expect(initializer.resume('missing')).rejects.toThrow('not found')
  })

  it('refuses to resume a running, orphaned or succeeded job', async () => {
    await seedJob({
      id: '5243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-running',
      status: 'running',
      stage: 'install',
      pid: process.pid,
      request: { workspaceName: 'feature-running', repositoryNames: ['repo-a'], mode: 'Create' },
    })
    await seedJob({
      id: '6243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-orphan',
      status: 'orphaned',
      stage: 'install',
      pid: 999998,
      request: { workspaceName: 'feature-orphan', repositoryNames: ['repo-a'], mode: 'Create' },
    })
    await seedJob({
      id: '7243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-done',
      status: 'succeeded',
      stage: 'complete',
      request: { workspaceName: 'feature-done', repositoryNames: ['repo-a'], mode: 'Create' },
    })
    const initializer = new WorkspaceInitializer({ dataDirectory })

    await expect(initializer.resume('5243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '不能重复续跑',
    )
    await expect(initializer.resume('6243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '不能重复续跑',
    )
    await expect(initializer.resume('7243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '无需续跑',
    )
  })

  it('keeps logs as rows and removes them when the job is deleted', async () => {
    await seedJob({
      id: '8243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-logs',
      status: 'succeeded',
      stage: 'complete',
      logs: ['line-a', 'line-b'],
    })
    expect(readLogLines('8243f7b8-5cc0-444e-9ca0-708dc19324b2')).toEqual(['line-a', 'line-b'])
    getDatabase(dataDirectory)
      .prepare('DELETE FROM workspace_jobs WHERE id = ?')
      .run('8243f7b8-5cc0-444e-9ca0-708dc19324b2')
    // 物理外键级联删除日志
    expect(readLogLines('8243f7b8-5cc0-444e-9ca0-708dc19324b2')).toEqual([])
  })

  it('prunes the oldest non-running job when the total exceeds 50 but keeps running jobs', async () => {
    if (!dataDirectory) dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
    const database = getDatabase(dataDirectory)
    const insert = database.prepare(
      `INSERT INTO workspace_jobs
        (id, workspace_name, status, stage, started_at, updated_at, exit_code, pid, resume_count, request_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    // 50 个已完成任务（updatedAt 依次递增），外加 1 个 running 任务
    for (let index = 0; index < 50; index += 1) {
      insert.run(
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        `ws-completed-${index}`,
        'succeeded',
        'complete',
        '2026-01-01T00:00:00.000Z',
        `2026-01-02T00:00:${String(index).padStart(2, '0')}.000Z`,
        null,
        null,
        0,
        null,
      )
    }
    insert.run(
      '11111111-1111-4111-8111-111111111111',
      'ws-running',
      'running',
      'install',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      null,
      process.pid,
      0,
      null,
    )

    // 触发一次构造与 getJob，让构造函数内的裁剪逻辑执行
    const initializer = new WorkspaceInitializer({ dataDirectory })
    await initializer.getJob('11111111-1111-4111-8111-111111111111')

    const remaining = database.prepare('SELECT id, status FROM workspace_jobs').all() as Array<{
      id: string
      status: string
    }>
    expect(remaining).toHaveLength(50)
    expect(remaining.find((job) => job.id === '11111111-1111-4111-8111-111111111111')).toBeDefined()
    // 最旧的已完成任务（completed-000）应被删除
    expect(
      remaining.find((job) => job.id === '00000000-0000-4000-8000-000000000000'),
    ).toBeUndefined()
    // 原 running 任务（恢复时因 PID 存活被标为 orphaned）仍保留，不被 50 上限裁剪
    expect(readJobRow('11111111-1111-4111-8111-111111111111')?.status).toBe('orphaned')
  })
})

describe('workspace creation outcome independent of background initialization', () => {
  it('treats a non-zero exit as success when the workspace was actually created', async () => {
    // resolveNonZeroExit 最终走 persistJob 追加日志；日志表对 workspace_jobs 有物理外键，
    // 必须先在库里建好父任务行，否则会稳定打印 FOREIGN KEY constraint failed 噪音
    await seedJob({
      id: '3243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-x',
      status: 'succeeded',
      stage: 'complete',
    })
    const initializer = new WorkspaceInitializer({
      dataDirectory,
      listWorkspacesForVerification: async () => [{ name: 'feature-x' }],
    })
    const job = workspaceInitializationJobSchema.parse({
      id: '3243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'feature-x',
      status: 'running',
      stage: 'install',
      logs: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      exitCode: null,
      request: { workspaceName: 'feature-x', repositoryNames: ['repo-a'], mode: 'Create' },
    })

    // 直接驱动二次判定：模拟脚本非零退出但工作区已创建的情形
    await (
      initializer as unknown as {
        resolveNonZeroExit: (job: WorkspaceInitializationJob, code: number) => Promise<void>
      }
    ).resolveNonZeroExit(job, 1)

    expect(job.status).toBe('succeeded')
    expect(job.stage).toBe('complete')
    expect(job.exitCode).toBe(1)
    expect(job.logs.join('\n')).toContain('工作区已创建成功')
  })

  it('keeps a non-zero exit as failure when the workspace is absent', async () => {
    // 同上：为日志写入准备父任务行，避免外键约束失败
    await seedJob({
      id: '4243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'missing-workspace',
      status: 'succeeded',
      stage: 'complete',
    })
    const initializer = new WorkspaceInitializer({
      dataDirectory,
      listWorkspacesForVerification: async () => [],
    })
    const job = workspaceInitializationJobSchema.parse({
      id: '4243f7b8-5cc0-444e-9ca0-708dc19324b2',
      workspaceName: 'missing-workspace',
      status: 'running',
      stage: 'worktree',
      logs: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      exitCode: null,
      request: { workspaceName: 'missing-workspace', repositoryNames: ['repo-a'], mode: 'Create' },
    })

    await (
      initializer as unknown as {
        resolveNonZeroExit: (job: WorkspaceInitializationJob, code: number) => Promise<void>
      }
    ).resolveNonZeroExit(job, 1)

    expect(job.status).toBe('failed')
    expect(job.exitCode).toBe(1)
  })
})
