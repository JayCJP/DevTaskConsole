import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultDevOpsGroup } from '@devtask/shared'
import { getDatabase, resetDatabaseForTests } from '../storage/database.js'
import { ApplicationMappingStore } from './application-mappings.js'

let dataDirectory: string | undefined

afterEach(async () => {
  resetDatabaseForTests()
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true })
  dataDirectory = undefined
})

describe('application mappings', () => {
  it('persists explicit repo mappings and serializes concurrent updates', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-app-mappings-'))
    const store = new ApplicationMappingStore(dataDirectory)

    await Promise.all([
      store.upsert({ repoName: 'front-repo', gitlabProjectId: 12 }),
      store.upsert({ repoName: 'api-repo', devopsApp: 'API', devopsGroup: 'Frontend' }),
    ])

    await expect(store.list()).resolves.toEqual([
      { repoName: 'api-repo', devopsApp: 'API', devopsGroup: 'Frontend' },
      { repoName: 'front-repo', gitlabProjectId: 12 },
    ])
  })

  it('does not persist mappings that equal the default name assumption', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-app-mappings-'))
    const store = new ApplicationMappingStore(dataDirectory)
    await store.upsert({
      repoName: 'front-repo',
      devopsApp: 'Frontend',
      devopsGroup: 'JenkinsFrontweb',
    })

    // 与默认约定一致（应用名 == 仓库名）时不应留下记录，而是回归默认
    await expect(
      store.upsert({
        repoName: 'front-repo',
        devopsApp: 'front-repo',
        devopsGroup: defaultDevOpsGroup,
      }),
    ).resolves.toEqual([])

    await expect(store.list()).resolves.toEqual([])
  })

  it('removes a saved difference mapping so the repository falls back to defaults', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-app-mappings-'))
    const store = new ApplicationMappingStore(dataDirectory)
    await store.upsert({ repoName: 'front-repo', gitlabProjectId: 12 })
    await store.upsert({ repoName: 'api-repo', devopsApp: 'API', devopsGroup: 'Frontend' })

    await expect(store.remove('front-repo')).resolves.toEqual([
      { repoName: 'api-repo', devopsApp: 'API', devopsGroup: 'Frontend' },
    ])
  })

  it('rejects mappings without a complete external-system association', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-app-mappings-'))
    const store = new ApplicationMappingStore(dataDirectory)

    await expect(store.upsert({ repoName: 'api-repo', devopsApp: 'API' })).rejects.toThrow(
      'Application mapping parameters are invalid.',
    )
    await expect(store.list()).resolves.toEqual([])
  })

  it('persists rows in the application_mappings table and deletes the row on default regression', async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'devtask-app-mappings-'))
    const store = new ApplicationMappingStore(dataDirectory)
    await store.upsert({ repoName: 'front-repo', gitlabProjectId: 12 })
    await store.upsert({ repoName: 'api-repo', devopsApp: 'API', devopsGroup: 'Frontend' })

    const readRows = () =>
      getDatabase(dataDirectory!)
        .prepare(
          'SELECT repo_name, gitlab_project_id, devops_app, devops_group FROM application_mappings ORDER BY repo_name',
        )
        .all() as Array<{
        repo_name: string
        gitlab_project_id: number | null
        devops_app: string | null
        devops_group: string | null
      }>
    expect(readRows()).toEqual([
      {
        repo_name: 'api-repo',
        gitlab_project_id: null,
        devops_app: 'API',
        devops_group: 'Frontend',
      },
      { repo_name: 'front-repo', gitlab_project_id: 12, devops_app: null, devops_group: null },
    ])

    await store.upsert({
      repoName: 'front-repo',
      devopsApp: 'front-repo',
      devopsGroup: defaultDevOpsGroup,
    })
    expect(readRows()).toEqual([
      {
        repo_name: 'api-repo',
        gitlab_project_id: null,
        devops_app: 'API',
        devops_group: 'Frontend',
      },
    ])
  })
})
