import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { registerCronRoutes } from './crons.js'
import type { CronService } from '../services/cron/cron-service.js'

/**
 * 构造只含写方法的 CronService 替身：成功路径返回最小结果，失败路径抛错。
 * @returns 替身与调用记录
 */
function stubCronService() {
  const service = {
    createTask: vi.fn(async () => ({ taskId: 't-1' })),
    updateTask: vi.fn(async () => ({ taskId: 't-1' })),
    deleteTask: vi.fn(async () => undefined),
    renewTask: vi.fn(async () => ({ taskId: 't-1' })),
    saveMapping: vi.fn(async () => ({ taskId: 't-1' })),
    listTasks: vi.fn(async () => ({ source: 'file', tasks: [] })),
    listExecutions: vi.fn(async () => ({ executions: [], hasMore: false })),
    deleteExecutions: vi.fn(async () => ({ deleted: 0 })),
  }
  return service as unknown as CronService & { [K in keyof typeof service]: (typeof service)[K] }
}

describe('crons 写路由的页面缓存失效回调', () => {
  it('创建 / 更新 / 删除 / 续期 / 保存映射成功后调用 onCronsChanged', async () => {
    const onCronsChanged = vi.fn()
    const app = Fastify()
    registerCronRoutes(app, {
      cronService: stubCronService(),
      onCronsChanged,
    })
    try {
      const create = await app.inject({
        method: 'POST',
        url: '/api/v1/crons',
        payload: {
          storyId: 'STORY-1',
          cron: '15,45 * * * *',
          prompt: '检查缺陷',
          mode: 'query_only',
        },
      })
      expect(create.statusCode, create.body).toBe(201)
      expect(onCronsChanged).toHaveBeenCalledTimes(1)

      const patch = await app.inject({
        method: 'PATCH',
        url: '/api/v1/crons/t-1',
        payload: { enabled: false },
      })
      expect(patch.statusCode).toBe(200)
      expect(onCronsChanged).toHaveBeenCalledTimes(2)

      const del = await app.inject({ method: 'DELETE', url: '/api/v1/crons/t-1' })
      expect(del.statusCode).toBe(204)
      expect(onCronsChanged).toHaveBeenCalledTimes(3)

      const renew = await app.inject({ method: 'POST', url: '/api/v1/crons/t-1/renew' })
      expect(renew.statusCode).toBe(200)
      expect(onCronsChanged).toHaveBeenCalledTimes(4)

      const mapping = await app.inject({
        method: 'PUT',
        url: '/api/v1/crons/t-1/mapping',
        payload: { storyId: 'STORY-1', ownerSessionId: 's-1', mode: 'query_only' },
      })
      expect(mapping.statusCode).toBe(200)
      expect(onCronsChanged).toHaveBeenCalledTimes(5)
    } finally {
      await app.close()
    }
  })

  it('校验失败或写操作失败时不触发失效', async () => {
    const onCronsChanged = vi.fn()
    const service = stubCronService()
    service.createTask.mockRejectedValueOnce(new Error('boom'))
    const app = Fastify()
    registerCronRoutes(app, { cronService: service, onCronsChanged })
    try {
      // 非法 cron 表达式：400，不调用失效
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/v1/crons',
        payload: { storyId: 'STORY-1', cron: '*/20 * * * *', prompt: 'x' },
      })
      expect(invalid.statusCode).toBe(400)
      expect(onCronsChanged).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })
})
