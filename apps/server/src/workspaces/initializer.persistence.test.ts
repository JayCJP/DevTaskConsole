import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { workspaceInitializationJobSchema, type WorkspaceInitializationJob } from '@devtask/shared'
import { WorkspaceInitializer } from './initializer.js'

let dataDirectory: string | undefined

/** 初始化任务持久化文件名；与 initializer.ts 内部常量保持一致 */
const jobsFileName = 'workspace-initialization-jobs.json'

afterEach(async () => {
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

/**
 * 创建临时数据目录并写入任务 fixture 文件，模拟服务重启前的任务状态。
 * @param jobs 要写入的任务数组
 * @returns 临时数据目录
 */
async function seedJobs(jobs: WorkspaceInitializationJob[]): Promise<string> {
  if (!dataDirectory) dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-initializer-'))
  await writeFile(join(dataDirectory, jobsFileName), JSON.stringify({ jobs }, null, 2), 'utf8')
  return dataDirectory
}

/**
 * 读取持久化文件中的任务，用于断言持久化字段。
 * @param id 任务 ID
 * @returns 任务对象或 undefined
 */
async function readPersistedJob(id: string): Promise<WorkspaceInitializationJob | undefined> {
  const path = join(dataDirectory!, jobsFileName)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  const parsed = JSON.parse(text) as { jobs: WorkspaceInitializationJob[] }
  return parsed.jobs.find((job) => job.id === id)
}

/**
 * 构造一个合法的任务对象，供 fixture 使用。
 * @param input 覆盖字段
 * @returns 任务对象
 */
function makeJob(
  input: Partial<WorkspaceInitializationJob> &
    Pick<WorkspaceInitializationJob, 'id' | 'workspaceName' | 'status' | 'stage'>,
): WorkspaceInitializationJob {
  return workspaceInitializationJobSchema.parse({
    logs: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    exitCode: null,
    ...input,
  })
}

describe('workspace initialization job persistence', () => {
  it('restores job history and marks running jobs without a live process as interrupted', async () => {
    await seedJobs([
      makeJob({
        id: '00e3f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-one',
        status: 'running',
        stage: 'install',
        logs: ['Installing dependencies.'],
        exitCode: 42,
        pid: 999999,
      }),
    ])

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
    await expect(readPersistedJob('00e3f7b8-5cc0-444e-9ca0-708dc19324b2')).resolves.toMatchObject({
      status: 'interrupted',
      stage: 'failed',
      exitCode: null,
    })
  })

  it('marks a still-running process as orphaned instead of interrupted', async () => {
    await seedJobs([
      makeJob({
        id: '1143f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-two',
        status: 'running',
        stage: 'graphify',
        // 当前测试进程一定存活，用它模拟「服务重启时子进程仍在跑」
        pid: process.pid,
      }),
    ])

    const initializer = new WorkspaceInitializer({ dataDirectory })
    const job = await initializer.getJob('1143f7b8-5cc0-444e-9ca0-708dc19324b2')

    expect(job?.status).toBe('orphaned')
    expect(job?.logs.at(-1)).toContain('still alive but detached')
    await expect(readPersistedJob('1143f7b8-5cc0-444e-9ca0-708dc19324b2')).resolves.toMatchObject({
      status: 'orphaned',
    })
  })

  it('refuses to resume a job without original parameters', async () => {
    await seedJobs([
      makeJob({
        id: '2243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-three',
        status: 'failed',
        stage: 'failed',
        exitCode: 1,
      }),
    ])
    const initializer = new WorkspaceInitializer({ dataDirectory })

    await expect(initializer.resume('2243f7b8-5cc0-444e-9ca0-708dc19324b2')).rejects.toThrow(
      '原始参数',
    )
    await expect(initializer.resume('missing')).rejects.toThrow('not found')
  })

  it('refuses to resume a running, orphaned or succeeded job', async () => {
    await seedJobs([
      makeJob({
        id: '5243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-running',
        status: 'running',
        stage: 'install',
        pid: process.pid,
        request: {
          workspaceName: 'feature-running',
          repositoryNames: ['repo-a'],
          mode: 'Create',
          skipInstall: false,
          skipGraphify: false,
        },
      }),
      makeJob({
        id: '6243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-orphan',
        status: 'orphaned',
        stage: 'install',
        pid: 999998,
        request: {
          workspaceName: 'feature-orphan',
          repositoryNames: ['repo-a'],
          mode: 'Create',
          skipInstall: false,
          skipGraphify: false,
        },
      }),
      makeJob({
        id: '7243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-done',
        status: 'succeeded',
        stage: 'complete',
        request: {
          workspaceName: 'feature-done',
          repositoryNames: ['repo-a'],
          mode: 'Create',
          skipInstall: false,
          skipGraphify: false,
        },
      }),
    ])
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

  it('persists logs inline with the job file', async () => {
    await seedJobs([
      makeJob({
        id: '8243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-logs',
        status: 'succeeded',
        stage: 'complete',
        logs: ['line-a', 'line-b'],
      }),
    ])
    await expect(readPersistedJob('8243f7b8-5cc0-444e-9ca0-708dc19324b2')).resolves.toMatchObject({
      logs: ['line-a', 'line-b'],
    })
  })

  it('prunes the oldest non-running job when the total exceeds 50 but keeps running jobs', async () => {
    const jobs: WorkspaceInitializationJob[] = []
    // 50 个已完成任务（updatedAt 依次递增），外加 1 个 running 任务
    for (let index = 0; index < 50; index += 1) {
      jobs.push(
        makeJob({
          id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          workspaceName: `ws-completed-${index}`,
          status: 'succeeded',
          stage: 'complete',
          updatedAt: `2026-01-02T00:00:${String(index).padStart(2, '0')}.000Z`,
        }),
      )
    }
    jobs.push(
      makeJob({
        id: '11111111-1111-4111-8111-111111111111',
        workspaceName: 'ws-running',
        status: 'running',
        stage: 'install',
        pid: process.pid,
      }),
    )
    await seedJobs(jobs)

    const initializer = new WorkspaceInitializer({ dataDirectory })
    await initializer.getJob('11111111-1111-4111-8111-111111111111')

    const text = await readFile(join(dataDirectory!, jobsFileName), 'utf8')
    const remaining = (JSON.parse(text) as { jobs: WorkspaceInitializationJob[] }).jobs
    expect(remaining).toHaveLength(50)
    expect(remaining.find((job) => job.id === '11111111-1111-4111-8111-111111111111')).toBeDefined()
    // 最旧的已完成任务（completed-000）应被裁剪
    expect(
      remaining.find((job) => job.id === '00000000-0000-4000-8000-000000000000'),
    ).toBeUndefined()
    // 原 running 任务（恢复时因 PID 存活被标为 orphaned）仍保留，不被 50 上限裁剪
    await expect(readPersistedJob('11111111-1111-4111-8111-111111111111')).resolves.toMatchObject({
      status: 'orphaned',
    })
  })
})

describe('workspace initialization sync callback', () => {
  /**
   * 构造 running job 并通过 finish 驱动终态；finish 为私有方法，测试按既有方式反射调用。
   * @param id 任务 ID
   * @returns 工作副本
   */
  function makeRunningJob(id: string): WorkspaceInitializationJob {
    return workspaceInitializationJobSchema.parse({
      id,
      workspaceName: 'feature-sync',
      status: 'running',
      stage: 'install',
      logs: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      exitCode: null,
    })
  }

  /**
   * 反射调用私有 finish，模拟子进程收尾。
   * @param initializer 初始化器实例
   * @param job 任务工作副本
   * @param status 终态
   * @param exitCode 退出码
   */
  function finishJob(
    initializer: WorkspaceInitializer,
    job: WorkspaceInitializationJob,
    status: 'succeeded' | 'failed',
    exitCode: number | null,
  ): void {
    ;(
      initializer as unknown as {
        finish: (
          job: WorkspaceInitializationJob,
          status: 'succeeded' | 'failed',
          exitCode: number | null,
        ) => void
      }
    ).finish(job, status, exitCode)
  }

  it('syncs once on a code=0 success', async () => {
    const syncWorkspacesAfterInit = vi.fn(async () => undefined)
    const initializer = new WorkspaceInitializer({ dataDirectory, syncWorkspacesAfterInit })
    const job = makeRunningJob('a243f7b8-5cc0-444e-9ca0-708dc19324b2')

    finishJob(initializer, job, 'succeeded', 0)
    await initializer.flush()
    expect(syncWorkspacesAfterInit).toHaveBeenCalledTimes(1)
  })

  it('syncs once when a non-zero exit is verified as success', async () => {
    const syncWorkspacesAfterInit = vi.fn(async () => undefined)
    const initializer = new WorkspaceInitializer({
      dataDirectory,
      listWorkspacesForVerification: async () => [{ name: 'feature-sync' }],
      syncWorkspacesAfterInit,
    })
    const job = makeRunningJob('b243f7b8-5cc0-444e-9ca0-708dc19324b2')
    job.request = {
      workspaceName: 'feature-sync',
      repositoryNames: ['repo-a'],
      mode: 'Create',
      skipInstall: false,
      skipGraphify: false,
    }

    await (
      initializer as unknown as {
        resolveNonZeroExit: (job: WorkspaceInitializationJob, code: number) => Promise<void>
      }
    ).resolveNonZeroExit(job, 1)
    await initializer.flush()
    expect(syncWorkspacesAfterInit).toHaveBeenCalledTimes(1)
  })

  it('does not sync on failure', async () => {
    const syncWorkspacesAfterInit = vi.fn(async () => undefined)
    const initializer = new WorkspaceInitializer({ dataDirectory, syncWorkspacesAfterInit })
    const job = makeRunningJob('c243f7b8-5cc0-444e-9ca0-708dc19324b2')

    finishJob(initializer, job, 'failed', 1)
    await initializer.flush()
    expect(syncWorkspacesAfterInit).not.toHaveBeenCalled()
  })

  it('passes workspace name and Remove mode to the sync callback', async () => {
    const syncWorkspacesAfterInit = vi.fn(async () => undefined)
    const initializer = new WorkspaceInitializer({ dataDirectory, syncWorkspacesAfterInit })
    const job = makeRunningJob('e243f7b8-5cc0-444e-9ca0-708dc19324b2')
    job.request = {
      workspaceName: 'feature-sync',
      repositoryNames: ['repo-a'],
      mode: 'Remove',
      skipInstall: false,
      skipGraphify: false,
    }

    finishJob(initializer, job, 'succeeded', 0)
    await initializer.flush()

    expect(syncWorkspacesAfterInit).toHaveBeenCalledTimes(1)
    expect(syncWorkspacesAfterInit).toHaveBeenCalledWith({
      workspaceName: 'feature-sync',
      mode: 'Remove',
    })
  })

  it('keeps the job succeeded and logs the failure when the sync callback rejects', async () => {
    const syncWorkspacesAfterInit = vi.fn(async () => {
      throw new Error('db down')
    })
    const initializer = new WorkspaceInitializer({ dataDirectory, syncWorkspacesAfterInit })
    const job = makeRunningJob('d243f7b8-5cc0-444e-9ca0-708dc19324b2')

    finishJob(initializer, job, 'succeeded', 0)
    await initializer.flush()
    await Promise.resolve()
    await initializer.flush()
    expect(job.status).toBe('succeeded')
    expect(job.logs.join('\n')).toContain('同步工作区扫描结果失败：db down')
  })
})

describe('workspace creation outcome independent of background initialization', () => {
  it('treats a non-zero exit as success when the workspace was actually created', async () => {
    await seedJobs([
      makeJob({
        id: '3243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'feature-x',
        status: 'succeeded',
        stage: 'complete',
      }),
    ])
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
      request: {
        workspaceName: 'feature-x',
        repositoryNames: ['repo-a'],
        mode: 'Create',
        skipInstall: false,
        skipGraphify: false,
      },
    })

    // 直接驱动二次判定：模拟脚本非零退出但工作区已创建的情形
    await (
      initializer as unknown as {
        resolveNonZeroExit: (job: WorkspaceInitializationJob, code: number) => Promise<void>
      }
    ).resolveNonZeroExit(job, 1)

    await initializer.flush()
    expect(job.status).toBe('succeeded')
    expect(job.stage).toBe('complete')
    expect(job.exitCode).toBe(1)
    expect(job.logs.join('\n')).toContain('工作区已创建成功')
  })

  it('keeps a non-zero exit as failure when the workspace is absent', async () => {
    await seedJobs([
      makeJob({
        id: '4243f7b8-5cc0-444e-9ca0-708dc19324b2',
        workspaceName: 'missing-workspace',
        status: 'succeeded',
        stage: 'complete',
      }),
    ])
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
      request: {
        workspaceName: 'missing-workspace',
        repositoryNames: ['repo-a'],
        mode: 'Create',
        skipInstall: false,
        skipGraphify: false,
      },
    })

    await (
      initializer as unknown as {
        resolveNonZeroExit: (job: WorkspaceInitializationJob, code: number) => Promise<void>
      }
    ).resolveNonZeroExit(job, 1)

    await initializer.flush()
    expect(job.status).toBe('failed')
    expect(job.exitCode).toBe(1)
  })
})
