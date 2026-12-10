import { describe, expect, it } from 'vitest'
import type { TapdSourceRow } from '../storage/tapd-source-store.js'
import { TapdAdapter } from './tapd.js'

const requiredTools = ['get_stories_or_tasks', 'get_related_bugs', 'get_bug', 'get_iterations']
const listing = {
  tools: requiredTools.map((name) => ({
    name,
    inputSchema: { type: 'object' as const, properties: {} },
  })),
}

describe('TAPD owned stories', () => {
  it('queries stories by owner and builds links from the returned url template', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name, args) => {
        calls.push({ name, args })
        // 状态中文名通过 TAPD 工作流接口读取，这里模拟真实响应
        if (name === 'get_workitem_types') {
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  data: [
                    {
                      WorkitemType: {
                        id: '1138260062001000132',
                        entity_type: 'story',
                        name: '需求',
                      },
                    },
                  ],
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
                  data: { status_4: '方案中', status_9: '已发布' },
                }),
              },
            ],
          }
        }
        if (name === 'get_related_bugs') {
          return {
            isError: false,
            content: [{ type: 'text', text: JSON.stringify({ data: [], info: 'success' }) }],
          }
        }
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
                      id: '1138260062001031810',
                      name: '客服需求 A',
                      status: 'status_9',
                      owner: '蔡杰鹏;',
                      iteration_name: '11 月迭代',
                      priority_label: 'High',
                      created: '2026-11-11 11:27:04',
                    },
                  },
                  { Story: { id: '1138260062001031780', name: '客服需求 B', owner: '蔡杰鹏;' } },
                ],
                count: { status: 1, data: { count: 2 }, info: 'success' },
              }),
            },
          ],
        }
      },
    })

    const result = await adapter.listOwnedStories(' 蔡杰鹏 ', { force: true })

    const storyQueries = calls.filter((call) => call.name === 'get_stories_or_tasks')
    expect(storyQueries).toHaveLength(1)
    expect(storyQueries[0]?.args).toMatchObject({
      workspace_id: 38260062,
      options: { entity_type: 'stories', owner: '蔡杰鹏', limit: 200 },
    })
    expect(storyQueries[0]?.args.options).toMatchObject({
      fields: expect.stringContaining('parent_id'),
    })
    expect(calls.map((call) => call.name)).toEqual([
      'get_stories_or_tasks',
      'get_workitem_types',
      'get_workflows_status_map',
      'get_related_bugs',
    ])
    expect(result.urlTemplate).toBe('https://www.tapd.cn/38260062/prong/stories/view/{id}')
    expect(result.stories).toEqual([
      {
        storyId: '1138260062001031810',
        title: '客服需求 A',
        status: 'status_9',
        statusLabel: '已发布',
        owner: '蔡杰鹏;',
        iterationName: '11 月迭代',
        priority: 'High',
        createdAt: '2026-11-11 11:27:04',
        tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810',
      },
      {
        storyId: '1138260062001031780',
        title: '客服需求 B',
        owner: '蔡杰鹏;',
        tapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001031780',
      },
    ])
    // 无 parent_id 时每个需求自身作为父行（自有链接、无折叠子需求）
    expect(result.parentStories).toHaveLength(2)
    expect(result.parentStories?.[0]).toMatchObject({
      storyId: '1138260062001031810',
      isParentRow: true,
      children: [],
      parentTapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/1138260062001031810',
    })
  })

  it('falls back to the default link template when TAPD omits url_template', async () => {
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async () => ({
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ data: [{ Story: { id: '18', name: 'Story 18' } }], count: 1 }),
          },
        ],
      }),
    })

    const result = await adapter.listOwnedStories('蔡杰鹏', { force: true })

    expect(result.stories[0]?.tapdUrl).toBe('https://www.tapd.cn/38260062/prong/stories/view/18')
  })

  it('rejects an empty owner and truncated responses', async () => {
    const truncating = new TapdAdapter({
      listTools: async () => listing,
      callTool: async () => ({
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ data: [{ Story: { id: '18', name: 'Story 18' } }], count: 5 }),
          },
        ],
      }),
    })

    await expect(truncating.listOwnedStories('  ')).rejects.toThrow('处理人')
    await expect(truncating.listOwnedStories('蔡杰鹏', { force: true })).rejects.toThrow(
      'truncated',
    )
  })

  it('groups child stories under their parent and aggregates related bugs for the board owner', async () => {
    const childId = '1138260062001031733'
    const siblingId = '1138260062001031735'
    const parentId = '1138260062001031699'
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const written: Array<Array<Record<string, unknown>>> = []
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name, args) => {
          calls.push({ name, args })
          if (name === 'get_workitem_types') {
            return textResponse({ data: [{ WorkitemType: { id: '1', entity_type: 'story' } }] })
          }
          if (name === 'get_workflows_status_map') {
            return textResponse({ status: 1, data: { status_7: '开发中', status_9: '已发布' } })
          }
          if (name === 'get_related_bugs') {
            // 缺陷只挂在父需求上；子需求无直接关联
            return textResponse({
              data: [
                { story_id: parentId, bug_id: 'bug-1' },
                { story_id: parentId, bug_id: 'bug-2' },
                { story_id: parentId, bug_id: 'bug-3' },
              ],
            })
          }
          if (name === 'get_bug') {
            return textResponse({
              status: 1,
              data: [
                { id: 'bug-1', status: 'new', current_owner: '蔡杰鹏;', title: '缺陷一' },
                // 非默认处理人，不应计入
                { id: 'bug-2', status: 'reopened', current_owner: '张三;', title: '缺陷二' },
                // 包含目标姓名但不是同一个处理人（模糊匹配会误计），必须排除
                { id: 'bug-3', status: 'new', current_owner: '张三;蔡杰鹏test', title: '缺陷三' },
              ],
              count: 3,
            })
          }
          const options = args.options as { id?: string; owner?: string }
          if (options.id === parentId) {
            // 批量取父需求
            return textResponse({
              url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
              data: [
                {
                  Story: {
                    id: parentId,
                    name: '红包领取上限支持按照时间段',
                    owner: 'hupengfei;杜鹏;',
                    status: 'status_7',
                    parent_id: '0',
                    children_id: `||${childId}|${siblingId}`,
                  },
                },
              ],
              count: 1,
            })
          }
          // 按 owner 查询：两个子需求
          return textResponse({
            url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
            data: [
              {
                Story: {
                  id: childId,
                  name: '子需求 A',
                  owner: '蔡杰鹏;',
                  parent_id: parentId,
                  children_id: '|',
                },
              },
              {
                Story: {
                  id: siblingId,
                  name: '子需求 B',
                  owner: '蔡杰鹏;',
                  parent_id: parentId,
                  children_id: '|',
                },
              },
            ],
            count: 2,
          })
        },
      },
      {
        tapdSourceStore: {
          upsertMany: async (rows) => {
            written.push(rows as unknown as Array<Record<string, unknown>>)
          },
        },
      },
    )

    const result = await adapter.listOwnedStories('蔡杰鹏', { force: true })

    // 两个子需求合并为一个父行，父行链接指向父需求
    expect(result.parentStories).toHaveLength(1)
    const parent = result.parentStories?.[0]
    expect(parent).toMatchObject({
      storyId: parentId,
      title: '红包领取上限支持按照时间段',
      isParentRow: true,
      parentTapdUrl: `https://www.tapd.cn/38260062/prong/stories/view/${parentId}`,
      // 新口径：只算直接关联父需求、处理人为默认处理人的 bugs，子需求 bugs 不汇总
      bugNew: 1,
      bugReopened: 0,
    })
    expect(parent?.children.map((child) => child.storyId)).toEqual([childId, siblingId])
    // 查询范围覆盖父 + 子（各自独立计数），但计数归属按系统默认处理人而非看板 owner
    const relatedCall = calls.find((call) => call.name === 'get_related_bugs')
    const queriedIds = (relatedCall?.args.options as { story_id: string }).story_id.split(',')
    expect(queriedIds).toHaveLength(3)
    expect(queriedIds).toEqual(expect.arrayContaining([parentId, childId, siblingId]))
    // 父行与子行各存各的：父行 1/0，子行 0/0；子行带 parentTapdStoryId
    expect(written).toHaveLength(1)
    const byId = new Map(written[0]?.map((row) => [row.tapdStoryId, row]))
    expect(byId.get(parentId)).toMatchObject({ bugNew: 1, bugReopened: 0 })
    expect(byId.get(childId)).toMatchObject({
      parentTapdStoryId: parentId,
      bugNew: 0,
      bugReopened: 0,
    })
  })

  it('keeps parent grouping when bug aggregation fails', async () => {
    const childId = 'c1'
    const parentId = 'p1'
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name, args) => {
        if (name === 'get_workitem_types') {
          return textResponse({ data: [{ WorkitemType: { id: '1', entity_type: 'story' } }] })
        }
        if (name === 'get_workflows_status_map') {
          return textResponse({ status: 1, data: { status_7: '开发中' } })
        }
        if (name === 'get_related_bugs') throw new Error('TAPD bug service unavailable')
        const options = args.options as { id?: string }
        if (options.id === parentId) {
          return textResponse({
            url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
            data: [{ Story: { id: parentId, name: '父需求', status: 'status_7' } }],
            count: 1,
          })
        }
        return textResponse({
          url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
          data: [{ Story: { id: childId, name: '子需求', owner: '蔡杰鹏;', parent_id: parentId } }],
          count: 1,
        })
      },
    })

    const result = await adapter.listOwnedStories('蔡杰鹏', { force: true })

    // bug 查询失败不应破坏父子分组：仍是一个父行 + 折叠子需求，只是无 bug 计数
    expect(result.parentStories).toHaveLength(1)
    expect(result.parentStories?.[0]).toMatchObject({
      storyId: parentId,
      isParentRow: true,
    })
    expect(result.parentStories?.[0]?.children.map((child) => child.storyId)).toEqual([childId])
    expect(result.parentStories?.[0]?.bugNew).toBeUndefined()
  })

  it('resolves a child story id to its parent, falling back to itself on failure', async () => {
    let fail = false
    const adapter = new TapdAdapter({
      listTools: async () => listing,
      callTool: async (_serverName, name, args) => {
        if (fail) throw new Error('TAPD unavailable')
        const options = args.options as { id?: string }
        return textResponse({
          data:
            options.id === 'child'
              ? [{ Story: { id: 'child', parent_id: 'parent' } }]
              : [{ Story: { id: options.id, parent_id: '0' } }],
          count: 1,
        })
      },
    })

    expect(await adapter.resolveParentStoryId('child')).toBe('parent')
    expect(await adapter.resolveParentStoryId('parent')).toBe('parent')
    fail = true
    expect(await adapter.resolveParentStoryId('child')).toBe('child')
  })
})

describe('TAPD owned stories read path (DB vs MCP)', () => {
  /**
   * 构造一个只提供 list 的源数据存储替身：非 force 路径不得调用 upsertMany。
   * @param rows 预置的源数据行
   * @param writes 记录意外写入次数
   * @returns 存储替身
   */
  function sourceStore(rows: TapdSourceRow[], writes: { count: number }) {
    return {
      list: async () => rows,
      upsertMany: async () => {
        writes.count += 1
        return []
      },
    }
  }

  /** 非 force：从 DB 重建父子聚合，不打 MCP、不刷 fetched_at */
  it('rebuilds parent-child rows from tapd_source without any MCP call when not forced', async () => {
    let toolCalls = 0
    const writes = { count: 0 }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async () => {
          toolCalls += 1
          throw new Error('unexpected MCP call on non-force listOwnedStories')
        },
      },
      {
        tapdSourceStore: sourceStore(
          [
            {
              tapdStoryId: 'parent-1',
              title: '父需求',
              status: 'status_7',
              owner: 'hupengfei;',
              bugNew: 2,
              bugReopened: 1,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'child-1',
              parentTapdStoryId: 'parent-1',
              title: '子需求',
              status: 'status_4',
              owner: '蔡杰鹏;',
              bugNew: 0,
              bugReopened: 0,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'standalone-1',
              title: '独立需求',
              status: 'status_9',
              owner: '蔡杰鹏;',
              bugNew: 0,
              bugReopened: 0,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          writes,
        ),
      },
    )

    const result = await adapter.listOwnedStories('蔡杰鹏')

    expect(toolCalls).toBe(0)
    expect(writes.count).toBe(0)
    expect(result.urlTemplate).toBe('https://www.tapd.cn/38260062/prong/stories/view/{id}')
    expect(result.parentStories).toHaveLength(2)
    const parent = result.parentStories?.find((row) => row.storyId === 'parent-1')
    expect(parent).toMatchObject({
      title: '父需求',
      bugNew: 2,
      bugReopened: 1,
      parentTapdUrl: 'https://www.tapd.cn/38260062/prong/stories/view/parent-1',
    })
    expect(parent?.children.map((child) => child.storyId)).toEqual(['child-1'])
    expect(result.parentStories?.find((row) => row.storyId === 'standalone-1')).toMatchObject({
      bugNew: 0,
      bugReopened: 0,
    })
  })

  /** 非 force：按当前查询处理人过滤，同时保留命中子需求的父行 */
  it('filters DB rows by the queried owner, keeping parents of matched children', async () => {
    const writes = { count: 0 }
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async () => {
          throw new Error('unexpected MCP call on non-force listOwnedStories')
        },
      },
      {
        tapdSourceStore: sourceStore(
          [
            {
              tapdStoryId: 'parent-mine',
              title: '我的父需求',
              owner: 'hupengfei;杜鹏;',
              bugNew: 1,
              bugReopened: 0,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'child-mine',
              parentTapdStoryId: 'parent-mine',
              title: '我的子需求',
              // 分号形式的多人字段，需按精确匹配识别为当前处理人
              owner: '张三;蔡杰鹏;',
              bugNew: 0,
              bugReopened: 0,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'others-story',
              title: '别人的需求',
              owner: '张三;',
              bugNew: 5,
              bugReopened: 5,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'others-parent',
              title: '别人的父需求',
              owner: '李四;',
              bugNew: 7,
              bugReopened: 7,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              tapdStoryId: 'others-child',
              parentTapdStoryId: 'others-parent',
              title: '别人的子需求',
              owner: '王五;',
              bugNew: 0,
              bugReopened: 0,
              bugsJson: [],
              fetchedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          writes,
        ),
      },
    )

    const result = await adapter.listOwnedStories('蔡杰鹏')

    expect(writes.count).toBe(0)
    expect(result.stories.map((story) => story.storyId)).toEqual(['parent-mine', 'child-mine'])
    expect(result.parentStories).toHaveLength(1)
    expect(result.parentStories?.[0]).toMatchObject({ storyId: 'parent-mine', bugNew: 1 })
    expect(result.parentStories?.[0]?.children.map((child) => child.storyId)).toEqual([
      'child-mine',
    ])
    // 其他处理人的需求（含其父/子行）都不展示
    expect(result.stories.some((story) => story.storyId === 'others-story')).toBe(false)
  })

  /** force：走 MCP 重算并落库（含 bugs_json） */
  it('refreshes from MCP and persists bugs_json when forced', async () => {
    const written: Array<Array<Record<string, unknown>>> = []
    const adapter = new TapdAdapter(
      {
        listTools: async () => listing,
        callTool: async (_serverName, name) => {
          if (name === 'get_stories_or_tasks') {
            return textResponse({
              url_template: 'https://www.tapd.cn/38260062/prong/stories/view/{id}',
              data: [
                { Story: { id: '1001', name: 'TAPD 需求', owner: '蔡杰鹏;', parent_id: '0' } },
              ],
              count: 1,
            })
          }
          if (name === 'get_related_bugs') {
            return textResponse({ data: [{ story_id: '1001', bug_id: 'b1' }] })
          }
          if (name === 'get_bug') {
            return textResponse({
              data: [{ Bug: { id: 'b1', status: 'new', current_owner: '蔡杰鹏;' } }],
              count: 1,
            })
          }
          return textResponse({ data: [] })
        },
      },
      {
        tapdSourceStore: {
          list: async () => [],
          upsertMany: async (rows) => {
            written.push(rows as unknown as Array<Record<string, unknown>>)
            return []
          },
        },
      },
    )

    const result = await adapter.listOwnedStories('蔡杰鹏', { force: true })

    expect(result.parentStories?.map((row) => row.storyId)).toEqual(['1001'])
    expect(written).toHaveLength(1)
    expect(written[0]?.[0]).toMatchObject({
      tapdStoryId: '1001',
      bugNew: 1,
      bugReopened: 0,
    })
  })
})

/** 把任意 JSON 值包装为 MCP text 响应 */
function textResponse(value: unknown): {
  isError: boolean
  content: Array<{ type: 'text'; text: string }>
  toolResult?: unknown
} {
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] }
}
