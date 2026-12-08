# 包装器通过环境变量指定泳道。直接调用仍支持 -Lane。
$Lane = $env:GUCHEN_HUB_LANE
$expectLane = $false
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\a1-common.ps1"
# -Forward 后的内容全部属于原生 CLI；-ReadOnly 只接收一个提示词。
$argv = [Collections.Generic.List[string]]::new()
$probe = $false
$readOnly = $false
$reportModel = $false
$exclusive = $false
$forward = $false
foreach ($item in $args) {
    if ($forward) { $argv.Add($item); continue }
    if ($expectLane) { $Lane = $item; $expectLane = $false; continue }
    switch -Exact ($item) {
        '-Lane' { $expectLane = $true }
        '-Probe' { $probe = $true }
        '-Exclusive' { $exclusive = $true }
        '-ReadOnly' { $readOnly = $true }
        '-ReportModel' { $reportModel = $true }
        '-Forward' { $forward = $true }
        default { $forward = $true; $argv.Add($item) }
    }
}
if ($expectLane -or $Lane -notmatch '\A[\p{L}\p{N}][\p{L}\p{N}_.-]*\z' -or ($probe -and ($argv.Count -or $readOnly)) -or ($readOnly -and $argv.Count -ne 1)) { throw '请指定泳道；探测无需参数，只读执行需要一个提示词。' }
$Lane = $Lane.ToLowerInvariant()
if ($reportModel -and !$readOnly) { throw '模型回执仅用于配置为只读的泳道。' }
$req = @{lane=$Lane; probe=$probe; readOnly=$readOnly; reportModel=$reportModel; exclusive=$exclusive; argv=$argv.ToArray()} | ConvertTo-Json -Compress
$info = [Diagnostics.ProcessStartInfo]::new()
$info.UseShellExecute = $false
try {
    $hub = Get-A1Hub
    $info.FileName = Get-A1Executable $hub.binaries.pwsh
    if ($hub.root) { $info.EnvironmentVariables['HUB_ROOT'] = $hub.root }
    if ($hub.config_path) { $info.EnvironmentVariables['HUB_CONFIG_PATH'] = $hub.config_path }
    if ($hub.env_file) { $info.EnvironmentVariables['HUB_ENV_FILE'] = $hub.env_file }
}
catch { [Console]::Error.WriteLine('无法加载泳道宿主配置。'); exit 10 }
$info.WorkingDirectory = (Get-Location).ProviderPath
$info.EnvironmentVariables['GUCHEN_A1_REQUEST'] = $req
$info.EnvironmentVariables['GUCHEN_A1_SCRIPT_DIR'] = $PSScriptRoot
$childCode = @'
$ErrorActionPreference = 'Stop'
try {
    $request = $env:GUCHEN_A1_REQUEST | ConvertFrom-Json
    $env:GUCHEN_A1_REQUEST = $null
    . "$env:GUCHEN_A1_SCRIPT_DIR\a1-common.ps1"
    . "$env:GUCHEN_A1_SCRIPT_DIR\a1-child.ps1"
    $env:GUCHEN_A1_SCRIPT_DIR = $null
    $rc = Invoke-A1Child $request
    if ($rc -eq 20 -and !$request.probe) { [Console]::Error.WriteLine('所选泳道尚未配置或已禁用。') }
    exit $rc
} catch {
    # 仅输出包装器内部的位置和类型，异常消息、命令行和请求内容可能含凭据。
    $site = [IO.Path]::GetFileName($_.InvocationInfo.ScriptName)
    if ($site -notin @('a1-common.ps1','a1-toml.ps1','a1-child.ps1')) { $site = 'invoke-lane' }
    [Console]::Error.WriteLine(('泳道配置或执行失败（{0}:{1}，{2}）。' -f $site,$_.InvocationInfo.ScriptLineNumber,$_.Exception.GetType().Name))
    exit 10
}
'@
$info.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($childCode))
$info.RedirectStandardInput = $probe
$info.RedirectStandardOutput = $probe
$info.RedirectStandardError = $probe
$p = [Diagnostics.Process]::Start($info)
try {
    if ($probe) {
        $p.StandardInput.Close()
        $out = $p.StandardOutput.ReadToEndAsync()
        $err = $p.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (!$p.WaitForExit(90000)) {
            try {
                $null = & "$env:SystemRoot\System32\taskkill.exe" /PID $p.Id /T /F 2>&1
                $killCode = $LASTEXITCODE
            } catch { $killCode = -1 }
            if ($killCode -ne 0 -or !$p.WaitForExit(2000)) {
                [Console]::Error.WriteLine("探测超时，进程树清理失败（PID=$($p.Id)，taskkill=$killCode）。")
                exit 14
            }
            exit 13
        }
        if ($p.ExitCode -eq 0 -and (!$out.Wait(1000) -or $out.Result.Trim() -cne 'A1_OK')) { exit 12 }
    } else { $p.WaitForExit() }
    exit $p.ExitCode
} finally { $p.Dispose() }
