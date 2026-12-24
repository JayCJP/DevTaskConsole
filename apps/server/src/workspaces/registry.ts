import { execFile } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { readFile, readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  workspaceInitializationRequestSchema,
  type WorkspaceDeleteResult,
  type WorkspaceProject,
  type WorkspaceSummary,
} from '@devtask/shared'

const execFileAsync = promisify(execFile)

/** 与初始化请求保持一致的工作区名约束（支持中文等 Unicode 字符，禁止非法路径字符与相对路径段） */
const workspaceNameSchema = workspaceInitializationRequestSchema.shape.workspaceName

/** 扫描工作区根目录时需要跳过的目录名 */
const ignoredDirectoryNames = new Set(['node_modules', '.git', '.codebuddy'])

/** git 命令超时时间，避免仓库异常时请求卡死 */
const gitTimeoutMs = 60_000

/** 工作区不存在 */
export class WorkspaceNotFoundError extends Error {}

/** 工作区请求参数非法（名称非法、越界路径等） */
export class WorkspaceRegistryInputError extends Error {}

/** 工作区扫描失败阶段 */
export type WorkspaceScanFailureStage = 'root' | 'traverse' | 'read' | 'parse'

/** 一条导致本轮扫描不完整的失败记录 */
export interface WorkspaceScanFailure {
  /** 失败阶段 */
  stage: WorkspaceScanFailureStage
  /** 相对工作区根目录的路径（根目录自身为 `.`） */
  path: string
  /** 可读的失败原因 */
  message: string
}

/** 一次工作区根目录扫描的结果与完整性判定 */
export interface WorkspaceScanResult {
  /** 扫描得到的有效工作区摘要（不完整时调用方不得用其替换派生数据） */
  workspaces: WorkspaceSummary[]
  /** 是否完整：根目录可用、遍历无异常、所有已发现声明均可读取并解析 */
  complete: boolean
  /** 导致不完整的失败明细 */
  failures: WorkspaceScanFailure[]
}

/** 各扫描阶段的用户可读标签 */
const scanStageLabels: Record<WorkspaceScanFailureStage, string> = {
  root: '根目录',
  traverse: '遍历目录',
  read: '读取文件',
  parse: '解析声明',
}

/**
 * 把扫描失败明细格式化为包含入口、失败阶段与相对路径的可读消息。
 * @param entry 触发扫描的入口描述
 * @param failures 失败明细
 * @returns 可读错误消息
 */
export function formatWorkspaceScanFailures(
  entry: string,
  failures: WorkspaceScanFailure[],
): string {
  const details = failures
    .slice(0, 5)
    .map((failure) => `[${scanStageLabels[failure.stage]}] ${failure.path}：${failure.message}`)
    .join('；')
  const suffix = failures.length > 5 ? `；另有 ${failures.length - 5} 项失败` : ''
  return `工作区扫描不完整（入口：${entry}）：${details}${suffix}`
}

/** 工作区扫描不完整错误：整轮不得用部分结果替换既有派生数据 */
export class WorkspaceScanIncompleteError extends Error {
  /** 本轮失败明细 */
  readonly failures: WorkspaceScanFailure[]

  constructor(entry: string, failures: WorkspaceScanFailure[]) {
    super(formatWorkspaceScanFailures(entry, failures))
    this.name = 'WorkspaceScanIncompleteError'
    this.failures = failures
  }
}

interface GitMetadata {
  /** git 目录绝对路径（worktree 场景指向主仓库的 .git/worktrees/<id>） */
  gitDir: string
  /** 是否为 git worktree 检出 */
  worktree: boolean
}

/**
 * 读取目录内单条目录项的类型信息，目录不存在时返回 undefined。
 * @param path 需要检查的路径
 * @returns 目录项信息或 undefined
 */
async function statOptional(path: string): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined
    throw error
  }
}

/**
 * 校验并解析工作区目录的绝对路径，阻止 `..` 与绝对路径逃逸出工作区根目录。
 * @param workspacesRoot 工作区根目录
 * @param name 工作区名（目录名）
 * @returns 工作区目录绝对路径
 * @throws WorkspaceRegistryInputError 名称非法或路径越界
 */
function resolveWorkspacePath(workspacesRoot: string, name: string): string {
  const parsed = workspaceNameSchema.safeParse(name)
  if (!parsed.success) {
    throw new WorkspaceRegistryInputError(
      '工作区名不合法（支持中文，不能是 . 或 ..、不能以点结尾或含首尾空格，且不能包含 \\ / : * ? " < > | 等字符）。',
    )
  }
  const root = resolve(workspacesRoot)
  const target = resolve(root, name)
  const relativePath = relative(root, target)
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new WorkspaceRegistryInputError('工作区路径必须位于工作区根目录之内。')
  }
  return target
}

/**
 * 解析项目中 `.git` 的形态，判断它是普通仓库还是 worktree 检出。
 * @param projectPath 项目目录绝对路径
 * @returns git 目录信息；不是 git 项目时返回 undefined
 */
async function readGitMetadata(projectPath: string): Promise<GitMetadata | undefined> {
  const dotGitPath = join(projectPath, '.git')
  const info = await statOptional(dotGitPath)
  if (!info) return undefined
  if (info.isDirectory()) return { gitDir: dotGitPath, worktree: false }
  if (!info.isFile()) return undefined
  try {
    const contents = await readFile(dotGitPath, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(contents)
    if (!match) return undefined
    const rawPath = match[1]!.trim()
    return {
      gitDir: isAbsolute(rawPath) ? rawPath : resolve(projectPath, rawPath),
      worktree: true,
    }
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined
    throw error
  }
}

/**
 * 从 git 目录的 HEAD 文件解析当前分支，不依赖 git 可执行文件（更快且无副作用）。
 * @param gitDir git 目录绝对路径
 * @returns 分支名；处于游离 HEAD 时返回短提交号；读取失败返回 undefined
 */
async function readBranch(gitDir: string): Promise<string | undefined> {
  try {
    const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim()
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
    if (refMatch) return refMatch[1]
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 8)
    return undefined
  } catch {
    return undefined
  }
}

/** 工作区配置文件的扩展名 */
const workspaceFileSuffix = '.code-workspace'
/** 从扫描根目录开始查找工作区配置文件的递归深度上限 */
const maximumWorkspaceScanDepth = 3

/** `*.code-workspace` 中解析出的声明信息 */
interface WorkspaceFileDeclaration {
  /** 工作区名：取配置文件名去掉扩展名 */
  name: string
  /** folders[].path 声明的项目路径（保持原始写法，可能是相对或绝对路径） */
  folders: string[]
}

/**
 * 判断文件名是否为工作区配置文件。
 * @param fileName 目录项文件名
 * @returns 是否以 `.code-workspace` 结尾且名称为空以外的内容
 */
function isWorkspaceFile(fileName: string): boolean {
  return (
    fileName.toLowerCase().endsWith(workspaceFileSuffix) &&
    fileName.length > workspaceFileSuffix.length
  )
}

/**
 * 递归查找扫描根目录下的 `*.code-workspace` 文件，并记录遍历异常。
 * 工作区配置文件的中心节点，一个文件代表一个工作区。
 * @param root 规范化后的扫描根目录
 * @param directory 当前遍历目录
 * @param depth 相对扫描根目录的深度
 * @param found 收集到的配置文件绝对路径
 * @param failures 导致扫描不完整的失败明细
 * @returns Promise<void>
 */
async function collectWorkspaceFiles(
  root: string,
  directory: string,
  depth: number,
  found: string[],
  failures: WorkspaceScanFailure[],
): Promise<void> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    failures.push({
      stage: 'traverse',
      path: toRelativeScanPath(root, directory),
      message: messageOf(error),
    })
    return
  }
  for (const entry of entries) {
    if (entry.isFile() && isWorkspaceFile(entry.name)) {
      found.push(join(directory, entry.name))
      continue
    }
    if (!entry.isDirectory() || ignoredDirectoryNames.has(entry.name)) continue
    if (depth >= maximumWorkspaceScanDepth) continue
    await collectWorkspaceFiles(root, join(directory, entry.name), depth + 1, found, failures)
  }
}

/**
 * 把绝对路径转换成相对扫描根目录的正斜杠路径，用于失败告警不暴露绝对路径。
 * @param root 扫描根目录
 * @param target 目标路径
 * @returns 相对路径（根目录自身为 `.`）
 */
function toRelativeScanPath(root: string, target: string): string {
  const relativePath = relative(root, target).replaceAll('\\', '/')
  return relativePath || '.'
}

/** 声明解析结果：成功时保留声明，失败时保留阶段与原因 */
type WorkspaceDeclarationResult =
  | { ok: true; declaration: WorkspaceFileDeclaration }
  | { ok: false; stage: Extract<WorkspaceScanFailureStage, 'read' | 'parse'>; message: string }

/**
 * 解析一个 `*.code-workspace` 文件，得到工作区名与其声明的项目目录。
 * 文件读取失败、JSON 非法、顶层非对象或 `folders` 结构非法都视为声明无效；
 * `folders` 缺省或为空数组属于有效声明，由调用方沿用子目录自动探测兜底。
 * @param workspaceFile 配置文件绝对路径
 * @returns 声明或失败信息
 */
async function readWorkspaceDeclaration(
  workspaceFile: string,
): Promise<WorkspaceDeclarationResult> {
  let contents: string
  try {
    contents = await readFile(workspaceFile, 'utf8')
  } catch (error) {
    return { ok: false, stage: 'read', message: messageOf(error) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(contents) as unknown
  } catch (error) {
    return { ok: false, stage: 'parse', message: `JSON 解析失败：${messageOf(error)}` }
  }
  if (!isRecord(parsed)) {
    return { ok: false, stage: 'parse', message: '声明顶层必须是 JSON 对象。' }
  }
  const fileName = workspaceFile.replaceAll('\\', '/').split('/').pop() ?? ''
  const name = fileName.slice(0, fileName.length - workspaceFileSuffix.length)
  if (!name) {
    return { ok: false, stage: 'parse', message: '无法从配置文件名得到工作区名。' }
  }
  let folders: string[] = []
  if (parsed.folders !== undefined) {
    if (!Array.isArray(parsed.folders)) {
      return { ok: false, stage: 'parse', message: 'folders 必须是数组或省略。' }
    }
    const invalidIndex = parsed.folders.findIndex(
      (folder) => !isRecord(folder) || typeof folder.path !== 'string' || !folder.path.trim(),
    )
    if (invalidIndex >= 0) {
      return {
        ok: false,
        stage: 'parse',
        message: `folders[${invalidIndex}].path 必须是非空字符串。`,
      }
    }
    // VS Code 允许 folders[].path 写成相对或绝对路径，这里只做去空白与去重
    folders = [
      ...new Set(
        parsed.folders.map((folder) => String((folder as Record<string, unknown>).path).trim()),
      ),
    ]
  }
  return { ok: true, declaration: { name, folders } }
}

/**
 * 工作区没有声明 folders 时的兜底：把目录下带 git 元数据的子目录当作项目。
 * @param workspacePath 工作区目录
 * @returns 项目目录绝对路径数组
 */
async function scanProjectDirectories(workspacePath: string): Promise<string[]> {
  const entries = await readdir(workspacePath, { withFileTypes: true })
  const projectPaths: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || ignoredDirectoryNames.has(entry.name)) continue
    const projectPath = join(workspacePath, entry.name)
    if (!(await statOptional(join(projectPath, '.git')))) continue
    projectPaths.push(projectPath)
  }
  return projectPaths
}

/**
 * 根据已解析的工作区声明构造摘要：只读取该工作区自己声明的项目目录元数据。
 * @param workspacesRoot 扫描根目录（用于生成相对路径）
 * @param workspaceFile 配置文件绝对路径
 * @param name 已确定的工作区名（同名冲突时可由调用方传入去重后的名称）
 * @param declaration 已解析的声明信息
 * @returns 成功时返回 `summary`；读取项目元数据异常时返回 `failure`
 */
async function summarizeWorkspace(
  workspacesRoot: string,
  workspaceFile: string,
  name: string,
  declaration: WorkspaceFileDeclaration,
): Promise<{ summary?: WorkspaceSummary; failure?: WorkspaceScanFailure }> {
  const relativePath = toRelativeScanPath(workspacesRoot, workspaceFile)
  try {
    const workspacePath = dirname(workspaceFile)
    const fileInfo = await statOptional(workspaceFile)
    const declaredPaths = declaration.folders.map((folder) =>
      isAbsolute(folder) ? resolve(folder) : resolve(workspacePath, folder),
    )
    const projectPaths = declaredPaths.length
      ? declaredPaths
      : await scanProjectDirectories(workspacePath)

    const projects: WorkspaceProject[] = []
    const missingProjects: string[] = []
    for (const projectPath of projectPaths) {
      const projectName = basename(projectPath)
      const projectInfo = await statOptional(projectPath)
      if (!projectInfo?.isDirectory()) {
        // 配置文件声明了但目录不存在，交给详情页提示
        missingProjects.push(projectName)
        continue
      }
      const git = await readGitMetadata(projectPath)
      if (!git) {
        projects.push({ name: projectName, path: projectPath, worktree: false })
        continue
      }
      const branch = await readBranch(git.gitDir)
      projects.push({
        name: projectName,
        path: projectPath,
        worktree: git.worktree,
        ...(branch ? { branch } : {}),
      })
    }

    return {
      summary: {
        name,
        path: workspacePath,
        workspaceFile,
        ...(fileInfo ? { updatedAt: fileInfo.mtime.toISOString() } : {}),
        missingProjects,
        // 保持 `folders` 声明顺序：第一个项目是流水线的锚点，不能被字母序打乱
        projects,
      },
    }
  } catch (error) {
    return { failure: { stage: 'read', path: relativePath, message: messageOf(error) } }
  }
}

/**
 * 根据一个工作区配置文件生成工作区摘要（全量扫描用，处理同名工作区改名）。
 * @param workspacesRoot 扫描根目录（用于生成去重后的工作区名）
 * @param workspaceFile 配置文件绝对路径
 * @param usedNames 已占用的工作区名，用于处理同名配置文件
 * @returns 成功时返回 `summary`；声明无效、读取或解析失败、读取项目元数据异常时返回 `failure`（含阶段与相对路径）
 */
async function describeWorkspaceFile(
  workspacesRoot: string,
  workspaceFile: string,
  usedNames: Set<string>,
): Promise<{ summary?: WorkspaceSummary; failure?: WorkspaceScanFailure }> {
  const relativePath = toRelativeScanPath(workspacesRoot, workspaceFile)
  const parsed = await readWorkspaceDeclaration(workspaceFile)
  if (!parsed.ok) {
    return { failure: { stage: parsed.stage, path: relativePath, message: parsed.message } }
  }
  const declaration = parsed.declaration
  let name = declaration.name
  if (usedNames.has(name)) {
    // 不同目录下的同名配置文件：用相对目录前缀保证名称唯一
    const workspacePath = dirname(workspaceFile)
    const relativeDirectory = relative(workspacesRoot, workspacePath)
      .replaceAll('\\', '/')
      .replaceAll('/', '-')
    name =
      relativeDirectory && relativeDirectory !== '.'
        ? `${relativeDirectory}-${declaration.name}`
        : name
  }
  usedNames.add(name)
  return summarizeWorkspace(workspacesRoot, workspaceFile, name, declaration)
}

/**
 * 读取单个工作区配置文件并生成最新摘要（增量刷新用）：只解析这一个文件与其声明的项目目录，
 * 不遍历、不解析其它工作区。
 * @param workspacesRoot 工作区根目录
 * @param workspaceFile 目标工作区配置文件绝对路径
 * @param preferredName 期望保留的工作区名（来自既有派生记录，避免同名冲突改名导致绑定丢失）；缺省取声明名
 * @param entryLabel 触发入口描述（用于不完整错误消息）
 * @returns 最新工作区摘要
 * @throws WorkspaceScanIncompleteError 声明无法读取/解析或项目元数据读取失败
 */
export async function scanWorkspaceFile(
  workspacesRoot: string,
  workspaceFile: string,
  preferredName?: string,
  entryLabel = '工作区增量刷新',
): Promise<WorkspaceSummary> {
  const parsed = await readWorkspaceDeclaration(workspaceFile)
  if (!parsed.ok) {
    throw new WorkspaceScanIncompleteError(entryLabel, [
      {
        stage: parsed.stage,
        path: toRelativeScanPath(workspacesRoot, workspaceFile),
        message: parsed.message,
      },
    ])
  }
  const name = preferredName ?? parsed.declaration.name
  const result = await summarizeWorkspace(workspacesRoot, workspaceFile, name, parsed.declaration)
  if (result.failure) throw new WorkspaceScanIncompleteError(entryLabel, [result.failure])
  if (!result.summary) {
    throw new WorkspaceScanIncompleteError(entryLabel, [
      {
        stage: 'read',
        path: toRelativeScanPath(workspacesRoot, workspaceFile),
        message: '无法生成工作区摘要。',
      },
    ])
  }
  return result.summary
}

/**
 * 判断目标路径是否位于工作区根目录内（含根目录本身）。
 * @param root 规范化后的根目录绝对路径
 * @param target 待检查的绝对路径
 * @returns 是否位于根目录内
 */
function isWithinRoot(root: string, target: string): boolean {
  const relativePath = relative(root, target)
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))
}

/**
 * 在一个目录内定位目标工作区的配置文件：优先同名文件，其次按声明名匹配，唯一候选时直接采用。
 * @param directory 工作区目录绝对路径
 * @param workspaceName 目标工作区名
 * @returns 配置文件绝对路径；无法确定时返回 undefined
 */
async function findWorkspaceFileInDirectory(
  directory: string,
  workspaceName: string,
): Promise<string | undefined> {
  const direct = join(directory, `${workspaceName}${workspaceFileSuffix}`)
  if ((await statOptional(direct))?.isFile()) return direct
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && isWorkspaceFile(entry.name))
    .map((entry) => join(directory, entry.name))
    .sort((left, right) => left.localeCompare(right))
  if (!candidates.length) return undefined
  for (const candidate of candidates) {
    const parsed = await readWorkspaceDeclaration(candidate)
    if (parsed.ok && parsed.declaration.name === workspaceName) return candidate
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

/**
 * 定位某个工作区的配置文件（增量刷新用）。
 * 优先用既有派生记录里的 workspaceFile / path 直接定位，避免递归遍历整个根目录；
 * 缺少记录时才回退到根目录内递归查找同名 `*.code-workspace`。
 * @param workspacesRoot 工作区根目录
 * @param workspaceName 目标工作区名
 * @param known 既有派生记录里的路径信息（可选）
 * @returns 配置文件绝对路径；找不到时返回 undefined
 */
export async function locateWorkspaceFile(
  workspacesRoot: string,
  workspaceName: string,
  known?: { path?: string; workspaceFile?: string },
): Promise<string | undefined> {
  const root = resolve(workspacesRoot)
  if (known?.workspaceFile) {
    const knownFile = resolve(known.workspaceFile)
    if (isWithinRoot(root, knownFile) && (await statOptional(knownFile))?.isFile()) {
      return knownFile
    }
  }
  if (known?.path) {
    const workspacePath = resolve(known.path)
    if (isWithinRoot(root, workspacePath)) {
      const info = await statOptional(workspacePath)
      if (info?.isDirectory()) {
        const found = await findWorkspaceFileInDirectory(workspacePath, workspaceName)
        if (found) return found
      }
    }
  }
  const workspaceFiles: string[] = []
  const failures: WorkspaceScanFailure[] = []
  await collectWorkspaceFiles(root, root, 0, workspaceFiles, failures)
  workspaceFiles.sort((left, right) => left.localeCompare(right))
  const expectedFileName = `${workspaceName}${workspaceFileSuffix}`.toLowerCase()
  const byFileName = workspaceFiles.find(
    (file) => basename(file).toLowerCase() === expectedFileName,
  )
  if (byFileName) return byFileName
  // 同名工作区被加了目录前缀时文件名与工作区名不一致：逐个读取声明按原始声明名匹配
  for (const file of workspaceFiles) {
    const parsed = await readWorkspaceDeclaration(file)
    if (parsed.ok && parsed.declaration.name === workspaceName) return file
  }
  return undefined
}

/**
 * 扫描工作区根目录并返回完整性判定。
 *
 * 根目录不可用、遍历异常、任一已发现声明读取或解析失败都会让结果
 * `complete = false`，调用方不得用部分结果替换既有派生数据。
 * @param workspacesRoot 工作区根目录
 * @returns 扫描结果、完整性标记与失败明细
 */
export async function scanWorkspaces(workspacesRoot: string): Promise<WorkspaceScanResult> {
  const root = resolve(workspacesRoot)
  let rootInfo
  try {
    rootInfo = await statOptional(root)
  } catch (error) {
    return {
      workspaces: [],
      complete: false,
      failures: [{ stage: 'root', path: '.', message: messageOf(error) }],
    }
  }
  if (!rootInfo?.isDirectory()) {
    return {
      workspaces: [],
      complete: false,
      failures: [{ stage: 'root', path: '.', message: '工作区根目录不可用或不是目录。' }],
    }
  }
  const workspaceFiles: string[] = []
  const failures: WorkspaceScanFailure[] = []
  await collectWorkspaceFiles(root, root, 0, workspaceFiles, failures)
  const usedNames = new Set<string>()
  const summaries: WorkspaceSummary[] = []
  for (const workspaceFile of workspaceFiles.sort((left, right) => left.localeCompare(right))) {
    const described = await describeWorkspaceFile(root, workspaceFile, usedNames)
    if (described.failure) failures.push(described.failure)
    else if (described.summary) summaries.push(described.summary)
  }
  return {
    workspaces: summaries.sort((left, right) => left.name.localeCompare(right.name)),
    complete: failures.length === 0,
    failures,
  }
}

/**
 * 扫描工作区根目录下的所有 `*.code-workspace`，识别工作区及其声明的项目。
 * 一个配置文件即一个工作区，项目以 `folders[].path` 为准。
 * 扫描不完整（根目录不可用、遍历或声明读取/解析失败）时抛错，不返回部分结果。
 * @param workspacesRoot 工作区根目录
 * @returns 按名称排序的工作区摘要数组
 * @throws WorkspaceRegistryInputError 根目录不存在或不可访问（根目录失败）
 * @throws WorkspaceScanIncompleteError 遍历或任一已发现声明读取/解析失败（整轮不返回部分结果）
 */
export async function listWorkspaces(workspacesRoot: string): Promise<WorkspaceSummary[]> {
  const root = resolve(workspacesRoot)
  const result = await scanWorkspaces(root)
  if (result.complete) return result.workspaces
  if (result.failures.some((failure) => failure.stage === 'root')) {
    throw new WorkspaceRegistryInputError(`工作区根目录不可用：${root}`)
  }
  throw new WorkspaceScanIncompleteError('工作区扫描', result.failures)
}

/**
 * 执行一条 git 命令并返回输出，失败时抛出带 stderr 的错误。
 * @param args git 参数（不含可执行文件名）
 * @param cwd 执行目录
 * @returns 命令输出
 */
async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: gitTimeoutMs,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  })
  return stdout
}

/**
 * 删除工作区：先逐个移除 git worktree 登记，再删除工作区目录。
 * 注意：不会删除本地分支，也不会操作远程分支。
 * @param workspacesRoot 工作区根目录
 * @param name 工作区目录名
 * @returns 删除结果，包含逐项目日志与告警
 * @throws WorkspaceNotFoundError 工作区不存在
 * @throws WorkspaceRegistryInputError 名称或路径非法
 */
export async function deleteWorkspace(
  workspacesRoot: string,
  name: string,
): Promise<WorkspaceDeleteResult> {
  const root = resolve(workspacesRoot)
  // 工作区名来自 *.code-workspace 文件名，目录名不一定相同，优先使用扫描结果定位
  const target = (await listWorkspaces(root)).find((summary) => summary.name === name)
  const workspacePath = target ? target.path : resolveWorkspacePath(root, name)
  const directoryInfo = await statOptional(workspacePath)
  if (!directoryInfo?.isDirectory()) {
    throw new WorkspaceNotFoundError(`工作区不存在：${name}`)
  }

  const logs: string[] = []
  const warnings: string[] = []
  const removedWorktrees: string[] = []
  const removedDirectories: string[] = []

  let entries: Dirent[] = []
  try {
    entries = await readdir(workspacePath, { withFileTypes: true })
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || ignoredDirectoryNames.has(entry.name)) continue
    const projectPath = join(workspacePath, entry.name)
    const git = await readGitMetadata(projectPath)
    if (!git) {
      removedDirectories.push(projectPath)
      logs.push(`删除普通目录：${projectPath}`)
      continue
    }
    if (!git.worktree) {
      warnings.push(`${entry.name} 不是 worktree 检出，仅删除目录，不影响源仓库。`)
      removedDirectories.push(projectPath)
      logs.push(`删除目录（非 worktree）：${projectPath}`)
      continue
    }
    // gitDir 形如 <主仓库>/.git/worktrees/<id>，向上三级即主仓库目录
    const mainRepository = resolve(git.gitDir, '..', '..', '..')
    try {
      await runGit(
        ['-C', mainRepository, 'worktree', 'remove', '--force', projectPath],
        mainRepository,
      )
      removedWorktrees.push(projectPath)
      logs.push(`已移除 worktree：${projectPath}`)
    } catch (error) {
      warnings.push(`${entry.name} 的 worktree 移除失败，改为直接删除目录：${messageOf(error)}`)
      logs.push(`worktree 移除失败，回退为目录删除：${projectPath}`)
      // 删除 worktree 目录内的 .git 链接文件后再删除目录，避免后续 git 操作命中断链
      await rm(join(projectPath, '.git'), { force: true })
      removedDirectories.push(projectPath)
    }
    // 清理主仓库中失效的 worktree 登记，避免 git worktree list 残留
    try {
      await runGit(['-C', mainRepository, 'worktree', 'prune'], mainRepository)
    } catch {
      // prune 失败不影响删除结果
    }
  }

  await rm(workspacePath, { recursive: true, force: true, maxRetries: 3 })
  logs.push(`已删除工作区目录：${workspacePath}`)
  logs.push('保留本地分支与远程分支，未执行 git push 或分支删除。')

  return {
    name,
    path: workspacePath,
    removedWorktrees,
    removedDirectories,
    logs,
    warnings,
  }
}

/**
 * 判断未知错误是否为指定 code 的 Node 异常。
 * @param error 捕获到的错误
 * @param code 目标错误码
 */
function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code
}

/**
 * 把未知错误转成可读文本。
 * @param error 捕获到的错误
 * @returns 错误信息字符串
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断值是否为普通对象。
 * @param value 任意值
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
