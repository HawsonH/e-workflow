# 停止控制台。有任务在跑、或开着实时会话时先问一声，-Force 跳过确认。
param(
  [int]$Port = 0,
  [switch]$Force
)

. (Join-Path $PSScriptRoot 'common.ps1')
if ($Port -eq 0) { $Port = Get-DefaultPort }
$url = "http://127.0.0.1:$Port"

$owner = Get-ListenerPid $Port
if (-not $owner) {
  Write-Host "控制台没有在运行（端口 $Port 上没有程序）。"
  exit 0
}
if (-not (Test-Console $url)) {
  $other = Get-Process -Id $owner -ErrorAction SilentlyContinue
  Fail "端口 $Port 上的是 $($other.ProcessName)（pid $owner），不是网页控制台，没有停止它。"
}

# 看一下有什么正在做的事，停止会中断它们。
$busy = @()
try {
  $runs = @(Get-Json "$url/api/runs?limit=500" | Where-Object { $_.status -in 'queued', 'running' })
  $flows = @(Get-Json "$url/api/workflow-runs?limit=200" | Where-Object { $_.status -in 'queued', 'running' })
  $sessions = @(Get-Json "$url/api/sessions")
  if ($runs.Count) { $busy += "$($runs.Count) 个任务在运行或排队" }
  if ($flows.Count) { $busy += "$($flows.Count) 个工作流在运行" }
  if ($sessions.Count) { $busy += "$($sessions.Count) 个实时会话开着" }
} catch {
  $busy += '读不到运行状态，不确定有没有任务在跑'
}

if ($busy.Count -and -not $Force) {
  Write-Host ('现在有：' + ($busy -join '；') + '。停止会中断它们，没跑完的运行记为失败。') -ForegroundColor Yellow
  $answer = Read-Host '仍要停止吗？输入 y 确认，其他键取消'
  if ($answer -notmatch '^[yY]') {
    Write-Host '已取消，控制台继续运行。'
    exit 0
  }
}

Stop-Process -Id $owner -Force
for ($i = 0; $i -lt 20; $i++) {
  if (-not (Get-ListenerPid $Port)) { break }
  Start-Sleep -Milliseconds 500
}
if (Get-ListenerPid $Port) { Fail "已发出停止，但端口 $Port 仍被占用，请在任务管理器里结束 pid $owner。" }
Write-Host '控制台已停止。' -ForegroundColor Green
