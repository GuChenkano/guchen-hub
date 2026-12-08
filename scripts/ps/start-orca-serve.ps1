[CmdletBinding(PositionalBinding=$false)]
param([switch]$Pair,[Alias('config')][string]$ConfigPath,[string]$DataRoot,[string]$EnvFile,
    [Parameter(ValueFromRemainingArguments=$true)][string[]]$Remaining)
$ErrorActionPreference = 'Stop'
if ($Remaining.Count) {
    if ($ConfigPath -or $Remaining.Count -ne 2 -or $Remaining[0] -cne '--config' -or !$Remaining[1]) {
        throw '用法：start-orca-serve.ps1 [-Pair] [--config <配置文件>]'
    }
    $ConfigPath = $Remaining[1]
}
. "$PSScriptRoot\a1-common.ps1"
if ($DataRoot) { $env:HUB_ROOT = $DataRoot }
if ($PSBoundParameters.ContainsKey('EnvFile') -and $EnvFile.Trim()) {
    $EnvFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EnvFile.Trim())
}
if ($DataRoot -or $PSBoundParameters.ContainsKey('EnvFile')) { $env:HUB_ENV_FILE = $EnvFile }
$hub = Get-A1Hub $ConfigPath
Set-A1ProcessConfig $hub
$A1Root = $hub.root
$A1LaneSlots = $hub.lane_slots
Clear-A1Auth
Clear-A1ProxyTokens $hub
$cfg = Read-A1Routing
$fg = $null
if (Test-A1Enabled $cfg 'foreground') { $fg = Get-A1Lane $cfg 'foreground' }
$svc = $cfg.orca_serve
$orca = Get-A1Executable $hub.binaries.orca
$log = "$A1Root\logs\orca-serve-launcher.log"
if ($fg) {
    Set-A1Profile "$A1Root\runtime\profile-foreground"
    $env:CODEX_HOME = $fg.codex_home
}
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $log))
[void][IO.Directory]::CreateDirectory("$A1Root\runtime\bin")
$agyExe = if (Test-A1Enabled $cfg 'agy') { Resolve-A1Agy $hub }
if ($agyExe) { $env:HUB_AGY_BIN = $agyExe }
Set-A1Paths $cfg
if ($Pair) {
    Set-Location -LiteralPath $A1Root
    & $orca pair --address $svc.pairing_address
    exit $LASTEXITCODE
}
$mutex = Enter-A1Lock 'config'
try {
    $shim = $null
    try { $shim = Get-A1AgyShim $cfg $agyExe }
    catch { Add-Content $log "$(Get-Date -Format o) agy 配置无效，本次关闭 agy。" -Encoding UTF8 }
    $wrappers = @{"$A1Root\runtime\bin\agy.cmd"=$shim}
    if ($fg -and $A1Root -ine $A1ScriptRoot) {
        $wrappers["$A1Root\runtime\bin\codex.cmd"] = Get-A1Shim 'foreground'
    }
    Write-A1Batch $wrappers
} finally { Exit-A1Lock $mutex }
Set-Location -LiteralPath $A1Root
Add-Content $log ("{0:o} PID={1} bind={2} port={3} model={4}；修改 model-routing.json 后，下次新会话由 codex.cmd 读取并同步。" -f [DateTimeOffset]::Now,$PID,$svc.bind,$svc.port,$fg.model) -Encoding UTF8
if (![IO.File]::Exists($orca)) { throw '找不到 Orca 执行文件。' }
try {
    $ErrorActionPreference = 'Continue'
    & $orca serve --project-root $A1Root --bind $svc.bind --port $svc.port --pairing-address $svc.pairing_address --refuse-public --no-pairing *> $null
    $rc = $LASTEXITCODE
} finally { $ErrorActionPreference = 'Stop' }
Add-Content $log ("{0:o} PID={1} exit={2}" -f [DateTimeOffset]::Now,$PID,$rc) -Encoding UTF8
exit $rc
