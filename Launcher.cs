using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Launcher
{
    private const int GatewayPort = 16839;
    private const string Name = "Context Curator";
    private static readonly string GatewayUrl = "http://127.0.0.1:" + GatewayPort;
    private const uint TcpListenerTable = 3;
    private const uint BufferTooSmall = 122;

    [StructLayout(LayoutKind.Sequential)]
    private struct TcpOwnerRow
    {
        public uint State, LocalAddress, LocalPort, RemoteAddress, RemotePort, ProcessId;
    }

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref uint size, bool ordered,
        uint family, uint tableClass, uint reserved);

    private enum ServiceStatus { Missing, Occupied, Ready }

    [STAThread]
    private static int Main(string[] args)
    {
        bool checkOnly = Array.IndexOf(args, "--check") >= 0;
        bool restart = !checkOnly || Array.IndexOf(args, "--restart") >= 0;
        try
        {
            using (var gate = new Mutex(false, @"Local\CodexContextCuratorLauncher"))
            {
                bool acquired;
                try { acquired = gate.WaitOne(TimeSpan.FromSeconds(15)); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new InvalidOperationException("另一个启动程序还在等待网关。");
                try { EnsureGateway(restart); }
                finally { gate.ReleaseMutex(); }
            }
            if (!checkOnly) Process.Start(new ProcessStartInfo(GatewayUrl + "/curator") { UseShellExecute = true });
            return 0;
        }
        catch (Exception error)
        {
            if (checkOnly) Console.Error.WriteLine(error.Message);
            else MessageBox.Show(error.Message, Name, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }

    private static void EnsureGateway(bool restart)
    {
        ServiceStatus current = Probe();
        if (current == ServiceStatus.Ready && !restart) return;
        if (current == ServiceStatus.Occupied)
            throw new InvalidOperationException("本机端口 16839 已被占用，或仍在运行旧版 T 网关。");

        string folder = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(folder, "gateway.mjs");
        if (!File.Exists(script))
            throw new FileNotFoundException("找不到 gateway.mjs。请从原来的 Codex_T_Local 文件夹运行启动程序。");

        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string node = FindExecutable("node.exe", Path.Combine(programFiles, "nodejs", "node.exe"));
        if (node == null) throw new FileNotFoundException("找不到 Node.js。此启动程序需要本机的 Node.js 22 或更高版本。");

        var info = new ProcessStartInfo(node, "\"" + script + "\" " + GatewayPort);
        info.WorkingDirectory = folder;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.WindowStyle = ProcessWindowStyle.Hidden;
        string codex = FindCodex();
        if (codex != null) info.EnvironmentVariables["CODEX_CURATOR_CODEX_EXE"] = codex;
        ApplySystemProxy(info);

        if (current == ServiceStatus.Ready)
            info.Arguments += StopVerifiedGateway(script);

        using (Process gateway = Process.Start(info))
        {
            var wait = Stopwatch.StartNew();
            while (wait.Elapsed < TimeSpan.FromSeconds(12))
            {
                if (Probe() == ServiceStatus.Ready && ListenerProcessId() == gateway.Id) return;
                if (gateway.HasExited)
                    throw new InvalidOperationException("网关启动后退出，退出码为 " + gateway.ExitCode + "。请检查 Node.js 和本地端口。");
                Thread.Sleep(250);
            }
        }
        throw new TimeoutException("网关没有在预期时间内启动。请检查本地端口 16839。");
    }

    private static int ListenerProcessId()
    {
        uint size = 0;
        uint family = (uint)AddressFamily.InterNetwork;
        uint status = GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, TcpListenerTable, 0);
        uint loopback = BitConverter.ToUInt32(IPAddress.Loopback.GetAddressBytes(), 0);
        for (int attempt = 0; status == BufferTooSmall && attempt < 3; attempt++)
        {
            IntPtr table = Marshal.AllocHGlobal(checked((int)size));
            try
            {
                status = GetExtendedTcpTable(table, ref size, false, family, TcpListenerTable, 0);
                if (status != 0) continue;
                int count = Marshal.ReadInt32(table);
                int rowSize = Marshal.SizeOf(typeof(TcpOwnerRow));
                for (int index = 0; index < count; index++)
                {
                    IntPtr rowAddress = IntPtr.Add(table, sizeof(uint) + index * rowSize);
                    var row = (TcpOwnerRow)Marshal.PtrToStructure(rowAddress, typeof(TcpOwnerRow));
                    int port = unchecked((ushort)IPAddress.NetworkToHostOrder(unchecked((short)row.LocalPort)));
                    if (row.LocalAddress == loopback && port == GatewayPort)
                        return checked((int)row.ProcessId);
                }
                return 0;
            }
            finally { Marshal.FreeHGlobal(table); }
        }
        throw new InvalidOperationException("无法确认本地 T 网关进程，Windows 错误码 " + status + "。");
    }

    private static string StopVerifiedGateway(string currentScript)
    {
        int owner = ListenerProcessId();
        if (owner == 0) return "";
        using (var gateway = Process.GetProcessById(owner))
        using (var description = new ManagementObject("Win32_Process.Handle='" + owner + "'"))
        {
            string command = description["CommandLine"] as string ?? "";
            string nodeAndScript = "^\\s*(?:\"[^\"]+\"|\\S+)\\s+(?:\"(?<script>[^\"]+)\"|(?<script>\\S+))";
            Match launch = Regex.Match(command, nodeAndScript + "\\s+" + GatewayPort
                + "(?<review>\\s+--review-ordinary-turns)?\\s*$");
            string script = launch.Groups["script"].Value;
            bool knownScript = String.Equals(script, "gateway.mjs", StringComparison.OrdinalIgnoreCase)
                || String.Equals(script, currentScript, StringComparison.OrdinalIgnoreCase);
            if (!String.Equals(gateway.ProcessName, "node", StringComparison.OrdinalIgnoreCase)
                || !knownScript || Probe() != ServiceStatus.Ready || ListenerProcessId() != owner)
                throw new InvalidOperationException("无法确认 16839 端口属于这个 T 网关，请检查当前运行的程序。");

            gateway.Kill();
            if (!gateway.WaitForExit(5000)) throw new TimeoutException("旧 T 网关未在预期时间内退出。");
            return launch.Groups["review"].Success ? " --review-ordinary-turns" : "";
        }
    }

    private static ServiceStatus Probe()
    {
        var request = (HttpWebRequest)WebRequest.Create(GatewayUrl + "/health");
        request.Proxy = null;
        request.Timeout = 1100;
        request.ReadWriteTimeout = 1100;
        request.AllowAutoRedirect = false;
        try
        {
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                object ready, curator, namedSessions;
                return data != null && data.TryGetValue("ready", out ready) && true.Equals(ready)
                    && data.TryGetValue("curator", out curator) && true.Equals(curator)
                    && data.TryGetValue("namedSessions", out namedSessions) && true.Equals(namedSessions)
                    ? ServiceStatus.Ready : ServiceStatus.Occupied;
            }
        }
        catch (WebException error)
        {
            if (error.Response != null) error.Response.Close();
            if (error.Response != null) return ServiceStatus.Occupied;
            using (var socket = new TcpClient(AddressFamily.InterNetwork))
            {
                try
                {
                    var connect = socket.ConnectAsync(IPAddress.Loopback, GatewayPort);
                    return connect.Wait(400) && socket.Connected ? ServiceStatus.Occupied : ServiceStatus.Missing;
                }
                catch (AggregateException) { return ServiceStatus.Missing; }
                catch (SocketException) { return ServiceStatus.Missing; }
            }
        }
        catch (ArgumentException) { return ServiceStatus.Occupied; }
        catch (InvalidOperationException) { return ServiceStatus.Occupied; }
    }

    private static string FindExecutable(string name, string preferred)
    {
        if (!String.IsNullOrEmpty(preferred) && File.Exists(preferred)) return preferred;
        foreach (string part in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            string folder = part.Trim().Trim('"');
            if (folder.Length == 0) continue;
            string candidate = Path.Combine(folder, name);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static string FindCodex()
    {
        string executable = FindExecutable("codex.exe", Environment.GetEnvironmentVariable("CODEX_CURATOR_CODEX_EXE"));
        if (executable != null) return executable;
        string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        if (!File.Exists(powershell)) return null;
        var info = new ProcessStartInfo(powershell,
            "-NoProfile -NonInteractive -Command \"(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation\"");
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = true;
        try
        {
            using (Process lookup = Process.Start(info))
            {
                if (!lookup.WaitForExit(2500)) return null;
                string basePath = lookup.StandardOutput.ReadToEnd().Trim();
                if (basePath.Length == 0) return null;
                string candidate = Path.Combine(basePath, @"app\resources\codex.exe");
                return File.Exists(candidate) ? candidate : null;
            }
        }
        catch (System.ComponentModel.Win32Exception) { return null; }
    }

    private static void ApplySystemProxy(ProcessStartInfo info)
    {
        if (!String.IsNullOrEmpty(info.EnvironmentVariables["HTTPS_PROXY"])) return;
        try
        {
            var upstream = new Uri("https://chatgpt.com");
            var proxy = WebRequest.GetSystemWebProxy().GetProxy(upstream);
            if (proxy != null && !proxy.Equals(upstream)) info.EnvironmentVariables["HTTPS_PROXY"] = proxy.AbsoluteUri;
        }
        catch (InvalidOperationException) { }
    }
}
