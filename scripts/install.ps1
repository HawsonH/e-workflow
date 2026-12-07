# 一键安装/更新依赖：装 npm 包，装 Playwright 的 Chromium，构建一次前端。
# 项目第一次拿到手，或者 package.json 变了之后，跑一次这个就够了。
# -SkipBrowser 跳过下载 Chromium（已经有 Edge/Chrome，或者只用轻量抓取任务时可以跳过）。
param(
  [switch]$SkipBrowser
)

. (Join-Path $PSScriptRoot 'common.ps1')
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

# 1. Node：和 start.ps1 用一样的方式找，版本要求一致。
$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) {
  foreach ($c in "$env:ProgramFiles\nodejs\node.exe", 'D:\Program Files\nodejs\node.exe') {
    if (Test-Path -LiteralPath $c) { $node = $c; break }
  }
}
if (-not $node) { Fail '找不到 Node.js，请先安装 Node 24 或更新版本（https://nodejs.org）。' }
$ver = (& $node -v).Trim()
if ([int]($ver.TrimStart('v').Split('.')[0]) -lt 24) { Fail "Node 版本是 $ver，需要 24 或更新版本。" }
Write-Host "Node $ver，没问题。" -ForegroundColor Green

# 2. 装依赖：有 pnpm 就用 pnpm（项目用它锁的版本最准），没有就用 npm。
$pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
if ($pnpm) {
  Write-Host '正在用 pnpm 安装依赖...'
  & pnpm install
  if ($LASTEXITCODE -ne 0) { Fail 'pnpm install 失败，详情见上面的输出。' }
} else {
  Write-Host '没有找到 pnpm，改用 npm 安装依赖（第一次会比较久）...'
  & npm install
  if ($LASTEXITCODE -ne 0) { Fail 'npm install 失败，详情见上面的输出。' }
}
Write-Host '依赖安装完成。' -ForegroundColor Green

# 3. 装 Playwright 的 Chromium：普通抓取任务可以用系统 Chrome/Edge 顶上，
#    但注入毛子ERP插件这类任务需要它或 Edge，装好之后两边都能用。
if ($SkipBrowser) {
  Write-Host '已跳过下载 Chromium（-SkipBrowser）。普通任务会用系统的 Chrome 或 Edge。'
} else {
  Write-Host '正在安装 Playwright 的 Chromium（第一次下载约一两百 MB，视网速需要几分钟）...'
  & $node 'node_modules\playwright\cli.js' install chromium
  if ($LASTEXITCODE -ne 0) { Fail 'Chromium 安装失败，详情见上面的输出。可以加 -SkipBrowser 跳过，改用系统的 Chrome 或 Edge。' }
  Write-Host 'Chromium 安装完成。' -ForegroundColor Green
}

# 4. 构建一次前端，start.ps1 以后发现源码更新了会自动重新构建。
Write-Host '正在构建前端...'
$out = & $node 'node_modules\vite\bin\vite.js' build --config 'apps/web/vite.config.ts' 2>&1
if ($LASTEXITCODE -ne 0) {
  $out | Select-Object -Last 25 | ForEach-Object { Write-Host "$_" }
  Fail '前端构建失败，详情见上面的输出。'
}
Write-Host '前端构建完成。' -ForegroundColor Green

Write-Host ''
Write-Host '全部完成，双击「启动控制台.bat」就能用。' -ForegroundColor Green
