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

describe('TapdAdapter.listStoryBugs', () => {
  it('queries live TAPD bugs across all statuses, sorts open defects first, and computes statusCounts/openCount', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const responses: Record<string, unknown> = {
      get_related_bugs: {
        data: [
          { story_id: '1138260062001098412', bug_id: 'b-closed' },
          { story_id: '1138260062001098412', bug_id: 'b-new' },
          { story_id: '1138260062001098412', bug_id: 'b-reopen' },
          { story_id: '1138260062001098412', bug_id: 'b-wip' },
        ],
      },
      get_bug: {
        url_template: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/{id}',
        data: [
          {
            Bug: {
              id: 'b-closed',
              title: '历史已关闭缺陷',
              status: 'closed',
              current_owner: 'Alice;',
              created: '2026-12-01 10:00:00',
            },
          },
          {
            Bug: {
              id: 'b-new',
              title: '弱网重连白屏',
              status: 'new',
              severity: 'serious',
              priority: 'high',
              current_owner: '张三;李四;',
              reporter: '测试A',
              created: '2026-12-09 12:00:00',
              module: '播放器',
              description: '切网 3 秒后黑屏',
            },
          },
          {
            Bug: {
              id: 'b-reopen',
              title: '心跳超时未触发重连',
              status: 'reopened',
              current_owner: '张三;',
              created: '2026-12-08 09:00:00',
            },
          },
          {
            Bug: {
              id: 'b-wip',
              title: '未分配处理人的处理中缺陷',
              status: 'in_progress',
              created: '2026-12-10 08:00:00',
            },
          },
        ],
        count: 4,
      },
      get_workflows_status_map: {
        status: 1,
        data: {
          new: '新提交',
          reopened: '重新打开',
          in_progress: '处理中',
          closed: '已关闭',
        },
      },
    }
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_server, name, args) => {
        calls.push({ name, args })
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(responses[name]) }],
        }
      },
    })

    const res = await adapter.listStoryBugs('1138260062001098412')

    expect(res.source).toBe('live')
    expect(res.tapdStoryId).toBe('1138260062001098412')
    expect(res.queriedStoryIds).toEqual(['1138260062001098412'])
    expect(res.total).toBe(4)
    expect(res.openCount).toBe(3)
    expect(res.statusCounts).toEqual({
      reopened: 1,
      new: 1,
      in_progress: 1,
      closed: 1,
    })
    // 排序：reopened -> new -> in_progress -> closed
    expect(res.bugs.map((b) => b.id)).toEqual(['b-reopen', 'b-new', 'b-wip', 'b-closed'])
    expect(res.bugs[1]).toMatchObject({
      id: 'b-new',
      tapdStoryId: '1138260062001098412',
      title: '弱网重连白屏',
      status: 'new',
      statusLabel: '新提交',
      severity: 'serious',
      priority: 'high',
      currentOwner: '张三;李四;',
      reporter: '测试A',
      module: '播放器',
      tapdUrl: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/b-new',
    })
    // 默认未传 status 时不向 get_bug 传递 status 参数
    const getBugCall = calls.find((c) => c.name === 'get_bug')
    expect(getBugCall?.args.options).not.toHaveProperty('status')
  })

  it('forwards status filter, filters by exact semicolon owner and keyword, and supports includeChildren', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_server, name, args) => {
          calls.push({ name, args })
          if (name === 'get_stories_or_tasks') {
            return {
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    data: [{ Story: { id: '100', children_id: '101|102' } }],
                  }),
                },
              ],
            }
          }
          if (name === 'get_related_bugs') {
            return {
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    data: [
                      { story_id: '100', bug_id: 'b1' },
                      { story_id: '101', bug_id: 'b2' },
                      { story_id: '102', bug_id: 'b3' },
                    ],
                  }),
                },
              ],
            }
          }
          if (name === 'get_bug') {
            return {
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    data: [
                      {
                        Bug: {
                          id: 'b1',
                          title: '弱网按钮失效',
                          status: 'new',
                          current_owner: '张三;',
                        },
                      },
                      {
                        Bug: {
                          id: 'b2',
                          title: '弱网弹窗错位',
                          status: 'reopened',
                          current_owner: '张三test;',
                        },
                      },
                      {
                        Bug: {
                          id: 'b3',
                          title: '弱网日志缺失',
                          status: 'reopened',
                          current_owner: '李四;张三;',
                        },
                      },
                    ],
                    count: 3,
                  }),
                },
              ],
            }
          }
          throw new Error('workflow unavailable')
        },
      },
      {
        tapdSourceStore: {
          list: async () => [
            {
              tapdStoryId: '101',
              parentTapdStoryId: '100',
              bugNew: 0,
              bugReopened: 1,
              fetchedAt: '2026-12-10T00:00:00.000Z',
            },
          ],
          upsertMany: async () => [],
        },
      },
    )

    const res = await adapter.listStoryBugs('100', {
      status: 'new | reopened',
      owner: '张三',
      query: '弱网',
      includeChildren: true,
    })

    expect(res.childStoryIds).toEqual(['101', '102'])
    expect(res.queriedStoryIds).toEqual(['100', '101', '102'])
    // b2 的处理人是 张三test，不应误命中 张三
    expect(res.bugs.map((b) => ({ id: b.id, tapdStoryId: b.tapdStoryId }))).toEqual([
      { id: 'b3', tapdStoryId: '102' },
      { id: 'b1', tapdStoryId: '100' },
    ])
    // workflow 接口失败时回退内置中文状态名
    expect(res.bugs[0]?.statusLabel).toBe('重新打开')
    const relatedCall = calls.find((c) => c.name === 'get_related_bugs')
    expect(relatedCall?.args.options).toEqual({ story_id: '100,101,102' })
    const getBugCall = calls.find((c) => c.name === 'get_bug')
    expect(getBugCall?.args.options).toMatchObject({ status: 'new|reopened' })
  })

  it('reads local tapd_source cache with zero MCP calls when refresh=false', async () => {
    let mcpCalls = 0
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async () => {
          mcpCalls += 1
          throw new Error('should not call MCP when refresh=false')
        },
      },
      {
        tapdSourceStore: {
          list: async () => [
            {
              tapdStoryId: '200',
              bugNew: 1,
              bugReopened: 1,
              bugsJson: [
                { id: 'c1', title: '缓存缺陷A', status: 'new', currentOwner: '张三;' },
                { id: 'c2', title: '缓存缺陷B', status: 'reopened', currentOwner: '李四;' },
              ],
              fetchedAt: '2026-12-10T00:00:00.000Z',
            },
          ],
          upsertMany: async () => [],
        },
      },
    )

    const res = await adapter.listStoryBugs('200', {
      refresh: false,
      status: 'reopened',
    })

    expect(mcpCalls).toBe(0)
    expect(res.source).toBe('cache')
    expect(res.total).toBe(1)
    expect(res.openCount).toBe(1)
    expect(res.bugs[0]).toMatchObject({
      id: 'c2',
      tapdStoryId: '200',
      status: 'reopened',
      statusLabel: '重新打开',
    })
  })

  it('returns empty list without calling get_bug when story has no related bugs', async () => {
    const calls: string[] = []
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_server, name) => {
        calls.push(name)
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ data: [], count: 0 }) }],
        }
      },
    })

    const res = await adapter.listStoryBugs('999')

    expect(calls).toEqual(['get_related_bugs'])
    expect(res.total).toBe(0)
    expect(res.openCount).toBe(0)
    expect(res.bugs).toEqual([])
  })
})

describe('TapdAdapter.getStoryDetail & getBugDetail', () => {
  it('fetches live story detail with description, resolved iteration, statusLabel, and child summaries', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_server, name, args) => {
        calls.push({ name, args })
        if (name === 'get_stories_or_tasks') {
          const id = (args.options as { id?: string }).id
          if (id === '100') {
            return {
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
                    data: [
                      {
                        Story: {
                          id: '100',
                          name: '直播间弱网重连优化',
                          description: '验收标准：断网 3 秒自动恢复推流',
                          status: 'status_7',
                          priority_label: 'High',
                          owner: '张三;',
                          creator: '产品A',
                          created: '2026-12-01 09:00:00',
                          iteration_id: 'it-50',
                          children_id: '101|102',
                        },
                      },
                    ],
                  }),
                },
              ],
            }
          }
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  data: [
                    { Story: { id: '101', name: '音频重连', status: 'status_7', owner: '张三' } },
                    { Story: { id: '102', name: '视频重连', status: 'status_9', owner: '李四' } },
                  ],
                }),
              },
            ],
          }
        }
        if (name === 'get_iterations') {
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ data: [{ Iteration: { id: 'it-50', name: '2026-W50' } }] }),
              },
            ],
          }
        }
        if (name === 'get_workitem_types') {
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  data: [{ WorkitemType: { id: 'wt-1', entity_type: 'story' } }],
                }),
              },
            ],
          }
        }
        if (name === 'get_workflows_status_map') {
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 1,
                  data: { status_7: '开发中', status_9: '已发布' },
                }),
              },
            ],
          }
        }
        throw new Error(`Unexpected tool ${name}`)
      },
    })

    const res = await adapter.getStoryDetail('100')
    expect(res.source).toBe('live')
    expect(res.story).toMatchObject({
      tapdStoryId: '100',
      title: '直播间弱网重连优化',
      description: '验收标准：断网 3 秒自动恢复推流',
      status: 'status_7',
      statusLabel: '开发中',
      priority: 'High',
      owner: '张三;',
      creator: '产品A',
      iterationName: '2026-W50',
      childStoryIds: ['101', '102'],
      tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/100',
    })
    expect(res.children).toEqual([
      {
        tapdStoryId: '101',
        title: '音频重连',
        status: 'status_7',
        statusLabel: '开发中',
        owner: '张三',
        tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/101',
      },
      {
        tapdStoryId: '102',
        title: '视频重连',
        status: 'status_9',
        statusLabel: '已发布',
        owner: '李四',
        tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/102',
      },
    ])
    expect(calls.some((c) => c.name === 'get_iterations')).toBe(true)
  })

  it('reads story detail from local tapd_source with zero MCP calls when refresh=false', async () => {
    let mcpCalls = 0
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async () => {
          mcpCalls += 1
          throw new Error('unexpected MCP call')
        },
      },
      {
        tapdSourceStore: {
          list: async () => [
            {
              tapdStoryId: '100',
              title: '缓存需求',
              status: '开发中',
              bugNew: 1,
              bugReopened: 0,
              fetchedAt: '2026-12-10T00:00:00.000Z',
            },
            {
              tapdStoryId: '101',
              parentTapdStoryId: '100',
              title: '缓存子需求',
              status: '实现中',
              bugNew: 0,
              bugReopened: 0,
              fetchedAt: '2026-12-10T00:00:00.000Z',
            },
          ],
          upsertMany: async () => [],
        },
      },
    )

    const res = await adapter.getStoryDetail('100', { refresh: false })
    expect(mcpCalls).toBe(0)
    expect(res.source).toBe('cache')
    expect(res.story?.title).toBe('缓存需求')
    expect(res.children).toHaveLength(1)
    expect(res.children[0]?.tapdStoryId).toBe('101')
  })

  it('fetches single bug detail with statusLabel, versions, and returns null when missing', async () => {
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_server, name, args) => {
        if (name === 'get_bug') {
          const id = (args.options as { id?: string }).id
          if (id === '404') {
            return {
              isError: false,
              content: [{ type: 'text', text: JSON.stringify({ data: [], count: 0 }) }],
            }
          }
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  data: [
                    {
                      Bug: {
                        id: '9001',
                        title: '弱网切流崩溃',
                        status: 'reopened',
                        severity: 'fatal',
                        priority: 'urgent',
                        current_owner: '张三;',
                        reporter: '测试B',
                        module: '推流',
                        resolution: 'fixed',
                        find_version: 'v3.1.0',
                        fix_version: 'v3.1.1',
                        description: '步骤1：断网；步骤2：恢复网络即崩溃',
                      },
                    },
                  ],
                  count: 1,
                }),
              },
            ],
          }
        }
        throw new Error('workflow unavailable')
      },
    })

    const bug = await adapter.getBugDetail('9001')
    expect(bug).toMatchObject({
      id: '9001',
      title: '弱网切流崩溃',
      status: 'reopened',
      statusLabel: '重新打开',
      severity: 'fatal',
      priority: 'urgent',
      currentOwner: '张三;',
      reporter: '测试B',
      resolution: 'fixed',
      findVersion: 'v3.1.0',
      fixVersion: 'v3.1.1',
      tapdUrl: 'https://www.tapd.cn/38260062/bugtrace/bugs/view/9001',
    })
    await expect(adapter.getBugDetail('404')).resolves.toBeNull()
  })
})
