@echo off
setlocal
chcp 65001 >nul
set "WEBSPIDER_UPDATER=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=$env:WEBSPIDER_UPDATER; $s=[IO.File]::ReadAllText($p,[Text.Encoding]::UTF8); $i=$s.IndexOf(('# POWER'+'SHELL-BEGIN')); if($i -lt 0){throw 'Updater payload missing'}; $b=[scriptblock]::Create($s.Substring($i)); & $b @args" %*
set "result=%errorlevel%"
echo.
pause
exit /b %result%
# POWERSHELL-BEGIN
param([string]$Proxy = '', [string]$Repository = 'https://github.com/HawsonH/e-workflow.git', [string]$Target = '')
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
function Stop-Update([string]$message) { Write-Host "[错误] $message" -ForegroundColor Red; exit 1 }
function Run-Git([string[]]$arguments) {
  & git @arguments
  if ($LASTEXITCODE -ne 0) { throw "Git 操作失败：$($arguments -join ' ')" }
}
function Repair-BackupConflicts {
  $paths = @(& git -c core.quotepath=false diff --name-only --diff-filter=U)
  if ($LASTEXITCODE -ne 0) { throw '无法读取冲突文件。' }
  if ($paths.Count -eq 0) { return }
  foreach ($state in @('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply')) {
    $path = (& git rev-parse --git-path $state).Trim()
    if (Test-Path -LiteralPath $path) { throw '检测到正在进行的 Git 合并或变基，未自动修改冲突；请先完成该操作。' }
  }
  $stashes = @(& git stash list --format='%s')
  if (-not ($stashes | Where-Object { $_ -match 'webspider-auto-backup-' })) { throw '发现已有冲突，但找不到自动更新备份，未自动修改；请先检查这些冲突。' }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $backup = Join-Path $Target ".updater-backups/$stamp"
  foreach ($relative in $paths) {
    if ([IO.Path]::IsPathRooted($relative) -or $relative -match '(^|/)\.\.(/|$)' -or $relative.StartsWith('"')) { throw '冲突路径无法安全处理，备份仍保留在 Git stash 中。' }
    $source = Join-Path $Target $relative
    $saved = Join-Path $backup $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $saved) | Out-Null
    # Stage 3 is the local version from stash apply; never copy conflict markers as the user's work.
    & git checkout --theirs -- $relative 2>$null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "无法保存本地版本：$relative；备份仍在 Git stash 中。" }
    Copy-Item -LiteralPath $source -Destination $saved
    & git restore --source=HEAD --staged --worktree -- $relative
    if ($LASTEXITCODE -ne 0) { throw "无法恢复新版文件：$relative；本地版本已备份到 $saved。" }
    Write-Host "已恢复新版文件，本地版本备份：$saved" -ForegroundColor Yellow
  }
}
function Archive-OldWorkflowCopies {
  $workflowDir = Join-Path $Target 'workflows'
  if (-not (Test-Path -LiteralPath $workflowDir -PathType Container)) { return }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $backup = Join-Path $Target ".updater-backups/old-workflow-copies-$stamp"
  foreach ($file in Get-ChildItem -LiteralPath $workflowDir -File -Filter '*.json') {
    if ($file.Name -notmatch '^.+\.local-\d{8}-\d{6}-\d{3}\.json$') { continue }
    $relative = 'workflows/' + $file.Name
    $tracked = @(& git ls-files -- ":(literal)$relative")
    if ($LASTEXITCODE -ne 0) { throw "无法检查文件状态：$relative" }
    if ($tracked.Count -gt 0) { Write-Host "跳过受版本管理的文件：$relative" -ForegroundColor Yellow; continue }
    New-Item -ItemType Directory -Force -Path $backup | Out-Null
    $destination = Join-Path $backup $file.Name
    if (Test-Path -LiteralPath $destination) { throw "备份文件已存在：$destination" }
    Move-Item -LiteralPath $file.FullName -Destination $destination
    Write-Host "已移出旧工作流副本，备份在：$destination" -ForegroundColor Yellow
  }
}
function Select-Network([string]$repository, [string]$requestedProxy) {
  $base = @('-c', 'http.version=HTTP/1.1', '-c', 'http.connectTimeout=8', '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=15')
  if ($repository -notmatch '^https?://') { return ,$base }
  $candidates = New-Object 'System.Collections.Generic.List[string]'
  if ($requestedProxy) {
    if ($requestedProxy -notmatch '^https?://[^\s/]+/?$') { throw '代理地址格式应为 http://127.0.0.1:7897' }
    $candidates.Add($requestedProxy)
  } else {
    # The empty candidate lets Git use its current settings, environment and VPN/TUN routes.
    $candidates.Add('')
    try {
      $destination = [Uri]$repository
      $systemProxy = [Net.WebRequest]::DefaultWebProxy
      if ($systemProxy -and -not $systemProxy.IsBypassed($destination)) {
        $address = $systemProxy.GetProxy($destination)
        if ($address -and $address.AbsoluteUri -ne $destination.AbsoluteUri -and $address.Scheme -in @('http', 'https')) { $candidates.Add($address.AbsoluteUri.TrimEnd('/')) }
      }
    } catch { }
    foreach ($port in @(7897, 7890, 7899, 17897, 10809, 10808, 1080)) {
      $tcp = New-Object Net.Sockets.TcpClient
      try {
        $connect = $tcp.BeginConnect('127.0.0.1', $port, $null, $null)
        if ($connect.AsyncWaitHandle.WaitOne(250) -and $tcp.Connected) { $tcp.EndConnect($connect); $candidates.Add("http://127.0.0.1:$port") }
      } catch { } finally { $tcp.Close() }
    }
  }
  $seen = @{}
  foreach ($candidate in $candidates) {
    if ($seen.ContainsKey($candidate)) { continue }; $seen[$candidate] = $true
    $testArgs = $base
    if ($candidate) { $testArgs += @('-c', "http.proxy=$candidate") }
    Write-Host $(if ($candidate) { '正在检测本机代理连接...' } else { '正在检测当前 VPN 和网络连接...' })
    $previousPrompt = $env:GIT_TERMINAL_PROMPT
    try {
      $env:GIT_TERMINAL_PROMPT = '0'
      & git @testArgs ls-remote --exit-code $repository 'refs/heads/main' *> $null
      $ok = $LASTEXITCODE -eq 0
    } finally { $env:GIT_TERMINAL_PROMPT = $previousPrompt }
    if ($ok) {
      if ($candidate) { $env:HTTP_PROXY = $candidate; $env:HTTPS_PROXY = $candidate; Write-Host '已连接本机代理。' -ForegroundColor Green }
      else { Write-Host '当前网络可访问 GitHub。' -ForegroundColor Green }
      return ,$testArgs
    }
  }
  throw '无法通过当前 VPN、系统代理或检测到的本机代理连接 GitHub。请检查 VPN 连接、节点和仓库访问权限后重试。'
}
try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw '未找到 Git，请先安装 Git for Windows。' }
  $node = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node) { throw '未找到 Node.js，请先安装 Node.js 24 或更高版本。' }
  $nodeVersion = (& $node.Source -v).Trim()
  if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 24) { throw "Node.js $nodeVersion 版本过低，需要 24 或更高版本。" }
  $argsGit = Select-Network $Repository $Proxy
  $scriptDir = Split-Path -Parent $env:WEBSPIDER_UPDATER
  if (-not $Target) {
    if (Test-Path -LiteralPath (Join-Path $scriptDir '.git')) { $Target = $scriptDir }
    else { $Target = Join-Path $scriptDir 'e-workflow' }
  }
  $Target = [IO.Path]::GetFullPath($Target)
  if (-not (Test-Path -LiteralPath $Target)) {
    Write-Host "正在下载项目到 $Target ..." -ForegroundColor Cyan
    Run-Git ($argsGit + @('clone', '--branch', 'main', '--single-branch', '--', $Repository, $Target))
  } else {
    if (-not (Test-Path -LiteralPath (Join-Path $Target '.git'))) { throw "目标目录已存在但不是 Git 项目：$Target。请换一个空位置，避免覆盖文件。" }
    Push-Location -LiteralPath $Target
    try {
      $branch = (& git branch --show-current).Trim()
      if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') { throw '项目不在 main 分支，已停止更新；请先切回 main。' }
      $remote = (& git remote get-url origin).Trim()
      if ($LASTEXITCODE -ne 0 -or $remote.TrimEnd('/') -ne $Repository.TrimEnd('/')) { throw '项目 origin 不是预期的 GitHub 仓库，已停止更新。' }
      $health = $null
      try { $req = [Net.WebRequest]::Create('http://127.0.0.1:8787/api/health'); $req.Proxy = $null; $req.Timeout = 1500; $res = $req.GetResponse(); $res.Close(); $health = $true } catch { }
      if ($health) { throw '工作台仍在运行。请先停止控制台，避免更新时中断任务或覆盖正在保存的内容。' }
      Repair-BackupConflicts
      Write-Host '正在获取 GitHub 最新版本...' -ForegroundColor Cyan
      Run-Git ($argsGit + @('fetch', 'origin', 'main'))
      & git merge-base --is-ancestor HEAD FETCH_HEAD
      if ($LASTEXITCODE -ne 0) { throw '本地提交与远端有分歧，已停止更新；本地内容未修改。' }
      $changed = @(& git status --porcelain --untracked-files=all)
      if ($LASTEXITCODE -ne 0) { throw '无法读取本地改动。' }
      $saved = $false
      if ($changed.Count -gt 0) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
        Write-Host "正在自动保存本地改动：webspider-auto-backup-$stamp" -ForegroundColor Yellow
        Run-Git @('stash', 'push', '--include-untracked', '-m', "webspider-auto-backup-$stamp")
        $saved = $true
        Write-Host '本地改动已保存在 Git stash；不会上传到 GitHub。' -ForegroundColor Yellow
        Write-Host '更新后可以用 git stash list 查看，需要时再恢复。' -ForegroundColor Yellow
      }
      Run-Git @('merge', '--ff-only', 'FETCH_HEAD')
      if ($saved) {
        Write-Host '正在恢复本地工作流和其他改动...' -ForegroundColor Cyan
        & git stash apply --index 'stash@{0}'
        if ($LASTEXITCODE -ne 0) {
          Repair-BackupConflicts
          $remaining = @(& git diff --name-only --diff-filter=U)
          if ($LASTEXITCODE -ne 0 -or $remaining.Count -gt 0) { throw '仍有未解决的冲突；本地备份保留在 Git stash 中。' }
        }
        Write-Host '本地改动已恢复，备份也继续保留。' -ForegroundColor Green
      }
      # The currently running script was loaded before the pull. Use the newly fetched
      # cleanup function in this same run, so updater fixes take effect immediately.
      $newUpdater = Join-Path $Target '一键更新项目.bat'
      if (Test-Path -LiteralPath $newUpdater -PathType Leaf) {
        $newSource = [IO.File]::ReadAllText($newUpdater, [Text.Encoding]::UTF8)
        $first = $newSource.IndexOf('function Archive-OldWorkflowCopies {')
        $last = if ($first -ge 0) { $newSource.IndexOf('function Select-Network(', $first) } else { -1 }
        if ($first -ge 0 -and $last -gt $first) {
          . ([scriptblock]::Create($newSource.Substring($first, $last - $first)))
        }
      }
      Archive-OldWorkflowCopies
    } finally { Pop-Location }
  }
  Push-Location -LiteralPath $Target
  try {
    Write-Host '正在安装依赖并构建前端...' -ForegroundColor Cyan
    $install = Join-Path $Target 'scripts/install.ps1'
    if (-not (Test-Path -LiteralPath $install)) { throw '项目缺少安装脚本。' }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $install -SkipBrowser
    if ($LASTEXITCODE -ne 0) { throw '项目已下载，但依赖安装或前端构建失败，请查看上方错误。' }
  } finally { Pop-Location }
  Write-Host "完成。项目位置：$Target" -ForegroundColor Green
  Write-Host '双击项目中的“启动控制台.bat”即可启动。' -ForegroundColor Green
} catch { Stop-Update $_.Exception.Message }
