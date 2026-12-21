import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  acquireRuntimeOwnership,
  normalizeOwnershipDirectory,
  RuntimeOwnershipError,
} from './data-directory-ownership.js'

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建临时数据目录并登记清理。
 * @returns 临时目录路径
 */
async function tempDataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-ownership-'))
  directories.push(directory)
  return directory
}

describe('data directory runtime ownership', () => {
  it('allows only one live runner per normalized data directory and releases on close', async () => {
    const directory = await tempDataDir()
    const first = await acquireRuntimeOwnership(directory, { retryWindowMs: 50 })
    await expect(
      acquireRuntimeOwnership(directory, { retryWindowMs: 100, retryIntervalMs: 20 }),
    ).rejects.toBeInstanceOf(RuntimeOwnershipError)
    // 错误信息提示规范化目录与独立 DEVTASK_DATA_DIR
    await expect(
      acquireRuntimeOwnership(directory, { retryWindowMs: 20, retryIntervalMs: 10 }),
    ).rejects.toThrow(/DEVTASK_DATA_DIR/)

    await first.release()
    const second = await acquireRuntimeOwnership(directory, { retryWindowMs: 50 })
    await second.release()
    // 释放幂等
    await second.release()
  })

  it('normalizes Windows paths case-insensitively and isolates different directories', async () => {
    const dirA = await tempDataDir()
    const dirB = await tempDataDir()
    const owner = await acquireRuntimeOwnership(dirA, { retryWindowMs: 50 })
    try {
      expect(normalizeOwnershipDirectory(dirA)).toBe(
        normalizeOwnershipDirectory(dirA.toUpperCase()),
      )
      const other = await acquireRuntimeOwnership(dirB, { retryWindowMs: 50 })
      await other.release()
    } finally {
      await owner.release()
    }
  })
})
