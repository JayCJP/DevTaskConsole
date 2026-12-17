import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { CodeBuddyApi, CodeBuddyApiError } from '../services/codebuddy-api.js'
import type { StoryService } from '../services/story-service-supervisor.js'
import { codeBuddyError } from './errors.js'
import { storyParamsSchema } from './schemas.js'
import { invalidParameters } from './support.js'

/** 文件搜索单项（统一后的内部表示） */
export interface FileSearchHit {
  /** 展示路径（相对 cwd，供插入输入框） */
  displayPath: string
  /** 绝对路径（供定位/校验） */
  path?: string
  /** 类型：文件或目录 */
  type: 'file' | 'directory'
}

/** 单次上游超时：文件搜索属交互型请求，超时快速失败以便前端兜底 */
const FS_SEARCH_TIMEOUT_MS = 8_000

/** 查询串参数：query 必填、limit 限幅、cwd 可选（缺省用实例工作目录） */
const querySchema = z.object({
  query: z.string().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cwd: z.string().max(1000).optional(),
})

/** fs-search 路由依赖 */
export interface FsSearchRouteDeps {
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回 */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
}

/**
 * 把上游 fs/search 的宽松返回归一化为文件命中数组。
 *
 * 上游文档（v2.191.1）只写了「文件搜索结果列表」，未给出精确 schema；实测 v2.191.1 返回
 * `{ items: [{ name, path, type }] }`（path 为相对 cwd 的完整路径，name 为文件名），
 * 另外兼容裸数组、`{data:[...]}`、`{data:{files:[...]}}` 等形态，尽量还原可插入的展示路径。
 *
 * @param payload 上游原始响应
 * @param cwd 搜索根目录，用于从绝对路径推导展示路径
 * @returns 归一化后的命中列表
 */
export function normalizeFileSearchPayload(payload: unknown, cwd?: string): FileSearchHit[] {
  const unwrap = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    return 'data' in record && record.data !== undefined ? record.data : value
  }

  let root = unwrap(payload)
  if (typeof root === 'object' && root !== null && !Array.isArray(root)) {
    const record = root as Record<string, unknown>
    // 常见包裹键：files / matches / results / items
    for (const key of ['files', 'matches', 'results', 'items']) {
      if (Array.isArray(record[key])) {
        root = record[key]
        break
      }
    }
  }
  if (!Array.isArray(root)) return []

  const hits: FileSearchHit[] = []
  for (const item of root) {
    if (typeof item === 'string') {
      const normalized = item.replace(/\\/g, '/')
      hits.push({ displayPath: normalized, path: item, type: 'file' })
      continue
    }
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    // 实测上游（v2.191.1）返回 { items: [{ name, path, type }] }：
    // path 是相对 cwd 的完整路径，name 只是文件名；displayPath 必须优先取 path，
    // 否则补全时会丢掉目录前缀（如 `src/router/index.js` 退化为 `index.js`）。
    const rawDisplay =
      record.displayPath ?? record.path ?? record.relativePath ?? record.file ?? record.name
    const rawPath = record.absolutePath ?? record.path
    const display = typeof rawDisplay === 'string' ? rawDisplay : undefined
    const absolute = typeof rawPath === 'string' ? rawPath : undefined
    const chosen = display ?? absolute
    if (!chosen) continue
    const isDirectory =
      record.type === 'directory' ||
      record.isDirectory === true ||
      record.kind === 'directory' ||
      (typeof chosen === 'string' && chosen.endsWith('/'))
    hits.push({
      displayPath: toDisplayPath(chosen, cwd),
      path: absolute,
      type: isDirectory ? 'directory' : 'file',
    })
  }
  return hits
}

/**
 * 从路径推导相对 cwd 的展示路径。
 * 已在 cwd 下时去掉前缀与分隔符；无法推导时返回原路径并统一分隔符为正斜杠。
 *
 * @param value 原始路径
 * @param cwd 工作目录
 * @returns 展示路径
 */
function toDisplayPath(value: string, cwd?: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (!cwd) return normalized
  const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const prefix = `${base}/`
  if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normalized.slice(prefix.length)
  }
  return normalized
}

/**
 * 注册实例页 `@` 文件搜索代理路由（`GET /api/v1/stories/:storyId/fs-search`）。
 *
 * 只读接口：按实例 cwd 调上游 `GET /api/v1/fs/search`；会话输入台仅在服务运行时展示，
 * 正常不会触发拉起。
 *
 * @param app Fastify 实例
 * @param deps 路由依赖
 */
export function registerFsSearchRoutes(app: FastifyInstance, deps: FsSearchRouteDeps): void {
  app.get(
    '/api/v1/stories/:storyId/fs-search',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = storyParamsSchema.safeParse(request.params)
      const query = querySchema.safeParse(request.query)
      if (!params.success || !query.success) return invalidParameters(reply)
      try {
        const service = await deps.ensureStoryService(params.data.storyId)
        const cwd = query.data.cwd ?? service.cwd
        const search = new URLSearchParams({
          query: query.data.query,
          limit: String(query.data.limit),
          cwd,
          type: 'file',
        })
        const payload = await deps.api.request(
          service.port,
          `/api/v1/fs/search?${search}`,
          'GET',
          undefined,
          FS_SEARCH_TIMEOUT_MS,
        )
        return { files: normalizeFileSearchPayload(payload, cwd) }
      } catch (error) {
        if (error instanceof CodeBuddyApiError && error.status === 404) {
          // 老版本上游没有 fs/search：返回空列表而不是报错，前端退化为无候选
          return { files: [] }
        }
        return codeBuddyError(request, reply, error)
      }
    },
  )
}
