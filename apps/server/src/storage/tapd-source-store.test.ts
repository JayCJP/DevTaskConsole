import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTests } from './database.js'
import { TapdSourceStore } from './tapd-source-store.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/** 创建隔离的临时数据目录 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-tapd-source-'))
  dataDirectories.push(directory)
  return directory
}

describe('TapdSourceStore', () => {
  it('upserts rows with parent relation and reads back by id and by parent', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)

    await store.upsertMany([
      {
        tapdStoryId: 'P1',
        title: '父需求',
        status: 'status_7',
        priority: 'High',
        owner: '蔡杰鹏;',
        iterationName: 'Sprint 1',
        bugNew: 2,
        bugReopened: 1,
        fetchedAt: '2026-12-09T00:00:00.000Z',
      },
      {
        tapdStoryId: 'C1',
        parentTapdStoryId: 'P1',
        title: '子需求',
        bugNew: 5,
        bugReopened: 3,
        fetchedAt: '2026-12-09T00:00:00.000Z',
      },
    ])

    expect(await store.find('P1')).toMatchObject({ title: '父需求', bugNew: 2, bugReopened: 1 })
    const children = await store.findByParent('P1')
    expect(children.map((row) => row.tapdStoryId)).toEqual(['C1'])
    // 子行的 bug 数是自己的，不参与任何父行汇总
    expect(children[0]).toMatchObject({ bugNew: 5, bugReopened: 3 })
    expect((await store.find('P1'))?.bugNew).toBe(2)
  })

  it('round-trips bugsJson details through upsert and every read path', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)
    const bugs = [
      { id: 'B1', status: 'new', currentOwner: '蔡杰鹏', title: '缺陷一' },
      { id: 'B2', status: 'reopened', currentOwner: '蔡杰鹏', title: '缺陷二' },
    ]

    await store.upsertMany([
      {
        tapdStoryId: 'P1',
        bugsJson: bugs,
        fetchedAt: '2026-12-09T00:00:00.000Z',
      },
      {
        tapdStoryId: 'C1',
        parentTapdStoryId: 'P1',
        bugsJson: [],
        fetchedAt: '2026-12-09T00:00:00.000Z',
      },
    ])

    expect(await store.find('P1')).toMatchObject({ bugsJson: bugs })
    expect((await store.list()).find((row) => row.tapdStoryId === 'P1')?.bugsJson).toEqual(bugs)
    expect((await store.findByParent('P1'))[0]?.bugsJson).toEqual([])
  })

  it('defaults bugsJson to an empty array when the input omits it', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)

    await store.upsert({ tapdStoryId: 'P1', fetchedAt: '2026-12-09T00:00:00.000Z' })

    expect((await store.find('P1'))?.bugsJson).toEqual([])
  })

  it('re-upserting the same tapdStoryId updates counts in place (no duplicate, no rollup)', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)
    const base = {
      tapdStoryId: 'P1',
      title: '父需求',
      owner: '蔡杰鹏;',
      fetchedAt: '2026-12-09T00:00:00.000Z',
    }

    await store.upsertMany([{ ...base, bugNew: 1, bugReopened: 0 }])
    await store.upsertMany([{ ...base, bugNew: 4, bugReopened: 2 }])

    expect(await store.count()).toBe(1)
    expect(await store.find('P1')).toMatchObject({ bugNew: 4, bugReopened: 2 })
  })

  it('persists a null parent for a top-level story', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)

    await store.upsert({
      tapdStoryId: 'P1',
      title: '顶层需求',
      fetchedAt: '2026-12-09T00:00:00.000Z',
    })

    expect((await store.find('P1'))?.parentTapdStoryId).toBeUndefined()
  })

  it('accepts a parent id that is absent from the local store (logical association)', async () => {
    const directory = await createDataDirectory()
    const store = new TapdSourceStore(directory)

    // TAPD 父需求可能不属于当前处理人，父子关系只作逻辑关联；读回时由聚合层用父 ID 兜底。
    const rows = await store.upsert({
      tapdStoryId: 'C1',
      parentTapdStoryId: 'MISSING',
      title: '子需求',
      fetchedAt: '2026-12-09T00:00:00.000Z',
    })
    expect(rows).toEqual([
      expect.objectContaining({ tapdStoryId: 'C1', parentTapdStoryId: 'MISSING' }),
    ])
  })

  it('isolates rows by injected data directory', async () => {
    const first = await createDataDirectory()
    const second = await createDataDirectory()
    const firstStore = new TapdSourceStore(first)
    const secondStore = new TapdSourceStore(second)

    await firstStore.upsert({ tapdStoryId: 'P1', fetchedAt: '2026-12-09T00:00:00.000Z' })

    expect(await firstStore.count()).toBe(1)
    expect(await secondStore.count()).toBe(0)
  })
})
