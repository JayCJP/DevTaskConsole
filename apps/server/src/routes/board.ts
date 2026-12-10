import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { defaultTapdOwner, type BoardResponse } from '@devtask/shared'
import type { ConsoleSettingsView } from '../settings/console-settings-adapter.js'
import { invalidParameters } from './support.js'

/** 看板路由依赖 */
export interface BoardRouteDeps {
  /** 看板 provider（已套文件缓存与单飞） */
  boardProvider: (
    owner: string,
    includeReleased: boolean,
    force?: boolean,
  ) => Promise<BoardResponse>
  /** 控制台配置视图（底层为 app_settings）；缺省处理人从此读取 */
  settings: ConsoleSettingsView
}

/** 看板查询参数 */
const boardQuerySchema = z.object({
  owner: z.string().trim().min(1).max(100).optional(),
  // 默认 0：排除“已发布”需求；传 1 才显示
  includeReleased: z.enum(['0', '1']).optional(),
  // refresh=1 时穿透文件缓存，强制回源重建
  refresh: z.enum(['0', '1']).optional(),
})

/**
 * 注册看板路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerBoardRoutes(app: FastifyInstance, deps: BoardRouteDeps): void {
  app.get('/api/v1/board/stories', async (request, reply) => {
    const query = boardQuerySchema.safeParse(request.query)
    if (!query.success) return invalidParameters(reply)
    const includeReleased = query.data.includeReleased === '1'
    // 缺省处理人从配置读取，解析成非空值再传给 provider，避免缓存 key 分裂。
    const configuredOwner = (await deps.settings.get()).tapdOwner?.trim()
    const effectiveOwner = query.data.owner || configuredOwner || defaultTapdOwner
    return deps.boardProvider(effectiveOwner, includeReleased, query.data.refresh === '1')
  })
}
