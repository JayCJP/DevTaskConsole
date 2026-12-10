import { describe, expect, it } from 'vitest'
import { TapdAdapter } from './tapd.js'

const requiredTools = ['get_stories_or_tasks', 'get_related_bugs', 'get_bug', 'get_iterations']
const listing = {
  tools: requiredTools.map((name) => ({
    name,
    inputSchema: { type: 'object' as const, properties: {} },
  })),
}

describe('TAPD MCP connection', () => {
  it('requires the read-only tools used by the aggregator', async () => {
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async () => null,
    })

    await expect(adapter.checkConnection()).resolves.toBe(true)
  })

  it('reports missing read tools and sanitizes process startup errors', async () => {
    const missingToolAdapter = new TapdAdapter({
      listTools: async () => ({
        tools: [{ name: 'get_bug', inputSchema: { type: 'object', properties: {} } }],
      }),
      callTool: async () => null,
    })
    const failedConnectionAdapter = new TapdAdapter({
      listTools: async () => {
        throw new Error('spawn failed; private-value')
      },
      callTool: async () => null,
    })

    await expect(missingToolAdapter.checkConnection()).rejects.toThrow('get_stories_or_tasks')
    await expect(failedConnectionAdapter.checkConnection()).rejects.toThrow(
      'TAPD MCP connection failed.',
    )
    await expect(failedConnectionAdapter.checkConnection()).rejects.not.toThrow('private-value')
  })

  it('uses the verified bulk query shape and associates owner-matched bugs to each Story', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [
          {
            Story: {
              id: '18',
              name: 'First story',
              status: 'open',
              priority_label: 'High',
              owner: 'Alice',
              iteration_name: 'Sprint A',
            },
          },
          {
            Story: {
              id: '81',
              name: 'Second story',
              status: 'in_progress',
              priority_label: 'Middle',
              owner: 'Bob',
              iteration_id: 'it2',
            },
          },
        ],
        count: 2,
      },
      get_iterations: {
        data: [{ Iteration: { id: 'it2', name: 'Sprint B' } }],
      },
      get_related_bugs: {
        data: [
          { story_id: '18', bug_id: 'b1' },
          { story_id: '18', bug_id: 'b2' },
          { story_id: '81', bug_id: 'b3' },
          { story_id: '81', bug_id: 'b4' },
        ],
      },
      get_bug: {
        data: [
          {
            Bug: {
              id: 'b1',
              title: 'First defect',
              status: 'new',
              current_owner: 'Alice;Carol;',
              created: '2025-12-01',
              module: 'Login',
              description: 'Login fails.',
            },
          },
          { Bug: { id: 'b2', status: 'reopened', current_owner: 'Bob;' } },
          {
            Bug: {
              id: 'b3',
              title: 'Second defect',
              status: 'reopened',
              current_owner: 'Alice;Bob;',
            },
          },
          { Bug: { id: 'b4', status: 'new', current_owner: 'Carol;' } },
        ],
        count: 4,
      },
    }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name, args) => {
          calls.push({ name, args })
          return {
            isError: false,
            content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
          }
        },
      },
      // 缺陷计数按系统默认处理人，这里注入 Alice 验证新口径；bugs 明细仍按需求自身 owner
      { tapdOwner: 'Alice' },
    )

    const aggregated = await adapter.aggregate(
      [
        { storyId: 'HARNESS-18', tapdStoryId: '18', title: 'Local first' },
        { storyId: 'HARNESS-81', tapdStoryId: '81', title: 'Local second' },
      ],
      { force: true },
    )

    expect(aggregated.requirements).toEqual([
      {
        storyId: 'HARNESS-18',
        tapdStoryId: '18',
        tapdWorkspaceId: 38260062,
        title: 'First story',
        status: 'open',
        priority: 'High',
        owner: 'Alice',
        iterationName: 'Sprint A',
        bugNew: 1,
        bugReopened: 0,
      },
      {
        storyId: 'HARNESS-81',
        tapdStoryId: '81',
        tapdWorkspaceId: 38260062,
        title: 'Second story',
        status: 'in_progress',
        priority: 'Middle',
        owner: 'Bob',
        iterationName: 'Sprint B',
        bugNew: 0,
        bugReopened: 1,
      },
    ])
    expect(aggregated.bugs).toEqual([
      {
        id: 'b1',
        storyId: 'HARNESS-18',
        title: 'First defect',
        status: 'new',
        currentOwner: 'Alice;Carol;',
        created: '2025-12-01',
        module: 'Login',
        description: 'Login fails.',
      },
      {
        id: 'b3',
        storyId: 'HARNESS-81',
        title: 'Second defect',
        status: 'reopened',
        currentOwner: 'Alice;Bob;',
      },
    ])
    expect(calls.map((call) => call.name)).toEqual([
      'get_stories_or_tasks',
      'get_related_bugs',
      'get_iterations',
      'get_bug',
    ])
    expect(calls[0]?.args).toMatchObject({
      workspace_id: 38260062,
      options: {
        entity_type: 'stories',
        id: '18,81',
        limit: 200,
        fields: 'id,name,status,priority_label,owner,iteration_id,iteration_name,parent_id',
      },
    })
    expect(calls[1]?.args).toEqual({ workspace_id: 38260062, options: { story_id: '18,81' } })
    expect(calls[2]?.args).toEqual({
      workspace_id: 38260062,
      options: { id: 'it2', limit: 200, fields: 'id,name' },
    })
    expect(calls[3]?.args).toMatchObject({
      workspace_id: 38260062,
      options: { id: 'b1,b2,b3,b4', status: 'new|reopened', limit: 200 },
    })
  })

  it('counts bugs by the system default owner, writes tapd_source rows without parent rollup', async () => {
    const written: Array<Array<Record<string, unknown>>> = []
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [
          { Story: { id: '18', name: '父需求', status: 'open', owner: 'Alice' } },
          { Story: { id: '81', name: '子需求', status: 'open', owner: 'Bob', parent_id: '18' } },
        ],
        count: 2,
      },
      get_related_bugs: {
        data: [
          { story_id: '18', bug_id: 'b1' },
          { story_id: '18', bug_id: 'b2' },
          { story_id: '81', bug_id: 'b3' },
          { story_id: '81', bug_id: 'b4' },
        ],
      },
      get_bug: {
        data: [
          { Bug: { id: 'b1', status: 'new', current_owner: '蔡杰鹏;' } },
          { Bug: { id: 'b2', status: 'reopened', current_owner: '张三;' } },
          { Bug: { id: 'b3', status: 'new', current_owner: '蔡杰鹏;' } },
          { Bug: { id: 'b4', status: 'reopened', current_owner: '蔡杰鹏;' } },
        ],
        count: 4,
      },
    }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name) => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
        }),
      },
      {
        // 不注入 tapdOwner → 回退默认处理人蔡杰鹏
        tapdSourceStore: {
          upsertMany: async (rows) => {
            written.push(rows as unknown as Array<Record<string, unknown>>)
          },
        },
      },
    )

    const aggregated = await adapter.aggregate(
      [
        { storyId: 'HARNESS-18', tapdStoryId: '18', title: 'Local parent' },
        { storyId: 'HARNESS-81', tapdStoryId: '81', title: 'Local child' },
      ],
      { force: true },
    )
    // force 时必须把明细写入 bugs_json，否则刷新会清空已存明细
    expect(written[0]?.[0]).toHaveProperty('bugsJson')

    // 每行只统计直接关联自己、且处理人为默认处理人的 bugs；子需求 bugs 不汇总到父行
    expect(aggregated.requirements.map((item) => [item.bugNew, item.bugReopened])).toEqual([
      [1, 0],
      [1, 1],
    ])
    expect(written).toHaveLength(1)
    expect(written[0]).toEqual([
      expect.objectContaining({
        tapdStoryId: '18',
        bugNew: 1,
        bugReopened: 0,
      }),
      expect.objectContaining({
        tapdStoryId: '81',
        parentTapdStoryId: '18',
        bugNew: 1,
        bugReopened: 1,
      }),
    ])
    expect((written[0]?.[0] as { parentTapdStoryId?: string }).parentTapdStoryId).toBeUndefined()
  })

  it('reads the default owner from a settings callback on every fetch', async () => {
    let configuredOwner: string | undefined = 'Alice'
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [{ Story: { id: '18', name: 'Story 18', owner: 'Alice' } }],
        count: 1,
      },
      get_related_bugs: { data: [{ story_id: '18', bug_id: 'b1' }] },
      get_bug: { data: [{ Bug: { id: 'b1', status: 'new', current_owner: 'Alice;' } }], count: 1 },
    }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name) => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
        }),
      },
      { tapdOwner: () => configuredOwner },
    )

    expect(
      (
        await adapter.aggregate([{ storyId: 'H1', tapdStoryId: '18', title: 'Local' }], {
          force: true,
        })
      ).requirements[0]?.bugNew,
    ).toBe(1)

    // 配置变更（如 settings.tapdOwner 改写）后下一次实时拉取立即生效
    configuredOwner = 'Bob'
    const refreshed = await adapter.aggregate(
      [{ storyId: 'H1', tapdStoryId: '18', title: 'Local' }],
      { force: true },
    )
    expect(refreshed.requirements[0]?.bugNew).toBe(0)
  })

  it('parses a count embedded as the full count-tool response object', async () => {
    // TAPD MCP 列表接口会把 count 工具的完整响应对象嵌在 count 字段里
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
        data: [{ Story: { id: '18', name: 'First story', status: 'open', owner: 'Alice' } }],
        count: { status: 1, data: { count: 1 }, info: 'success' },
      },
      get_related_bugs: { data: [{ story_id: '18', bug_id: 'b1' }] },
      get_bug: {
        data: [
          { Bug: { id: 'b1', title: 'First defect', status: 'new', current_owner: 'Alice;' } },
        ],
        count: { status: 1, data: { count: 1 }, info: 'success' },
      },
    }
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name) => ({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
      }),
    })

    const aggregated = await adapter.aggregate(
      [{ storyId: 'HARNESS-18', tapdStoryId: '18', title: 'Local story' }],
      { force: true },
    )
    expect(aggregated.requirements).toHaveLength(1)
  })

  it('does not report a truncated Bug page as an accurate count', async () => {
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [{ Story: { id: '18', name: 'First story', owner: 'Alice' } }],
        count: 1,
      },
      get_related_bugs: {
        data: [
          { story_id: '18', bug_id: 'b1' },
          { story_id: '18', bug_id: 'b2' },
        ],
      },
      get_bug: { data: [{ Bug: { id: 'b1', status: 'new', current_owner: 'Alice;' } }], count: 2 },
    }
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name) => ({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
      }),
    })

    await expect(
      adapter.enrichRequirements(
        [{ storyId: 'HARNESS-18', tapdStoryId: '18', title: 'Local story' }],
        { force: true },
      ),
    ).rejects.toThrow('response was truncated')
  })

  it('rejects a truncated related-Bug page instead of silently omitting associations', async () => {
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [{ Story: { id: '18', name: 'First story', owner: 'Alice' } }],
        count: 1,
      },
      get_related_bugs: { data: [{ story_id: '18', bug_id: 'b1' }], count: 2 },
    }
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name) => ({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
      }),
    })

    await expect(
      adapter.aggregate([{ storyId: 'HARNESS-18', tapdStoryId: '18', title: 'Local story' }], {
        force: true,
      }),
    ).rejects.toThrow('get_related_bugs response was truncated')
  })

  it('does not treat a Harness Story id as a TAPD id without an explicit mapping', async () => {
    let toolCalls = 0
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async () => {
        toolCalls += 1
        return null
      },
    })

    await expect(
      adapter.aggregate([{ storyId: 'STORY-20261113-01', title: 'Local story' }]),
    ).resolves.toEqual({
      requirements: [{ storyId: 'STORY-20261113-01', title: 'Local story' }],
      bugs: [],
    })
    expect(toolCalls).toBe(0)
  })
})

describe('TAPD aggregate read path (DB vs MCP)', () => {
  /** 非 force：从 tapd_source 读增强字段与 bugs_json，完全不打 MCP */
  it('reads enrichment and bugs from tapd_source without calling any MCP tool when not forced', async () => {
    let toolCalls = 0
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async () => {
          toolCalls += 1
          throw new Error('unexpected MCP call on non-force aggregate')
        },
      },
      {
        tapdSourceStore: {
          list: async () => [
            {
              tapdStoryId: '18',
              title: 'DB 标题',
              status: 'status_4',
              priority: 'High',
              owner: 'Alice',
              iterationName: 'Sprint A',
              bugNew: 2,
              bugReopened: 1,
              // 明细口径与计数口径不同：bugs_json 按需求自身 owner，计数按默认 owner
              bugsJson: [{ id: 'b1', status: 'new', currentOwner: 'Alice;' }],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          upsertMany: async () => {
            throw new Error('unexpected upsert on non-force aggregate')
          },
        },
      },
    )

    const result = await adapter.aggregate([
      { storyId: 'H1', tapdStoryId: '18', title: '本地标题' },
    ])

    expect(toolCalls).toBe(0)
    expect(result.requirements[0]).toMatchObject({
      title: 'DB 标题',
      status: 'status_4',
      priority: 'High',
      owner: 'Alice',
      iterationName: 'Sprint A',
      bugNew: 2,
      bugReopened: 1,
    })
    expect(result.bugs).toEqual([
      { id: 'b1', status: 'new', currentOwner: 'Alice;', storyId: 'H1' },
    ])
    expect(result.raw?.get('18')).toEqual({
      enrichment: {
        title: 'DB 标题',
        status: 'status_4',
        priority: 'High',
        owner: 'Alice',
        iterationName: 'Sprint A',
        bugNew: 2,
        bugReopened: 1,
      },
      bugs: [{ id: 'b1', status: 'new', currentOwner: 'Alice;' }],
    })
  })

  /** force：走 MCP 并把 bugs 明细写进 bugs_json，避免刷新后明细丢失 */
  it('persists bug details into bugs_json on forced aggregate', async () => {
    const written: Array<Array<Record<string, unknown>>> = []
    const responses: Record<string, unknown> = {
      get_stories_or_tasks: {
        data: [{ Story: { id: '18', name: 'TAPD 标题', status: 'open', owner: 'Alice' } }],
        count: 1,
      },
      get_related_bugs: { data: [{ story_id: '18', bug_id: 'b1' }] },
      get_bug: {
        data: [{ Bug: { id: 'b1', title: '缺陷一', status: 'new', current_owner: 'Alice;' } }],
        count: 1,
      },
    }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name) => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
        }),
      },
      {
        tapdOwner: 'Alice',
        tapdSourceStore: {
          list: async () => [],
          upsertMany: async (rows) => {
            written.push(rows as unknown as Array<Record<string, unknown>>)
          },
        },
      },
    )

    await adapter.aggregate([{ storyId: 'H1', tapdStoryId: '18', title: '本地标题' }], {
      force: true,
    })

    expect(written).toHaveLength(1)
    expect(written[0]?.[0]).toMatchObject({
      tapdStoryId: '18',
      bugNew: 1,
      bugReopened: 0,
      bugsJson: [{ id: 'b1', title: '缺陷一', status: 'new', currentOwner: 'Alice;' }],
    })
  })
})
