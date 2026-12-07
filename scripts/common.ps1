# 启动和停止脚本共用的函数。
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Fail([string]$msg) {
  Write-Host "[错误] $msg" -ForegroundColor Red
  exit 1
}

# 读控制台的接口，返回解析后的 JSON。直连本机，不走系统代理，Clash 开着系统代理时也不受影响。
function Get-Json([string]$url, [int]$timeoutMs = 3000) {
  $req = [System.Net.WebRequest]::Create($url)
  $req.Proxy = $null
  $req.Timeout = $timeoutMs
  $res = $req.GetResponse()
  try {
    $reader = New-Object System.IO.StreamReader($res.GetResponseStream(), [System.Text.Encoding]::UTF8)
    return ($reader.ReadToEnd() | ConvertFrom-Json)
  } finally {
    $res.Close()
  }
}

# 这个地址上跑的是不是本项目的网页控制台。
function Test-Console([string]$base) {
  try { return [bool](Get-Json "$base/api/health").ok } catch { return $false }
}

function Get-ListenerPid([int]$port) {
  $l = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($l) { return [int]$l.OwningProcess }
  return 0
}

function Get-DefaultPort {
  if ($env:PORT -match '^\d+$') { return [int]$env:PORT }
  return 8787
}
