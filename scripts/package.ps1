# 把项目打成一个压缩包，方便拷到别的机器上部署。
# 只打包源码和"一键部署脚本"，不打包运行产生的数据（node_modules、runs、profiles 等），
# 到了新机器上跑一遍"安装或更新依赖.bat"就能把这些重新生成出来。
param(
  [string]$OutDir
)

. (Join-Path $PSScriptRoot 'common.ps1')
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if (-not $OutDir) { $OutDir = $root }
if (-not (Test-Path -LiteralPath $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

# 不打包的目录：装依赖/首次运行会自动生成的东西，以及本机的运行数据、登录态、上传的表格。
$excludeDirs = @(
  'node_modules',
  'apps\web\dist',
  'apps\server\dist',
  'runs',
  'profiles',
  'ext-profiles',
  'data',
  'recordings',
  'sheets',
  'images',
  '.pnpm-store',
  'outputs',
  'smoke-shots',
  '.tmp'
  # Keep .git so an unpacked deployment can later use "一键更新项目.bat" / git pull.
  # Git credentials are stored in Windows Credential Manager, never inside this folder.
)

# 不打包的文件：日志、临时输出。
$excludeFilePatterns = @('*.log', 'vitest-out.txt', 'webspider-*.zip')

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$zipName = "webspider-$stamp.zip"
$zipPath = Join-Path $OutDir $zipName
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

Write-Host "正在收集要打包的文件..."
$excludeDirSet = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($d in $excludeDirs) {
  [void]$excludeDirSet.Add((Join-Path $root $d))
}

function Test-ExcludedDir([string]$fullPath) {
  foreach ($ex in $excludeDirSet) {
    if ($fullPath -eq $ex -or $fullPath.StartsWith($ex + [IO.Path]::DirectorySeparatorChar)) { return $true }
  }
  return $false
}

$files = Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object {
  $full = $_.FullName
  if (Test-ExcludedDir $full) { return $false }
  foreach ($pat in $excludeFilePatterns) {
    if ($_.Name -like $pat) { return $false }
  }
  # 排除自己正要写的这个压缩包（如果 OutDir 就是项目根目录）。
  if ($full -eq $zipPath) { return $false }
  return $true
}

if ($files.Count -eq 0) { Fail '没有找到要打包的文件，检查一下排除规则是不是写错了。' }

Write-Host "共 $($files.Count) 个文件，正在压缩到 $zipPath ..."
# 用 ZipArchive 而不是 Compress-Archive：后者按绝对路径传入时不会保留目录结构，
# 同名文件（比如不同目录下都有的 index.ts）会互相覆盖。这里显式按相对路径写入条目。
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipStream = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::Create)
$archive = New-Object System.IO.Compression.ZipArchive($zipStream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $rootFolderName = Split-Path -Leaf $root
  foreach ($f in $files) {
    $relative = $f.FullName.Substring($root.Length).TrimStart('\', '/').Replace('\', '/')
    $entryName = "$rootFolderName/$relative"
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $f.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $archive.Dispose()
  $zipStream.Dispose()
}

$sizeMB = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 1)
Write-Host "打包完成：$zipPath（约 $sizeMB MB）" -ForegroundColor Green
Write-Host ''
Write-Host '在新机器上部署的步骤：'
Write-Host '  1. 解压这个压缩包。'
Write-Host '  2. 双击运行"安装或更新依赖.bat"（装 Node 依赖、Playwright 浏览器，首次构建前端）。'
Write-Host '  3. 双击运行"启动控制台.bat"（启动服务并在浏览器里打开控制台）。'
Write-Host '  需要先安装好 Node.js 24 及以上版本：https://nodejs.org'
