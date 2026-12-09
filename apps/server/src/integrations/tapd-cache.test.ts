import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Requirement } from '@devtask/shared'
import { TapdAdapter } from './tapd.js'

const requiredTools = ['get_stories_or_tasks', 'get_related_bugs', 'get_bug', 'get_iterations']
const listing = {
  tools: requiredTools.map((name) => ({
    name,
    inputSchema: { type: 'object' as const, properties: {} },
  })),
}

/** TAPD 侧的需求数据（按 ID 索引） */
const tapdStories: Record<string, { name: string; status: string; owner: string }> = {
  1001: { name: 'TAPD 标题 A', status: 'status_4', owner: '蔡杰鹏;' },
  1002: { name: 'TAPD 标题 B', status: 'status_9', owner: '蔡杰鹏;' },
}

/**
 * 构造一个按请求 ID 返回需求的 TAPD 替身，并统计调用次数。
 * @returns 适配器与调用计数器
 */
function createAdapter(): { adapter: TapdAdapter; calls: string[] } {
  const calls: string[] = []
  const adapter = new TapdAdapter({
    listTools: async () => listing,
    callTool: async (_serverName, name, args) => {
      calls.push(name)
      if (name === 'get_related_bugs') {
        return { content: [{ type: 'text', text: JSON.stringify({ data: [], count: 0 }) }] }
      }
      const options = (args as { options?: { id?: string } }).options
      const ids = (options?.id ?? '').split(',').filter(Boolean)
      const data = ids.map((id) => ({
        Story: {
          id,
          ...(tapdStories[id] ?? { name: `Story ${id}`, status: 'status_1', owner: '蔡杰鹏;' }),
        },
      }))
      return { content: [{ type: 'text', text: JSON.stringify({ data, count: data.length }) }] }
    },
  })
  return { adapter, calls }
}

const requirement: Requirement = { storyId: 'HARNESS-1', title: '本地标题', tapdStoryId: '1001' }

afterEach(() => {
  vi.useRealTimers()
})

describe('TAPD enrichment is always fetched live (no in-memory cache)', () => {
  it('calls MCP tools on every aggregate, without cachedAt', async () => {
    const { adapter, calls } = createAdapter()

    const first = await adapter.aggregate([requirement], { force: true })
    expect(first.requirements[0]).toMatchObject({
      title: 'TAPD 标题 A',
      status: 'status_4',
      owner: '蔡杰鹏;',
    })
    expect(calls).toEqual(['get_stories_or_tasks', 'get_related_bugs'])
    expect(first).not.toHaveProperty('cachedAt')

    const second = await adapter.aggregate([requirement], { force: true })
    expect(second.requirements[0]).toMatchObject({ title: 'TAPD 标题 A' })
    // 没有内存缓存：第二次仍真实调用 MCP，且不标注 cachedAt
    expect(calls).toEqual([
      'get_stories_or_tasks',
      'get_related_bugs',
      'get_stories_or_tasks',
      'get_related_bugs',
    ])
    expect(second).not.toHaveProperty('cachedAt')

    const third = await adapter.aggregate([requirement], { force: true })
    expect(calls).toHaveLength(6)
    expect(third).not.toHaveProperty('cachedAt')
  })

  it('does not reuse fields across time: elapsed time cannot skip MCP', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-15T00:00:00.000Z'))
    const { adapter, calls } = createAdapter()

    await adapter.aggregate([requirement], { force: true })
    expect(calls).toHaveLength(2)

    vi.setSystemTime(new Date('2026-11-15T00:00:30.000Z'))
    await adapter.aggregate([requirement], { force: true })
    expect(calls).toHaveLength(4)

    vi.setSystemTime(new Date('2026-11-15T00:01:01.000Z'))
    await adapter.aggregate([requirement], { force: true })
    expect(calls).toHaveLength(6)
  })

  it('keeps local requirements as the source of truth while enriching every time', async () => {
    const { adapter, calls } = createAdapter()
    await adapter.aggregate([requirement], { force: true })

    // 本地新增一个已映射需求：下一次 aggregate 同时拉取两个需求，不依赖旧缓存
    const added = await adapter.aggregate(
      [requirement, { storyId: 'HARNESS-2', title: '本地标题 B', tapdStoryId: '1002' }],
      { force: true },
    )
    expect(added.requirements.map((item) => item.title)).toEqual(['TAPD 标题 A', 'TAPD 标题 B'])
    // 每次都把全部 storyIds 传给 MCP（即便 1001 上次刚拉过）
    const storyCall = calls.filter((name) => name === 'get_stories_or_tasks')
    expect(storyCall).toHaveLength(2)

    // 本地删除需求：结果里不再出现
    const removed = await adapter.aggregate([])
    expect(removed).toEqual({ requirements: [], bugs: [] })
  })

  it('does not cache failures: a failing request does not suppress the next one', async () => {
    let fail = true
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name) => {
        if (fail) throw new Error('TAPD request failed with HTTP 429.')
        const payload =
          name === 'get_related_bugs'
            ? { data: [], count: 0 }
            : {
                data: [
                  {
                    Story: {
                      id: '1001',
                      name: 'TAPD 标题 A',
                      status: 'status_4',
                      owner: '蔡杰鹏;',
                    },
                  },
                ],
                count: 1,
              }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      },
    })

    await expect(adapter.aggregate([requirement], { force: true })).rejects.toThrow(
      'request failed',
    )
    fail = false
    const recovered = await adapter.aggregate([requirement], { force: true })
    expect(recovered.requirements[0]).toMatchObject({ title: 'TAPD 标题 A' })
  })
})
