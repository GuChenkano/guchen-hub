[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\a1-common.ps1"
. "$PSScriptRoot\a1-task-health.ps1"
$hub = Get-A1Hub
$A1Root = $hub.root
$svc = $hub.orca_serve
$name = $svc.task_name
$account = $svc.service_user
if (!$account) { $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name }
if ([Security.Principal.WindowsIdentity]::GetCurrent().Name -ine $account) { throw '请使用服务账户注册任务。' }
$exe = Get-A1Executable $hub.binaries.pwsh
$argsText = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+"$PSScriptRoot\start-orca-serve.ps1"+'"'
function Quote-A1TaskPath([string]$Path) {
    '"' + ($Path -replace '(\\+)$','$1$1') + '"'
}
$argsText += ' -DataRoot ' + (Quote-A1TaskPath $hub.root) + ' -ConfigPath ' + (Quote-A1TaskPath $hub.config_path)
if ($hub.env_file) { $argsText += ' -EnvFile ' + (Quote-A1TaskPath $hub.env_file) }
$old = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
function Test-A1ServeTaskOwner($Task,$Exe,$Arguments,$Root,$Account) {
    return @($Task.Actions).Count -eq 1 -and $Task.Actions.Execute -ieq $Exe -and
        $Task.Actions.Arguments -ieq $Arguments -and $Task.Actions.WorkingDirectory -ieq $Root -and
        $Task.Principal.UserId -ieq $Account
}
function Test-A1ServeTask($old,$exe,$argsText,$A1Root,$account) {
    if (!$old -or $old.Settings.Enabled -ne $true -or $old.State -eq 'Disabled') { return $false }
    $bootTriggers = @($old.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' -and $_.Enabled -and !$_.EndBoundary })
    $guardTriggers = @($old.Triggers | Where-Object {
        $start = [DateTimeOffset]::MinValue
        $delay = [TimeSpan]::Zero
        if ($_.RandomDelay) {
            try { $delay = [Xml.XmlConvert]::ToTimeSpan($_.RandomDelay) }
            catch { return $false }
        }
        $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.Enabled -eq $true -and !$_.EndBoundary -and
            $delay -ge [TimeSpan]::Zero -and $delay -le [TimeSpan]::FromMinutes(1) -and
            [DateTimeOffset]::TryParse($_.StartBoundary, [Globalization.CultureInfo]::InvariantCulture,
                [Globalization.DateTimeStyles]::AssumeLocal, [ref]$start) -and $start -le [DateTimeOffset]::Now.AddMinutes(15) -and
            !$_.Repetition.Duration -and $_.Repetition.Interval -and [Xml.XmlConvert]::ToTimeSpan($_.Repetition.Interval) -eq [TimeSpan]::FromMinutes(5)
    })
    return $old -and $old.Principal.RunLevel -eq 'Limited' -and $old.Principal.LogonType -eq 'Password' -and $old.Settings.MultipleInstances -eq 'IgnoreNew' -and
        @($old.Triggers).Count -eq 2 -and $bootTriggers.Count -eq 1 -and $guardTriggers.Count -eq 1 -and @($old.Actions).Count -eq 1 -and $old.Actions.Execute -ieq $exe -and
        $old.Actions.Arguments -ieq $argsText -and $old.Actions.WorkingDirectory -ieq $A1Root -and $old.Principal.UserId -ieq $account
}
if ($old -and !(Test-A1ServeTaskOwner $old $exe $argsText $A1Root $account)) { throw "同名计划任务 '$name' 不属于当前部署，已保留原任务。" }
$same = Test-A1ServeTask $old $exe $argsText $A1Root $account
$listeners = @(Get-A1Listeners $svc)
foreach ($socket in $listeners) {
    if (!(Test-A1TaskListener $svc $old $socket)) { throw '监听端口已被占用，无法证明它属于该任务，已保留现状。' }
}
if ($same -and $listeners.Count) { Write-Host "现有任务配置匹配，监听进程树已核实。配对请运行 $PSScriptRoot\start-orca-serve.ps1 -Pair。"; return }
if (!$same) {
    $action = New-ScheduledTaskAction -Execute $exe -Argument $argsText -WorkingDirectory $A1Root
    $boot = New-ScheduledTaskTrigger -AtStartup
    $guard = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(5)) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    $cred = Get-Credential -UserName $account -Message '请输入 Windows 服务账户密码以更新任务。'
    try {
        if (!$cred -or $cred.UserName -ine $account) { throw '未取得服务账户凭据。' }
        $old = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
        if ($old -and !(Test-A1ServeTaskOwner $old $exe $argsText $A1Root $account)) { throw "同名计划任务 '$name' 不属于当前部署，已保留原任务。" }
        Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Trigger @($boot,$guard) -Settings $settings -User $account -Password ($cred.GetNetworkCredential().Password) -RunLevel Limited -Force:([bool]$old) | Out-Null
    } finally { if ($cred) { $cred.Password.Dispose(); $cred=$null } }
    if ($old -and $old.State -eq 'Running') {
        Stop-ScheduledTask -TaskPath '\' -TaskName $name
        $stopTimer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $running = (Get-ScheduledTask -TaskPath '\' -TaskName $name).State -eq 'Running'
            if (!$running -and !(Get-A1Listeners $svc)) { break }
            if ($stopTimer.Elapsed.TotalSeconds -ge 15) { throw '旧实例未完全退出，已停止重启。' }
            Start-Sleep -Milliseconds 250
        } while ($true)
    }
}
$before = (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name).LastRunTime
$observed = $same -and $old.State -eq 'Running'
if (!$observed) { Start-ScheduledTask -TaskPath '\' -TaskName $name }
$readyTimeoutSeconds = 300
$nextProgressSeconds = 15
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $name
    if ($task.State -eq 'Running') {
        $observed = $true
        if (Test-A1TaskListeners $svc $task @(Get-A1Listeners $svc)) {
            Write-Host "任务监听已核实 $($svc.bind):$($svc.port)。请用同一账户运行 $PSScriptRoot\start-orca-serve.ps1 -Pair。"
            return
        }
    } elseif ($observed -or (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name).LastRunTime -ne $before) {
        throw ('任务提前退出。'+(Get-A1TaskSummary $svc))
    }
    if ($timer.Elapsed.TotalSeconds -ge $nextProgressSeconds) {
        Write-Host ("正在等待 {0}:{1} 就绪，已等待 {2}/{3} 秒。" -f $svc.bind,$svc.port,[int]$timer.Elapsed.TotalSeconds,$readyTimeoutSeconds)
        $nextProgressSeconds += 15
    }
    Start-Sleep -Milliseconds 500
} while ($timer.Elapsed.TotalSeconds -lt $readyTimeoutSeconds)
throw ("$readyTimeoutSeconds 秒内未确认任务监听。"+(Get-A1TaskSummary $svc))
