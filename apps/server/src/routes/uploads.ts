import type { FastifyInstance } from 'fastify'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { StoryService } from '../services/story-service-supervisor.js'
import { codeBuddyError } from './errors.js'
import { uploadStoryIdSchema } from './schemas.js'
import { invalidParameters } from './support.js'

/** 上传文件的扩展名安全规则：点 + 1~16 位字母数字，覆盖任意类型同时排除路径穿越字符 */
const uploadExtensionPattern = /^\.[A-Za-z0-9]{1,16}$/

/** 上传路由依赖 */
export interface UploadRouteDeps {
  /** 确保某 Story 的 CodeBuddy 服务在运行并返回；返回的 cwd 即项目根目录 */
  ensureStoryService: (storyId: string) => Promise<StoryService>
}

/**
 * 注册 Story 附件上传路由。
 * @param app Fastify 实例
 * @param deps 路由依赖
 * @returns 无返回值
 */
export function registerUploadRoutes(app: FastifyInstance, deps: UploadRouteDeps): void {
  /**
   * 上传任意类型文件到 Story 所在项目的 `.docs/<storyId>/` 目录。
   *
   * 路径解析：storyId → requirement.workspacePath（相对工作区根）→ service.cwd（项目根，已做 containment 校验）
   * 再拼 `.docs/<storyId>/<原始文件名>`。落盘名直接采用上传的源文件名（含中文/空格原样保留），
   * 同名文件直接覆盖。Fastify multipart 解析时已剥除文件名里的路径分隔符，故这里不再做额外清洗。
   * 文件类型不限，仅要求扩展名为「点 + 字母数字」。
   *
   * @param request  multipart 请求，文件字段名为 `file`
   * @param reply    Fastify 回复
   * @returns 201 + { name, originalName, mimeType, relativePath, absolutePath }；失败返回对应错误码
   */
  app.post('/api/v1/stories/:storyId/uploads', async (request, reply) => {
    const params = z.object({ storyId: uploadStoryIdSchema }).safeParse(request.params)
    if (!params.success) return invalidParameters(reply)
    const storyId = params.data.storyId
    try {
      // ensureStoryService 内部已做 snapshot 查询 + workspace containment 校验，
      // 返回的 cwd 即 Story 所在项目根目录（如 ...\CustomerServiceSystem）。
      const service = await deps.ensureStoryService(storyId)
      const projectRoot = service.cwd

      // 拼目标目录并做越界兜底：确保 `.docs/<storyId>` 仍落在项目根之内。
      const targetDir = resolve(projectRoot, '.docs', storyId)
      const fromRoot = relative(projectRoot, targetDir)
      if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
        return reply.code(400).send({
          error: { code: 'INVALID_UPLOAD_PATH', message: 'Invalid upload path.' },
        })
      }

      let part: Awaited<ReturnType<typeof request.file>>
      try {
        part = await request.file()
      } catch (error) {
        return reply.code(400).send({
          error: {
            code: 'UPLOAD_PARSE_FAILED',
            message: error instanceof Error ? error.message : 'Unable to read uploaded file.',
          },
        })
      }
      if (!part) return invalidParameters(reply)

      // 保留源文件名：Fastify multipart 解析时已剥除文件名里的路径分隔符，
      // 这里直接采用 part.filename 原样落盘（含中文/空格），同名文件后续直接覆盖。
      // 仅校验扩展名为「点 + 字母数字」，拒绝无扩展名的文件。
      const extension = extname(part.filename).toLowerCase()
      if (!uploadExtensionPattern.test(extension)) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_UPLOAD_FILENAME',
            message: 'File must have a simple extension (letters and digits only).',
          },
        })
      }
      const fileName = part.filename
      const destination = join(targetDir, fileName)

      await mkdir(targetDir, { recursive: true })
      await pipeline(part.file, createWriteStream(destination))

      return reply.code(201).send({
        name: fileName,
        // 原始文件名与 MIME 供前端决定提示词里的引用形式（图片用 ![]()，其它用 []()）。
        originalName: part.filename,
        mimeType: part.mimetype,
        // 相对项目根的路径：CodeBuddy 服务 cwd = projectRoot，agent 可直接引用。
        relativePath: `.docs/${storyId}/${fileName}`,
        absolutePath: destination,
      })
    } catch (error) {
      return codeBuddyError(request, reply, error)
    }
  })
}
