// KarpathyWiki 桌面托盘宿主（T08596）
// ------------------------------------------------------------------
// 职责：
//   1. 以 CreateNoWindow + 重定向 stdout/stderr 的方式拉起 karpathy-wiki.exe，
//      发布版双击快捷方式不再出现 CMD 控制台；服务端标准输出落到用户日志文件。
//   2. 只保留系统托盘图标；右键菜单提供「打开 / 打开日志目录 / 退出」，双击图标等同「打开」。
//   3. 退出时按可执行文件路径结束服务进程树（含服务端「受控重启」拉起的副本），
//      避免只关托盘、后台端口仍被占用。
// 说明：应用主界面是浏览器页面，因此「打开」= 确保服务在线后打开默认浏览器。
// 编译：scripts/build-exe.ps1 [6b] 用系统 csc 编译为 winexe（无控制台子系统），
//       目标框架 .NET Framework 4.x（Windows 10/11 自带，不额外分发运行时）。

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace KarpathyWikiTray
{
    internal static class Program
    {
        internal const string MutexName = @"Local\KarpathyWikiTray";
        internal const string ShowEventName = @"Local\KarpathyWikiTray.Show";
        internal const string QuitEventName = @"Local\KarpathyWikiTray.Quit";

        [STAThread]
        private static void Main(string[] args)
        {
            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // 已有托盘实例：把命令行参数转成一次信号后退出，保证单实例。
                    SignalExisting(args);
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext());
            }
        }

        private static void SignalExisting(string[] args)
        {
            string name = Program.ShowEventName;
            if (args != null && args.Length > 0 &&
                string.Equals(args[0], "--quit", StringComparison.OrdinalIgnoreCase))
            {
                name = Program.QuitEventName;
            }
            try
            {
                using (var evt = EventWaitHandle.OpenExisting(name))
                {
                    evt.Set();
                }
            }
            catch (WaitHandleCannotBeOpenedException)
            {
                // 没有实例在跑：静默退出。
            }
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private const int LogRotateBytes = 5 * 1024 * 1024;
        private readonly string _appDir;
        private readonly string _serverExe;
        private readonly string _logDir;
        private readonly string _trayLog;
        private readonly object _logLock = new object();

        private readonly NotifyIcon _icon;
        private readonly ContextMenuStrip _menu;
        private Process _server;
        private EventWaitHandle _showEvent;
        private EventWaitHandle _quitEvent;
        private RegisteredWaitHandle _showWait;
        private RegisteredWaitHandle _quitWait;
        private bool _exiting;

        public TrayContext()
        {
            _appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            _serverExe = Path.Combine(_appDir, "karpathy-wiki.exe");
            _logDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "KarpathyWiki", "logs");
            _trayLog = Path.Combine(_logDir, "tray.log");
            Directory.CreateDirectory(_logDir);

            _menu = new ContextMenuStrip();
            var openItem = new ToolStripMenuItem("打开 Karpathy Wiki");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenApp(); };
            var logItem = new ToolStripMenuItem("打开日志目录");
            logItem.Click += delegate { OpenLogDir(); };
            var exitItem = new ToolStripMenuItem("退出");
            exitItem.Click += delegate { ExitApp(); };
            _menu.Items.Add(openItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(logItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(exitItem);
            _menu.Items[0].Select();

            _icon = new NotifyIcon();
            _icon.Icon = LoadIcon();
            _icon.Text = "Karpathy Wiki";
            _icon.ContextMenuStrip = _menu;
            _icon.Visible = true;
            _icon.DoubleClick += delegate { OpenApp(); };

            _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ShowEventName);
            _quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.QuitEventName);
            _showWait = ThreadPool.RegisterWaitForSingleObject(_showEvent, OnShowSignal, null, Timeout.Infinite, false);
            _quitWait = ThreadPool.RegisterWaitForSingleObject(_quitEvent, OnQuitSignal, null, Timeout.Infinite, false);

            Log("托盘宿主启动，服务端：" + _serverExe);
            StartServer();
            _icon.ShowBalloonTip(3000, "Karpathy Wiki", "已在后台运行，右键托盘图标可打开或退出。", ToolTipIcon.Info);
        }

        private Icon LoadIcon()
        {
            string ico = Path.Combine(_appDir, "app.ico");
            try
            {
                if (File.Exists(ico)) return new Icon(ico);
            }
            catch (Exception ex)
            {
                Log("加载图标失败，使用系统图标：" + ex.Message);
            }
            return SystemIcons.Application;
        }

        private void OnShowSignal(object state, bool timedOut)
        {
            if (timedOut || _exiting) return;
            OpenApp();
        }

        private void OnQuitSignal(object state, bool timedOut)
        {
            if (timedOut) return;
            ExitApp();
        }

        private int ResolvePort()
        {
            try
            {
                string cfg = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "KarpathyWiki", "config.json");
                if (!File.Exists(cfg)) return 3000;
                string text = File.ReadAllText(cfg, Encoding.UTF8);
                Match m = Regex.Match(text, "\"server\"\\s*:\\s*\\{[^}]*?\"port\"\\s*:\\s*(\\d+)",
                    RegexOptions.Singleline);
                if (!m.Success)
                {
                    m = Regex.Match(text, "\"port\"\\s*:\\s*(\\d+)");
                }
                int port;
                if (m.Success && int.TryParse(m.Groups[1].Value, out port) && port > 0) return port;
            }
            catch (Exception ex)
            {
                Log("读取 config.json 端口失败，回退 3000：" + ex.Message);
            }
            return 3000;
        }

        private bool IsPortOpen(int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(400)) return false;
                    client.EndConnect(ar);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private void StartServer()
        {
            if (!File.Exists(_serverExe))
            {
                Log("未找到服务端可执行文件：" + _serverExe);
                _icon.ShowBalloonTip(5000, "Karpathy Wiki 启动失败", "缺少 karpathy-wiki.exe，请重新安装。", ToolTipIcon.Error);
                return;
            }

            int port = ResolvePort();
            if (IsPortOpen(port))
            {
                if (HasServerProcess())
                {
                    // 已有服务在监听（例如上一轮托盘异常退出后遗留）：直接复用，退出时一并回收。
                    Log("端口 " + port + " 已有 Karpathy Wiki 服务在监听，复用现有实例。");
                    return;
                }
                Log("端口 " + port + " 被其他程序占用，无法启动服务。");
                SafeBalloon("端口被占用", "端口 " + port + " 已被其他程序占用，请关闭占用程序或修改 config.json 后重试。", ToolTipIcon.Error);
                return;
            }

            try
            {
                var psi = new ProcessStartInfo();
                psi.FileName = _serverExe;
                psi.WorkingDirectory = _appDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                psi.EnvironmentVariables["KW_NO_OPEN_BROWSER"] = "1";

                var proc = new Process();
                proc.StartInfo = psi;
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("[server] " + e.Data); };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("[server:err] " + e.Data); };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _server = proc;
                Log("服务端进程已启动，PID=" + proc.Id + "（无控制台窗口）");

                ThreadPool.QueueUserWorkItem(delegate
                {
                    if (WaitForPort(port, 30000))
                    {
                        Log("服务已就绪：http://127.0.0.1:" + port + "/");
                    }
                    else
                    {
                        Log("等待端口 " + port + " 超时，请查看日志排查。");
                        SafeBalloon("Karpathy Wiki 启动超时", "后台服务未在 30 秒内就绪，右键托盘→打开日志目录查看原因。", ToolTipIcon.Warning);
                    }
                });
            }
            catch (Exception ex)
            {
                Log("启动服务端失败：" + ex);
                SafeBalloon("Karpathy Wiki 启动失败", ex.Message, ToolTipIcon.Error);
            }
        }

        private static bool WaitForPort(int port, int timeoutMs)
        {
            int deadline = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < deadline)
            {
                try
                {
                    using (var client = new TcpClient())
                    {
                        IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
                        if (ar.AsyncWaitHandle.WaitOne(500))
                        {
                            client.EndConnect(ar);
                            return true;
                        }
                    }
                }
                catch
                {
                    // 未就绪：继续等。
                }
                Thread.Sleep(400);
            }
            return false;
        }

        private void OpenApp()
        {
            if (_exiting) return;
            int port = ResolvePort();
            if (!IsPortOpen(port))
            {
                Log("打开时发现服务未运行，重新拉起。");
                StartServer();
                if (!WaitForPort(port, 15000))
                {
                    SafeBalloon("Karpathy Wiki 尚未就绪", "服务还在启动，请稍后重试；可先打开日志目录排查。", ToolTipIcon.Warning);
                    return;
                }
            }

            string url = "http://localhost:" + port + "/";
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                Log("已打开主界面：" + url);
            }
            catch (Exception ex)
            {
                Log("打开浏览器失败：" + ex.Message);
                SafeBalloon("无法打开浏览器", "请手动访问 " + url, ToolTipIcon.Warning);
            }
        }

        private void OpenLogDir()
        {
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + _logDir + "\"") { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log("打开日志目录失败：" + ex.Message);
            }
        }

        private void ExitApp()
        {
            if (_exiting) return;
            _exiting = true;
            Log("收到退出请求，开始结束服务进程树。");
            try
            {
                _icon.Visible = false;
                KillServerTree();
            }
            catch (Exception ex)
            {
                Log("退出清理异常：" + ex);
            }
            finally
            {
                if (_showWait != null) _showWait.Unregister(null);
                if (_quitWait != null) _quitWait.Unregister(null);
                _icon.Dispose();
                _menu.Dispose();
                ExitThread();
            }
        }

        private bool HasServerProcess()
        {
            try
            {
                return FindServerProcesses().Length > 0;
            }
            catch
            {
                return false;
            }
        }

        private Process[] FindServerProcesses()
        {
            return Process.GetProcessesByName("karpathy-wiki");
        }

        private void KillServerTree()
        {
            string target = Path.GetFullPath(_serverExe);
            int killed = 0;
            foreach (Process p in FindServerProcesses())
            {
                try
                {
                    string path = null;
                    try { path = p.MainModule.FileName; } catch { }
                    if (path != null && !string.Equals(Path.GetFullPath(path), target, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    Log("结束服务进程 PID=" + p.Id);
                    var psi = new ProcessStartInfo("taskkill.exe", "/F /T /PID " + p.Id);
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    using (Process killer = Process.Start(psi))
                    {
                        if (killer != null) killer.WaitForExit(3000);
                    }
                    killed++;
                }
                catch (Exception ex)
                {
                    Log("结束 PID=" + p.Id + " 失败：" + ex.Message);
                }
            }
            if (_server != null && !_server.HasExited)
            {
                try { _server.WaitForExit(1500); } catch { }
            }
            Log("退出清理完成，结束 " + killed + " 个服务进程。");
        }

        private void SafeBalloon(string title, string text, ToolTipIcon icon)
        {
            try { _icon.ShowBalloonTip(5000, title, text, icon); } catch { }
        }

        private void Log(string message)
        {
            try
            {
                lock (_logLock)
                {
                    RotateIfNeeded();
                    File.AppendAllText(_trayLog,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine,
                        new UTF8Encoding(false));
                }
            }
            catch
            {
                // 日志失败不得阻断托盘主流程。
            }
        }

        private void RotateIfNeeded()
        {
            try
            {
                var fi = new FileInfo(_trayLog);
                if (!fi.Exists || fi.Length < LogRotateBytes) return;
                string bak = _trayLog + ".1";
                if (File.Exists(bak)) File.Delete(bak);
                File.Move(_trayLog, bak);
            }
            catch
            {
                // 轮转失败时继续追加，避免丢日志。
            }
        }
    }
}
