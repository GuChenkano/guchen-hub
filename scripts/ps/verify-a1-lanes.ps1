[CmdletBinding()]
param([ValidateSet('foreground','background','agy')][string]$Probe,[switch]$RequireAll)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\a1-common.ps1"
. "$PSScriptRoot\a1-task-health.ps1"
$A1Root = (Get-A1Hub).root
$cfg = Read-A1Routing
$ids = @('foreground','background','agy')
if ($Probe) { $ids = @($Probe) }
$failed = $false
foreach ($id in $ids) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $modelInfo = ''
    try {
        if (!(Test-A1Enabled $cfg $id)) {
            "${id}: UNCONFIGURED"
            if ($RequireAll) { $failed = $true }
            continue
        }
        $model = (Get-A1Lane $cfg $id).model
        if ($id -eq 'agy' -and [string]::Equals($cfg.agy_auth_mode,'native',[StringComparison]::Ordinal)) { $modelInfo = 'auth=native, ' }
        elseif ($model) { $modelInfo = 'model=' + $model + ', ' }
    } catch { "${id}: FAIL 路由无效"; $failed = $true; continue }
    & "$PSScriptRoot\invoke-lane.ps1" -Lane $id -Probe
    $rc = $LASTEXITCODE
    $status = switch ($rc) {
        0 {'PASS'}
        20 {'UNCONFIGURED'}
        10 {'FAIL 配置或启动失败'}
        11 {'FAIL CLI 执行失败'}
        12 {'FAIL 响应不匹配'}
        13 {'FAIL 超时'}
        14 {'FAIL 超时且进程树清理失败'}
        default {'FAIL 未知执行错误'}
    }
    if ($rc -ne 0 -and ($rc -ne 20 -or $RequireAll)) { $failed = $true }
    '{0}: {1} ({2}ms={3})' -f $id,$status,$modelInfo,$timer.ElapsedMilliseconds
}
if (!$Probe) {
    $svc = $cfg.orca_serve
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $svc.task_name -ErrorAction SilentlyContinue
    $healthy = Test-A1TaskListeners $svc $task @(Get-A1Listeners $svc)
    if ($healthy) { "$($svc.task_name) PASS $($svc.bind):$($svc.port)" }
    else { "$($svc.task_name) FAIL 未确认任务监听"; $failed=$true }
}
if ($failed) { exit 1 }
exit 0
