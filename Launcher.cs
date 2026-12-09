using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Launcher
{
    private const string Panel = "http://127.0.0.1:16839/curator";
    private const string Health = "http://127.0.0.1:16839/health";
    private const string Name = "Context Curator";

    private enum ServiceStatus { Missing, Occupied, Ready }

    [STAThread]
    private static int Main(string[] args)
    {
        bool checkOnly = Array.IndexOf(args, "--check") >= 0;
        try
        {
            using (var gate = new Mutex(false, @"Local\CodexContextCuratorLauncher"))
            {
                bool acquired;
                try { acquired = gate.WaitOne(TimeSpan.FromSeconds(15)); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new InvalidOperationException("另一个启动程序还在等待网关。");
                try { EnsureGateway(); }
                finally { gate.ReleaseMutex(); }
            }
            if (!checkOnly) Process.Start(new ProcessStartInfo(Panel) { UseShellExecute = true });
            return 0;
        }
        catch (Exception error)
        {
            if (checkOnly) Console.Error.WriteLine(error.Message);
            else MessageBox.Show(error.Message, Name, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }

    private static void EnsureGateway()
    {
        ServiceStatus current = Probe();
        if (current == ServiceStatus.Ready) return;
        if (current == ServiceStatus.Occupied)
            throw new InvalidOperationException("本机端口 16839 已被占用，或仍在运行旧版 T 网关。");

        string folder = AppDomain.CurrentDomain.BaseDirectory;
        if (!File.Exists(Path.Combine(folder, "gateway.mjs")))
            throw new FileNotFoundException("找不到 gateway.mjs。请从原来的 Codex_T_Local 文件夹运行启动程序。");

        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string node = FindExecutable("node.exe", Path.Combine(programFiles, "nodejs", "node.exe"));
        if (node == null) throw new FileNotFoundException("找不到 Node.js。此启动程序需要本机的 Node.js 22 或更高版本。");

        var info = new ProcessStartInfo(node, "gateway.mjs 16839");
        info.WorkingDirectory = folder;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.WindowStyle = ProcessWindowStyle.Hidden;
        string codex = FindCodex();
        if (codex != null) info.EnvironmentVariables["CODEX_CURATOR_CODEX_EXE"] = codex;
        ApplySystemProxy(info);

        using (Process gateway = Process.Start(info))
        {
            var wait = Stopwatch.StartNew();
            while (wait.Elapsed < TimeSpan.FromSeconds(12))
            {
                if (Probe() == ServiceStatus.Ready) return;
                if (gateway.HasExited)
                    throw new InvalidOperationException("网关启动后退出，退出码为 " + gateway.ExitCode + "。请检查 Node.js 和本地端口。");
                Thread.Sleep(250);
            }
        }
        throw new TimeoutException("网关没有在预期时间内启动。请检查本地端口 16839。");
    }

    private static ServiceStatus Probe()
    {
        var request = (HttpWebRequest)WebRequest.Create(Health);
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
                    var connect = socket.ConnectAsync(IPAddress.Loopback, 16839);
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
