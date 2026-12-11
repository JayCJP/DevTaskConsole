<#
.SYNOPSIS
    为一组 Git 仓库创建「新需求工作区」：worktree + .code-workspace + npm install + graphify 建图。

.DESCRIPTION
    按固定顺序完成四件事（每步幂等，可重复执行）：
      1. 对每个仓库基于基线分支（默认 master）新建同名需求分支，并以 git worktree 检出到
         <TargetRoot>\<Workspace>\<Repo>；
      2. 在 <TargetRoot>\<Workspace>\<Workspace>.code-workspace 写入多根工作区文件；
      3+4. 在各 worktree 中并行执行 npm install 与 graphify extract . --code-only
         （npm 只写 node_modules，graphify 只读源码、写 graphify-out，两者互不冲突，
         以两个子进程同时执行，全部结束后统一汇总结果）。
         传入 -Async 时两者改为后台异步执行：脚本启动任务（输出写入
         <工作区>\.init-logs\ 日志文件）后立即结束，不等待完成——控制台初始化任务
         随之完成、弹窗可关闭，install / graphify 由后台进程继续执行。

     -Mode Add：向已存在的工作区新增仓库。阶段 1 会跳过已在 .code-workspace 中声明的
       项目，只处理新仓库；阶段 2 合并 folders；阶段 3+4 只对新仓库执行。
     -Mode Remove：从工作区移除指定仓库。移除 worktree 登记并删除项目目录，
       从 .code-workspace 的 folders 中去掉对应条目（原子写，保留其它顶层字段），
       不删除源仓库的本地分支；不执行 install / graphify。

.PARAMETER Mode
    执行模式：Create（默认，新建/补齐工作区）、Add（向已有工作区新增项目）、
    Remove（从工作区移除项目）。Remove 时 -Async 无副作用。

.PARAMETER Workspace
    工作区名，同时作为工作区目录名与默认分支名后缀（feat/<Workspace>）。支持中文及 Unicode 字符；不能是 . 或 ..、不能以点结尾或含首尾空格，且不能包含 \ / : * ? " < > | 等字符。

.PARAMETER Repos
    参与工作区的仓库名（SourceRoot 下的目录名），必填，例如 CustomerServiceSystem,supply_admin。

.PARAMETER Branch
    各仓库新建的分支名，默认 feat/<Workspace>。

.PARAMETER BaseBranch
    基线分支，默认 master。

.PARAMETER SourceRoot
    源仓库根目录，默认 D:\workfile。

.PARAMETER TargetRoot
    工作区根目录，默认 D:\test-blanch。

.PARAMETER SkipInstall
    跳过 npm install 阶段。

.PARAMETER SkipGraphify
    跳过 graphify 建图阶段。

.PARAMETER DryRun
    只打印将要执行的操作，不产生任何改动。

.EXAMPLE
    pwsh -File create-workspace.ps1 -Workspace supply-cs -Repos CustomerServiceSystem,supply_admin,userlive,vzanlivemobile

.EXAMPLE
    pwsh -File create-workspace.ps1 -Workspace supply-cs -Repos supply_admin -SkipInstall -SkipGraphify -DryRun
#>
[CmdletBinding()]
param(
    # 不使用 Mandatory：非交互场景下 PowerShell 会弹交互提示甚至挂起，
    # 改为在前置校验中统一报错并打印候选仓库清单（见 Show-Usage）
    [Parameter(Position = 0)]
    [string]$Workspace,

    [Parameter(Position = 1)]
    [string[]]$Repos,

    [ValidateSet('Create', 'Add', 'Remove')]
    [string]$Mode = 'Create',

    [string]$Branch,
    [string]$BaseBranch = 'master',
    [string]$SourceRoot = 'D:\workfile',
    [string]$TargetRoot = 'D:\test-blanch',
    [switch]$SkipInstall,
    [switch]$SkipGraphify,
    [switch]$DryRun,

    # install / graphify 转后台异步执行：脚本只负责启动（输出写日志文件）后立即返回，
    # 不等待两者完成。控制台调用方据此让初始化任务在 worktree + 工作区文件完成后即结束，
    # 前端弹窗即可关闭；install / graphify 由脱离脚本的后台进程继续执行。
    [switch]$Async
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Branch)) { $Branch = "feat/$Workspace" }

#region 输出辅助

<#
.SYNOPSIS  打印阶段标题。
.PARAMETER Message  标题文本
#>
function Write-Step {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

<#
.SYNOPSIS  打印普通信息。
.PARAMETER Message  信息文本
#>
function Write-Info {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "    $Message"
}

<#
.SYNOPSIS  打印警告。
.PARAMETER Message  警告文本
#>
function Write-Warn {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "!!  $Message" -ForegroundColor Yellow
}

<#
.SYNOPSIS  打印错误。
.PARAMETER Message  错误文本
#>
function Write-Err {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "xx  $Message" -ForegroundColor Red
}

#endregion

#region 执行辅助

<#
.SYNOPSIS
    启动一个子进程任务（不等待），供多个任务并行执行。
.DESCRIPTION
    以 System.Diagnostics.Process 启动子进程，stdout/stderr 用 ReadToEndAsync
    异步缓存（避免双管道写满死锁），调用方在全部任务启动后统一 WaitForExit。
    FileName 必须是带扩展名的可执行文件完整路径：UseShellExecute=$false 下
    Windows 不会解析 PATH 中的无扩展名 shim（nvm 的 npm 即是这种），
    因此 npm 需经 cmd.exe /c 调用，graphify 用 (Get-Command graphify).Source。
.PARAMETER FileName  可执行文件完整路径。
.PARAMETER Arguments 参数数组（ArgumentList 逐项传递，不经 shell 再解析）。
.PARAMETER WorkingDirectory  子进程工作目录。
.OUTPUTS
    PSCustomObject：Process（Process 对象）、OutputTask / ErrorTask（Task[string]）。
#>
function Start-ChildTask {
    param(
        [Parameter(Mandatory = $true)][string]$FileName,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    $psi = [System.Diagnostics.ProcessStartInfo]::new($FileName)
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    foreach ($a in $Arguments) { $psi.ArgumentList.Add($a) }

    $process = [System.Diagnostics.Process]::Start($psi)
    return [pscustomobject]@{
        Process    = $process
        OutputTask = $process.StandardOutput.ReadToEndAsync()
        ErrorTask  = $process.StandardError.ReadToEndAsync()
    }
}

<#
.SYNOPSIS
    启动一个脱离脚本运行的后台任务（不等待，进程独立于脚本生命周期）。
.DESCRIPTION
    为任务生成一个一次性 .cmd 包装脚本（内部完成 cd、命令执行与输出重定向到日志文件），
    再经 Start-Process cmd.exe 启动：脚本（及其父进程 pwsh）退出后任务仍继续执行。
    用包装脚本而非直接 ArgumentList 拼接：路径含空格时的引号转义在 cmd 内完全可控。
    同时写 <日志>.running 占位标记，任务结束后由包装脚本自行删除；
    再次运行脚本时据此识别「后台任务仍在跑」，避免对同一目录并发执行 npm/graphify。
.PARAMETER Command  命令名或完整路径（npm 传 'npm'，graphify 传完整 exe 路径）。
.PARAMETER Arguments  命令参数数组。
.PARAMETER WorkingDirectory  任务工作目录（worktree 根）。
.PARAMETER LogFile  任务输出日志文件（.cmd 包装脚本生成在其旁：<LogFile>.cmd）。
.OUTPUTS
    无。
#>
function Start-BackgroundTask {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$LogFile
    )

    $wrapper = "$LogFile.cmd"
    $runningMarker = "$LogFile.running"
    $quotedCommand = if ($Command -match '\s') { "`"$Command`"" } else { $Command }
    $lines = @(
        '@echo off',
        "cd /d `"$WorkingDirectory`"",
        "call $quotedCommand $($Arguments -join ' ') > `"$LogFile`" 2>&1",
        "del /q `"$runningMarker`""
    )
    Set-Content -LiteralPath $wrapper -Value ($lines -join "`r`n") -Encoding Ascii
    New-Item -ItemType File -Path $runningMarker -Force | Out-Null
    Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$wrapper`"") -WindowStyle Hidden
}

<#
.SYNOPSIS
    等待并行子任务结束，带标签回放其全部输出，返回退出码。
.DESCRIPTION
    输出在进程结束后按 stdout → stderr 顺序整段回放并加 [标签] 前缀，
    而非实时流式：并行任务的原始输出交错混排不可读，顺序回放是刻意取舍。
.PARAMETER Task   Start-ChildTask 返回的任务对象。
.PARAMETER Label  输出前缀标签（如 <仓库>/install）。
.OUTPUTS
    System.Int32 退出码。
#>
function Wait-ChildTask {
    param(
        [Parameter(Mandatory = $true)][object]$Task,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $Task.Process.WaitForExit()
    foreach ($line in @("$($Task.OutputTask.Result)" -split "`r?`n" | Where-Object { $_ -ne '' })) {
        Write-Info "[$Label] $line"
    }
    foreach ($line in @("$($Task.ErrorTask.Result)" -split "`r?`n" | Where-Object { $_ -ne '' })) {
        Write-Info "[$Label] $line"
    }
    return [int]$Task.Process.ExitCode
}

<#
.SYNOPSIS
    执行 git 子命令，返回标准输出、标准错误与退出码。
.DESCRIPTION
    不使用 2>&1：在 $ErrorActionPreference='Stop' 下，git 写 stderr（如 warning、
    "fatal:" 之外的提示）会被 PowerShell 转成 NativeCommandError 而中断脚本，
    造成「命令成功但脚本异常」。此处用 Process 对象分别收集两个流，仅以退出码判定成败。
.PARAMETER RepoPath   仓库路径（作为 git -C 参数）。
.PARAMETER Arguments  git 子命令参数数组。
.OUTPUTS
    PSCustomObject：ExitCode（退出码）、Output（stdout 行数组）、Error（stderr 行数组）。
#>
function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)][string]$RepoPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )

    if ($DryRun) {
        Write-Info "[dry-run] git -C $RepoPath $($Arguments -join ' ')"
        return [pscustomobject]@{ ExitCode = 0; Output = @(); Error = @() }
    }

    $psi = [System.Diagnostics.ProcessStartInfo]::new('git')
    $psi.WorkingDirectory = (Get-Location).Path
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    foreach ($a in @('-C', $RepoPath) + $Arguments) { $psi.ArgumentList.Add($a) }

    $p = [System.Diagnostics.Process]::Start($psi)
    $stdout = $p.StandardOutput.ReadToEnd()
    $stderr = $p.StandardError.ReadToEnd()
    $p.WaitForExit()

    return [pscustomobject]@{
        ExitCode = $p.ExitCode
        Output   = @($stdout -split "`r?`n" | Where-Object { $_ -ne '' })
        Error    = @($stderr -split "`r?`n" | Where-Object { $_ -ne '' })
    }
}

<#
.SYNOPSIS
    判断路径是否已被注册为指定仓库的 worktree。
.PARAMETER RepoPath      源仓库路径。
.PARAMETER WorktreePath  待判定的 worktree 路径。
.OUTPUTS
    System.Boolean 已注册返回 $true。
#>
function Test-WorktreeRegistered {
    param(
        [Parameter(Mandatory = $true)][string]$RepoPath,
        [Parameter(Mandatory = $true)][string]$WorktreePath
    )

    # DryRun 下必须照常探测：否则重复 DryRun 永远显示「将新建」，与真实执行结果不符。
    # 因此这里直接调 git，不走 Invoke-Git（其 DryRun 分支不返回真实输出）。
    $normalized = ($WorktreePath -replace '\\', '/').TrimEnd('/')
    $list = @(& git -C $RepoPath worktree list --porcelain 2>$null)
    foreach ($line in $list) {
        if ($line -like 'worktree *') {
            $p = ($line.Substring('worktree '.Length).Trim() -replace '\\', '/').TrimEnd('/')
            if ($p -eq $normalized) { return $true }
        }
    }
    return $false
}

<#
.SYNOPSIS
    判断本地分支是否已存在。
.PARAMETER RepoPath  源仓库路径。
.PARAMETER Branch    分支名。
.OUTPUTS
    System.Boolean 存在返回 $true。
#>
function Test-LocalBranch {
    param(
        [Parameter(Mandatory = $true)][string]$RepoPath,
        [Parameter(Mandatory = $true)][string]$Branch
    )

    if ($DryRun) { return $false }

    return (Invoke-Git -RepoPath $RepoPath -Arguments @('show-ref', '--verify', '--quiet', "refs/heads/$Branch")).ExitCode -eq 0
}

<#
.SYNOPSIS
    生成 .code-workspace 文件内容（tab 缩进的多根工作区 JSON）。
.PARAMETER Folders  工作区内的目录名数组（相对工作区目录）。
.OUTPUTS
    System.String JSON 文本。
#>
function New-WorkspaceFileContent {
    param([Parameter(Mandatory = $true)][string[]]$Folders)

    $blocks = ($Folders | ForEach-Object {
        "`t`t{`n`t`t`t`"path`": `"$_`"`n`t`t}"
    }) -join ",`n"

    return "{`n`t`"folders`": [`n$blocks`n`t],`n`t`"settings`": {`n`t}`n}`n"
}

<#
.SYNOPSIS
    生成工作区文件内容：已有工作区文件时合并 folders，否则新建。
.DESCRIPTION
    兼容「新建整个工作区」与「向已有工作区新增仓库」两种场景。
    合并规则：保留已有 folders 的顺序，追加本次新增目录（去重），
    并保留 settings、extensions 等所有其他顶层字段。
.PARAMETER WorkspaceFile  工作区文件路径。
.PARAMETER NewFolders     本次新增的目录名数组（相对工作区目录）。
.OUTPUTS
    System.String 合并后的 JSON 文本（tab 缩进）。
#>
function Get-MergedWorkspaceFileContent {
    param(
        [Parameter(Mandatory = $true)][string]$WorkspaceFile,
        [Parameter(Mandatory = $true)][string[]]$NewFolders
    )

    $existingFolders = @()
    $otherProps = [ordered]@{}

    if (Test-Path -LiteralPath $WorkspaceFile) {
        $raw = Get-Content -LiteralPath $WorkspaceFile -Raw -Encoding utf8
        if (-not [string]::IsNullOrWhiteSpace($raw)) {
            try {
                $json = $raw | ConvertFrom-Json -ErrorAction Stop
                if ($null -ne $json.folders) {
                    $existingFolders = @($json.folders | ForEach-Object { $_.path } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                }
                foreach ($prop in $json.PSObject.Properties) {
                    if ($prop.Name -ne 'folders') { $otherProps[$prop.Name] = $prop.Value }
                }
            }
            catch {
                Write-Warn "工作区文件解析失败，将按新建处理：$WorkspaceFile（$($_.Exception.Message)）"
                $existingFolders = @()
                $otherProps = [ordered]@{}
            }
        }
    }

    $mergedFolders = @()
    foreach ($folder in @($existingFolders + $NewFolders)) {
        if ($mergedFolders -notcontains $folder) { $mergedFolders += $folder }
    }

    $out = [ordered]@{}
    $out['folders'] = @($mergedFolders | ForEach-Object { [pscustomobject]@{ path = $_ } })
    foreach ($key in $otherProps.Keys) { $out[$key] = $otherProps[$key] }

    $text = ConvertTo-Json -InputObject $out -Depth 20
    # ConvertTo-Json 默认输出 2 空格缩进，转换为 tab 缩进以与既有约定保持一致
    $text = [regex]::Replace($text, '(?m)^( +)', { param($match) "`t" * [int]($match.Value.Length / 2) })
    if (-not $text.EndsWith("`n")) { $text += "`n" }

    return $text
}

<#
.SYNOPSIS
    从工作区文件中移除指定目录，返回移除后的 JSON 文本。
.DESCRIPTION
    供 -Mode Remove 使用：按目录名（folders[].path 的最后一段）匹配待移除项目，
    保留其余 folders 的顺序与所有其它顶层字段（settings / extensions 等）。
    写入采用同目录临时文件 + Move-Item -Force，避免中断留下半个文件。
.PARAMETER WorkspaceFile  工作区文件路径。
.PARAMETER RemoveFolders  待移除的目录名数组（相对工作区目录）。
.OUTPUTS
    System.String 移除后的 JSON 文本（tab 缩进）。
#>
function Get-WorkspaceFileWithoutFolders {
    param(
        [Parameter(Mandatory = $true)][string]$WorkspaceFile,
        [Parameter(Mandatory = $true)][string[]]$RemoveFolders
    )

    $existingFolders = @()
    $otherProps = [ordered]@{}
    if (Test-Path -LiteralPath $WorkspaceFile) {
        $raw = Get-Content -LiteralPath $WorkspaceFile -Raw -Encoding utf8
        if (-not [string]::IsNullOrWhiteSpace($raw)) {
            try {
                $json = $raw | ConvertFrom-Json -ErrorAction Stop
                if ($null -ne $json.folders) {
                    $existingFolders = @($json.folders | ForEach-Object { $_.path } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                }
                foreach ($prop in $json.PSObject.Properties) {
                    if ($prop.Name -ne 'folders') { $otherProps[$prop.Name] = $prop.Value }
                }
            }
            catch {
                Write-Err "工作区文件解析失败，拒绝移除：$WorkspaceFile（$($_.Exception.Message)）"
                return $null
            }
        }
    }

    $kept = @()
    foreach ($folder in $existingFolders) {
        $leaf = Split-Path -Leaf $folder
        if ($RemoveFolders -contains $leaf) { continue }
        $kept += $folder
    }

    $out = [ordered]@{}
    $out['folders'] = @($kept | ForEach-Object { [pscustomobject]@{ path = $_ } })
    foreach ($key in $otherProps.Keys) { $out[$key] = $otherProps[$key] }

    $text = ConvertTo-Json -InputObject $out -Depth 20
    $text = [regex]::Replace($text, '(?m)^( +)', { param($match) "`t" * [int]($match.Value.Length / 2) })
    if (-not $text.EndsWith("`n")) { $text += "`n" }
    return $text
}

<#
.SYNOPSIS
    移除单个项目的 worktree 与目录（保留源仓库本地分支）。
.DESCRIPTION
    与 registry.ts 的删除语义一致：通过 .git 文件里的 gitdir 向上三级找到主仓库，
    执行 git worktree remove --force 与 worktree prune；失败时回退为删除 .git 链接后删目录。
    绝不执行 git branch -d / -D。
.PARAMETER ProjectPath  工作区内的项目目录。
.OUTPUTS
    System.String 结果标记：removed（worktree 已移除）、directory（仅删目录）、
    skipped（目录不存在/非 worktree）、failed（移除失败）。
#>
function Remove-ProjectWorktree {
    param([Parameter(Mandatory = $true)][string]$ProjectPath)

    if (-not (Test-Path -LiteralPath $ProjectPath)) { return 'skipped' }

    $gitFile = Join-Path $ProjectPath '.git'
    $gitDir = $null
    $isWorktree = $false
    if (Test-Path -LiteralPath $gitFile -PathType Leaf) {
        $line = Get-Content -LiteralPath $gitFile -TotalCount 1
        if ($line -like 'gitdir:*') {
            $candidate = $line.Substring('gitdir:'.Length).Trim()
            $gitDir = if ([IO.Path]::IsPathRooted($candidate)) { $candidate } else { [IO.Path]::GetFullPath((Join-Path $ProjectPath $candidate)) }
            $isWorktree = $true
        }
    }

    if ($isWorktree -and $gitDir) {
        $mainRepository = [IO.Path]::GetFullPath((Join-Path $gitDir '..', '..', '..'))
        $code = (Invoke-Git -RepoPath $mainRepository -Arguments @('worktree', 'remove', '--force', $ProjectPath)).ExitCode
        if ($code -eq 0) {
            Invoke-Git -RepoPath $mainRepository -Arguments @('worktree', 'prune') | Out-Null
            return 'removed'
        }
        Write-Warn "[$ProjectPath] worktree 移除失败（exit=$code），回退为删除目录"
    }
    elseif (Test-Path -LiteralPath $gitFile) {
        Write-Warn "[$ProjectPath] 不是 worktree 检出，仅删除目录（不影响源仓库）"
    }

    Remove-Item -LiteralPath $gitFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ProjectPath -Recurse -Force -ErrorAction Stop
    return 'directory'
}

<#
.SYNOPSIS
    列出源仓库根目录下的候选仓库（含 .git 的目录）。
.DESCRIPTION
    用于在缺少仓库清单时给出候选，避免调用方凭空猜测参与仓库。
.PARAMETER Root  源仓库根目录。
.OUTPUTS
    System.String[] 仓库目录名（升序）。
#>
function Get-CandidateRepos {
    param([Parameter(Mandatory = $true)][string]$Root)

    if (-not (Test-Path -LiteralPath $Root)) { return @() }

    return @(
        Get-ChildItem -LiteralPath $Root -Directory -Force -ErrorAction SilentlyContinue |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName '.git') } |
            Select-Object -ExpandProperty Name |
            Sort-Object
    )
}

<#
.SYNOPSIS
    打印用法与候选仓库清单（参数缺失或仓库名不存在时调用）。
.DESCRIPTION
    输出 -Workspace / -Repos 用法以及 -SourceRoot 下全部候选仓库，供调用方与用户确认。
.OUTPUTS
    无（直接输出到控制台）。
#>
function Show-Usage {
    Write-Host ''
    Write-Host '用法：' -ForegroundColor Cyan
    Write-Host '  pwsh -File create-workspace.ps1 -Workspace <工作区名> -Repos <仓库1,仓库2> [选项]'
    Write-Host ''
    Write-Host "候选仓库（$SourceRoot 下的 git 仓库，必须与用户确认后再传入，不要猜测）：" -ForegroundColor Cyan

    $candidates = Get-CandidateRepos -Root $SourceRoot
    if ($candidates.Count -eq 0) {
        Write-Host '  （未发现 git 仓库，请检查 -SourceRoot）'
    }
    else {
        foreach ($c in $candidates) { Write-Host "  - $c" }
    }
    Write-Host ''
}

#endregion

#region 前置校验

# 缺参防呆：仓库清单必须由用户显式提供，脚本绝不自行猜测
# （按工作区名猜仓库会创建出残缺工作区，属于必须避免的静默错误）
if ([string]::IsNullOrWhiteSpace($Workspace) -or -not $Repos -or @($Repos).Count -eq 0) {
    Write-Err '缺少必填参数：-Workspace 与 -Repos 都必须显式指定'
    Write-Warn '用户未提供仓库清单时，应先向用户确认参与仓库，不要根据工作区名猜测'
    Show-Usage
    exit 1
}

# Repos 兼容两种传参形态：
#   1) 数组：& script.ps1 -Repos @('a','b')          —— 推荐
#   2) 逗号串：pwsh -File script.ps1 -Repos a,b      —— -File 模式下 PowerShell 不会拆分逗号，
#      整个 "a,b" 会作为单个字符串传入，此处统一按逗号拆开，避免被当成不存在的仓库名。
$Repos = @($Repos |
    ForEach-Object { $_ -split ',' } |
    ForEach-Object { $_.Trim() } |
    Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
    Select-Object -Unique)

# 工作区名允许中文及其它 Unicode 字符，但排除 Windows 目录名非法字符、控制字符与相对路径段
if ($Workspace -eq '.' -or $Workspace -eq '..' -or $Workspace.EndsWith('.') -or
    $Workspace -ne $Workspace.Trim() -or $Workspace -match '[\\/:*?"<>|]' -or
    $Workspace -match '[\u0000-\u001f\u007f]') {
    Write-Err "工作区名不合法：$Workspace（不能是 . 或 ..、不能以点结尾或含首尾空格，且不能包含 \ / : * ? `" < > | 等字符）"
    exit 1
}

# 仓库名必须是不含路径分隔符与相对段的单个目录名，否则 Remove 模式可能删除工作区外目录
$invalidRepos = @($Repos | Where-Object { $_ -notmatch '^[A-Za-z0-9._-]+$' -or $_ -eq '.' -or $_ -eq '..' })
if ($invalidRepos.Count -gt 0) {
    Write-Err "仓库名不合法：$($invalidRepos -join ', ')（仅允许字母、数字、点、下划线、连字符，且不能是 . 或 ..）"
    exit 1
}

$workspaceRoot = Join-Path $TargetRoot $Workspace
$workspaceFile = Join-Path $workspaceRoot "$Workspace.code-workspace"

Write-Step '工作区参数'
Write-Info "工作区名    : $Workspace"
Write-Info "执行模式    : $Mode"
Write-Info "工作区目录  : $workspaceRoot"
Write-Info "分支        : $Branch（基于 $BaseBranch）"
Write-Info "源仓库根目录: $SourceRoot"
Write-Info "仓库清单    : $($Repos -join ', ')"
if ($DryRun) { Write-Warn 'DryRun 模式：只打印操作，不产生改动' }

if ($Mode -eq 'Remove') {
    # Remove 只操作已有工作区，不要求源目录存在（源仓库可能已迁移）
    if (-not (Test-Path -LiteralPath $workspaceRoot)) {
        Write-Err "工作区不存在：$workspaceRoot"
        exit 1
    }
    if (-not (Test-Path -LiteralPath $workspaceFile)) {
        Write-Err "工作区文件不存在：$workspaceFile"
        exit 1
    }
}
else {
    if (-not (Test-Path -LiteralPath $SourceRoot)) {
        Write-Err "源仓库根目录不存在：$SourceRoot"
        exit 1
    }

    # 仓库名存在性先整体校验（fail fast）：避免部分成功、留下残缺工作区
    $missingRepos = @($Repos | Where-Object { -not (Test-Path -LiteralPath (Join-Path $SourceRoot $_)) })
    if ($missingRepos.Count -gt 0) {
        Write-Err "以下仓库在 $SourceRoot 下不存在：$($missingRepos -join ', ')"
        Show-Usage
        exit 1
    }

    if (-not $DryRun) {
        if (-not (Test-Path -LiteralPath $workspaceRoot)) {
            New-Item -ItemType Directory -Path $workspaceRoot -Force | Out-Null
            Write-Info "已创建目录：$workspaceRoot"
        }
        elseif (-not (Test-Path -LiteralPath $workspaceFile)) {
            $existing = @(Get-ChildItem -LiteralPath $workspaceRoot -Force -ErrorAction SilentlyContinue)
            if ($existing.Count -gt 0) {
                Write-Warn "$workspaceRoot 已存在且非空，但仍将继续（幂等处理，不会删除既有内容）"
            }
        }
    }
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Err 'git 不可用，请先安装并加入 PATH'
    exit 1
}

$hasGraphify = [bool](Get-Command graphify -ErrorAction SilentlyContinue)
if (-not $SkipGraphify -and $hasGraphify) {
    # 仅探测 PATH 不够：nvm 的 sh shim、损坏安装等情况下 command 存在但执行必然失败。
    # 建图单仓可达数分钟，提前自检可避免在阶段 4 才暴露问题。
    graphify --version *> $null
    $gvExit = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
    if ($gvExit -ne 0) {
        Write-Warn "graphify 可执行但自检失败（graphify --version exit=$gvExit），建图阶段将跳过"
        $hasGraphify = $false
    }
}
elseif (-not $SkipGraphify -and -not $hasGraphify) {
    Write-Warn 'graphify 不在 PATH 中，建图阶段将跳过'
}

#endregion

#region -Mode Remove：移除工作区中的指定项目

if ($Mode -eq 'Remove') {
    Write-Step '移除项目'
    $removeRows = @()
    $actuallyRemoved = @()

    foreach ($repo in $Repos) {
        $projectPath = Join-Path $workspaceRoot $repo
        $row = [pscustomobject]@{
            Repo     = $repo
            Worktree = 'skip'
            Branch   = ''
            Install  = '-'
            Graphify = '-'
            Note     = ''
        }

        if (-not (Test-Path -LiteralPath $projectPath)) {
            Write-Info "[$repo] 项目目录不存在，跳过（$projectPath）"
            $row.Note = '目录不存在'
            $removeRows += $row
            continue
        }

        if ($DryRun) {
            Write-Info "[dry-run] 移除 worktree 并删除目录：$projectPath"
            Write-Info "[dry-run] 从工作区文件移除 folder：$repo"
            $row.Note = 'dry-run'
            $removeRows += $row
            continue
        }

        # 先记录当前分支用于汇总展示（不删除该分支）
        $branchLine = @(& git -C $projectPath rev-parse --abbrev-ref HEAD 2>$null | Select-Object -First 1)
        $row.Branch = if ($branchLine) { $branchLine[0] } else { '' }

        try {
            $result = Remove-ProjectWorktree -ProjectPath $projectPath
            $row.Worktree = if ($result -eq 'removed') { 'ok' } else { 'skip' }
            $row.Note = $result
            if ($result -eq 'removed' -or $result -eq 'directory') { $actuallyRemoved += $repo }
            Write-Info "[$repo] 已移除（$result），本地分支保留"
        }
        catch {
            Write-Err "[$repo] 移除失败：$($_.Exception.Message)"
            $row.Worktree = 'fail'
            $row.Note = $_.Exception.Message
        }
        $removeRows += $row
    }

    if ($actuallyRemoved.Count -gt 0 -and -not $DryRun) {
        $newContent = Get-WorkspaceFileWithoutFolders -WorkspaceFile $workspaceFile -RemoveFolders $actuallyRemoved
        if ($null -eq $newContent) { exit 1 }
        $tempFile = "$workspaceFile.tmp"
        Set-Content -LiteralPath $tempFile -Value $newContent -Encoding utf8 -NoNewline
        Move-Item -LiteralPath $tempFile -Destination $workspaceFile -Force
        Write-Info "已从工作区文件移除 folders：$($actuallyRemoved -join ', ')"
    }

    Write-Step '执行汇总'
    $removeRows | Format-Table -AutoSize Repo, Worktree, Branch, Install, Graphify, Note | Out-String | Write-Host

    $failed = @($removeRows | Where-Object { $_.Worktree -eq 'fail' })
    if ($failed.Count -gt 0) {
        Write-Err "存在失败项：$($failed.Repo -join ', ')"
        exit 1
    }
    Write-Info "打开工作区：$workspaceFile"
    exit 0
}

#endregion

#region 阶段 1：创建 worktree

Write-Step "阶段 1/4：创建 git worktree（分支 $Branch）"

$results = @()

# -Mode Add：工作区已声明的项目视为幂等跳过，只对新增仓库建 worktree
$existingProjectNames = @()
if ($Mode -eq 'Add' -and (Test-Path -LiteralPath $workspaceFile)) {
    try {
        $existingJson = Get-Content -LiteralPath $workspaceFile -Raw -Encoding utf8 | ConvertFrom-Json
        if ($null -ne $existingJson.folders) {
            $existingProjectNames = @($existingJson.folders | ForEach-Object { Split-Path -Leaf $_.path })
        }
    }
    catch {
        Write-Warn "工作区文件解析失败，Add 模式将不做去重：$workspaceFile（$($_.Exception.Message)）"
    }
}

foreach ($repo in $Repos) {
    if ($Mode -eq 'Add' -and $existingProjectNames -contains $repo) {
        Write-Info "[$repo] 已在工作区中声明，跳过（Add 模式）"
        continue
    }
    $src = Join-Path $SourceRoot $repo
    $dst = Join-Path $workspaceRoot $repo
    $row = [pscustomobject]@{
        Repo     = $repo
        Worktree = 'fail'
        Branch   = ''
        Install  = '未执行'
        Graphify = '未执行'
        Note     = ''
    }

    if (-not (Test-Path -LiteralPath $src)) {
        Write-Err "[$repo] 源仓库目录不存在：$src"
        $row.Note = '源目录不存在'
        $results += $row
        continue
    }

    $isRepo = Invoke-Git -RepoPath $src -Arguments @('rev-parse', '--is-inside-work-tree')
    if ($isRepo.ExitCode -ne 0) {
        Write-Err "[$repo] 不是 git 仓库：$src"
        $row.Note = '非 git 仓库'
        $results += $row
        continue
    }

    # 基线分支必须存在，避免基于不存在的分支创建 worktree
    $baseOk = Invoke-Git -RepoPath $src -Arguments @('rev-parse', '--verify', '--quiet', $BaseBranch)
    if ($baseOk.ExitCode -ne 0) {
        Write-Err "[$repo] 基线分支不存在：$BaseBranch"
        $row.Note = "缺少基线分支 $BaseBranch"
        $results += $row
        continue
    }

    # 目标目录已是 worktree：幂等跳过
    if ((Test-Path -LiteralPath $dst) -and (Test-WorktreeRegistered -RepoPath $src -WorktreePath $dst)) {
        Write-Info "[$repo] worktree 已存在，跳过创建（$dst）"
        $row.Worktree = 'skip'
        $row.Note = '已存在'
    }
    elseif (Test-Path -LiteralPath $dst) {
        Write-Err "[$repo] 目标目录已存在且不是本仓库的 worktree：$dst"
        $row.Note = '目标目录被占用'
        $results += $row
        continue
    }
    else {
        if (Test-LocalBranch -RepoPath $src -Branch $Branch) {
            Write-Info "[$repo] 复用已存在分支 $Branch"
            $code = (Invoke-Git -RepoPath $src -Arguments @('worktree', 'add', $dst, $Branch)).ExitCode
        }
        else {
            Write-Info "[$repo] 新建分支 $Branch（基于 $BaseBranch）"
            $code = (Invoke-Git -RepoPath $src -Arguments @('worktree', 'add', '-b', $Branch, $dst, $BaseBranch)).ExitCode
        }

        if ($code -ne 0) {
            Write-Err "[$repo] worktree 创建失败（exit=$code）"
            $row.Note = 'worktree 创建失败'
            $results += $row
            continue
        }
        $row.Worktree = if ($DryRun) { 'dry-run' } else { 'ok' }
    }

    # 记录 worktree 实际所在分支（含 skip 情况），供末尾校验与汇总展示
    if (-not $DryRun -and $row.Worktree -ne 'fail') {
        $row.Branch = (Invoke-Git -RepoPath $dst -Arguments @('rev-parse', '--abbrev-ref', 'HEAD')).Output -join ''
    }

    $results += $row
}

#endregion

#region 阶段 2：写入 .code-workspace

Write-Step '阶段 2/4：生成或合并多根工作区文件'

$createdRepos = @($results | Where-Object { $_.Worktree -ne 'fail' } | ForEach-Object { $_.Repo })
if ($createdRepos.Count -eq 0) {
    Write-Err '没有任何仓库的 worktree 创建成功，跳过工作区文件处理'
}
else {
    $isNewWorkspace = -not (Test-Path -LiteralPath $workspaceFile)
    $content = Get-MergedWorkspaceFileContent -WorkspaceFile $workspaceFile -NewFolders $createdRepos
    if ($DryRun) {
        $finalFolders = @((($content | ConvertFrom-Json).folders | ForEach-Object { $_.path }))
        Write-Info "[dry-run] $(if ($isNewWorkspace) { '新建' } else { '合并' })写入 $workspaceFile"
        Write-Info "[dry-run] 最终目录：$($finalFolders -join ', ')"
    }
    else {
        Set-Content -LiteralPath $workspaceFile -Value $content -Encoding utf8 -NoNewline
        Write-Info "$(if ($isNewWorkspace) { '已新建' } else { '已合并' })：$workspaceFile（本次 $($createdRepos.Count) 个目录）"
    }
}

#endregion

#region 阶段 3 + 4：npm install 与 graphify 建图（互不冲突，子进程并行执行）

Write-Step '阶段 3/4 + 4/4：npm install 与 graphify 建图（并行）'

# npm 经 cmd 调用（后台模式包装脚本内用 call；前台模式 cmd.exe /c）：
# 子进程直启 'npm' 会命中 nvm 的无扩展名 shim 导致参数错位
# graphify 取完整路径（pip 安装为带扩展名的 graphify.exe，可被直接启动；
# 若解析到非 .exe 的 shim（.bat/.cmd），前台模式降级经 cmd.exe 调用）
$graphifyCommand = $null
$graphifyArgs = @('extract', '.', '--code-only')
if ($hasGraphify) {
    $graphifyCommand = (Get-Command graphify -ErrorAction SilentlyContinue).Source
    if ($graphifyCommand -and ([IO.Path]::GetExtension($graphifyCommand) -ne '.exe')) {
        $graphifyArgs = @('/c', 'graphify', 'extract', '.', '--code-only')
        $graphifyCommand = 'cmd.exe'
    }
}

# 后台模式的日志目录（不在任何仓库内，避免污染 git status）
$logDir = Join-Path $workspaceRoot '.init-logs'
if ($Async -and -not $DryRun) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

foreach ($row in $results) {
    if ($row.Worktree -eq 'fail') { continue }
    $repo = $row.Repo
    $dst = Join-Path $workspaceRoot $repo

    # --- 判定 install 是否需要执行（沿用原跳过逻辑） ---
    $needInstall = $false
    if ($SkipInstall) {
        $row.Install = '跳过'
    }
    else {
        # 仅看 node_modules 目录存在会被中断留下的半残目录误判为「已安装」，
        # 故额外要求 node_modules/.package-lock.json（npm 安装成功才会写入）存在。
        $nm = Join-Path $dst 'node_modules'
        $nmMarker = Join-Path $nm '.package-lock.json'
        if ((Test-Path -LiteralPath $nm) -and (Test-Path -LiteralPath $nmMarker)) {
            Write-Info "[$repo] node_modules 完整，跳过"
            $row.Install = 'skip'
        }
        else {
            if (Test-Path -LiteralPath $nm) {
                Write-Warn "[$repo] node_modules 存在但缺少 .package-lock.json（上次安装可能中断），重新安装"
            }
            $needInstall = $true
        }
    }

    # --- 判定 graphify 是否需要执行 ---
    $needGraphify = $true
    if ($SkipGraphify) {
        $row.Graphify = '跳过'
        $needGraphify = $false
    }
    elseif (-not $hasGraphify) {
        $row.Graphify = '跳过'
        $needGraphify = $false
    }

    # --- 后台模式下：.running 标记存在说明后台任务仍在执行，避免并发重跑 ---
    if ($Async) {
        $installRunning = Test-Path -LiteralPath (Join-Path $logDir "$repo-install.log.running")
        $graphifyRunning = Test-Path -LiteralPath (Join-Path $logDir "$repo-graphify.log.running")
        if ($needInstall -and $installRunning) {
            Write-Info "[$repo] install 后台任务进行中，跳过启动"
            $row.Install = '后台进行中'
            $needInstall = $false
        }
        if ($needGraphify -and $graphifyRunning) {
            Write-Info "[$repo] graphify 后台任务进行中，跳过启动"
            $row.Graphify = '后台进行中'
            $needGraphify = $false
        }
    }

    if ($DryRun) {
        if ($needInstall) {
            Write-Info "[dry-run] ($dst) npm install --no-audit --no-fund --loglevel=warn$(if ($Async) { '（后台）' })"
            $row.Install = 'dry-run'
        }
        if ($needGraphify) {
            Write-Info "[dry-run] ($dst) graphify extract . --code-only$(if ($Async) { '（后台）' })"
            $row.Graphify = 'dry-run'
        }
        continue
    }

    # --- Async：启动脱离脚本的后台进程，不等待，随即进入下一仓库 ---
    if ($Async) {
        if ($needInstall) {
            Write-Info "[$repo] npm install ...（转后台执行，日志 $logDir\$repo-install.log）"
            Start-BackgroundTask -Command 'npm' `
                -Arguments @('install', '--no-audit', '--no-fund', '--loglevel=warn') `
                -WorkingDirectory $dst `
                -LogFile (Join-Path $logDir "$repo-install.log")
            $row.Install = '后台'
        }
        if ($needGraphify) {
            Write-Info "[$repo] graphify extract . --code-only ...（转后台执行，日志 $logDir\$repo-graphify.log）"
            Start-BackgroundTask -Command $graphifyCommand `
                -Arguments $graphifyArgs `
                -WorkingDirectory $dst `
                -LogFile (Join-Path $logDir "$repo-graphify.log")
            $row.Graphify = '后台'
        }
        continue
    }

    # --- 前台模式：同时启动两个子进程，npm install 与 graphify 互不冲突，并行执行 ---
    $installTask = $null
    if ($needInstall) {
        Write-Info "[$repo] npm install ...（子进程并行）"
        $installTask = Start-ChildTask -FileName 'cmd.exe' `
            -Arguments @('/c', 'npm', 'install', '--no-audit', '--no-fund', '--loglevel=warn') `
            -WorkingDirectory $dst
    }
    $graphifyTask = $null
    if ($needGraphify) {
        Write-Info "[$repo] graphify extract . --code-only ...（子进程并行）"
        $graphifyTask = Start-ChildTask -FileName $graphifyCommand `
            -Arguments $graphifyArgs `
            -WorkingDirectory $dst
    }

    # 先等两个子进程全部结束，再按 install → graphify 顺序回放输出，避免交错乱码
    foreach ($t in @($installTask, $graphifyTask) | Where-Object { $null -ne $_ }) {
        $t.Process.WaitForExit()
    }

    if ($installTask) {
        $code = Wait-ChildTask -Task $installTask -Label "$repo/install"
        if ($code -eq 0) {
            $row.Install = 'ok'
        }
        else {
            $row.Install = "fail($code)"
            Write-Err "[$repo] npm install 失败（exit=$code）"
        }
    }
    if ($graphifyTask) {
        $code = Wait-ChildTask -Task $graphifyTask -Label "$repo/graphify"
        if ($code -eq 0) {
            $row.Graphify = 'ok'
        }
        else {
            $row.Graphify = "fail($code)"
            Write-Err "[$repo] graphify 建图失败（exit=$code）"
        }
    }
}

#endregion

#region 汇总

Write-Step '执行汇总'
$results | Format-Table -AutoSize Repo, Worktree, Branch, Install, Graphify, Note | Out-String | Write-Host

<#
.SYNOPSIS
    对每个 worktree 做一次结果复核，输出结构化校验行。
.DESCRIPTION
    替代人工逐条执行 worktree list / Test-Path：检查分支名是否为预期分支、
    node_modules 是否完整、graphify-out/graph.json 是否存在。
.PARAMETER Results  阶段 1~4 累积的结果行（含 Repo / Worktree）。
.OUTPUTS
    PSCustomObject[]：Repo、BranchOk、InstallOk、GraphifyOk、Pass。
#>
function Invoke-VerifyResults {
    param([Parameter(Mandatory = $true)][object[]]$Results)

    $rows = @()
    foreach ($row in $Results) {
        if ($row.Worktree -eq 'fail') {
            $rows += [pscustomobject]@{ Repo = $row.Repo; BranchOk = '-'; InstallOk = '-'; GraphifyOk = '-'; Pass = 'fail' }
            continue
        }
        $dst = Join-Path $workspaceRoot $row.Repo
        $branchOk = $row.Branch -eq $Branch
        $installOk = (Test-Path -LiteralPath (Join-Path $dst 'node_modules')) -and
                     (Test-Path -LiteralPath (Join-Path $dst 'node_modules\.package-lock.json'))
        $graphifyOk = (Test-Path -LiteralPath (Join-Path $dst 'graphify-out\graph.json'))
        if ($SkipInstall) { $installOk = $true }
        if ($SkipGraphify -or -not $hasGraphify) { $graphifyOk = $true }

        $rows += [pscustomobject]@{
            Repo       = $row.Repo
            BranchOk   = if ($branchOk) { 'ok' } else { "fail($($row.Branch))" }
            InstallOk  = if ($installOk) { 'ok' } else { 'fail' }
            GraphifyOk = if ($graphifyOk) { 'ok' } else { 'fail' }
            Pass       = if ($branchOk -and $installOk -and $graphifyOk) { 'pass' } else { 'fail' }
        }
    }
    return $rows
}

if (-not $DryRun) {
    if ($Async) {
        # Async 模式下 install / graphify 尚在后台执行，复核必然失败，跳过并给出查看方式
        Write-Step '后台任务'
        Write-Info "npm install / graphify 已在后台执行，日志目录：$logDir"
        Write-Info '  - <仓库>-install.log / <仓库>-graphify.log：任务输出'
        Write-Info '  - 对应 .running 文件存在表示任务仍在执行；卡死时删除该文件后重跑脚本即可续跑'
        Write-Info "打开工作区：$workspaceFile"
        $verify = $null
    }
    else {
        Write-Step '结果复核'
        $verify = Invoke-VerifyResults -Results $results
        $verify | Format-Table -AutoSize Repo, BranchOk, InstallOk, GraphifyOk, Pass | Out-String | Write-Host

        if (Test-Path -LiteralPath $workspaceFile) {
            Write-Info "工作区文件：$workspaceFile"
        }

        # 提醒：npm install 会改动 lock 文件与 prepare 钩子产出的文件，属于常见副作用
        $dirtyRepos = @()
        foreach ($row in $results) {
            if ($row.Worktree -eq 'fail') { continue }
            $dst = Join-Path $workspaceRoot $row.Repo
            $status = @((Invoke-Git -RepoPath $dst -Arguments @('status', '--porcelain')).Output)
            if ($status.Count -gt 0) {
                $dirtyRepos += "$($row.Repo)($($status.Count) 项)"
                foreach ($s in $status) { Write-Info "  [$($row.Repo)] $s" }
            }
        }
        if ($dirtyRepos.Count -gt 0) {
            Write-Warn "以下 worktree 存在未提交改动（多为 npm install / husky prepare 产生），提交前请确认取舍：$($dirtyRepos -join ', ')"
        }

        Write-Info '如需生成图谱报告（社区命名），可执行：graphify cluster-only <worktree路径> --no-label'
        Write-Info "打开工作区：$workspaceFile"
    }
}

$failed = @($results | Where-Object { $_.Worktree -eq 'fail' -or $_.Install -like 'fail*' -or $_.Graphify -like 'fail*' })
# Async 模式下 $verify 为 $null（install / graphify 尚在后台，复核必然失败），
# 对其迭代取 .Pass 会抛「找不到属性 Pass」并以 exit 1 终止脚本——
# 这正是此前工作区已创建却被判失败的真正原因。只有同步模式才做结果复核。
if (-not $DryRun -and -not $Async) {
    $failedVerify = @($verify | Where-Object { $_.Pass -eq 'fail' })
    $failed = @($failed + $failedVerify | Sort-Object Repo -Unique)
}
if ($failed.Count -gt 0) {
    Write-Err "存在失败项：$($failed.Repo -join ', ')"
    exit 1
}

# Async 模式下 npm install / graphify 已在后台执行，其成败不属于「工作区创建」结果：
# 创建阶段（worktree + 工作区文件）已全部成功就必须返回 0，否则脚本末尾的
# $LASTEXITCODE 会被后台启动/日志命令的非零码污染，导致前端误判创建失败、
# 进而跳过工作区创建成功后的 TAPD 自动绑定。
exit 0

#endregion
