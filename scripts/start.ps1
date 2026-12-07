# 启动控制台：检查环境，前端过期就重新构建，后台启动服务，就绪后打开浏览器。
param(
  [int]$Port = 0,
  [switch]$NoBrowser
)

. (Join-Path $PSScriptRoot 'common.ps1')
if ($Port -eq 0) { $Port = Get-DefaultPort }
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$url = "http://127.0.0.1:$Port"

# 1. 端口：已经是控制台就直接打开，被别的程序占了就停下。
$owner = Get-ListenerPid $Port
if ($owner) {
  if (Test-Console $url) {
    Write-Host "控制台已经在运行：$url" -ForegroundColor Green
    if (-not $NoBrowser) { Start-Process $url }
    exit 0
  }
  $other = Get-Process -Id $owner -ErrorAction SilentlyContinue
  Fail "端口 $Port 被 $($other.ProcessName)（pid $owner）占用。换个端口：启动控制台.bat -Port 8788"
}

# 2. Node：package.json 的 engines 要求 24 以上，并带 node:sqlite。
$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) {
  foreach ($c in "$env:ProgramFiles\nodejs\node.exe", 'D:\Program Files\nodejs\node.exe') {
    if (Test-Path -LiteralPath $c) { $node = $c; break }
  }
}
if (-not $node) { Fail '找不到 Node.js，请先安装 Node 24 或更新版本（https://nodejs.org）。' }
$ver = (& $node -v).Trim()
if ([int]($ver.TrimStart('v').Split('.')[0]) -lt 24) { Fail "Node 版本是 $ver，需要 24 或更新版本。" }
& $node -e "require('node:sqlite')" 2>$null
if ($LASTEXITCODE -ne 0) { Fail "这个 Node（$ver）不带 node:sqlite，请换官方安装包的 Node 24 或更新版本。" }

# 3. 依赖。
if (-not (Test-Path -LiteralPath 'node_modules\tsx') -or -not (Test-Path -LiteralPath 'node_modules\vite\bin\vite.js')) {
  Fail '依赖还没安装。请在项目目录运行一次：pnpm install（没有 pnpm 就用 npm install）'
}

# 4. 临时文件放项目里，系统盘空间不够时，服务和浏览器也能写临时文件。
$tmp = Join-Path $root '.tmp'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:TEMP = $tmp
$env:TMP = $tmp

# 5. 前端：缺失或比源码旧就重新构建。
$index = Join-Path $root 'apps\web\dist\index.html'
$newest = Get-ChildItem -LiteralPath 'apps\web\src', 'apps\web\index.html', 'apps\web\vite.config.ts' -Recurse -File |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not (Test-Path -LiteralPath $index) -or $newest.LastWriteTime -gt (Get-Item -LiteralPath $index).LastWriteTime) {
  Write-Host '前端有更新，正在构建（约十几秒）...'
  $out = & $node 'node_modules\vite\bin\vite.js' build --config 'apps/web/vite.config.ts' 2>&1
  if ($LASTEXITCODE -ne 0) {
    $out | Select-Object -Last 25 | ForEach-Object { Write-Host "$_" }
    Fail '前端构建失败，详情见上面的输出。'
  }
}

# 6. 后台启动服务。不带重定向参数的 Start-Process 走 ShellExecute，子进程不继承本脚本的输出管道，
#    调用方（双击、任务计划、别的脚本）不会被它拖住，关掉窗口也不会停止服务。
#    输出由 cmd 写进日志文件。停止用「停止控制台.bat」。
Write-Host '正在启动控制台...'
$outLog = Join-Path $root '.server.log'
$errLog = Join-Path $root '.server.err.log'
$cmdLine = "/d /s /c `"`"$node`" --import tsx apps/server/src/cli.ts server --port $Port 1>`"$outLog`" 2>`"$errLog`"`""
$p = Start-Process -FilePath $env:ComSpec -ArgumentList $cmdLine -WorkingDirectory $root -WindowStyle Hidden -PassThru

$ready = $false
for ($i = 0; $i -lt 80; $i++) {
  if ($p.HasExited) { break }
  if (Test-Console $url) { $ready = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $ready) {
  if (Test-Path -LiteralPath '.server.err.log') { Get-Content -LiteralPath '.server.err.log' -Tail 15 | ForEach-Object { Write-Host $_ } }
  $stuck = Get-ListenerPid $Port
  if ($stuck) { Stop-Process -Id $stuck -Force -ErrorAction SilentlyContinue }
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  Fail '控制台没有在 40 秒内启动成功，错误信息见 .server.err.log。'
}

Write-Host "控制台已启动：$url（pid $(Get-ListenerPid $Port)）" -ForegroundColor Green
Write-Host '日志：.server.log。要停止，运行「停止控制台.bat」。'
if (-not $NoBrowser) { Start-Process $url }
