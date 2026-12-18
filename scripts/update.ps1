# Compatibility entry point. The BAT contains the complete standalone updater.
param([string]$Proxy = '', [string]$Repository = 'https://github.com/HawsonH/e-workflow.git', [string]$Target = '')
$env:WEBSPIDER_UPDATER = Join-Path (Split-Path -Parent $PSScriptRoot) '一键更新项目.bat'
$source = [IO.File]::ReadAllText($env:WEBSPIDER_UPDATER, [Text.Encoding]::UTF8)
$marker = '# POWERSHELL-BEGIN'
$index = $source.IndexOf($marker)
if ($index -lt 0) { throw 'Updater payload missing' }
& ([scriptblock]::Create($source.Substring($index))) -Proxy $Proxy -Repository $Repository -Target $Target
exit $LASTEXITCODE
