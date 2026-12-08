# 以前台方式运行统一守护进程；在该控制台按 Ctrl+C 结束。
$ErrorActionPreference = 'Stop'
& "$PSScriptRoot\start-cred-proxy.ps1" -Action Hub
exit $LASTEXITCODE
