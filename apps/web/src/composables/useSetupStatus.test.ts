import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))

import { apiRequest } from '../api/client'
import { useSetupStatus } from './useSetupStatus'

const mockedRequest = vi.mocked(apiRequest)

beforeEach(() => {
  mockedRequest.mockReset()
})

describe('初始化状态守卫', () => {
  it('未初始化时检查结果为 false', async () => {
    mockedRequest.mockResolvedValueOnce({ initialized: false })
    const status = useSetupStatus()
    await expect(status.check()).resolves.toBe(false)
    expect(status.initialized.value).toBe(false)
    expect(mockedRequest).toHaveBeenCalledWith('/api/v1/setup-status')
  })

  it('已初始化时检查结果为 true', async () => {
    mockedRequest.mockResolvedValueOnce({ initialized: true })
    const status = useSetupStatus()
    await expect(status.check()).resolves.toBe(true)
    expect(status.initialized.value).toBe(true)
  })

  it('接口失败时保守按未初始化处理并记录错误', async () => {
    mockedRequest.mockRejectedValueOnce(new Error('网络异常'))
    const status = useSetupStatus()
    await expect(status.check()).resolves.toBe(false)
    expect(status.error.value).toBe('网络异常')
  })
})
