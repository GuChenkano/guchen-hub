# Configure the service list and Docker binary on the collector host.
param([string[]]$Services, [string]$DockerBin)
if (!$Services -and $env:HUB_PATROL_ALLOWED_SERVICES) { $Services = $env:HUB_PATROL_ALLOWED_SERVICES.Split(',') }
if (!$DockerBin) { $DockerBin = if ($env:HUB_PATROL_DOCKER_BIN) { $env:HUB_PATROL_DOCKER_BIN } else { 'docker' } }
$ErrorActionPreference = 'Stop'
function Invoke-ContainerInspect([string]$name) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $DockerBin
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.Arguments = 'container inspect --format "{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}unconfigured{{end}}|{{.RestartCount}}" ' + $name
    $proc = [Diagnostics.Process]::Start($info)
    try {
        $out = $proc.StandardOutput.ReadToEndAsync()
        $err = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit(3000)) { $proc.Kill(); throw 'Docker 查询超时' }
        @{ code=$proc.ExitCode; output=$out.Result.Trim(); error=$err.Result.Trim() }
    } finally { $proc.Dispose() }
}
function Get-ContainerSnapshot {
    if (!$Services -or @($Services | Where-Object { $_ -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9_.-]*\z' }).Count) { throw '容器服务清单无效。' }
    $sampled = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $rows = foreach ($name in $Services) {
        $r = Invoke-ContainerInspect $name
        if ($r.code -ne 0) {
            $missing = '^(?:Error(?: response from daemon)?: )?No such (?:container|object): '+[regex]::Escape($name)+'$'
            if ($r.code -eq 1 -and !$r.output -and $r.error -cmatch $missing) { continue }
            throw 'Docker 采集失败'
        }
        $expected = '^/' + [regex]::Escape($name) + '\|(created|running|paused|restarting|removing|exited|dead)\|(healthy|unhealthy|starting|unconfigured)\|(0|[1-9][0-9]*)$'
        if ($r.output -cnotmatch $expected) { throw 'Docker 响应无效' }
        $state=$Matches[1]; $health=$Matches[2]; $count=[long]$Matches[3]
        [ordered]@{name=$name; state=$state; health=$health; restart_count=$count; sampled_at=$sampled}
    }
    @{containers=@($rows | Where-Object { $null -ne $_ })} | ConvertTo-Json -Depth 3 -Compress
}
if ($MyInvocation.InvocationName -ne '.') {
    if ($args.Count -or $env:SSH_ORIGINAL_COMMAND) { exit 64 }
    try { [Console]::WriteLine((Get-ContainerSnapshot)) }
    catch { [Console]::Error.WriteLine('无法取得可信的容器快照。'); exit 1 }
}
