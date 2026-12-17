import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn(), readConsoleToken: vi.fn() }))

import { apiRequest } from '../api/client'
import { useStoryAgentSession } from './useStoryAgentSession'

const mockedRequest = vi.mocked(apiRequest)

/** 构造符合 codeBuddySessionListResponseSchema 的最小响应 */
function sessionListPayload() {
  return {
    sessions: [
      {
        id: 'session-1',
        name: '示例会话',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    pinned: [],
  }
}

describe('useStoryAgentSession 会话按需加载', () => {
  beforeEach(() => {
    mockedRequest.mockReset()
  })

  it('loadStorySessionsOnly 仅请求 sessions，不请求 live', async () => {
    mockedRequest.mockResolvedValueOnce(sessionListPayload())
    const agent = useStoryAgentSession()

    await agent.loadStorySessionsOnly('story-1')

    expect(mockedRequest).toHaveBeenCalledTimes(1)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/stories/story-1/sessions')
    expect(agent.sessionsByStory.value['story-1']).toHaveLength(1)
  })

  it('重复点击同一实例时被去重，不再重复请求', async () => {
    mockedRequest.mockResolvedValue(sessionListPayload())
    const agent = useStoryAgentSession()

    await agent.loadStorySessionsOnly('story-2')
    await agent.loadStorySessionsOnly('story-2')

    expect(mockedRequest).toHaveBeenCalledTimes(1)
  })

  it('loadStorySessions 默认仍会请求 live（兼容历史语义）', async () => {
    mockedRequest
      .mockResolvedValueOnce(sessionListPayload())
      .mockResolvedValueOnce({ sessionId: 'session-1', writerOccupied: false })
    const agent = useStoryAgentSession()

    await agent.loadStorySessions('story-3')

    expect(mockedRequest).toHaveBeenCalledTimes(2)
    expect(mockedRequest).toHaveBeenNthCalledWith(2, '/api/v1/stories/story-3/sessions/live')
  })
})
