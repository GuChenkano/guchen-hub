function Get-A1Node([string]$Config) {
    $root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $bootstrap = if ($env:HUB_NODE_BIN) { $env:HUB_NODE_BIN } else { 'node' }
    $arguments = @('--node-bin')
    if ($Config) { $arguments += @('--config',$Config) }
    $bin = & $bootstrap "$root\dist\control-plane\env.js" @arguments
    if ($LASTEXITCODE -ne 0 -or !$bin) { throw '无法解析 Node 执行文件。' }
    $bin
}
# 使用无密钥配置的 Base64 消息，避免 PowerShell 5.1 管道编码损失。
function Invoke-A1Toml($Text, $Top, $Provider, $Fields) {
    $payload = @{text=$Text; top=$Top; provider=$Provider; fields=$Fields} | ConvertTo-Json -Depth 8 -Compress
    $input64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload))
    $root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $encoded = $input64 | & (Get-A1Node) "$root\dist\tools\toml-edit.js" 2>$null
    if ($LASTEXITCODE -ne 0 -or !$encoded) { throw 'TOML 解析或定向更新失败，原配置已保留。' }
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
}
