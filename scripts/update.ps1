# Updates a deployed checkout from GitHub. Local sheets, images, profiles and runs are untouched.
param(
  # Optional Clash/Git proxy, for example: http://127.0.0.1:7897
  [string]$Proxy
)

. (Join-Path $PSScriptRoot 'common.ps1')
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) { Fail 'Git was not found. Install Git for Windows, then run the update script again.' }

& git rev-parse --is-inside-work-tree *> $null
if ($LASTEXITCODE -ne 0) { Fail 'This folder is not a Git project and cannot be updated automatically.' }

$remote = (& git remote get-url origin 2>$null).Trim()
if ($LASTEXITCODE -ne 0 -or -not $remote) { Fail 'No origin remote is configured, so this project cannot be updated.' }

# Ignored run data and uploaded files do not count as source modifications.
$changed = & git status --porcelain --untracked-files=no
if ($LASTEXITCODE -ne 0) { Fail 'Unable to read the Git status.' }
if ($changed) {
  Write-Host 'Tracked files have local changes. Update stopped to avoid overwriting your work:' -ForegroundColor Yellow
  $changed | ForEach-Object { Write-Host "  $_" }
  Write-Host 'Commit and push the changes first, or revert them before updating.' -ForegroundColor Yellow
  exit 1
}

$before = (& git rev-parse HEAD).Trim()
Write-Host "Pulling updates from $remote ..."

# GitHub connections through some local proxy clients are reset while using HTTP/2.
# Use HTTP/1.1 for this one pull without changing the user's global Git configuration.
$gitArgs = @('-c', 'http.version=HTTP/1.1')
if ($Proxy) {
  if ($Proxy -notmatch '^https?://[^\s/]+') { Fail 'Proxy must look like http://127.0.0.1:7897' }
  $gitArgs += @('-c', "http.proxy=$Proxy", '-c', "https.proxy=$Proxy")
  Write-Host "Using the supplied local proxy: $Proxy"
}
$gitArgs += @('pull', '--ff-only', 'origin', 'main')
& git @gitArgs
if ($LASTEXITCODE -ne 0) {
  if (-not $Proxy) {
    Fail 'Pull failed because the GitHub connection was reset. Select a working Clash node and run: 一键更新项目.bat -Proxy http://127.0.0.1:7897'
  }
  Fail 'Pull failed. Check the proxy address, Clash node, GitHub sign-in and repository access. See details above.'
}

$after = (& git rev-parse HEAD).Trim()
if ($before -eq $after) {
  Write-Host 'Already up to date.' -ForegroundColor Green
  exit 0
}

$dependencyChanged = (& git diff --name-only $before $after -- package.json pnpm-lock.yaml pnpm-workspace.yaml)
if ($dependencyChanged) {
  Write-Host 'Dependency changes found. Installing dependencies and rebuilding...' -ForegroundColor Cyan
  $installScript = Join-Path $root 'scripts\install.ps1'
  & powershell -NoProfile -ExecutionPolicy Bypass -File $installScript -SkipBrowser
  if ($LASTEXITCODE -ne 0) { Fail 'Code was pulled, but installing dependencies or building the frontend failed.' }
} else {
  $node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $node) { Fail 'Code was pulled, but Node.js was not found to build the frontend.' }
  Write-Host 'Building frontend...' -ForegroundColor Cyan
  $out = & $node 'node_modules\vite\bin\vite.js' build --config 'apps/web/vite.config.ts' 2>&1
  if ($LASTEXITCODE -ne 0) {
    $out | Select-Object -Last 25 | ForEach-Object { Write-Host "$_" }
    Fail 'Code was pulled, but the frontend build failed. See details above.'
  }
}

Write-Host ''
Write-Host 'Update complete. If the console is running, run Stop Console, then Start Console to use the new version.' -ForegroundColor Green
