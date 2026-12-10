import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TapdSourceStore } from './tapd-source-store.js'

/**
 * 回归：TAPD 父需求可能不属于当前处理人而不在查询结果里，子行必须仍能入库。
 * 否则 force 刷新时整批 upsertMany 被拒，DB 为空，刷新页面后数据丢失。
 */
describe('tapd_source accepts parent rows that are absent from the batch', () => {
  it('upserts a child whose parent is not present in the DB or batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tapd-orphan-'))
    const store = new TapdSourceStore(dir)
    const rows = await store.upsertMany([
      {
        tapdStoryId: 'child-1',
        parentTapdStoryId: 'missing-parent',
        title: 'child',
        bugNew: 0,
        bugReopened: 0,
        fetchedAt: new Date().toISOString(),
      },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.tapdStoryId).toBe('child-1')
    expect(rows[0]?.parentTapdStoryId).toBe('missing-parent')
    await expect(store.find('child-1')).resolves.toMatchObject({ tapdStoryId: 'child-1' })
    await expect(store.findByParent('missing-parent')).resolves.toHaveLength(1)
  })
})
