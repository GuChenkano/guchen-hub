# 固定泳道和端点绑定。唯一输出为匿名管道里的本泳道凭据。
$ErrorActionPreference = 'Stop'
try {
    . "$PSScriptRoot\a1-common.ps1"
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
    try { $request = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    $cfg = Read-A1Routing
    $lane = Get-A1Lane $cfg $request.lane
    $dir = if ($request.lane -ceq 'agy') { $lane.gemini_home } else { $lane.codex_home }
    if ($request.lane -ceq 'agy') {
        $path = Join-Path $dir 'endpoint.json'
        $endpoint = ([System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).base_url
    } else {
        $path = Join-Path $dir 'config.toml'
        $toml = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
        $doc = Invoke-A1Toml $toml @{} $request.provider @{}
        if ($doc.selected -cne $request.provider) { throw '端点提供方发生变化。' }
        $endpoint = $doc.provider.base_url
    }
    $url = Get-A1Url $endpoint
    if ($url -cne (Get-A1Url $request.url)) { throw '启动端点与磁盘配置不一致。' }
    $box = Get-A1Envelope $dir $url
    $secret = ConvertTo-SecureString $box.ciphertext
    try {
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        try {
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
            [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr))
        } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    } finally { $secret.Dispose() }
} catch { exit 10 }
