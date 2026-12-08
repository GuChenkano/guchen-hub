# Windows PowerShell. The proxy token is passed only to the selected Node process.
[CmdletBinding()]
param([ValidateSet('Proxy', 'Patrol', 'PatrolLoop', 'Hub')][string]$Action = 'Proxy')
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\a1-common.ps1"
$hub = Get-A1Hub
if (!$hub.patrol.enabled -and $Action -ne 'Hub') { throw '巡检尚未启用。' }
Set-A1ProcessConfig $hub
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = Get-A1Executable $hub.binaries.node
$info.WorkingDirectory = $hub.root
$info.UseShellExecute = $false
$info.Arguments = switch ($Action) {
    'Hub' { '"' + "$A1ScriptRoot\dist\control-plane\daemon.js" + '"' }
    'Proxy' { '"' + "$A1ScriptRoot\dist\cred-proxy\server.js" + '"' }
    'Patrol' { '"' + "$A1ScriptRoot\dist\prechecks\patrol-target.js" + '"' }
    'PatrolLoop' { '"' + "$A1ScriptRoot\dist\prechecks\patrol-target.js" + '" --loop' }
}
$tokenName = $hub.cred_proxy.token_env
$bytes = $null
if ($hub.default_proxy_token_env -ine $tokenName) { $info.EnvironmentVariables.Remove($hub.default_proxy_token_env) }
if (!$hub.patrol.enabled) { $info.EnvironmentVariables.Remove($tokenName) }
try {
    if ($hub.patrol.enabled -and !$info.EnvironmentVariables[$tokenName]) {
        Add-Type -AssemblyName System.Security
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect(
            [IO.File]::ReadAllBytes($hub.proxy_token_file), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        if ($bytes.Length -ne 32) { throw '令牌长度无效。' }
        $info.EnvironmentVariables[$tokenName] = [Convert]::ToBase64String($bytes)
    }
    $process = [Diagnostics.Process]::Start($info)
} finally {
    $info.EnvironmentVariables.Remove($tokenName)
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
}
try { $process.WaitForExit(); exit $process.ExitCode } finally { $process.Dispose() }
