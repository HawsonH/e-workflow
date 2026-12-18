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
try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw '未找到 Git，请先安装 Git for Windows。' }
  $node = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node) { throw '未找到 Node.js，请先安装 Node.js 24 或更高版本。' }
  $nodeVersion = (& $node.Source -v).Trim()
  if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 24) { throw "Node.js $nodeVersion 版本过低，需要 24 或更高版本。" }
  $argsGit = @('-c', 'http.version=HTTP/1.1')
  if ($Proxy) {
    if ($Proxy -notmatch '^https?://[^\s/]+/?$') { throw '代理地址格式应为 http://127.0.0.1:7897' }
    $argsGit += @('-c', "http.proxy=$Proxy")
  }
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
        if ($LASTEXITCODE -ne 0) { throw '版本已更新，但本地改动无法自动合并。备份仍保存在 git stash 中；请处理冲突后再运行安装。' }
        Write-Host '本地改动已恢复，备份也继续保留。' -ForegroundColor Green
      }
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
