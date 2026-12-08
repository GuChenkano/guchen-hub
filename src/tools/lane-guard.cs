using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;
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
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint PageFaults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting accounting, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, uint flags, IntPtr environment, IntPtr directory, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate, uint access, bool inherit, uint options);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static IntPtr NewJob() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero);
        try {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))));
        } catch { CloseHandle(job); throw; }
        return job;
    }
    public static void BindHost(IntPtr host) {
        IntPtr job = NewJob();
        try { Check(AssignProcessToJobObject(job, host)); }
        catch { CloseHandle(job); throw; }
        // 守卫持有唯一句柄；守卫退出时由内核终止绑定的宿主及子孙。
    }

    static IntPtr InheritableHandle(IntPtr handle) {
        IntPtr current = GetCurrentProcess(), duplicate;
        Check(DuplicateHandle(current, handle, current, out duplicate, 0, true, 2)); // DUPLICATE_SAME_ACCESS
        return duplicate;
    }
    static string Quote(string value) {
        // Escape backslashes before quotes and before the closing quote for Windows argv parsing.
        return "\"" + System.Text.RegularExpressions.Regex.Replace(value, "(\\\\*)(\"|$)",
            match => match.Groups[1].Value + match.Value.Replace("\"", "\\\"")) + "\"";
    }
    static ProcessInfo StartInJob(IntPtr job, string application, StringBuilder command, IntPtr input) {
        var startup = new Startup { Size = (uint)Marshal.SizeOf(typeof(Startup)), Flags = 0x100 }; // STARTF_USESTDHANDLES
        ProcessInfo child;
        try {
            startup.Input = InheritableHandle(input);
            startup.Output = InheritableHandle(GetStdHandle(-11));
            startup.Error = InheritableHandle(GetStdHandle(-12));
            Check(CreateProcess(application, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004,
                IntPtr.Zero, IntPtr.Zero, ref startup, out child)); // CREATE_NO_WINDOW | CREATE_SUSPENDED
        } finally {
            if (startup.Input != IntPtr.Zero) CloseHandle(startup.Input);
            if (startup.Output != IntPtr.Zero) CloseHandle(startup.Output);
            if (startup.Error != IntPtr.Zero) CloseHandle(startup.Error);
        }
        try {
            Check(AssignProcessToJobObject(job, child.Process));
            Check(ResumeThread(child.Thread) != UInt32.MaxValue);
        } catch { TerminateProcess(child.Process, 1); CloseHandle(child.Process); throw; }
        finally { CloseHandle(child.Thread); }
        return child;
    }
    static uint Active(IntPtr job) {
        Accounting accounting;
        Check(QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return accounting.Active;
    }
    static string GitStopEvent(string id) { return @"Local\GuchenHub-Git-" + Guid.Parse(id).ToString("D"); }
    public static int StopGit(string id) {
        using (var stop = EventWaitHandle.OpenExisting(GitStopEvent(id))) return stop.Set() ? 0 : 10;
    }
    // The keeper owns update-ref's stdin so it can explicitly abort a prepared transaction after the CLI exits.
    sealed class RefInput : IDisposable {
        readonly AnonymousPipeServerStream pipe = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        readonly StreamWriter writer;
        bool closed;
        public RefInput() { writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" }; }
        public IntPtr ChildHandle { get { return pipe.ClientSafePipeHandle.DangerousGetHandle(); } }
        public void StartForwarding() {
            pipe.DisposeLocalCopyOfClientHandle();
            new Thread(Forward) { IsBackground = true }.Start();
        }
        void Forward() {
            try {
                using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
                    ForwardLines(reader);
                }
            } catch (IOException) { /* The CLI pipe may break without returning EOF. */ }
            finally { Abort(); }
        }
        void ForwardLines(StreamReader reader) {
            string line;
            while ((line = reader.ReadLine()) != null) {
                lock (writer) {
                    if (closed) return;
                    writer.WriteLine(line);
                    if (line == "commit" || line == "abort") { Dispose(); return; }
                }
            }
        }
        public void Abort() {
            lock (writer) {
                if (closed) return;
                try { writer.WriteLine("abort"); }
                catch (IOException) { }
                finally { Dispose(); }
            }
        }
        public void Dispose() {
            lock (writer) {
                if (closed) return;
                closed = true;
                try { writer.Dispose(); }
                catch (IOException) { }
            }
        }
    }
    public static int RunGit(string[] args) {
        using (var owner = Process.GetProcessById(Int32.Parse(args[1])))
        using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, GitStopEvent(args[2])))
        using (var refInput = args.Length == 6 && args[4] == "update-ref" && args[5] == "--stdin" ? new RefInput() : null) {
            IntPtr job = NewJob();
            try {
                // Keep a process handle so exit detection does not depend on reopening the CLI PID.
                var ownerHandle = owner.Handle;
                if (owner.HasExited || stop.WaitOne(0)) return 10;
                var command = new StringBuilder(Quote(args[3]));
                for (int i = 4; i < args.Length; i++) command.Append(' ').Append(Quote(args[i]));
                var child = StartInJob(job, args[3], command, refInput == null ? GetStdHandle(-10) : refInput.ChildHandle);
                try {
                    if (refInput != null) refInput.StartForwarding();
                    int ownerGrace = refInput == null ? 1000 : 5000;
                    int stopGrace = refInput == null ? 0 : 750;
                    Stopwatch shutdown = null;
                    while (Active(job) != 0) {
                        bool requested = stop.WaitOne(shutdown == null ? 10 : 0);
                        if (shutdown == null && (requested || owner.HasExited)) {
                            shutdown = Stopwatch.StartNew();
                            if (refInput != null) refInput.Abort();
                        }
                        int grace = requested ? stopGrace : ownerGrace;
                        if (shutdown != null && shutdown.ElapsedMilliseconds >= grace) {
                            Check(TerminateJobObject(job, 1));
                            while (Active(job) != 0) Thread.Sleep(10);
                            break;
                        }
                        if (shutdown != null) Thread.Sleep(10);
                    }
                    uint exitCode;
                    Check(GetExitCodeProcess(child.Process, out exitCode));
                    Console.Error.WriteLine("GUCHEN_HUB_GIT_JOB_EMPTY=" + args[2]);
                    return unchecked((int)exitCode);
                } finally { CloseHandle(child.Process); }
            } finally { CloseHandle(job); }
        }
    }
}

// 只处理 Windows Job、互斥锁和持有期。协议不传递 CLI 参数或认证信息。
class LaneGuard {
    static string scope;
    static Mutex Take(string name, int timeout) {
        var mutex = new Mutex(false, scope + name);
        try { if (mutex.WaitOne(timeout)) return mutex; }
        catch (AbandonedMutexException) { return mutex; }
        mutex.Dispose();
        if (timeout != 0) throw new TimeoutException();
        return null;
    }
    static void Release(Mutex mutex) {
        if (mutex != null) { mutex.ReleaseMutex(); mutex.Dispose(); }
    }
    static bool Admit(string lane, long limit, string dir) {
        if (limit == 0) return true;
        string prefix = "execute-" + lane;
        var gate = Take("admit-" + lane, 15000);
        try {
            var exclusive = Take(prefix, 0);
            if (exclusive == null) return false;
            try {
                Directory.CreateDirectory(dir);
                var busy = new HashSet<long>();
                foreach (string path in Directory.GetFiles(dir)) {
                    long index;
                    if (!Int64.TryParse(Path.GetFileName(path).Split('.')[0], out index) || index < 1) continue;
                    var probe = Take(prefix + "-Slot-" + index, 0);
                    if (probe == null) busy.Add(index); else Release(probe);
                }
                if (busy.Count >= limit) return false;
                long slot = 1;
                while (busy.Contains(slot)) slot++;
                held = Take(prefix + "-Slot-" + slot, 0);
                if (held == null) return false;
                marker = new FileStream(Path.Combine(dir, slot + "." + Guid.NewGuid().ToString("N")),
                    FileMode.CreateNew, FileAccess.Write, FileShare.Read, 1, FileOptions.DeleteOnClose);
                return true;
            } finally { Release(exclusive); }
        } finally { Release(gate); }
    }
    static Mutex held;
    static FileStream marker;
    static int Main(string[] args) {
        try {
            if (args[0] == "--git") return A1ChildJob.RunGit(args);
            if (args[0] == "--stop-git") return A1ChildJob.StopGit(args[1]);
            using (var host = Process.GetProcessById(Int32.Parse(args[0]))) {
                string slots = Path.GetFullPath(args[3]);
                if (Path.GetFileName(args[1]) != args[1] || args[1] == "." || args[1] == "..") return 10;
                using (var hash = System.Security.Cryptography.SHA256.Create()) {
                    scope = @"Global\GuchenHub-A1-" + BitConverter.ToString(hash.ComputeHash(
                        System.Text.Encoding.UTF8.GetBytes(slots.ToUpperInvariant()))) + "-";
                }
                if (!Admit(args[1], Int64.Parse(args[2]), Path.Combine(slots, args[1]))) return 21;
                var config = Take("config", 15000);
                A1ChildJob.BindHost(host.Handle);
                Console.WriteLine("ready");
                // 宿主在原生子进程创建后关闭写端，随即允许其他泳道同步配置。
                Console.ReadLine();
                Release(config);
                host.WaitForExit();
            }
            return 0;
        } catch { return 10; }
        finally {
            Release(held);
            if (marker != null) marker.Dispose();
        }
    }
}
