import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {
    readonly status: number

    constructor(message: string, status: number) {
      super(message)
      this.name = 'ApiError'
      this.status = status
    }
  },
  readConsoleToken: vi.fn(),
  clearConsoleToken: vi.fn(),
}))

import { apiRequest, clearConsoleToken, readConsoleToken } from '../api/client'
import { ApiError } from '../api/client'
import { useSessionValidation } from './useSessionValidation'

const mockedRequest = vi.mocked(apiRequest)
const mockedReadToken = vi.mocked(readConsoleToken)
const mockedClearToken = vi.mocked(clearConsoleToken)

beforeEach(() => {
  vi.resetModules()
  mockedRequest.mockReset()
  mockedReadToken.mockReset()
  mockedClearToken.mockReset()
})

describe('会话恢复校验', () => {
  it('没有本地令牌时返回 false，不发请求也不清令牌', async () => {
    mockedReadToken.mockReturnValue(null)
    const valid = await useSessionValidation()
    expect(valid).toBe(false)
    expect(mockedRequest).not.toHaveBeenCalled()
    expect(mockedClearToken).not.toHaveBeenCalled()
  })

  it('用需要 token 校验的 setup-config 接口判定会话有效，成功才返回 true', async () => {
    mockedReadToken.mockReturnValue('valid-password')
    mockedRequest.mockResolvedValueOnce({ mcpConfigPath: 'D:\\mcp.json' })
    const valid = await useSessionValidation()
    expect(valid).toBe(true)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-config')
    expect(mockedClearToken).not.toHaveBeenCalled()
  })

  it('旧令牌被重置或改密后 401：清令牌并返回 false，绝不进入主界面', async () => {
    mockedReadToken.mockReturnValue('stale-password')
    mockedRequest.mockRejectedValueOnce(new ApiError('The token is invalid.', 401))
    const valid = await useSessionValidation()
    expect(valid).toBe(false)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-config')
    expect(mockedClearToken).toHaveBeenCalledOnce()
  })

  it('非 401 错误（如网络异常）保留令牌，返回 false 由页面自行报错', async () => {
    mockedReadToken.mockReturnValue('valid-password')
    mockedRequest.mockRejectedValueOnce(new Error('网络异常'))
    const valid = await useSessionValidation()
    expect(valid).toBe(false)
    expect(mockedClearToken).not.toHaveBeenCalled()
  })
})
