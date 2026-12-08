[CmdletBinding()]
param([ValidateSet('foreground','background','agy')][string[]]$Lane=@('foreground','background','agy'),[switch]$SyncRouting)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\a1-common.ps1"
function Read-A1LaneInputs($Cfg, $Lane, $Inputs, $Skipped) {
    foreach ($id in ($Lane | Select-Object -Unique)) {
        if (!(Test-A1Enabled $Cfg $id)) { continue }
        if ($id -eq 'agy' -and [string]::Equals($Cfg.agy_auth_mode,'native',[StringComparison]::Ordinal)) { continue }
        if ($id -eq 'background' -and $Inputs.ContainsKey('foreground')) {
            do {
                $choice = (Read-Host '后台 Codex 是否复用前台本次填写的网址和 API Key？（回车复用，n 单独填写，- 跳过）').Trim()
            } until ($choice -in @('', 'n', '-'))
            if ($choice -eq '-') { $Skipped[$id] = $true; continue }
            if (!$choice) {
                $source = $Inputs.foreground
                $copy = @{url=$source.url; ciphertext=$null; reuse=$true}
                if ($source.ciphertext) {
                    $secret = ConvertTo-SecureString $source.ciphertext
                    try { $copy.ciphertext = ConvertFrom-SecureString $secret } finally { $secret.Dispose() }
                }
                $Inputs[$id] = $copy
                continue
            }
        }
        $label = @{foreground='前台 Codex'; background='后台 Codex'; agy='agy'}[$id]
        Write-Host "【$label】请填提供 AI 大模型 API Key 的中转服务网址。网址要带 https:// 或 http://。"
        Write-Host '例如 https://api.example.com/v1。'
        $entry = Read-Host "$label 的 AI 大模型 API 中转网址（回车沿用已有地址，输入 - 跳过本项的网址和密钥）"
        if ($entry -eq '-') { $Skipped[$id] = $true; continue }
        if ($entry) { $entry = Get-A1Url $entry }
        $hint = if ($id -eq 'agy') { '回车跳过本项' } else { '回车保留已有密钥，变更网址后须录入对应密钥才能使用' }
        $plain = (Read-Host "$label 的 API Key（输入可见，$hint）").Trim()
        try {
            $ciphertext = $null
            if ($plain) {
                $secret = ConvertTo-SecureString -String $plain -AsPlainText -Force
                $plain = $null
                try { $ciphertext = ConvertFrom-SecureString $secret } finally { $secret.Dispose() }
            } elseif (!$entry -or $id -eq 'agy') {
                $Skipped[$id] = $true
                continue
            }
            $Inputs[$id] = @{url=$entry; ciphertext=$ciphertext}
        } finally { $plain = $null }
    }
}
if ($MyInvocation.InvocationName -eq '.') { return }
$hub = Get-A1Hub
$A1Root = $hub.root
$A1LaneSlots = $hub.lane_slots
$mutex = $null
$savedProfile = $env:USERPROFILE
$savedHome = $env:HOME
try {
    Set-A1Profile "$A1Root\runtime\profile-foreground"
    $cfg = Read-A1Routing
    $inputs = @{}
    $skipped = @{}
    if (!$SyncRouting) {
        Read-A1LaneInputs $cfg $Lane $inputs $skipped
    }
    $mutex = Enter-A1Lock 'config'
    $cfg = Read-A1Routing
    $plan = [ordered]@{}
    foreach ($id in ($Lane | Select-Object -Unique)) {
        if (!(Test-A1Enabled $cfg $id)) { continue }
        if ($id -eq 'agy' -and [string]::Equals($cfg.agy_auth_mode,'native',[StringComparison]::Ordinal)) { continue }
        if (!$SyncRouting -and !$inputs.ContainsKey($id)) { continue }
        $l = Get-A1Lane $cfg $id
        if ($id -eq 'agy') { $dir = $l.gemini_home } else { $dir = $l.codex_home }
        [void][IO.Directory]::CreateDirectory($dir)
        if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '凭据目录不能是重解析点。' }
        $previous = $null
        if ($id -eq 'agy') {
            Add-A1AgySettings $plan $l
            if ($SyncRouting) { continue }
            $ep = "$dir\endpoint.json"
            if ([IO.File]::Exists($ep)) { $previous = (Read-A1Json $ep).base_url }
        } else {
            $path = "$dir\config.toml"
            $old = ''
            if ([IO.File]::Exists($path)) { $old = [IO.File]::ReadAllText($path) }
            if ($SyncRouting) {
                if ($old) { $plan[$path] = (Invoke-A1Toml $old @{model=$l.model} $l.provider_name @{}).text }
                continue
            }
            if ($old) { $previous = (Invoke-A1Toml $old @{} $l.provider_name @{}).provider.base_url }
            if (!$inputs[$id].url -and !$previous -and $id -eq 'background') {
                $fg = $cfg.lanes.foreground
                $fgFile = "$($fg.codex_home)\config.toml"
                $fgText = $plan[$fgFile]
                if (!$fgText -and [IO.File]::Exists($fgFile)) { $fgText = [IO.File]::ReadAllText($fgFile) }
                if ($fgText) { $previous = (Invoke-A1Toml $fgText @{} $fg.provider_name @{}).provider.base_url }
            }
        }
        $url = $inputs[$id].url
        if ($inputs[$id].reuse -and !$url) {
            $url = $foregroundUrl
            if (!$url) { throw '前台尚无可复用的网址，请填写前台网址或单独配置后台。' }
        }
        if (!$url -and $previous) { $url = Get-A1Url $previous }
        if ($id -eq 'foreground') { $foregroundUrl = $url }
        if (!$url) { continue }
        if ($inputs[$id].ciphertext) {
            $plan["$dir\api-key.dpapi"] = @{endpoint_sha256=(Get-A1UrlHash $url);ciphertext=$inputs[$id].ciphertext} | ConvertTo-Json -Compress
        }
        if ($id -eq 'agy') {
            $agyExe = Resolve-A1Agy (Get-A1Hub)
            if (!$agyExe) { throw '找不到 agy 执行文件。' }
            $plan[$ep] = @{base_url=$url} | ConvertTo-Json
            $plan["$A1Root\runtime\bin\agy.cmd"] = Get-A1Shim 'agy' $agyExe
        } else {
            $top = [ordered]@{model=$l.model; model_provider=$l.provider_name; model_reasoning_effort=$l.effort.default; model_catalog_json=$cfg.model_catalog_path}
            if ($id -eq 'background') { $top.sandbox_mode = 'read-only' }
            $fields = [ordered]@{name=$l.provider_name; base_url=$url; wire_api='responses'; env_key=(Get-A1EnvName $id)}
            $plan[$path] = (Invoke-A1Toml $old $top $l.provider_name $fields).text
        }
    }
    $agyShim = "$A1Root\runtime\bin\agy.cmd"
    if (([string]::Equals($cfg.agy_auth_mode,'native',[StringComparison]::Ordinal) -and 'agy' -in $Lane) -or
        (!$SyncRouting -and !$skipped.ContainsKey('agy') -and !$plan.Contains($agyShim))) {
        $plan[$agyShim] = $null
        try { $plan[$agyShim] = Get-A1AgyShim $cfg }
        catch { Write-Warning 'agy 配置无效，已跳过该泳道。' }
    }
    Write-A1Batch $plan

} finally {
    $env:USERPROFILE = $savedProfile
    $env:HOME = $savedHome
    Exit-A1Lock $mutex
}
Write-Host '所选配置已处理。'
