import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { CodeBuddyApi, CodeBuddyApiError } from '../services/codebuddy-api.js'
import type { StoryService } from '../services/story-service-supervisor.js'
import { codeBuddyError } from './errors.js'
import { storyParamsSchema } from './schemas.js'
import { invalidParameters, RouteError } from './support.js'

/** 预览正文上限：2MB（超出返回 413，不拉取到浏览器） */
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

/** 上游目录列举单次超时 */
const FS_LIST_TIMEOUT_MS = 10_000

/** 上游文件读取单次超时 */
const FS_FILE_TIMEOUT_MS = 20_000

/** 归一化后的目录条目（供实例文件树消费） */
export interface InstanceFileEntry {
  /** 条目名称 */
  name: string
  /** 条目类型：文件或目录 */
  type: 'file' | 'directory'
  /** 绝对路径（统一正斜杠分隔符） */
  path: string
  /** 字节大小；目录为 0 */
  size: number
  /** 上游修改时间 */
  modifiedTime: string
}

/** instance-files 路由依赖 */
export interface InstanceFilesRouteDeps {
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回 */
  ensureStoryService: (
    storyId: string,
    options?: { allowStopped?: boolean },
  ) => Promise<StoryService>
  /** CodeBuddy 原始 API 客户端 */
  api: CodeBuddyApi
}

/** 查询参数：path 为相对实例工作目录的路径，缺省根目录 */
const pathQuerySchema = z.object({
  path: z.string().max(1000).optional(),
})

/** 常见扩展名到 Content-Type 的映射（用于补齐上游固定的 octet-stream） */
const MIME_BY_EXTENSION: Record<string, string> = {
  // 图片：需内联渲染
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  // 文本与常见代码类型
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  less: 'text/css; charset=utf-8',
  scss: 'text/css; charset=utf-8',
  sass: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  jsx: 'text/javascript; charset=utf-8',
  ts: 'text/plain; charset=utf-8',
  tsx: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonc: 'application/json; charset=utf-8',
  json5: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  toml: 'text/plain; charset=utf-8',
  ini: 'text/plain; charset=utf-8',
  env: 'text/plain; charset=utf-8',
  sh: 'text/plain; charset=utf-8',
  bash: 'text/plain; charset=utf-8',
  zsh: 'text/plain; charset=utf-8',
  bat: 'text/plain; charset=utf-8',
  cmd: 'text/plain; charset=utf-8',
  ps1: 'text/plain; charset=utf-8',
  py: 'text/plain; charset=utf-8',
  rb: 'text/plain; charset=utf-8',
  go: 'text/plain; charset=utf-8',
  rs: 'text/plain; charset=utf-8',
  java: 'text/plain; charset=utf-8',
  kt: 'text/plain; charset=utf-8',
  kts: 'text/plain; charset=utf-8',
  c: 'text/plain; charset=utf-8',
  h: 'text/plain; charset=utf-8',
  cpp: 'text/plain; charset=utf-8',
  hpp: 'text/plain; charset=utf-8',
  cs: 'text/plain; charset=utf-8',
  php: 'text/plain; charset=utf-8',
  sql: 'text/plain; charset=utf-8',
  vue: 'text/plain; charset=utf-8',
  svelte: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  conf: 'text/plain; charset=utf-8',
  cfg: 'text/plain; charset=utf-8',
  graphql: 'text/plain; charset=utf-8',
  gql: 'text/plain; charset=utf-8',
  proto: 'text/plain; charset=utf-8',
  swift: 'text/plain; charset=utf-8',
  m: 'text/plain; charset=utf-8',
  mm: 'text/plain; charset=utf-8',
  mma: 'text/plain; charset=utf-8',
  gradle: 'text/plain; charset=utf-8',
  cmake: 'text/plain; charset=utf-8',
  diff: 'text/plain; charset=utf-8',
  patch: 'text/plain; charset=utf-8',
  properties: 'text/plain; charset=utf-8',
  astro: 'text/plain; charset=utf-8',
  dockerfile: 'text/plain; charset=utf-8',
  makefile: 'text/plain; charset=utf-8',
  gitignore: 'text/plain; charset=utf-8',
  gitattributes: 'text/plain; charset=utf-8',
  editorconfig: 'text/plain; charset=utf-8',
  lock: 'text/plain; charset=utf-8',
  // 文档与二进制
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  zip: 'application/zip',
  gz: 'application/gzip',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
}

/**
 * 判定路径是否含空字节或控制字符（含 CR/LF，防止上游协议/日志注入）。
 * @param value 待检查的路径字符串
 * @returns 含非法字符时返回 true
 */
function hasControlChars(value: string): boolean {
  return Array.from(value).some((ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code < 0x20 || code === 0x7f
  })
}

/**
 * 统一路径分隔符并折叠重复斜杠（上游 fs/stat 会把 Windows 路径规范成 `D://...`）。
 * @param value 原始路径
 * @returns 统一正斜杠的路径
 */
function normalizeSeparators(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
}

/**
 * 判断路径是否为绝对路径（Windows 盘符 / UNC / POSIX 根）。
 * @param value 已统一分隔符的路径
 * @returns 绝对路径返回 true
 */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value)
}

/**
 * 去尾部分隔符并转小写，用于大小写不敏感的根内校验。
 * @param value 已统一分隔符的路径
 * @returns 比较用的路径键
 */
function pathKey(value: string): string {
  return value.replace(/\/+$/, '').toLowerCase()
}

/**
 * 校验路径段不含 `..` 越界片段，且路径整体在 root 内，并返回规范化绝对路径。
 * 交由服务端统一校验，前端传参仅作便利，不作为安全边界。
 *
 * @param root 实例工作目录（绝对路径）
 * @param input 相对路径或根内绝对路径；缺省返回根本身
 * @returns 统一正斜杠分隔的绝对路径
 * @throws RouteError 路径非法或跳出根目录时抛出 400
 */
export function resolveRootedPath(root: string, input?: string): string {
  if (!input) return normalizeSeparators(root).replace(/\/+$/, '')
  if (hasControlChars(input)) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Path contains invalid characters.')
  }
  const normalizedRoot = normalizeSeparators(root).replace(/\/+$/, '')
  const rootKey = pathKey(normalizedRoot)
  const normalized = normalizeSeparators(input)

  if (normalized.split('/').includes('..')) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Path traversal is not allowed.')
  }

  let absolute: string
  if (isAbsolutePath(normalized)) {
    const key = pathKey(normalized)
    if (key !== rootKey && !key.startsWith(`${rootKey}/`)) {
      throw new RouteError(400, 'INVALID_PARAMETERS', 'Path escapes the instance root.')
    }
    absolute = normalized.replace(/\/+$/, '')
  } else {
    absolute = `${normalizedRoot}/${normalized.replace(/\/+$/, '')}`
  }
  return absolute
}

/**
 * 归一化上游 EntryInfo 的绝对路径并做根内校验（大小写不敏感、分隔符统一）。
 * @param root 实例工作目录
 * @param entryPath 上游返回的路径
 * @returns 规范化绝对路径
 * @throws RouteError 路径越界或含非法字符时抛出 400
 */
export function normalizeEntryPath(root: string, entryPath: string): string {
  if (!isAbsolutePath(normalizeSeparators(entryPath))) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Upstream entry path is not absolute.')
  }
  return resolveRootedPath(root, entryPath)
}

/**
 * 解包上游 `POST /api/v1/fs/list` 的 `{ data: { entries: EntryInfo[] } }` 响应，
 * 归一化每条为 `{ name, type, path, size, modifiedTime }`，并排序（目录优先、同级按名称稳定排序）。
 * 上游项的 `path` 同样做根内校验，防止越界信息透出。
 *
 * @param payload 上游原始响应
 * @param root 实例工作目录
 * @returns 归一化且排序后的条目数组
 * @throws RouteError 上游结构异常或条目越界时抛出 400
 */
export function normalizeFsListPayload(payload: unknown, root: string): InstanceFileEntry[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Invalid upstream fs/list response.')
  }
  const data = 'data' in payload ? (payload as Record<string, unknown>).data : payload
  if (typeof data !== 'object' || data === null) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Invalid upstream fs/list response.')
  }
  const rawEntries = (data as Record<string, unknown>).entries
  if (!Array.isArray(rawEntries)) {
    throw new RouteError(400, 'INVALID_PARAMETERS', 'Invalid upstream fs/list response.')
  }

  const entries: InstanceFileEntry[] = []
  for (const item of rawEntries) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : ''
    const rawPath = typeof record.path === 'string' ? record.path : ''
    if (!name || !rawPath) continue
    const type = record.type === 'directory' ? 'directory' : 'file'
    const size =
      typeof record.size === 'number' && Number.isFinite(record.size) && record.size >= 0
        ? record.size
        : 0
    const modifiedTime = typeof record.modifiedTime === 'string' ? record.modifiedTime : ''
    entries.push({
      name,
      type,
      path: normalizeEntryPath(root, rawPath),
      size: type === 'directory' ? 0 : size,
      modifiedTime,
    })
  }

  // 目录优先；同一类型按名称字典序稳定排序，名称相同再用路径兜底
  return entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    if (a.name !== b.name) return a.name < b.name ? -1 : 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}

/**
 * 按文件名扩展名推断预览用 Content-Type；未知类型退回 octet-stream。
 * @param filePath 文件绝对路径或文件名
 * @returns Content-Type 值
 */
export function inferContentType(filePath: string): string {
  const base = filePath.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  // 点文件（如 .editorconfig / .gitignore）按点号后的名称匹配扩展名
  const ext = (dot >= 0 ? base.slice(dot + 1) : '').toLowerCase()
  if (!ext) return 'application/octet-stream'
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
}

/**
 * 把上游 read-only 代理错误映射为 HTTP 响应：
 * 上游 4xx/5xx 原样透传状态码并保留上游错误信息，本地服务不可用走 codeBuddyError（503）。
 *
 * @param request Fastify 请求，用于写日志
 * @param reply Fastify 响应
 * @param error 原始错误
 * @returns 已发送的响应；连接已断开时返回 undefined
 */
function instanceFilesError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (reply.raw.destroyed) return undefined
  if (error instanceof RouteError) {
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } })
  }
  if (error instanceof CodeBuddyApiError) {
    const code =
      error.status === 404
        ? 'CODEBUDDY_NOT_FOUND'
        : error.status === 403
          ? 'CODEBUDDY_FORBIDDEN'
          : error.status === 400
            ? 'CODEBUDDY_INVALID_REQUEST'
            : 'CODEBUDDY_UPSTREAM_ERROR'
    request.log.error(
      { code, upstreamStatus: error.status },
      'Instance files upstream request failed',
    )
    return reply.code(error.status).send({ error: { code, message: error.message } })
  }
  return codeBuddyError(request, reply, error)
}

/**
 * 注册实例文件系统的只读白名单代理路由：
 * - `GET /api/v1/stories/:storyId/fs-list`：逐层列举目录
 * - `GET /api/v1/stories/:storyId/fs-file`：流式预览文件内容（上限 2MB）
 *
 * 不提供任何写端点与通用 `/fs/*` 透传；仅以 `X-CodeBuddy-Request: 1` 访问上游。
 *
 * @param app Fastify 实例
 * @param deps 路由依赖
 */
export function registerInstanceFilesRoutes(
  app: FastifyInstance,
  deps: InstanceFilesRouteDeps,
): void {
  app.get(
    '/api/v1/stories/:storyId/fs-list',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = storyParamsSchema.safeParse(request.params)
      const query = pathQuerySchema.safeParse(request.query)
      if (!params.success || !query.success) return invalidParameters(reply)
      try {
        const service = await deps.ensureStoryService(params.data.storyId)
        const absolutePath = resolveRootedPath(service.cwd, query.data.path)
        const payload = await deps.api.request(
          service.port,
          '/api/v1/fs/list',
          'POST',
          { path: absolutePath },
          FS_LIST_TIMEOUT_MS,
        )
        return { entries: normalizeFsListPayload(payload, service.cwd) }
      } catch (error) {
        return instanceFilesError(request, reply, error)
      }
    },
  )

  app.get(
    '/api/v1/stories/:storyId/fs-file',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = storyParamsSchema.safeParse(request.params)
      const query = pathQuerySchema.safeParse(request.query)
      if (!params.success || !query.success) return invalidParameters(reply)
      try {
        const service = await deps.ensureStoryService(params.data.storyId)
        const absolutePath = resolveRootedPath(service.cwd, query.data.path)
        const search = new URLSearchParams({ path: absolutePath, intent: 'preview' })
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(FS_FILE_TIMEOUT_MS)])
        // openStream 返回原始 Response，正文未经文本解码，可保真透传二进制字节
        const upstream = await deps.api.openStream(
          service.port,
          `/api/v1/files/download?${search}`,
          signal,
          {
            headers: { accept: '*/*' },
          },
        )
        if (!upstream.ok) {
          const detail = (await upstream.text()).trim().slice(0, 200)
          throw new CodeBuddyApiError(
            upstream.status,
            detail
              ? `CodeBuddy stream failed with HTTP ${upstream.status}: ${detail}`
              : `CodeBuddy stream failed with HTTP ${upstream.status}.`,
          )
        }

        const declaredLength = upstream.headers.get('content-length')
        if (declaredLength && Number(declaredLength) > MAX_PREVIEW_BYTES) {
          throw new RouteError(413, 'FILE_TOO_LARGE', 'File exceeds the 2MB preview limit.')
        }

        const headers = {
          'content-type': inferContentType(absolutePath),
          // 上游固定返回 attachment，改为 inline 以支持图片/文本内联预览
          'content-disposition': 'inline',
          'cache-control': 'no-store',
        }

        // 先以流方式按块读取并累计字节数：超限立即返回 413 且不写出任何正文；
        // 未超限时直接按原始字节写入响应（不做字符编解码）。
        if (!upstream.body) {
          return reply.code(upstream.status).headers(headers).send()
        }
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of upstream.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.byteLength
          if (total > MAX_PREVIEW_BYTES) {
            // 逐块超限立即取消上游流，避免继续拉取剩余正文
            await upstream.body?.cancel().catch(() => undefined)
            throw new RouteError(413, 'FILE_TOO_LARGE', 'File exceeds the 2MB preview limit.')
          }
          chunks.push(buf)
        }

        reply.hijack()
        reply.raw.writeHead(upstream.status, {
          ...headers,
          'content-length': String(total),
        })
        await pipeline(Readable.from(chunks), reply.raw)
        return undefined
      } catch (error) {
        return instanceFilesError(request, reply, error)
      }
    },
  )
}
