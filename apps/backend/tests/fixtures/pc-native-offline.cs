using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

// 单独编译的离线入口。只检查策略与管道，绝不把测试请求交给桌面或 Shell。
static class OfflinePc
{
    static void ExpectRejected(string code, Action operation)
    {
        try { operation(); }
        catch (Rejected e) { if (e.Message == code) return; throw; }
        throw new Exception("MISSING_" + code);
    }

    static void FrameReuse()
    {
        var child = new IntPtr(30);
        ExpectRejected("PC_WINDOW_BLOCKED", () => Windows.SingleContent(after => IntPtr.Zero));
        ExpectRejected("PC_WINDOW_BLOCKED", () => Windows.SingleContent(after => after == IntPtr.Zero ? child : new IntPtr(31)));
        if (Windows.SingleContent(after => after == IntPtr.Zero ? child : IntPtr.Zero) != child)
            throw new Exception("MISSING_CONTENT");

        string frame = Windows.InstanceKey(1, new IntPtr(10), 100);
        string first = Windows.WindowId(frame, 123, Windows.InstanceKey(3, child, 300));
        Windows.RequireCurrent("1:10:100:123:3:30:300", first);
        foreach (string replacement in new[] { null, Windows.InstanceKey(4, child, 300),
            Windows.InstanceKey(3, new IntPtr(31), 300), Windows.InstanceKey(3, child, 301) })
            ExpectRejected("PC_WINDOW_STALE", () => Windows.RequireCurrent(first, Windows.WindowId(frame, 123, replacement)));
    }

    static bool PackageWindows()
    {
        string system = Environment.SystemDirectory;
        string host = Path.Combine(system, "ApplicationFrameHost.exe");
        if (!Windows.IsFrameHost(host) || Windows.IsFrameHost(Path.Combine(system, "other", "ApplicationFrameHost.exe")) ||
            Applications.Identify(host) != null || Applications.Identify(Path.Combine(system, "calc.exe"), 0, true) != null)
            return false;

        string store = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
        string version = "_11.0.0.0_x64__8wekyb3d8bbwe";
        var calculator = "Microsoft.WindowsCalculator" + version;
        var paint = "Microsoft.Paint" + version;
        var notepad = "Microsoft.WindowsNotepad" + version;
        var image = Path.Combine(store, calculator, "CalculatorApp.exe");
        var unknown = "Microsoft.Other" + version;
        var otherPublisher = calculator.Replace("8wekyb3d8bbwe", "otherpublisher");
        return PackagedApp.Match(image, calculator).Id == "calculator" &&
            PackagedApp.Match(Path.Combine(store, paint, @"PaintApp\mspaint.exe"), paint).AppUserModelId == "Microsoft.Paint_8wekyb3d8bbwe!App" &&
            PackagedApp.Match(Path.Combine(store, notepad, @"Notepad\Notepad.exe"), notepad).Id == "notepad" &&
            PackagedApp.Match(image, paint) == null && PackagedApp.Match(image, null) == null &&
            PackagedApp.Match(Path.Combine(store, calculator, "mspaint.exe"), calculator) == null &&
            PackagedApp.Match(Path.Combine(system, calculator, "CalculatorApp.exe"), calculator) == null &&
            PackagedApp.Match(Path.Combine(store, unknown, "CalculatorApp.exe"), unknown) == null &&
            PackagedApp.Match(Path.Combine(store, otherPublisher, "CalculatorApp.exe"), otherPublisher) == null;
    }

    static void Main()
    {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        var json = new JavaScriptSerializer();
        var request = json.Deserialize<Request>(Console.ReadLine());
        Applications.IsolatePipes();
        foreach (int size in new[] { 1920, 768, 3840, 38400, 65535, 65536 }) {
            for (int offset = 0; offset < size; offset++) {
                int absolute = Interaction.Absolute(offset - 1920, -1920, size);
                if (((long)absolute * size / 65536) != offset) throw new Exception("BAD_PIXEL");
            }
        }
        Interaction.CheckPrevious(null, 10);
        Interaction.CheckPrevious(10, 10);
        ExpectRejected("PC_USER_INPUT", () => Interaction.CheckPrevious(10, 11));
        FrameReuse();
        var app = Applications.Identify(Path.Combine(Environment.SystemDirectory, "notepad.exe"));
        var browser = Applications.Identify(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            @"Google\Chrome\Application\chrome.exe"));
        bool blocked = true;
        foreach (string file in new[] { "cmd.exe", "powershell.exe", "conhost.exe", "electron.exe", "Nowadays.exe", "explorer.exe" })
            blocked &= Applications.Identify(Path.Combine(Environment.SystemDirectory, file)) == null;
        var guard = new RecycleSink();
        bool refused = guard.PreDeleteItem(0, IntPtr.Zero) < 0 && !guard.Started;
        bool allowed = guard.PreDeleteItem(0x80, IntPtr.Zero) == 0 && guard.Started;
        guard.PostDeleteItem(0x80, IntPtr.Zero, 0, IntPtr.Zero);
        bool missingReceipt = !guard.Recycled;
        guard.PostDeleteItem(0x80, IntPtr.Zero, -1, new IntPtr(1));
        if (guard.Recycled) throw new Exception("FAILED_RECEIPT");
        guard.PostDeleteItem(0x80, IntPtr.Zero, 0x00270008, new IntPtr(1));

        // 模拟记事本同时具备系统入口和应用包，画图仅有应用包，计算器未安装。
        var available = Applications.Available(file => Path.GetFileName(file) == "notepad.exe", package => {
            if (package.Id == "notepad") throw new Exception("DUPLICATE_ENTRY");
            return package.Id == "paint";
        }).Select(appEntry => appEntry.id).ToArray();
        Program.Ready();
        Console.WriteLine(json.Serialize(new { data = new {
            text = request.args.text, input = app.SupportsInput, browserInput = browser.SupportsInput,
            packageWindows = PackageWindows(), available,
            blocked, refused, allowed, missingReceipt, recycled = guard.Recycled
        }}));
    }
}
