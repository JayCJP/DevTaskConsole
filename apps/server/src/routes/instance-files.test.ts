import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerInstanceFilesRoutes, type InstanceFilesRouteDeps } from './instance-files.js'
import { CodeBuddyApiError, type CodeBuddyApi } from '../services/codebuddy-api.js'

/** 测试用 Story ID */
const STORY_ID = 'STORY-1'

/** 测试用实例工作目录（Windows 绝对路径，反斜杠） */
const CWD = 'C:\\workspaces\\story-one\\repo'

/** 测试用实例工作目录（统一正斜杠形态） */
const CWD_SLASH = 'C:/workspaces/story-one/repo'

/** 2MB 上限 */
const MAX_FILE_BYTES = 2 * 1024 * 1024

/** 上游调用记录 */
interface UpstreamCall {
  /** 上游路径 */
  path: string
  /** 上游方法 */
  method: 'request' | 'openStream'
  /** 请求体（仅 request） */
  body?: unknown
}

/** 测试上下文 */
interface TestContext {
  /** 自建 Fastify 应用 */
  app: Fastify.FastifyInstance
  /** 上游调用序列 */
  calls: UpstreamCall[]
  /** 覆盖 ensureStoryService */
  ensureStoryService: NonNullable<InstanceFilesRouteDeps['ensureStoryService']>
  /** 覆盖 api.request 的桩 */
  requestHandler: (port: number, path: string, method: string, body?: unknown) => Promise<unknown>
  /** 覆盖 api.openStream 的桩 */
  streamHandler: (port: number, path: string, signal: AbortSignal) => Promise<Response>
}

let context: TestContext | undefined

afterEach(async () => {
  await context?.app.close()
  context = undefined
})

/**
 * 构建挂载实例文件只读代理路由的测试 Fastify 应用；上游由可替换的桩函数控制。
 * @param overrides 可选的 ensureStoryService / 上游处理器覆盖
 * @returns 测试上下文
 */
async function buildInstanceFilesApp(
  overrides: {
    ensureStoryService?: NonNullable<InstanceFilesRouteDeps['ensureStoryService']>
    requestHandler?: TestContext['requestHandler']
    streamHandler?: TestContext['streamHandler']
  } = {},
): Promise<TestContext> {
  const calls: UpstreamCall[] = []
  const ctx: TestContext = {
    app: undefined as unknown as Fastify.FastifyInstance,
    calls,
    ensureStoryService:
      overrides.ensureStoryService ??
      (async (storyId) =>
        ({
          storyId,
          port: 4321,
          cwd: CWD,
          status: 'running',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }) as never),
    requestHandler: overrides.requestHandler ?? (async () => ({ data: { entries: [] } })),
    streamHandler:
      overrides.streamHandler ?? (async () => new Response(Buffer.from('hello'), { status: 200 })),
  }

  const api = {
    request: async (
      port: number,
      path: string,
      method: string,
      body?: unknown,
    ): Promise<unknown> => {
      calls.push({ path, method: 'request', body })
      return ctx.requestHandler(port, path, method, body)
    },
    openStream: async (port: number, path: string, signal: AbortSignal): Promise<Response> => {
      calls.push({ path, method: 'openStream' })
      return ctx.streamHandler(port, path, signal)
    },
  } as unknown as CodeBuddyApi

  const app = Fastify({ logger: false, forceCloseConnections: true })
  registerInstanceFilesRoutes(app, { ensureStoryService: ctx.ensureStoryService, api })
  await app.ready()
  ctx.app = app
  context = ctx
  return ctx
}

/**
 * 构造一条上游实测 EntryInfo。
 * @param name 条目名
 * @param type 条目类型
 * @param parent 父目录（Windows 绝对路径）
 * @param extra 覆盖字段
 * @returns 上游 EntryInfo
 */
function entryInfo(
  name: string,
  type: 'file' | 'directory',
  parent = CWD,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    type,
    path: `${parent}\\${name}`,
    size: type === 'directory' ? 0 : 123,
    mode: 33206,
    permissions: 'rw-r--r--',
    owner: 'dev',
    group: 'dev',
    modifiedTime: '2026-12-24T10:00:00.000Z',
    ...extra,
  }
}

/**
 * 构造上游下载响应（固定 octet-stream + attachment，模拟实测上游）。
 * @param body 原始字节或文本
 * @param init 可选 ResponseInit
 * @returns Response
 */
function upstreamDownload(body: BodyInit | null, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''demo.png",
      ...(init.headers ?? {}),
    },
    ...init,
  })
}

describe('GET /api/v1/stories/:storyId/fs-list', () => {
  it('缺省 path 时列举实例工作目录根，解包并归一化上游 EntryInfo，目录优先且同级按名称稳定排序', async () => {
    const ctx = await buildInstanceFilesApp({
      requestHandler: async () => ({
        data: {
          entries: [
            entryInfo('zeta.txt', 'file'),
            entryInfo('alpha.ts', 'file'),
            entryInfo('src', 'directory'),
            entryInfo('.codebuddy', 'directory'),
            entryInfo('README.md', 'file', CWD, {
              size: 4096,
              modifiedTime: '2026-12-20T08:30:00.000Z',
              mode: 33188,
              permissions: 'rw-r--r--',
              owner: 'dev',
              group: 'dev',
            }),
          ],
        },
      }),
    })

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-list`,
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      entries: [
        {
          name: '.codebuddy',
          type: 'directory',
          path: `${CWD_SLASH}/.codebuddy`,
          size: 0,
          modifiedTime: '2026-12-24T10:00:00.000Z',
        },
        {
          name: 'src',
          type: 'directory',
          path: `${CWD_SLASH}/src`,
          size: 0,
          modifiedTime: '2026-12-24T10:00:00.000Z',
        },
        {
          name: 'README.md',
          type: 'file',
          path: `${CWD_SLASH}/README.md`,
          size: 4096,
          modifiedTime: '2026-12-20T08:30:00.000Z',
        },
        {
          name: 'alpha.ts',
          type: 'file',
          path: `${CWD_SLASH}/alpha.ts`,
          size: 123,
          modifiedTime: '2026-12-24T10:00:00.000Z',
        },
        {
          name: 'zeta.txt',
          type: 'file',
          path: `${CWD_SLASH}/zeta.txt`,
          size: 123,
          modifiedTime: '2026-12-24T10:00:00.000Z',
        },
      ],
    })
    expect(ctx.calls).toHaveLength(1)
    expect(ctx.calls[0].path).toBe('/api/v1/fs/list')
    expect(ctx.calls[0].method).toBe('request')
    expect(ctx.calls[0].body).toEqual({ path: CWD_SLASH })
  })

  it('相对 path 拼出根内绝对路径后调用上游，并接受上游大小写/分隔符变体的根内 EntryInfo', async () => {
    const ctx = await buildInstanceFilesApp({
      requestHandler: async () => ({
        data: {
          entries: [
            {
              ...entryInfo('index.ts', 'file', `${CWD}\\src\\components`),
              path: 'c://WORKSPACES//story-one//repo//src//components//index.ts',
            },
          ],
        },
      }),
    })

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-list?path=src%2Fcomponents`,
    })

    expect(res.statusCode).toBe(200)
    expect(ctx.calls[0].body).toEqual({ path: `${CWD_SLASH}/src/components` })
    expect(res.json().entries).toEqual([
      {
        name: 'index.ts',
        type: 'file',
        path: 'c:/WORKSPACES/story-one/repo/src/components/index.ts',
        size: 123,
        modifiedTime: '2026-12-24T10:00:00.000Z',
      },
    ])
  })

  it.each([
    ['.. 越界', '../outside'],
    ['内嵌 .. 越界', 'src/../../outside'],
    ['绝对路径逃逸', 'D:\\secrets'],
    ['绝对路径前缀伪装', `${CWD_SLASH}-evil/sub`],
    ['空字节', 'src%00.txt'],
    ['控制字符', 'src%0Asecret'],
  ])('拒绝 %s 的 path 参数，返回 400 且不调用上游', async (_label, rawPath) => {
    const ctx = await buildInstanceFilesApp()
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-list?path=${rawPath}`,
    })
    expect(res.statusCode).toBe(400)
    expect(ctx.calls).toHaveLength(0)
  })

  it('上游返回越界 EntryInfo.path 时拒绝该响应（400）', async () => {
    const ctx = await buildInstanceFilesApp({
      requestHandler: async () => ({
        data: {
          entries: [
            entryInfo('index.ts', 'file'),
            { ...entryInfo('secret.txt', 'file'), path: 'D:\\secrets\\secret.txt' },
          ],
        },
      }),
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-list`,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('INVALID_PARAMETERS')
  })

  it('上游 404/403/5xx 映射为对应错误响应并保留上游错误信息', async () => {
    const cases: Array<{ status: number; detail: string }> = [
      { status: 404, detail: 'Directory not found' },
      { status: 403, detail: 'Access denied' },
      { status: 500, detail: 'Internal fs failure' },
    ]
    for (const item of cases) {
      const ctx = await buildInstanceFilesApp({
        requestHandler: async () => {
          throw new CodeBuddyApiError(
            item.status,
            `CodeBuddy request failed with HTTP ${item.status}: ${item.detail}`,
          )
        },
      })
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/stories/${STORY_ID}/fs-list?path=src`,
      })
      expect(res.statusCode).toBe(item.status)
      expect(res.json().error.message).toContain(item.detail)
      await ctx.app.close()
      context = undefined
    }
  })

  it('ensureStoryService 失败时映射为 503', async () => {
    const ctx = await buildInstanceFilesApp({
      ensureStoryService: async () => {
        throw new Error('story service unavailable')
      },
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-list`,
    })
    expect(res.statusCode).toBe(503)
  })
})

describe('GET /api/v1/stories/:storyId/fs-file', () => {
  it('流式透传原始二进制正文与上游状态码，按扩展名补齐图片 Content-Type', async () => {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 1, 2])
    const ctx = await buildInstanceFilesApp({
      streamHandler: async () =>
        upstreamDownload(new Uint8Array(pngBytes), {
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': "attachment; filename*=UTF-8''logo.png",
          },
        }),
    })

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=assets%2Flogo.png`,
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.rawPayload).toEqual(pngBytes)
    expect(ctx.calls).toHaveLength(1)
    expect(ctx.calls[0].method).toBe('openStream')
    expect(ctx.calls[0].path).toBe(
      `/api/v1/files/download?path=${encodeURIComponent(`${CWD_SLASH}/assets/logo.png`)}&intent=preview`,
    )
  })

  it.each([
    ['a.jpg', 'image/jpeg'],
    ['a.jpeg', 'image/jpeg'],
    ['a.gif', 'image/gif'],
    ['a.webp', 'image/webp'],
    ['a.svg', 'image/svg+xml'],
    ['a.bmp', 'image/bmp'],
    ['a.ico', 'image/x-icon'],
    ['a.ts', 'text/plain; charset=utf-8'],
    ['a.tsv', 'text/tab-separated-values; charset=utf-8'],
    ['a.cfg', 'text/plain; charset=utf-8'],
    ['a.graphql', 'text/plain; charset=utf-8'],
    ['a.gql', 'text/plain; charset=utf-8'],
    ['a.proto', 'text/plain; charset=utf-8'],
    ['a.swift', 'text/plain; charset=utf-8'],
    ['a.m', 'text/plain; charset=utf-8'],
    ['a.mma', 'text/plain; charset=utf-8'],
    ['a.gradle', 'text/plain; charset=utf-8'],
    ['a.cmake', 'text/plain; charset=utf-8'],
    ['a.diff', 'text/plain; charset=utf-8'],
    ['a.patch', 'text/plain; charset=utf-8'],
    ['a.properties', 'text/plain; charset=utf-8'],
    ['a.json5', 'application/json; charset=utf-8'],
    ['a.sass', 'text/css; charset=utf-8'],
    ['a.astro', 'text/plain; charset=utf-8'],
    ['.editorconfig', 'text/plain; charset=utf-8'],
    ['.gitattributes', 'text/plain; charset=utf-8'],
    ['a.json', 'application/json; charset=utf-8'],
    ['a.html', 'text/html; charset=utf-8'],
    ['a.pdf', 'application/pdf'],
    ['a.bin', 'application/octet-stream'],
  ])('按扩展名 %s 补齐 Content-Type 为 %s', async (name, contentType) => {
    const ctx = await buildInstanceFilesApp({
      streamHandler: async () => upstreamDownload('content'),
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=${encodeURIComponent(name)}`,
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe(contentType)
    expect(res.body).toBe('content')
  })

  it('正文恰好 2MB 时允许透传；超过 2MB 时返回 413 且不向浏览器写出正文', async () => {
    const exact = await buildInstanceFilesApp({
      streamHandler: async () => upstreamDownload(new Uint8Array(MAX_FILE_BYTES)),
    })
    const ok = await exact.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=big.bin`,
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.rawPayload).toHaveLength(MAX_FILE_BYTES)
    await exact.app.close()
    context = undefined

    const oversized = await buildInstanceFilesApp({
      streamHandler: async () => upstreamDownload(new Uint8Array(MAX_FILE_BYTES + 1)),
    })
    const tooLarge = await oversized.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=big.bin`,
    })
    expect(tooLarge.statusCode).toBe(413)
    expect(tooLarge.json().error.code).toBe('FILE_TOO_LARGE')
  })

  it('chunked 响应无 content-length 且逐块超限立即返回 413 并取消上游流', async () => {
    const cancelled = vi.fn()
    const chunk = new Uint8Array(1024 * 1024)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
        controller.enqueue(chunk)
        controller.enqueue(chunk)
        // 保持上游开放，验证超限时主动取消而非等待自然结束
      },
      cancel: cancelled,
    })
    const ctx = await buildInstanceFilesApp({
      streamHandler: async () =>
        upstreamDownload(stream, {
          headers: { 'transfer-encoding': 'chunked' },
        }),
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=big.bin`,
    })
    expect(res.statusCode).toBe(413)
    expect(res.json().error.code).toBe('FILE_TOO_LARGE')
    expect(cancelled).toHaveBeenCalled()
  })

  it('拒绝越界 path（..、绝对路径逃逸、空字节、控制字符），返回 400', async () => {
    for (const rawPath of [
      '../secret.txt',
      'src/../../secret.txt',
      'D:\\secret.txt',
      'src%00.txt',
      'src%0Dsecret.txt',
    ]) {
      const ctx = await buildInstanceFilesApp()
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/stories/${STORY_ID}/fs-file?path=${rawPath}`,
      })
      expect(res.statusCode).toBe(400)
      expect(ctx.calls).toHaveLength(0)
      await ctx.app.close()
      context = undefined
    }
  })

  it.each([
    { status: 404, detail: 'File not found' },
    { status: 403, detail: 'Permission denied' },
    { status: 503, detail: 'Upstream temporarily unavailable' },
  ])('上游 $status 映射为对应状态码并保留错误信息', async ({ status, detail }) => {
    const ctx = await buildInstanceFilesApp({
      streamHandler: async () => {
        throw new CodeBuddyApiError(
          status,
          `CodeBuddy stream failed with HTTP ${status}: ${detail}`,
        )
      },
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=missing.txt`,
    })
    expect(res.statusCode).toBe(status)
    expect(res.json().error.message).toContain(detail)
  })

  it('上游 openStream 返回非 200 响应（如 Range/304 之外异常态）时透传上游状态码与错误体', async () => {
    const ctx = await buildInstanceFilesApp({
      streamHandler: async () =>
        new Response('upstream failure body', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        }),
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=a.txt`,
    })
    expect(res.statusCode).toBe(502)
    expect(res.body).toContain('upstream failure body')
  })

  it('ensureStoryService 失败时映射为 503', async () => {
    const ctx = await buildInstanceFilesApp({
      ensureStoryService: async () => {
        throw new Error('story service unavailable')
      },
    })
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/stories/${STORY_ID}/fs-file?path=a.txt`,
    })
    expect(res.statusCode).toBe(503)
  })
})

describe('路径安全纯函数', () => {
  it('resolveRootedPath 对根内路径统一分隔符与大小写', async () => {
    const { resolveRootedPath } = await import('./instance-files.js')
    expect(resolveRootedPath(CWD, 'src\\components/Index.TS')).toBe(
      `${CWD_SLASH}/src/components/Index.TS`,
    )
    expect(resolveRootedPath(CWD, undefined)).toBe(CWD_SLASH)
    expect(resolveRootedPath(CWD, `${CWD_SLASH}\\src\\a.txt`)).toBe(`${CWD_SLASH}/src/a.txt`)
  })

  it('normalizeEntryPath 拒绝根外路径并规范化双斜杠', async () => {
    const { normalizeEntryPath } = await import('./instance-files.js')
    expect(normalizeEntryPath(CWD, 'c://WORKSPACES//story-one//repo//src//a.txt')).toBe(
      'c:/WORKSPACES/story-one/repo/src/a.txt',
    )
    expect(() => normalizeEntryPath(CWD, 'D:\\outside\\a.txt')).toThrow()
    expect(() => normalizeEntryPath(CWD, `${CWD_SLASH}-other/a.txt`)).toThrow()
  })

  it('inferContentType 对未知扩展名退回 octet-stream', async () => {
    const { inferContentType } = await import('./instance-files.js')
    expect(inferContentType('archive.unknownext')).toBe('application/octet-stream')
    expect(inferContentType('noext')).toBe('application/octet-stream')
  })
})
