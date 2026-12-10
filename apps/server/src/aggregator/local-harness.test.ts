import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readLocalHarness } from './local-harness.js'

let root: string | undefined

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

/**
 * 创建一个 Story 目录并写入指定文件。
 * @param storyDirectory Story 目录绝对路径
 * @param files 文件名到内容的映射（内容会被 JSON 序列化）
 * @returns Promise<void>
 */
async function writeStoryFiles(
  storyDirectory: string,
  files: Record<string, unknown>,
): Promise<void> {
  await mkdir(storyDirectory, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(storyDirectory, name), JSON.stringify(content), 'utf8')
  }
}

describe('local harness story discovery', () => {
  it('identifies a story from story-info.json even when e2e-state.json is gone', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-1')
    // 归档后只剩 story-info.json：这是本题要修复的场景
    await writeStoryFiles(storyDirectory, {
      'story-info.json': {
        version: 1,
        storyId: 'STORY-1',
        title: '门店群聊支持批量创建代理群',
        mode: 'fixbugs',
        initialPhase: 3,
        sources: { storyIdInTapd: '1138260062001031479' },
        workflowRoot: join(root, 'feature-x', 'repo-a').replaceAll('\\', '/'),
      },
    })

    const result = await readLocalHarness(root)

    expect(result.errors).toEqual([])
    expect(result.requirements).toEqual([
      expect.objectContaining({
        storyId: 'STORY-1',
        title: '门店群聊支持批量创建代理群',
        phase: 3,
        workspacePath: 'feature-x/repo-a',
        tapdStoryId: '1138260062001031479',
      }),
    ])
    // 没有 e2e-state.json 就没有运行期状态
    expect(result.requirements[0]?.status).toBeUndefined()
  })

  it('overlays runtime status and phase from e2e-state.json', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-2')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': {
        storyId: 'STORY-2',
        title: 'Story Two',
        initialPhase: 1,
      },
      'e2e-state.json': {
        storyId: 'STORY-2',
        title: 'Story Two',
        status: 'running',
        phase: 4,
      },
    })

    const result = await readLocalHarness(root)

    expect(result.errors).toEqual([])
    expect(result.requirements[0]).toMatchObject({
      storyId: 'STORY-2',
      status: 'running',
      phase: 4,
    })
  })

  it('still discovers legacy stories that only have e2e-state.json', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-3')
    await writeStoryFiles(storyDirectory, {
      'e2e-state.json': { storyId: 'STORY-3', title: 'Legacy Story', status: 'blocked', phase: 2 },
    })

    const result = await readLocalHarness(root)

    expect(result.errors).toEqual([])
    expect(result.requirements[0]).toMatchObject({
      storyId: 'STORY-3',
      title: 'Legacy Story',
      status: 'blocked',
      phase: 2,
      workspacePath: 'feature-x/repo-a',
    })
  })

  it('ignores archive and tmp directories inside plans', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const plansDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans')
    await writeStoryFiles(join(plansDirectory, 'STORY-4'), {
      'story-info.json': { storyId: 'STORY-4', title: 'Story Four' },
    })
    await writeStoryFiles(join(plansDirectory, 'archive', 'round-1'), {
      'story-info.json': { storyId: 'ARCHIVED', title: 'Archived Story' },
    })
    await writeStoryFiles(join(plansDirectory, 'tmp'), {
      'story-info.json': { storyId: 'TMP', title: 'Temp Story' },
    })

    const result = await readLocalHarness(root)

    expect(result.requirements.map((requirement) => requirement.storyId)).toEqual(['STORY-4'])
  })

  it('keeps the plans directory as workspace path when workflowRoot escapes the root', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-5')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': {
        storyId: 'STORY-5',
        title: 'Story Five',
        workflowRoot: 'D:/elsewhere/repo',
      },
    })

    const result = await readLocalHarness(root)

    expect(result.errors).toEqual([])
    expect(result.requirements[0]?.workspacePath).toBe('feature-x/repo-a')
  })
})

describe('local harness TAPD fallback', () => {
  it('keeps the story-info declaration even when the binding differs', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-6')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': {
        storyId: 'STORY-6',
        title: 'Story Six',
        sources: { storyIdInTapd: '111' },
      },
    })

    const result = await readLocalHarness(root, new Map([['feature-x', '222']]))

    expect(result.requirements[0]?.tapdStoryId).toBe('111')
    // 冲突只做提示，不能进 errors——errors 会把本地通道判成不健康
    expect(result.errors).toEqual([])
    expect(result.notices.join(' ')).toContain('111')
  })

  it('prefers story-input.json over the workspace binding', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-7')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': { storyId: 'STORY-7', title: 'Story Seven' },
      'story-input.json': { sources: { storyIdInTapd: '333' } },
    })

    const result = await readLocalHarness(root, new Map([['feature-x', '222']]))

    expect(result.requirements[0]?.tapdStoryId).toBe('333')
  })

  it('falls back to the workspace binding for run stories', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'yx-opt', 'education', '.codebuddy', 'plans', 'yx-opt')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': { storyId: 'yx-opt', title: '营销优化合集', mode: 'run' },
    })

    const result = await readLocalHarness(root, new Map([['yx-opt', '1138260062001032062']]))

    expect(result.errors).toEqual([])
    expect(result.requirements[0]?.tapdStoryId).toBe('1138260062001032062')
  })

  it('does not fall back to the workspace binding for fixbugs stories', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(
      root,
      'agent-group',
      'repo',
      '.codebuddy',
      'plans',
      'STORY-20261029-01',
    )
    await writeStoryFiles(storyDirectory, {
      'story-info.json': { storyId: 'STORY-20261029-01', title: 'Bug 修复', mode: 'fixbugs' },
    })

    const result = await readLocalHarness(root, new Map([['agent-group', '222']]))

    expect(result.requirements[0]?.tapdStoryId).toBeUndefined()
  })

  it('upserts discovered stories into an injected index writer', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-IDX')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': {
        storyId: 'STORY-IDX',
        title: '索引写入测试',
        mode: 'run',
        initialPhase: 2,
        sources: { storyIdInTapd: '555' },
      },
    })
    const written: Array<Array<{ storyId: string; title: string; tapdStoryId?: string }>> = []
    const index = {
      upsertMany: async (rows: Array<{ storyId: string; title: string; tapdStoryId?: string }>) => {
        written.push(rows)
      },
    }

    await readLocalHarness(root, undefined, index)

    expect(written).toHaveLength(1)
    expect(written[0]).toEqual([
      expect.objectContaining({
        storyId: 'STORY-IDX',
        title: '索引写入测试',
        tapdStoryId: '555',
      }),
    ])
  })

  it('does not fail scanning when the index writer throws', async () => {
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, 'feature-x', 'repo-a', '.codebuddy', 'plans', 'STORY-IDX2')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': { storyId: 'STORY-IDX2', title: '索引失败测试' },
    })
    const index = {
      upsertMany: async () => {
        throw new Error('DB unavailable')
      },
    }

    const result = await readLocalHarness(root, undefined, index)

    expect(result.errors).toEqual([])
    expect(result.requirements).toHaveLength(1)
  })

  it('treats a workspace named with a leading ".." as a normal folder', async () => {
    // `..foo` 是合法子目录名，不能被越界判断误伤，否则兜底会静默失效
    root = await mkdtemp(join(tmpdir(), 'devtask-harness-'))
    const storyDirectory = join(root, '..weird', 'repo', '.codebuddy', 'plans', 'STORY-8')
    await writeStoryFiles(storyDirectory, {
      'story-info.json': { storyId: 'STORY-8', title: 'Story Eight' },
    })

    const result = await readLocalHarness(root, new Map([['..weird', '444']]))

    expect(result.requirements[0]?.tapdStoryId).toBe('444')
    expect(result.requirements[0]?.workspacePath).toBe('..weird/repo')
  })
})
