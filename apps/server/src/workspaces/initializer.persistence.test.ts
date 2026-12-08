import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { workspaceInitializationJobSchema, type WorkspaceInitializationJob } from '@devtask/shared'
import { WorkspaceInitializer } from './initializer.js'

let dataDirectory: string | undefined

afterEach(async () => {
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

describe('workspace initialization job persistence', () => {
  it('restores job history and marks running jobs without a live process as interrupted', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
    const jobsPath = join(dataDirectory, 'workspace-initialization-jobs.json')
    await writeFile(
      jobsPath,
      JSON.stringify([
        {
          id: '00e3f7b8-5cc0-444e-9ca0-708dc19324b2',
          workspaceName: 'feature-one',
          status: 'running',
          stage: 'install',
          logs: ['Installing dependencies.'],
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          exitCode: null,
        },
      ]),
    )

    const initializer = new WorkspaceInitializer({ dataDirectory })
    const job = await initializer.getJob('00e3f7b8-5cc0-444e-9ca0-708dc19324b2')
    const persisted = JSON.parse(await readFile(jobsPath, 'utf8')) as Array<{ status: string }>

    expect(job).toMatchObject({
      status: 'interrupted',
      stage: 'failed',
      exitCode: null,
      logs: [
        'Installing dependencies.',
        'The server restarted while this job was running and its process is gone; the job can be resumed.',
      ],
    })
    expect(persisted[0]?.status).toBe('interrupted')
  })

  it('marks a still-running process as orphaned instead of interrupted', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
    const jobsPath = join(dataDirectory, 'workspace-initialization-jobs.json')
    await writeFile(
      jobsPath,
      JSON.stringify([
        {
          id: '1143f7b8-5cc0-444e-9ca0-708dc19324b2',
          workspaceName: 'feature-two',
          status: 'running',
          stage: 'graphify',
          logs: [],
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          exitCode: null,
          // 当前测试进程一定存活，用它模拟「服务重启时子进程仍在跑」
          pid: process.pid,
        },
      ]),
    )

    const initializer = new WorkspaceInitializer({ dataDirectory })
    const job = await initializer.getJob('1143f7b8-5cc0-444e-9ca0-708dc19324b2')
    const persisted = JSON.parse(await readFile(jobsPath, 'utf8')) as Array<{ status: string }>

    expect(job?.status).toBe('orphaned')
    expect(job?.logs.at(-1)).toContain('still alive but detached')
    expect(persisted[0]?.status).toBe('orphaned')
  })

  it('refuses to resume a job without original parameters', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
    await writeFile(
      join(dataDirectory, 'workspace-initialization-jobs.json'),
      JSON.stringify([
        {
          id: '2243f7b8-5cc0-444e-9ca0-708dc19324b2',
          workspaceName: 'feature-three',
          status: 'failed',
          stage: 'failed',
          logs: [],
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          exitCode: 1,
        },
      ]),
    )
    const initializer = new WorkspaceInitializer({ dataDirectory })

    await expect(initializer.resume('2243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '原始参数',
    )
    await expect(initializer.resume('missing')).rejects.toThrow('not found')
  })

  it('surfaces corrupted persisted job state', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
    await writeFile(join(dataDirectory, 'workspace-initialization-jobs.json'), '{')
    const initializer = new WorkspaceInitializer({ dataDirectory })

    await expect(initializer.getJob('missing')).rejects.toThrow('contains invalid JSON')
  })
})

describe('workspace creation outcome independent of background initialization', () => {
  it('treats a non-zero exit as success when the workspace was actually created', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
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
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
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
