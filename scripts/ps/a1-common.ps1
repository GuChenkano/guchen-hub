. (Join-Path $PSScriptRoot 'a1-toml.ps1')
$A1ScriptRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$A1Root = $A1ScriptRoot
$A1Utf8 = [Text.UTF8Encoding]::new($false,$true)
function Read-A1Json($Path) {
    [IO.File]::ReadAllText($Path,$A1Utf8) | ConvertFrom-Json -ErrorAction Stop
}
function Invoke-A1Config([string[]]$Arguments,[string]$Config) {
    $node = Get-A1Node $Config
    if ($Config) { $Arguments += @('--config',$Config) }
    $encoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = $A1Utf8
        $json = & $node "$A1ScriptRoot\dist\control-plane\cli.js" @Arguments
        if ($LASTEXITCODE -ne 0 -or !$json) { throw '无法加载中枢配置。' }
        $json | ConvertFrom-Json -ErrorAction Stop
    } finally { [Console]::OutputEncoding = $encoding }
}
function Get-A1Hub([string]$Config) {
    Invoke-A1Config @('print-env','--json') $Config
}
function Set-A1ProcessConfig($Hub) {
    $env:HUB_ROOT = $Hub.root
    $env:HUB_CONFIG_PATH = $Hub.config_path
    $env:HUB_ENV_FILE = $Hub.env_file
}
function Clear-A1ProxyTokens($Hub) {
    foreach ($name in @($Hub.cred_proxy.token_env,$Hub.default_proxy_token_env) | Select-Object -Unique) {
        if ($name) { [Environment]::SetEnvironmentVariable($name,$null,'Process') }
    }
}
function Read-A1Routing { Invoke-A1Config @('show-routing') }
function Get-A1Executable([string]$Name) {
    $cmd = Get-Command -Name $Name -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $cmd.Source
}
function Get-A1Lane($Cfg,$Id) {
    $laneCfg = $Cfg.lanes.$Id
    $limit = $laneCfg.max_concurrency
    if ($null -ne $laneCfg.PSObject.Properties['max_concurrency'] -and
        (($limit -isnot [int] -and $limit -isnot [long] -and $limit -isnot [double]) -or
         $limit -lt 0 -or $limit -gt 9007199254740991 -or [Math]::Truncate([double]$limit) -ne $limit)) {
        throw "$Id 的 max_concurrency 必须为非负安全整数。"
    }
    if ($Id -eq 'agy') {
        if ($laneCfg.PSObject.Properties['model'] -and ($laneCfg.model -isnot [string] -or [string]::IsNullOrWhiteSpace($laneCfg.model))) { throw 'agy 的 model 必须为非空字符串。' }
        if (![string]::Equals($Cfg.agy_auth_mode,'native',[StringComparison]::Ordinal) -and
            (![IO.Path]::IsPathRooted($laneCfg.gemini_home) -or $laneCfg.model_provider -cne 'gemini')) { throw 'agy 路由无效。' }
    } elseif (![IO.Path]::IsPathRooted($laneCfg.codex_home) -or
        $laneCfg.provider_name -isnot [string] -or $laneCfg.provider_name -cnotmatch '\A[A-Za-z0-9_]+\z' -or
        $laneCfg.model -isnot [string] -or $laneCfg.model -cnotmatch '\A[A-Za-z0-9_.-]+\z' -or
        $laneCfg.wire_api -cne 'responses' -or $laneCfg.effort.default -cnotin @('low','medium','high','xhigh','max')) { throw "$Id 路由无效。" }
    $laneCfg
}
function Test-A1Enabled($Cfg,$Id) {
    $l = $Cfg.lanes.$Id
    if (!$l) { return $false }
    if ($null -ne $l.enabled -and $l.enabled -isnot [bool]) { throw "$Id 的 enabled 必须为布尔值。" }
    return ($null -eq $l.enabled -or $l.enabled)
}
function Get-A1Url([string]$Value) {
    $uri = $null
    if ($Value -match '[\x00-\x20\x7f\\]' -or $Value -notmatch '\Ahttps?://' -or
        ![Uri]::TryCreate($Value,[UriKind]::Absolute,[ref]$uri) -or !$uri.Host -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw '端点必须是无凭据、查询和片段的 HTTP(S) 基地址。' }
    if ($uri.Scheme -eq 'http') {
        $hostName = $uri.DnsSafeHost.Trim('[',']')
        $allowed = $hostName -in @('localhost','127.0.0.1')
        if ($uri.HostNameType -eq [UriHostNameType]::IPv6) {
            $allowed = [Net.IPAddress]::IPv6Loopback.Equals([Net.IPAddress]::Parse($hostName))
        }
        if ($uri.HostNameType -eq [UriHostNameType]::IPv4) {
            $b = [Net.IPAddress]::Parse($hostName).GetAddressBytes()
            $allowed = $allowed -or $b[0] -eq 10 -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168)
        }
        if (!$allowed) { throw '公网端点请使用 HTTPS。' }
        # 标准错误不污染 Codex/agy 的协议标准输出。
        [Console]::Error.WriteLine('当前端点使用回环或内网明文 HTTP。')
    }
    $uri.AbsoluteUri.TrimEnd('/')
}
function Get-A1UrlHash($Url) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Url))).Replace('-','') } finally { $sha.Dispose() }
}
function Get-A1EnvName($Id) {
    if ($Id -eq 'foreground') { return 'GUCHEN_HUB_CODEX_FG_API_KEY' }
    return 'GUCHEN_HUB_CODEX_BG_API_KEY'
}
function Clear-A1Auth {
    foreach ($item in @(Get-ChildItem Env:)) {
        if ($item.Name -match '(?:\A|_)API_?KEY\z' -or $item.Name -match '\A(?:GUCHEN_HUB_CODEX_.*(?:KEY|TOKEN)|(?:CODEX|OPENAI|GEMINI|GOOGLE|ANTHROPIC)_(?:.*_)?(?:KEY|TOKEN|CREDENTIALS)|GOOGLE_GEMINI_BASE_URL|OPENAI_BASE_URL|CODEX_HOME|CODEX_AUTH_JSON|GOOGLE_GENAI_USE_VERTEXAI|GEMINI_CLI_USE_VERTEX)\z') {
            [Environment]::SetEnvironmentVariable($item.Name,$null,'Process')
        }
    }
}
function Set-A1Profile($Dir) {
    [void][IO.Directory]::CreateDirectory($Dir)
    $env:USERPROFILE = $Dir
    $env:HOME = $Dir
}
function Set-A1Paths($Cfg) {
    $blocked = @($Cfg.lanes.agy.gemini_home,"$A1Root\runtime\bin")
    $tail = foreach ($entry in ($env:Path -split ';')) {
        if (!$entry.Trim()) { continue }
        $full = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"'))
        if (![IO.Path]::IsPathRooted($full)) { continue }
        if ([IO.Path]::GetFullPath($full).TrimEnd('\') -in $blocked) { continue }
        # 其他 PATH 别名若也能找到真实 agy，同样从服务搜索路径移除。
        if ((Test-Path -LiteralPath (Join-Path $full 'agy.exe')) -or (Test-Path -LiteralPath (Join-Path $full 'agy.cmd'))) { continue }
        $entry
    }
    $env:Path = (@("$A1Root\runtime\pwsh","$A1Root\runtime\bin","$A1Root\runtime\npm","$A1Root\runtime\uv\bin") + @($tail) | Select-Object -Unique) -join ';'
    $env:UV_PYTHON_INSTALL_DIR = "$A1Root\runtime\uv\python"
    $env:UV_CACHE_DIR = "$A1Root\runtime\uv\cache"
}
function Get-A1Slots {
    if ($A1LaneSlots) { return $A1LaneSlots }
    (Get-A1Hub).lane_slots
}
function Enter-A1Lock($Name,[int]$WaitMs=15000,[switch]$TryOnly) {
    $slots = (Get-A1Slots).ToUpperInvariant()
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $scope = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($slots))) }
    finally { $hash.Dispose() }
    $mutex = [Threading.Mutex]::new($false,"Global\GuchenHub-A1-$scope-$Name")
    try {
        try { $held = $mutex.WaitOne($WaitMs) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held -and $TryOnly) { $mutex.Dispose(); return }
        if (!$held) { throw '泳道配置或执行锁正忙。' }
        return $mutex
    } catch { $mutex.Dispose(); throw }
}
function Exit-A1Lock($Mutex) {
    if ($Mutex) { $Mutex.ReleaseMutex(); $Mutex.Dispose() }
}
# 目录只提供待探测的槽号。即使缩容，仍按高编号互斥锁的实际持有状态计数。
function Enter-A1LaneSlot([string]$Lane,[long]$Limit,[bool]$Exclusive) {
    $Lane = $Lane.ToLowerInvariant()
    $gate = Enter-A1Lock "admit-$Lane"
    try {
        # 沿用旧版首槽作为独占锁，升级时先等待尚在首槽的旧宿主结束。
        $exclusiveLock = Enter-A1Lock "execute-$Lane" 0 -TryOnly
        if (!$exclusiveLock) { return }
        try {
            $dir = [IO.Directory]::CreateDirectory((Join-Path (Get-A1Slots) $Lane)).FullName
            $indices = [Collections.Generic.HashSet[long]]::new()
            foreach ($path in [IO.Directory]::EnumerateFiles($dir)) {
                $leaf = [IO.Path]::GetFileName($path)
                if ($leaf -cmatch '\A([1-9][0-9]*)(?:\.[0-9a-f]{32})?\z') {
                    [long]$index = 0
                    if ([long]::TryParse($Matches[1],[ref]$index)) { $null = $indices.Add($index) }
                }
            }
            $busy = [Collections.Generic.HashSet[long]]::new()
            foreach ($index in $indices) {
                $probe = Enter-A1Lock "execute-$Lane-Slot-$index" 0 -TryOnly
                if ($probe) { Exit-A1Lock $probe }
                else { $null = $busy.Add($index) }
            }
            if ($busy.Count -ge $Limit -or ($Exclusive -and $busy.Count)) { return }
            if ($Exclusive) {
                $slot = @{Mutex=$exclusiveLock; Marker=$null}
                $exclusiveLock = $null
                return $slot
            }
            [long]$index = 1
            while ($busy.Contains($index)) { $index++ }
            $mutex = Enter-A1Lock "execute-$Lane-Slot-$index" 0 -TryOnly
            if (!$mutex) { return }
            try {
                $marker = Join-Path $dir ("$index." + [Guid]::NewGuid().ToString('N'))
                $stream = [IO.FileStream]::new($marker,[IO.FileMode]::CreateNew,
                    [IO.FileAccess]::Write,[IO.FileShare]::Read,1,[IO.FileOptions]::DeleteOnClose)
                return @{Mutex=$mutex; Marker=$stream}
            } catch { Exit-A1Lock $mutex; throw }
        } finally { Exit-A1Lock $exclusiveLock }
    } finally { Exit-A1Lock $gate }
}
function Get-A1Envelope($Dir,$Url) {
    $box = Read-A1Json (Join-Path $Dir 'api-key.dpapi')
    if ($box.endpoint_sha256 -cne (Get-A1UrlHash $Url) -or $box.ciphertext -isnot [string] -or $box.ciphertext -cnotmatch '\A(?:[0-9a-fA-F]{2})+\z') { throw '端点与凭据绑定或密文格式无效。' }
    $box
}
function Add-A1AgySettings($Plan,$Lane) {
    $path = Join-Path $Lane.gemini_home 'settings.json'
    $exists = [IO.File]::Exists($path)
    $settings = if ($exists) { Read-A1Json $path } else { [pscustomobject]@{} }
    $changed = $false
    if (!$settings.PSObject.Properties['modelProvider']) {
        $settings | Add-Member NoteProperty modelProvider $Lane.model_provider
        $changed = $true
    }
    if ($Lane.model -and $Lane.model -cne $settings.model) {
        $settings | Add-Member -Force NoteProperty model $Lane.model
        $changed = $true
    }
    if ($changed) { $Plan[$path] = $settings | ConvertTo-Json -Depth 100 }
}
function Resolve-A1Agy($Hub) {
    $shim = Join-Path $Hub.root 'runtime\bin\agy.cmd'
    Get-Command -Name $Hub.binaries.agy -CommandType Application -All -ErrorAction SilentlyContinue |
        Where-Object { $_.Source -ine $shim } | Select-Object -First 1 -ExpandProperty Source
}
function Get-A1AgyState($Cfg,[string]$Exe = (Resolve-A1Agy (Get-A1Hub))) {
    if (!(Test-A1Enabled $Cfg 'agy')) { return }
    $lane = Get-A1Lane $Cfg 'agy'
    if (!$Exe) { return }
    if ([string]::Equals($Cfg.agy_auth_mode,'native',[StringComparison]::Ordinal)) {
        if ([IO.File]::Exists($exe)) { @{Exe=$exe} }
        return
    }
    $dir = $lane.gemini_home
    foreach ($path in $exe,"$dir\settings.json","$dir\endpoint.json","$dir\api-key.dpapi") {
        if (![IO.File]::Exists($path)) { return }
    }
    if ((Read-A1Json "$dir\settings.json").modelProvider -cne 'gemini') { throw 'agy 设置无效。' }
    $url = Get-A1Url (Read-A1Json "$dir\endpoint.json").base_url
    @{Dir=$dir; Exe=$exe; Url=$url; Box=(Get-A1Envelope $dir $url)}
}
function Get-A1AgyShim($Cfg,[string]$Exe = (Resolve-A1Agy (Get-A1Hub))) {
    if (Get-A1AgyState $Cfg $Exe) { Get-A1Shim 'agy' $Exe }
}
function Get-A1Shim($Id,[string]$AgyExe) {
    $template = [IO.File]::ReadAllText("$A1ScriptRoot\runtime\bin\codex.cmd")
    if ($AgyExe) {
        $binding = 'set "HUB_AGY_BIN=' + $AgyExe.Replace('%','%%') + '"'
        $template = $template.Replace('setlocal DisableDelayedExpansion',"setlocal DisableDelayedExpansion`r`n$binding")
    }
    $template.Replace('%~dp0..\..',$A1ScriptRoot.Replace('%','%%')).Replace(' foreground %*'," $Id %*")
}
# 同卷暂存并验证全批，再逐文件替换；替换失败按逆序恢复。
function Write-A1Batch([Collections.IDictionary]$Files) {
    $rows = [Collections.Generic.List[object]]::new()
    try {
        foreach ($path in $Files.Keys) {
            $value = $Files[$path]
            $exists = [IO.File]::Exists($path)
            if (!$exists -and $null -eq $value) { continue }
            if ($exists -and $null -ne $value -and [IO.File]::ReadAllText($path) -ceq $value -and
                !([BitConverter]::ToString([IO.File]::ReadAllBytes($path)).StartsWith('EF-BB-BF'))) { continue }
            $temp = Join-Path ([IO.Path]::GetDirectoryName($path)) ([IO.Path]::GetRandomFileName())
            $row = @{Path=$path; Temp=$temp; Backup="$temp.bak"; Exists=$exists; Delete=($null -eq $value); Done=$false}
            $rows.Add($row)
            if ($row.Delete) { continue }
            [IO.File]::WriteAllText($temp,$value,$A1Utf8)
            switch ([IO.Path]::GetExtension($path)) {
                '.toml' { $null = Invoke-A1Toml ([IO.File]::ReadAllText($temp)) @{} '' @{} }
                { $_ -in '.json','.dpapi' } { $null = Read-A1Json $temp }
            }
        }
        foreach ($row in $rows) {
            if ($row.Delete) { [IO.File]::Move($row.Path,$row.Backup) }
            elseif ($row.Exists) { [IO.File]::Replace($row.Temp,$row.Path,$row.Backup) }
            else { [IO.File]::Move($row.Temp,$row.Path) }
            $row.Done = $true
        }
    } catch {
        for ($i=$rows.Count-1; $i -ge 0; $i--) {
            $row = $rows[$i]
            if (!$row.Done) { continue }
            if ($row.Delete) { [IO.File]::Move($row.Backup,$row.Path) }
            elseif ($row.Exists) { [IO.File]::Replace($row.Backup,$row.Path,[System.Management.Automation.Language.NullString]::Value) }
            else { [IO.File]::Delete($row.Path) }
        }
        throw
    } finally { foreach ($row in $rows) { [IO.File]::Delete($row.Temp) } }
    foreach ($row in $rows) { [IO.File]::Delete($row.Backup) }
}
