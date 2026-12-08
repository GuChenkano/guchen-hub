function Get-A1Listeners($Svc) {
    Get-NetTCPConnection -State Listen -LocalPort $Svc.port -ErrorAction SilentlyContinue
}
function Test-A1TaskListener($Svc,$Task,$Socket) {
    if (!$Task -or $Task.State -ne 'Running' -or !$Socket -or $Socket.LocalPort -ne $Svc.port -or $Socket.LocalAddress -ne $Svc.bind) { return $false }
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $instances = $scheduler.GetFolder('\').GetTask($Svc.task_name).GetInstances(0)
    $engines = @($instances | ForEach-Object { [int]$_.EnginePID } | Where-Object { $_ -gt 0 })
    if (!$engines.Count) { return $false }
    $hub = Get-A1Hub
    $pwsh = Get-A1Executable $hub.binaries.pwsh
    $orca = Get-A1Executable $hub.binaries.orca
    $launcher = [regex]::Escape("$PSScriptRoot\start-orca-serve.ps1")
    $seen = @{}
    $anchor = $false
    $engine = $false
    $procId = [int]$Socket.OwningProcess
    $childTime = [datetime]::MaxValue
    while ($procId -gt 0 -and !$seen[$procId]) {
        $seen[$procId] = $true
        $node = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
        if (!$node -or $node.CreationDate -gt $childTime) { break }
        if ($node.ExecutablePath -ieq $pwsh -and $node.CommandLine -match ('(?i)(?:^|\s)-File\s+"?'+$launcher+'"?(?=\s|\z)')) { $anchor=$true }
        if ($node.ExecutablePath -ieq $orca -and $node.CommandLine -match '\A(?:"[^"]+"|\S+)\s+serve(?:\s|\z)') { $anchor=$true }
        if ($procId -in $engines) { $engine=$true }
        if ($anchor -and $engine) { return $true }
        $childTime = $node.CreationDate
        $procId = [int]$node.ParentProcessId
    }
    return $false
}
function Test-A1TaskListeners($Svc,$Task,$Sockets) {
    if (!$Sockets) { return $false }
    foreach ($socket in $Sockets) {
        if (!(Test-A1TaskListener $Svc $Task $socket)) { return $false }
    }
    return $true
}
function Get-A1TaskSummary($Svc) {
    $detail = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $Svc.task_name
    $safe = foreach ($line in @(Get-Content "$A1Root\logs\orca-serve-launcher.log" -Tail 4 -ErrorAction SilentlyContinue)) {
        # 日志可能包含凭据或配对链接。仅摘取已知的数字字段。
        $tokens = [regex]::Matches($line,'(?:^|\s)(?:PID|port|exit)=-?\d+(?=\s|\z)')
        if ($tokens.Count) { ($tokens.Value -join ' ').Trim() }
    }
    "LastTaskResult=$($detail.LastTaskResult)；日志尾部摘要 [$($safe -join ' / ')]"
}
