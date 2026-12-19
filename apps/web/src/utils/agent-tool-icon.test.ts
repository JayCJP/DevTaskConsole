import { describe, expect, it } from 'vitest'
import {
  AGENT_TOOL_ICON_MAP,
  normalizeAgentToolName,
  resolveAgentToolIconKey,
  resolveToolIconComponent,
} from './agent-tool-icon'

describe('agent-tool-icon 工具语义图标', () => {
  it('按工具名归类图标键（原生 / 展示 / MCP 前缀 / 大小写）', () => {
    expect(resolveAgentToolIconKey('Read')).toBe('read')
    expect(resolveAgentToolIconKey('ReadFile')).toBe('read')
    expect(resolveAgentToolIconKey('mcp__devtask__get_story_context_card')).toBe('read')
    expect(resolveAgentToolIconKey('GET_BOARD')).toBe('read')

    expect(resolveAgentToolIconKey('Edit')).toBe('edit')
    expect(resolveAgentToolIconKey('MultiEdit')).toBe('edit')
    expect(resolveAgentToolIconKey('Write')).toBe('edit')
    expect(resolveAgentToolIconKey('mcp__devtask__create_workspace_story')).toBe('edit')
    expect(resolveAgentToolIconKey('mcp__devtask__update_story')).toBe('edit')

    expect(resolveAgentToolIconKey('Grep')).toBe('search')
    expect(resolveAgentToolIconKey('Glob')).toBe('search')
    expect(resolveAgentToolIconKey('SearchCode')).toBe('search')
    expect(resolveAgentToolIconKey('mcp__GitLab__gitlab_search_repositories')).toBe('search')
    expect(resolveAgentToolIconKey('mcp__devtask__list_workspaces')).toBe('search')

    expect(resolveAgentToolIconKey('WebFetch')).toBe('fetch')
    expect(resolveAgentToolIconKey('WebSearch')).toBe('fetch')

    expect(resolveAgentToolIconKey('Bash')).toBe('execute')
    expect(resolveAgentToolIconKey('PowerShell')).toBe('execute')
    expect(resolveAgentToolIconKey('Execute')).toBe('execute')
    expect(resolveAgentToolIconKey('mcp__devtask__run_workspace_init')).toBe('execute')
    expect(resolveAgentToolIconKey('mcp__devtask__trigger_build')).toBe('execute')
    expect(resolveAgentToolIconKey('mcp__devops__deploy_multiple')).toBe('execute')

    expect(resolveAgentToolIconKey('SendMessage')).toBe('send')
    expect(resolveAgentToolIconKey('notify')).toBe('send')

    expect(resolveAgentToolIconKey('delete_session')).toBe('delete')
    expect(resolveAgentToolIconKey('mcp__devtask__remove_project')).toBe('delete')

    expect(resolveAgentToolIconKey('Move')).toBe('move')
    expect(resolveAgentToolIconKey('Rename')).toBe('move')
    expect(resolveAgentToolIconKey('mcp__devtask__sync_branch')).toBe('move')
    expect(resolveAgentToolIconKey('mcp__GitLab__gitlab_create_merge_request')).toBe('move')

    expect(resolveAgentToolIconKey('AskUserQuestion')).toBe('think')
    expect(resolveAgentToolIconKey('Think')).toBe('think')
    expect(resolveAgentToolIconKey('Skill')).toBe('think')
    expect(resolveAgentToolIconKey('Agent')).toBe('think')
  })

  it('未知工具名与空串兜底 other', () => {
    expect(resolveAgentToolIconKey('mcp__custom__do_mystery_thing')).toBe('other')
    expect(resolveAgentToolIconKey('unknownTool')).toBe('other')
    expect(resolveAgentToolIconKey('')).toBe('other')
    expect(resolveAgentToolIconKey('   ')).toBe('other')
  })

  it('未知/非法图标键经 resolveToolIconComponent 兜底 Wrench（other），不返回空', () => {
    expect(resolveToolIconComponent('read')).toBe(AGENT_TOOL_ICON_MAP.read)
    expect(resolveToolIconComponent('not-a-key')).toBe(AGENT_TOOL_ICON_MAP.other)
    expect(resolveToolIconComponent(undefined)).toBe(AGENT_TOOL_ICON_MAP.other)
    expect(resolveToolIconComponent(42)).toBe(AGENT_TOOL_ICON_MAP.other)
    // 所有键都有有效图标组件
    for (const key of Object.keys(AGENT_TOOL_ICON_MAP)) {
      expect(resolveToolIconComponent(key)).toBeTruthy()
    }
  })

  it('工具名归一化与 resolveToolDisplayName 去前缀口径对齐', () => {
    expect(normalizeAgentToolName('mcp__devtask__get_story')).toBe('get_story')
    expect(normalizeAgentToolName('mcp__GitLab__gitlab_search_repositories')).toBe(
      'gitlab_search_repositories',
    )
    expect(normalizeAgentToolName('Read-File')).toBe('read_file')
    expect(normalizeAgentToolName('  Bash  ')).toBe('bash')
  })
})
