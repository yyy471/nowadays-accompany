using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

sealed class Rejected : Exception
{
    public Rejected(string code) : base(code) { }
}

sealed class Arguments
{
    public string action, appId, windowId, key, text, path;
    public int x, y, delta;
}

sealed class Request
{
    public string name;
    public Arguments args;
    public uint? expectedInput;
}

static class Program
{
    [STAThread]
    static void Main()
    {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        var json = new JavaScriptSerializer { MaxJsonLength = 5 * 1024 * 1024 };
        try {
            var request = json.Deserialize<Request>(Console.ReadLine());
            var result = Run(request.name, request.args, request.expectedInput);
            Console.WriteLine(json.Serialize(result));
        } catch (Rejected e) {
            Console.WriteLine(json.Serialize(new { code = e.Message }));
        } catch {
            // 原生异常可能含路径、窗口标题和用户输入，不能作为工具错误回传。
            Console.WriteLine("{\"code\":\"PC_NATIVE_UNKNOWN\"}");
        }
    }

    internal static void Ready()
    {
        Console.WriteLine("ready");
        Console.Out.Flush();
        if (Console.ReadLine() != "go") throw new Rejected("PC_NATIVE_UNKNOWN");
    }

    static object Run(string name, Arguments args, uint? expectedInput)
    {
        if (name == "pc_system") return new { data = SystemInfo.Read(args.action) };
        if (name == "pc_apps" && args.action == "list") return new { data = Applications.List() };
        if (name == "pc_apps" && args.action == "open") return Applications.Open(args.appId, expectedInput);
        if (name == "recycle") return new { data = Recycle.Run(args.path) };

        Windows.EnableDpiAwareness();
        uint input = Interaction.LastInput();
        Interaction.CheckPrevious(expectedInput, input);
        if (name == "pc_windows" && args.action == "list") return new { data = Windows.List(input), input };
        var window = Windows.Resolve(args.windowId, input);
        if (name == "pc_windows" && args.action == "focus") return new { data = window.Focus(), input };
        if (name == "pc_apps" && args.action == "close") return new { data = window.Close(), input };
        if (name == "pc_windows" && args.action == "inspect") return new { data = window.Inspect(), input };
        if (name == "pc_screenshot") return window.Screenshot();
        if (name == "pc_interact" && window.App.SupportsInput) return Interaction.Send(window, args);
        throw new Rejected("PC_WINDOW_BLOCKED");
    }
}

static class SystemInfo
{
    [StructLayout(LayoutKind.Sequential)]
    struct Memory
    {
        internal uint Length, Load;
        internal ulong Total, Free, PageFile, FreePageFile, Virtual, FreeVirtual, Extended;
    }

    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref Memory memory);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    internal static object Read(string action)
    {
        if (action == "disks") return DriveInfo.GetDrives().Where(d => d.DriveType == DriveType.Fixed && d.IsReady)
            .Select(d => new { drive = d.Name, totalBytes = d.TotalSize, freeBytes = d.AvailableFreeSpace }).ToArray();
        if (action == "processes") {
            var items = new List<Tuple<int, string, long>>();
            foreach (var p in Process.GetProcesses()) using (p) {
                try { items.Add(Tuple.Create(p.Id, p.ProcessName, p.WorkingSet64)); }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            return items.OrderByDescending(p => p.Item3).Take(40)
                .Select(p => new { pid = p.Item1, name = p.Item2, workingSetBytes = p.Item3 }).ToArray();
        }
        if (action != "summary") throw new Rejected("PC_NATIVE_UNKNOWN");
        var memory = new Memory { Length = (uint)Marshal.SizeOf(typeof(Memory)) };
        long i, k, u, idle, kernel, user;
        if (!GlobalMemoryStatusEx(ref memory) || !GetSystemTimes(out i, out k, out u)) throw new Rejected("PC_NATIVE_UNKNOWN");
        Thread.Sleep(180);
        if (!GetSystemTimes(out idle, out kernel, out user)) throw new Rejected("PC_NATIVE_UNKNOWN");
        long total = Math.Max(1, kernel + user - k - u);
        return new { system = "Windows", logicalProcessors = Environment.ProcessorCount,
            cpuPercent = Math.Round(100 * (1.0 - (double)(idle - i) / total), 1),
            memoryBytes = memory.Total, freeMemoryBytes = memory.Free, memoryPercent = memory.Load };
    }
}

// 只认系统安装路径或预置应用包。命令、启动参数、协议、快捷方式、用户路径和 PATH 搜索一律不接受。
sealed class Applications
{
    readonly string path;
    readonly PackagedApp package;
    internal readonly string id;
    internal readonly bool SupportsInput;
    Applications(string app, string image, bool input)
    {
        id = app;
        path = image;
        SupportsInput = input;
    }
    Applications(PackagedApp packaged) : this(packaged.Id, null, true) { package = packaged; }
    static IEnumerable<Applications> DesktopApps()
    {
        string system = Environment.SystemDirectory;
        yield return new Applications("notepad", Path.Combine(system, "notepad.exe"), true);
        yield return new Applications("paint", Path.Combine(system, "mspaint.exe"), true);
        yield return new Applications("calculator", Path.Combine(system, "calc.exe"), true);
        foreach (var folder in new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 }) {
            string root = Environment.GetFolderPath(folder);
            if (String.IsNullOrEmpty(root)) continue;
            yield return new Applications("edge", Path.Combine(root, @"Microsoft\Edge\Application\msedge.exe"), false);
            yield return new Applications("chrome", Path.Combine(root, @"Google\Chrome\Application\chrome.exe"), false);
            yield return new Applications("firefox", Path.Combine(root, @"Mozilla Firefox\firefox.exe"), false);
            string office = Path.Combine(root, @"Microsoft Office\root\Office16");
            yield return new Applications("word", Path.Combine(office, "WINWORD.EXE"), false);
            yield return new Applications("excel", Path.Combine(office, "EXCEL.EXE"), false);
            yield return new Applications("powerpoint", Path.Combine(office, "POWERPNT.EXE"), false);
        }
    }

    internal object Describe() { return new { appId = id }; }

    // 优先保留原系统入口。某些新版应用（例如画图）只注册应用包，没有 System32 启动器。
    static IEnumerable<Applications> Available()
    {
        return Available(File.Exists, package => package.Installed());
    }

    internal static IEnumerable<Applications> Available(Func<string, bool> hasFile, Func<PackagedApp, bool> hasPackage)
    {
        var found = new HashSet<string>();
        foreach (var app in DesktopApps())
            if (hasFile(app.path) && found.Add(app.id)) yield return app;
        foreach (var candidate in PackagedApp.Known)
            if (!found.Contains(candidate.Id) && hasPackage(candidate)) yield return new Applications(candidate);
    }

    internal static object List()
    {
        return Available().Select(app => app.Describe()).ToArray();
    }

    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll")] static extern bool GetHandleInformation(IntPtr handle, out uint flags);

    internal static void IsolatePipes()
    {
        // 长驻应用不能继承一次性助手的匿名管道，否则宿主收不到 EOF。
        foreach (int stream in new[] { -10, -11, -12 }) {
            IntPtr handle = GetStdHandle(stream);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1)) continue;
            uint flags;
            if (!SetHandleInformation(handle, 1, 0) || !GetHandleInformation(handle, out flags) || (flags & 1) != 0)
                throw new Rejected("PC_APP_UNAVAILABLE");
        }
    }

    internal static object Open(string id, uint? expectedInput)
    {
        var app = Available().FirstOrDefault(a => a.id == id);
        if (app == null) throw new Rejected("PC_APP_UNAVAILABLE");
        uint input = Interaction.LastInput();
        Interaction.CheckPrevious(expectedInput, input);
        IsolatePipes();
        Program.Ready();
        Interaction.CheckInput(input);
        if (app.package != null) app.package.Activate();
        else Process.Start(new ProcessStartInfo(app.path) {
            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(app.path)
        }).Dispose();
        return new { data = new { appId = id, launchRequested = true }, input };
    }

    internal static Applications Identify(string image, int pid = 0, bool packagedOnly = false)
    {
        if (!packagedOnly) {
            var app = DesktopApps().FirstOrDefault(a => String.Equals(a.path, image, StringComparison.OrdinalIgnoreCase));
            if (app != null) return app;
        }
        var packaged = PackagedApp.Identify(image, pid);
        return packaged == null ? null : new Applications(packaged);
    }
}
