import { describe, expect, it } from 'vitest'
import type { WorkspaceSummary } from '@devtask/shared'
import { collectSummarizedBuildItems, summarizeWorkspaceProjects } from './release-summary'

function makeWorkspace(
  name: string,
  projectNames: string[],
  missingProjects: string[] = [],
): WorkspaceSummary {
  return {
    name,
    path: `/workspaces/${name}`,
    missingProjects,
    projects: projectNames.map((projectName) => ({
      name: projectName,
      path: `/workspaces/${name}/${projectName}`,
      worktree: true,
    })),
  }
}

describe('release-summary', () => {
  const workspaces: WorkspaceSummary[] = [
    makeWorkspace('basic-opt', ['vzanlive', 'education', 'livepage'], ['missing-proj']),
    makeWorkspace('yx-opt', ['vzanlivemobile', 'vzanlive', 'userlive', 'livepage']),
    makeWorkspace('supply-cs', ['cs-admin']),
  ]

  it('summarizes deduplicated sorted project names for selected workspaces and ignores missingProjects', () => {
    expect(summarizeWorkspaceProjects(workspaces, ['basic-opt', 'yx-opt'])).toEqual([
      'education',
      'livepage',
      'userlive',
      'vzanlive',
      'vzanlivemobile',
    ])
    expect(summarizeWorkspaceProjects(workspaces, [])).toEqual([])
  })

  it('collects deduplicated build items with contributing workspace names and resolved DevOps mapping', () => {
    const appMap: Record<string, string> = {
      livepage: 'livepage-web',
      userlive: 'livepage-web',
    }
    const groupMap: Record<string, string> = {
      education: 'EduGroup',
    }
    const items = collectSummarizedBuildItems(
      workspaces,
      ['basic-opt', 'yx-opt'],
      (project) => appMap[project] ?? project,
      (project) => groupMap[project] ?? 'JenkinsFrontweb',
    )
    expect(items).toEqual([
      {
        workspace: 'basic-opt',
        project: 'education',
        group: 'EduGroup',
        app: 'education',
      },
      {
        workspace: 'basic-opt、yx-opt',
        project: 'livepage、userlive',
        group: 'JenkinsFrontweb',
        app: 'livepage-web',
      },
      {
        workspace: 'basic-opt、yx-opt',
        project: 'vzanlive',
        group: 'JenkinsFrontweb',
        app: 'vzanlive',
      },
      {
        workspace: 'yx-opt',
        project: 'vzanlivemobile',
        group: 'JenkinsFrontweb',
        app: 'vzanlivemobile',
      },
    ])
  })
})
