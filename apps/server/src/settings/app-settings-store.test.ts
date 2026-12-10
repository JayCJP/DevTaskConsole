import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTests } from '../storage/database.js'
import { AppSettingsStore, resolveConfig } from './app-settings-store.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/** 创建隔离的临时数据目录，并在用例结束后清理。 */
async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-app-settings-'))
  dataDirectories.push(directory)
  return directory
}

describe('AppSettingsStore', () => {
  it('gets undefined for a missing key, then round-trips set values', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)

    expect(await store.get('password')).toBeUndefined()
    await store.set('password', 'secret')
    expect(await store.get('password')).toBe('secret')
  })

  it('overwrites an existing key when set again', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)

    await store.set('tapdOwner', '张三')
    await store.set('tapdOwner', '李四')
    expect(await store.get('tapdOwner')).toBe('李四')
  })

  it('returns all persisted key/value pairs via getAll', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)

    expect(await store.getAll()).toEqual({})
    await store.set('initialized', '1')
    await store.set('password', 'secret')
    expect(await store.getAll()).toEqual({ initialized: '1', password: 'secret' })
  })
})

describe('resolveConfig', () => {
  it('prefers the database value over the environment fallback', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('tapdOwner', 'DB值')

    expect(await resolveConfig('tapdOwner', 'ENV值', store)).toBe('DB值')
  })

  it('falls back to the environment value when the key is absent', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)

    expect(await resolveConfig('tapdOwner', 'ENV值', store)).toBe('ENV值')
  })

  it('falls back when the stored value is an empty string', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)
    await store.set('cacheDirectory', '')

    expect(await resolveConfig('cacheDirectory', '/env/cache', store)).toBe('/env/cache')
  })

  it('returns undefined when neither the database nor a fallback has a value', async () => {
    const directory = await createDataDirectory()
    const store = new AppSettingsStore(directory)

    expect(await resolveConfig('password', undefined, store)).toBeUndefined()
  })
})
