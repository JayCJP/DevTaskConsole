import { describe, expect, it } from 'vitest'
import type { WorkspacePipeline } from '@devtask/shared'
import type { StoryServiceInfo } from '../composables/useServiceLifecycle'
import { buildInstanceGroups } from './instance-groups'

function makePipeline(name: string, storyId?: string): WorkspacePipeline {
  return {
    name,
    path: `ws/${name}.code-workspace`,
    primaryProject: {
      name: `proj-${name}`,
      path: `ws/${name}/proj-${name}`,
      worktree: true,
      branch: 'main',
    },
    missingProjects: [],
    storyCandidates: storyId ? 1 : 0,
    crons: [],
    ...(storyId
      ? {
          story: {
            requirement: {
              storyId,
              title: `Title ${storyId}`,
              workspacePath: `ws/${name}`,
            },
            harnessActive: false,
            crons: [],
          },
        }
      : {}),
  }
}

function makeService(storyId: string, status: StoryServiceInfo['status']): StoryServiceInfo {
  return {
    storyId,
    status,
    updatedAt: '2026-12-14T00:00:00.000Z',
  }
}

describe('buildInstanceGroups', () => {
  it('places running instances first while preserving original order for all other states', () => {
    const pipelines: WorkspacePipeline[] = [
      makePipeline('empty-1'),
      makePipeline('stopped-1', 'S-STOPPED'),
      makePipeline('running-1', 'S-RUN-1'),
      makePipeline('failed-1', 'S-FAILED'),
      makePipeline('starting-1', 'S-STARTING'),
      makePipeline('running-2', 'S-RUN-2'),
      makePipeline('unstarted-1', 'S-UNSTARTED'),
    ]
    const services: Record<string, StoryServiceInfo> = {
      'S-STOPPED': makeService('S-STOPPED', 'stopped'),
      'S-RUN-1': makeService('S-RUN-1', 'running'),
      'S-FAILED': makeService('S-FAILED', 'failed'),
      'S-STARTING': makeService('S-STARTING', 'starting'),
      'S-RUN-2': makeService('S-RUN-2', 'running'),
    }

    const result = buildInstanceGroups(pipelines, services, 'all')

    expect(result.map((group) => group.name)).toEqual([
      'running-1',
      'running-2',
      'empty-1',
      'stopped-1',
      'failed-1',
      'starting-1',
      'unstarted-1',
    ])
  })

  it('filters running and non-running instances consistently while keeping relative order', () => {
    const pipelines: WorkspacePipeline[] = [
      makePipeline('empty-1'),
      makePipeline('stopped-1', 'S-STOPPED'),
      makePipeline('running-1', 'S-RUN-1'),
      makePipeline('failed-1', 'S-FAILED'),
      makePipeline('running-2', 'S-RUN-2'),
    ]
    const services: Record<string, StoryServiceInfo> = {
      'S-STOPPED': makeService('S-STOPPED', 'stopped'),
      'S-RUN-1': makeService('S-RUN-1', 'running'),
      'S-FAILED': makeService('S-FAILED', 'failed'),
      'S-RUN-2': makeService('S-RUN-2', 'running'),
    }

    expect(buildInstanceGroups(pipelines, services, 'running').map((g) => g.name)).toEqual([
      'running-1',
      'running-2',
    ])
    expect(buildInstanceGroups(pipelines, services, 'other').map((g) => g.name)).toEqual([
      'stopped-1',
      'failed-1',
    ])
  })
})
