import { z } from 'zod'

/** 通用 Story ID：非空，长度 1~200 */
export const storyIdSchema = z.string().min(1).max(200)

/** 通用 Job ID：非空，仅允许字母、数字、点、下划线、冒号与连字符 */
export const jobIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:-]+$/)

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

/** 同时含 storyId 与 jobId 的路由参数 */
export const jobParamsSchema = z.object({ storyId: storyIdSchema, jobId: jobIdSchema })
