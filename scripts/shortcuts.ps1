# 在桌面创建「Webspider 控制台」（启动并打开浏览器）和「Webspider 停止」两个快捷方式。
# 项目挪了位置后重新运行一次即可。-Remove 删除这两个快捷方式。
#
# 快捷方式的路径、参数和文件名由系统的 ANSI 代码页处理，本机是 950（繁体 Big5），
# 装不下「启」「动」这类简体字。所以快捷方式直接指向 scripts\*.ps1（路径是纯 ASCII），
# 文件名也只用 Big5 能表示的字。
param([switch]$Remove)

. (Join-Path $PSScriptRoot 'common.ps1')
$root = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')

if (-not $Remove -and $root -match '[^\x00-\x7F]') {
  Fail "项目路径含有非 ASCII 字符（$root），快捷方式可能建不出来。请把项目放在纯英文路径下，或直接双击根目录里的 bat。"
}

# 失败时用 pause 停在窗口里让人看清错误；停止成功后多留几秒让人看到结果。
$run = 'powershell -NoProfile -ExecutionPolicy Bypass -File'
$items = @(
  @{ Name = 'Webspider 控制台.lnk'; Icon = 'shell32.dll,13'; Tip = 'Start the Webspider console and open it in the browser'
     Args = "/d /s /c `"$run `"$root\scripts\start.ps1`" || pause`"" },
  @{ Name = 'Webspider 停止.lnk'; Icon = 'shell32.dll,27'; Tip = 'Stop the Webspider console'
     Args = "/d /s /c `"$run `"$root\scripts\stop.ps1`" && ping -n 4 127.0.0.1 >nul || pause`"" }
)
# 早先版本建过的名字，一并清理。
$legacy = @('启动 Webspider.lnk', '停止 Webspider.lnk')

$shell = New-Object -ComObject WScript.Shell
foreach ($name in $legacy) {
  $old = Join-Path $desktop $name
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old; Write-Host "已清理旧快捷方式：$name" }
}
foreach ($i in $items) {
  $path = Join-Path $desktop $i.Name
  if ($Remove) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path; Write-Host "已删除：$($i.Name)" }
    continue
  }
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $env:ComSpec
  $lnk.Arguments = $i.Args
  $lnk.WorkingDirectory = $root
  $lnk.IconLocation = $i.Icon
  $lnk.Description = $i.Tip
  $lnk.WindowStyle = 1
  $lnk.Save()
  Write-Host "已创建：$path"
}
