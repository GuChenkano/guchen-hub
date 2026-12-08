# 仅由 invoke-lane 启动的独立 PowerShell 子进程调用。主服务不加载此文件。
function ConvertTo-A1NativeArg([string]$Value) {
    $escaped = [regex]::Replace($Value,'(\\*)"','$1$1\"')
    '"' + [regex]::Replace($escaped,'(\\+)\z','$1$1') + '"'
}
function Set-A1ChildSecret($Info,$Name,$Box) {
    $secure = ConvertTo-SecureString -String $Box.ciphertext
    try {
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $Info.EnvironmentVariables[$Name] = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    } finally { $secure.Dispose() }
}
function New-A1NativeInfo($Id,$Exe,$Params) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.UseShellExecute = $false
    $info.WorkingDirectory = (Get-Location).ProviderPath
    $nativeArgs = foreach ($value in $params) { ConvertTo-A1NativeArg $value }
    if ($id -eq 'agy') {
        $info.FileName = $exe
        $info.Arguments = $nativeArgs -join ' '
    } else {
        # npm 的 .cmd 将 %* 再传给 node，每层 cmd 都要单独转义元字符。
        $quoted = foreach ($arg in $nativeArgs) {
            $arg = [regex]::Replace($arg,'[()\[\]%!^"\x60<>&|;, *?]','^$0')
            [regex]::Replace($arg,'[()\[\]%!^"\x60<>&|;, *?]','^$0')
        }
        $info.FileName = "$env:SystemRoot\System32\cmd.exe"
        $info.Arguments = '/d /v:off /s /c "'+$exe+' '+($quoted -join ' ')+'"'
    }
    $info
}
function Initialize-A1ChildJob {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class A1ChildJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static void BindHost() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))) ||
                !AssignProcessToJobObject(job, GetCurrentProcess()))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        } catch { CloseHandle(job); throw; }
        // 宿主独占这个不可继承的句柄，留给内核在宿主退出时关闭；原生子孙从创建起即属于此 Job。
    }
}
'@
    try { [A1ChildJob]::BindHost() }
    catch {
        [Console]::Error.WriteLine("无法绑定泳道进程树，已取消启动 CLI：$($_.Exception.GetBaseException().Message)")
        throw
    }
}
function Invoke-A1Child($Request) {
    $hub = Get-A1Hub
    $A1Root = $hub.root
    $A1LaneSlots = $hub.lane_slots
    Clear-A1Auth
    Clear-A1ProxyTokens $hub
    Set-A1ProcessConfig $hub
    $id = $Request.lane
    $cfg = Read-A1Routing
    if (!(Test-A1Enabled $cfg $id)) { return 20 }
    $l = Get-A1Lane $cfg $id
    if ($Request.reportModel -and ($l.read_only -ne $true -or !$l.model)) { throw '模型回执要求配置只读泳道和模型。' }
    $agyExe = if ($id -eq 'agy') { Resolve-A1Agy $hub }
    if ($id -eq 'agy' -and !$agyExe) { return 20 }
    Set-A1Paths $cfg
    $readOnly = $id -eq 'background' -or $l.read_only -eq $true -or $Request.readOnly
    if ($readOnly -and !$Request.probe -and @($Request.argv).Count -ne 1) { throw '只读执行需要一个提示词。' }
    $lock = $null
    $limit = $l.max_concurrency
    if ($null -eq $limit -and $Request.exclusive) { $limit = 1 }
    if ($limit -gt 0) {
        $lock = Enter-A1LaneSlot $id $limit ([bool]$Request.exclusive)
        if (!$lock) { [Console]::Error.WriteLine('泳道执行槽位已满。'); return 21 }
    }
    try {
        Initialize-A1ChildJob
        Invoke-A1Native $Request $id $cfg $l $readOnly $agyExe
    } finally {
        if ($lock) {
            Exit-A1Lock $lock.Mutex
            if ($lock.Marker) { $lock.Marker.Dispose() }
        }
    }
}
function Invoke-A1Native($Request,$id,$cfg,$l,$readOnly,$agyExe) {
    $params = @($Request.argv)
    $nativeAgy = $id -eq 'agy' -and [string]::Equals($cfg.agy_auth_mode,'native',[StringComparison]::Ordinal)
    $key = $null
    $promptText = 'Reply with exactly A1_OK. Do not use tools or access files.'
    $configLock = Enter-A1Lock 'config'
    try {
        if ($id -eq 'agy') {
            $state = if ($agyExe) { Get-A1AgyState $cfg $agyExe } else { Get-A1AgyState $cfg }
            if (!$state) { return 20 }
            $exe = $state.Exe
            if ($Request.probe) { $params = @('--mode','plan','--sandbox','--print-timeout','60s','--print',$promptText) }
            elseif ($readOnly) {
                $params = @('--mode','plan','--sandbox','--print',$params[0])
                if ($Request.reportModel) { $params = @('--model',$l.model) + $params }
            }
            if (!$nativeAgy) {
                if ($l.model) {
                    $plan = @{}
                    Add-A1AgySettings $plan $l
                    Write-A1Batch $plan
                }
                Set-A1Profile $state.Dir
                $env:GOOGLE_GEMINI_BASE_URL = $state.Url
                $key = 'GEMINI_API_KEY'
                $box = $state.Box
                $params = @('--settings',"$($state.Dir)\settings.json") + $params
            }
        } else {
            Set-A1Profile "$A1Root\runtime\profile-foreground"
            $env:CODEX_HOME = $l.codex_home
            $path = "$env:CODEX_HOME\config.toml"
            if (![IO.File]::Exists($path) -or ![IO.File]::Exists("$env:CODEX_HOME\api-key.dpapi")) { return 20 }
            $old = [IO.File]::ReadAllText($path)
            $doc = Invoke-A1Toml $old @{model=$l.model} $l.provider_name @{}
            $key = $doc.provider.env_key
            if ($doc.selected -cne $l.provider_name -or $doc.provider.wire_api -cne 'responses' -or
                $key -cnotin @((Get-A1EnvName $id),('GUCHEN_HUB_CODEX_'+$id.ToUpperInvariant()+'_API_KEY'))) { throw 'Codex 配置与泳道认证不匹配。' }
            $box = Get-A1Envelope $env:CODEX_HOME (Get-A1Url $doc.provider.base_url)
            if ($old -cne $doc.text) { Write-A1Batch @{$path=$doc.text} }
            $exe = "$A1Root\runtime\npm\codex.cmd"
            if ($Request.probe -or $readOnly) {
                if (!$Request.probe) { $promptText = $params[0] }
                $params = @('exec','--strict-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--model',$l.model,'--',$promptText)
            }
        }
        if ($Request.probe) { Set-Location -LiteralPath $A1Root }
        $info = New-A1NativeInfo $id $exe $params
        if ($nativeAgy) {
            $profile = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
            if (![IO.Path]::IsPathRooted($profile)) { throw '找不到宿主用户配置目录。' }
            $info.EnvironmentVariables['HOME'] = $profile
            $info.EnvironmentVariables['USERPROFILE'] = $profile
            foreach ($name in @($info.EnvironmentVariables.Keys)) {
                if ($name -match '\A(?:GEMINI|GOOGLE|ANTHROPIC)_') { $info.EnvironmentVariables.Remove($name) }
            }
        }
        if ($key) { Set-A1ChildSecret $info $key $box }
        try { $proc = [Diagnostics.Process]::Start($info) }
        finally { if ($key) { $info.EnvironmentVariables.Remove($key) } }
        if ($Request.reportModel) {
            [Console]::Error.WriteLine('GUCHEN_HUB_LANE_MODEL=' + $l.model)
            [Console]::Error.WriteLine('GUCHEN_HUB_LANE_READ_ONLY_ENFORCEMENT=host_sandbox')
        }
    } finally { Exit-A1Lock $configLock }
    try {
        $proc.WaitForExit()
        if (($Request.probe -or $readOnly) -and $proc.ExitCode -ne 0) { return 11 }
        $proc.ExitCode
    } finally { $proc.Dispose() }
}
