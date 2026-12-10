import {
  applicationMappingSchema,
  defaultDevOpsGroup,
  type ApplicationMapping,
} from '@devtask/shared'
import { getDataDirectory } from '../security/token-store.js'
import { getDatabase } from '../storage/database.js'

/**
 * 某个仓库在外部系统中的实际身份。
 * 默认约定：git 仓库名 == DevOps 应用名，DevOps 分组取默认分组，GitLab 项目按仓库名精确匹配；
 * 只有与默认不一致时才存在人工保存的差异映射。
 */
export interface ApplicationIdentity {
  repoName: string
  /** 人工指定的 GitLab 项目 ID；缺省表示按仓库名精确匹配 */
  gitlabProjectId?: number
  /** 实际使用的 DevOps 应用名 */
  devopsApp: string
  /** 实际使用的 DevOps 分组 */
  devopsGroup: string
  /** 是否来自人工保存的差异映射 */
  explicit: boolean
}

/**
 * 判断一条映射是否就是默认约定（名称完全一致）。
 * 这类映射无需落盘：默认约定已覆盖，只保存名称不同的人工确认结果。
 * @param mapping 待判断的映射
 * @returns 是否等价于默认身份
 */
export function isDefaultApplicationMapping(mapping: ApplicationMapping): boolean {
  return (
    mapping.gitlabProjectId === undefined &&
    mapping.devopsApp === mapping.repoName &&
    mapping.devopsGroup === defaultDevOpsGroup
  )
}

/**
 * 计算每个仓库实际生效的外部系统身份。
 * @param repoNames 需要解析的仓库名列表
 * @param mappings 人工保存的差异映射
 * @returns 仓库名到实际身份的映射（含默认身份）
 */
export function expandApplicationIdentities(
  repoNames: string[],
  mappings: ApplicationMapping[],
): ApplicationIdentity[] {
  const mappingByRepo = new Map(mappings.map((mapping) => [mapping.repoName, mapping]))
  const uniqueNames = [...new Set(repoNames)]
  return uniqueNames.map((repoName) => {
    const mapping = mappingByRepo.get(repoName)
    const devopsApp = mapping?.devopsApp ?? repoName
    const devopsGroup = mapping?.devopsGroup ?? defaultDevOpsGroup
    return {
      repoName,
      devopsApp,
      devopsGroup,
      explicit: mapping !== undefined,
      ...(mapping?.gitlabProjectId !== undefined
        ? { gitlabProjectId: mapping.gitlabProjectId }
        : {}),
    }
  })
}

/** application_mappings 表的一行（列名 snake_case，读出时还原为应用领域字段） */
interface ApplicationMappingRow {
  repo_name: string
  gitlab_project_id: number | null
  devops_app: string | null
  devops_group: string | null
}

/**
 * 把数据库行还原为应用领域映射对象；空列映射为 undefined，保持 public 返回值形状。
 * @param row 数据库行
 * @returns 应用领域映射对象
 */
function rowToMapping(row: ApplicationMappingRow): ApplicationMapping {
  return {
    repoName: row.repo_name,
    ...(row.gitlab_project_id === null ? {} : { gitlabProjectId: row.gitlab_project_id }),
    ...(row.devops_app === null ? {} : { devopsApp: row.devops_app }),
    ...(row.devops_group === null ? {} : { devopsGroup: row.devops_group }),
  }
}

/** 只保存“名称不一致”的人工映射的本地存储，记录落在共享 SQLite 的 application_mappings 表 */
export class ApplicationMappingStore {
  private readonly dataDirectory: string
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param dataDirectory 本地数据目录，默认使用控制台的私有数据目录
   */
  constructor(dataDirectory = getDataDirectory()) {
    this.dataDirectory = dataDirectory
  }

  /**
   * 读取全部差异映射（按仓库名排序）。
   * 数据库行经 zod 校验后返回，保证 public 返回值形状与文件版一致。
   * @returns 映射数组；表为空时返回空数组
   */
  async list(): Promise<ApplicationMapping[]> {
    const rows = getDatabase(this.dataDirectory)
      .prepare(
        'SELECT repo_name, gitlab_project_id, devops_app, devops_group FROM application_mappings ORDER BY repo_name',
      )
      .all() as unknown as ApplicationMappingRow[]
    const parsed = applicationMappingSchema.array().safeParse(rows.map(rowToMapping))
    if (!parsed.success)
      throw new Error('Application mapping file has an invalid shape.', { cause: parsed.error })
    return parsed.data
  }

  /**
   * 保存一条差异映射。
   * 若提交的值与默认约定完全一致，则删除该仓库已有的差异映射（回归默认）。
   * @param input 映射内容
   * @returns 保存后的完整映射列表
   */
  async upsert(input: unknown): Promise<ApplicationMapping[]> {
    const parsed = applicationMappingSchema.safeParse(input)
    if (!parsed.success) throw new Error('Application mapping parameters are invalid.')
    const mapping = parsed.data
    return this.serialize(async () => {
      const database = getDatabase(this.dataDirectory)
      if (isDefaultApplicationMapping(mapping)) {
        database
          .prepare('DELETE FROM application_mappings WHERE repo_name = ?')
          .run(mapping.repoName)
      } else {
        database
          .prepare(
            `INSERT INTO application_mappings (repo_name, gitlab_project_id, devops_app, devops_group)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(repo_name) DO UPDATE SET
               gitlab_project_id = excluded.gitlab_project_id,
               devops_app = excluded.devops_app,
               devops_group = excluded.devops_group`,
          )
          .run(
            mapping.repoName,
            mapping.gitlabProjectId ?? null,
            mapping.devopsApp ?? null,
            mapping.devopsGroup ?? null,
          )
      }
      return this.list()
    })
  }

  /**
   * 删除某个仓库的差异映射，使其回到默认约定。
   * @param repoName git 仓库名
   * @returns 删除后的完整映射列表
   */
  async remove(repoName: string): Promise<ApplicationMapping[]> {
    return this.serialize(async () => {
      getDatabase(this.dataDirectory)
        .prepare('DELETE FROM application_mappings WHERE repo_name = ?')
        .run(repoName)
      return this.list()
    })
  }

  /**
   * 串行化写操作，避免并发请求互相覆盖。
   * @param operation 待执行的写操作
   * @returns 操作结果
   */
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release: () => void = () => {}
    this.queue = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
