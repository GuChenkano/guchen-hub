# Windows PowerShell 5.1。以运行中枢的同一账号交互执行，随机生成 256 位令牌。
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
. "$PSScriptRoot\a1-common.ps1"
$path = (Get-A1Hub).proxy_token_file
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $rng.GetBytes($bytes)
    $box = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($box, 0, $box.Length) } finally { $stream.Dispose() }
    Write-Output '已生成当前用户专属的后台代理令牌。'
} finally { [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose() }
