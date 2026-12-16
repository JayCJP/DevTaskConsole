import { z } from 'zod'

/** 通用 Story ID：非空，长度 1~200 */
export const storyIdSchema = z.string().min(1).max(200)

/**
 * 用于拼接上传目录的严格 Story ID：只允许字母、数字、点、下划线与连字符。
 * 拒绝 `..` 与任意路径分隔符，防止写入 `.docs/<storyId>/` 时发生路径穿越。
 * 比 `storyIdSchema` 更严（不含冒号），仅在把 storyId 拼进文件系统路径时使用。
 */
export const uploadStoryIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/)

/** 仅含 storyId 的路由参数 */
export const storyParamsSchema = z.object({ storyId: storyIdSchema })

/** CodeBuddy 会话 ID：非空，1~200 字符，禁止空白、控制字符或路径分隔符 */
export const codeBuddySessionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !/[\s/\\]/.test(value) &&
      !Array.from(value).some((ch) => {
        const code = ch.codePointAt(0) ?? 0
        return code < 0x20 || code === 0x7f
      }),
    'Invalid sessionId.',
  )

/** 同时含 storyId 与 CodeBuddy sessionId 的路由参数 */
export const codeBuddySessionParamsSchema = z.object({
  storyId: storyIdSchema,
  sessionId: codeBuddySessionIdSchema,
})

/** ACP 连接 ID Header 校验：非空、无换行或控制字符 */
export const acpConnectionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !/[\r\n]/.test(value), 'Invalid acp-connection-id.')
