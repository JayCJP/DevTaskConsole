import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTests } from './database.js'
import { StoryStore } from './stories-store.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/** 创建隔离的临时数据目录 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-stories-'))
  dataDirectories.push(directory)
  return directory
}

describe('StoryStore', () => {
  it('upserts a local Story index row and reads it back', async () => {
    const directory = await createDataDirectory()
    const store = new StoryStore(directory)

    await store.upsert({
      storyId: 'STORY-1',
      tapdStoryId: '1138260062001031810',
      title: '客服需求 A',
      mode: 'run',
      phase: 2,
    })

    expect(await store.list()).toEqual([
      expect.objectContaining({
        storyId: 'STORY-1',
        tapdStoryId: '1138260062001031810',
        title: '客服需求 A',
        mode: 'run',
        phase: 2,
      }),
    ])
    expect(await store.find('STORY-1')).toMatchObject({
      tapdStoryId: '1138260062001031810',
      title: '客服需求 A',
    })
  })

  it('re-upserting the same storyId updates in place instead of inserting a duplicate', async () => {
    const directory = await createDataDirectory()
    const store = new StoryStore(directory)

    const first = await store.upsert({ storyId: 'STORY-1', title: '旧标题', mode: 'run' })
    const second = await store.upsert({
      storyId: 'STORY-1',
      tapdStoryId: '999',
      title: '新标题',
      mode: 'fixbugs',
      phase: 3,
    })

    expect(first).toHaveLength(1)
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ title: '新标题', mode: 'fixbugs', phase: 3 })
    expect(await store.count()).toBe(1)
  })

  it('persists created_at and keeps it stable across updates', async () => {
    const directory = await createDataDirectory()
    const store = new StoryStore(directory)

    await store.upsert({ storyId: 'STORY-1', title: 'A', mode: 'run' })
    const before = await store.getRow('STORY-1')
    await store.upsert({ storyId: 'STORY-1', title: 'B', mode: 'run' })
    const after = await store.getRow('STORY-1')

    expect(before?.created_at).toBeTruthy()
    expect(after?.created_at).toBe(before?.created_at)
  })

  it('rejects an invalid mode via a domain error', async () => {
    const directory = await createDataDirectory()
    const store = new StoryStore(directory)

    await expect(
      store.upsert({ storyId: 'STORY-1', title: 'A', mode: 'bogus' as 'run' }),
    ).rejects.toThrow('mode')
  })

  it('removes a Story by id', async () => {
    const directory = await createDataDirectory()
    const store = new StoryStore(directory)

    await store.upsert({ storyId: 'STORY-1', title: 'A', mode: 'run' })
    await store.upsert({ storyId: 'STORY-2', title: 'B', mode: 'run' })
    const remaining = await store.remove('STORY-1')

    expect(remaining.map((story) => story.storyId)).toEqual(['STORY-2'])
  })

  it('isolates rows by injected data directory', async () => {
    const first = await createDataDirectory()
    const second = await createDataDirectory()
    const firstStore = new StoryStore(first)
    const secondStore = new StoryStore(second)

    await firstStore.upsert({ storyId: 'STORY-1', title: 'A', mode: 'run' })

    expect(await firstStore.count()).toBe(1)
    expect(await secondStore.count()).toBe(0)
  })
})
