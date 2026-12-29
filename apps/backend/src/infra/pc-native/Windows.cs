using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

sealed class Windows
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { internal int Left, Top, Right, Bottom; }
    delegate bool Callback(IntPtr handle, IntPtr data);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr handle, uint command);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr handle, StringBuilder name, int capacity);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr handle, out Rect rect);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr handle, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr handle, uint message, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr handle, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr handle, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle, int attribute, out int value, int size);

    internal static void EnableDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; }
        catch (EntryPointNotFoundException) { }
        SetProcessDPIAware();
    }

    readonly IntPtr handle;
    readonly int pid;
    readonly long started;
    readonly uint input;
    readonly string title;
    internal readonly Applications App;
    internal readonly Rectangle Bounds;
    internal string Id(uint timestamp) { return pid + ":" + handle.ToInt64() + ":" + started + ":" + timestamp; }

    static readonly HashSet<string> Classes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "Notepad", "MSPaintApp", "CalcFrame", "WinUIDesktopWin32WindowClass", "Windows.UI.Core.CoreWindow",
        "Chrome_WidgetWin_1", "MozillaWindowClass", "OpusApp", "XLMAIN", "PPTFrameClass"
    };
    static readonly Regex Sensitive = new Regex(
        @"密码|登录|支付|授权|凭据|验证码|身份验证|开发者工具|命令提示符|终端|password|sign[ -]?in|log[ -]?in|authorization|permission|credentials?|checkout|devtools|developer tools|terminal|powershell",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    Windows(IntPtr hwnd, uint timestamp)
    {
        handle = hwnd;
        input = timestamp;
        GetWindowThreadProcessId(handle, out pid);
        if (pid <= 0) throw new Rejected("PC_WINDOW_STALE");
        CheckClass();
        using (var process = Process.GetProcessById(pid)) {
            started = process.StartTime.ToFileTimeUtc();
            App = Applications.Identify(process.MainModule.FileName);
            if (App == null) throw new Rejected("PC_WINDOW_BLOCKED");
        }
        title = ReadTitle();
        Bounds = ReadBounds();
    }

    void CheckClass()
    {
        // 不接受子窗口、被模态对话框禁用的窗口、后台桌面及任何系统弹窗。
        int cloaked, current;
        var name = new StringBuilder(128);
        if (GetWindowThreadProcessId(handle, out current) == 0 || current != pid ||
            !IsWindowVisible(handle) || !IsWindowEnabled(handle) ||
            GetAncestor(handle, 2) != handle || GetWindow(handle, 4) != IntPtr.Zero ||
            DwmGetWindowAttribute(handle, 14, out cloaked, 4) != 0 || cloaked != 0 ||
            GetClassName(handle, name, name.Capacity) == 0 || !Classes.Contains(name.ToString()))
            throw new Rejected("PC_WINDOW_BLOCKED");
    }

    string ReadTitle()
    {
        var text = new StringBuilder(512);
        int length = GetWindowText(handle, text, text.Capacity);
        string value = text.ToString();
        if (length < 1 || length >= text.Capacity - 1 || Sensitive.IsMatch(value)) throw new Rejected("PC_WINDOW_BLOCKED");
        return value;
    }

    Rectangle ReadBounds()
    {
        Rect rect;
        if (!GetWindowRect(handle, out rect) || rect.Right <= rect.Left || rect.Bottom <= rect.Top)
            throw new Rejected("PC_WINDOW_STALE");
        return Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
    }

    internal static object List(uint input)
    {
        var items = new List<object>();
        EnumWindows((hwnd, unused) => {
            try {
                var w = new Windows(hwnd, input);
                items.Add(new { windowId = w.Id(input), appId = w.App.id, supportsInput = w.App.SupportsInput,
                    title = w.title, foreground = hwnd == GetForegroundWindow(), minimized = IsIconic(hwnd) });
            } catch { /* 跳过受保护的窗口和枚举中已退出的进程。 */ }
            return items.Count < 40;
        }, IntPtr.Zero);
        return items;
    }

    internal static Windows Resolve(string id, uint input)
    {
        string[] fields = id.Split(':');
        if (uint.Parse(fields[3]) != input) throw new Rejected("PC_USER_INPUT");
        var w = new Windows(new IntPtr(long.Parse(fields[1])), input);
        if (w.Id(input) != id) throw new Rejected("PC_WINDOW_STALE");
        return w;
    }

    internal void CheckForeground()
    {
        CheckClass();
        if (GetForegroundWindow() != handle || IsIconic(handle)) throw new Rejected("PC_FOREGROUND_REQUIRED");
        if (ReadBounds() != Bounds || ReadTitle() != title) throw new Rejected("PC_WINDOW_STALE");
        Interaction.CheckInput(input);
    }

    internal object Focus()
    {
        Program.Ready();
        CheckClass();
        Interaction.CheckInput(input);
        if (IsIconic(handle)) ShowWindowAsync(handle, 9);
        SetForegroundWindow(handle);
        Thread.Sleep(80);
        if (GetForegroundWindow() != handle || IsIconic(handle)) throw new Rejected("PC_FOREGROUND_REQUIRED");
        return new { windowId = Id(input), foreground = true };
    }

    internal object Close()
    {
        CheckForeground();
        Program.Ready();
        CheckForeground();
        if (!PostMessage(handle, 0x0010, IntPtr.Zero, IntPtr.Zero)) throw new Rejected("PC_WINDOW_BLOCKED");
        return new { closeRequested = true };
    }

    internal void CheckTarget(Point? point)
    {
        var element = point.HasValue
            ? AutomationElement.FromPoint(new System.Windows.Point(point.Value.X, point.Value.Y))
            : AutomationElement.FocusedElement;
        if (element == null || element.Current.ProcessId != pid || element.Current.IsPassword ||
            !element.Current.IsEnabled || Sensitive.IsMatch(element.Current.Name)) throw new Rejected("PC_WINDOW_BLOCKED");
    }

    internal void CheckPoint(Point point)
    {
        int current;
        var target = WindowFromPoint(point);
        if (!Bounds.Contains(point) || GetAncestor(target, 2) != handle ||
            GetWindowThreadProcessId(target, out current) == 0 || current != pid) throw new Rejected("PC_POINT_BLOCKED");
    }

    AutomationElement Observe()
    {
        CheckForeground();
        var root = AutomationElement.FromHandle(handle);
        if (root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsPasswordProperty, true)) != null)
            throw new Rejected("PC_WINDOW_BLOCKED");
        return root;
    }

    internal object Inspect()
    {
        var root = Observe();
        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<AutomationElement>();
        queue.Enqueue(root);
        var controls = new List<object>();
        int visited = 0;
        while (queue.Count > 0 && controls.Count < 60 && visited < 240) {
            var node = queue.Dequeue();
            for (var item = walker.GetFirstChild(node); item != null; item = walker.GetNextSibling(item)) {
                if (++visited > 240 || controls.Count == 60) break;
                if (item.Current.IsOffscreen || item.Current.IsPassword) continue;
                queue.Enqueue(item);
                var rect = item.Current.BoundingRectangle;
                if (rect.IsEmpty || rect.Width < 1 || rect.Height < 1) continue;
                int x = (int)(rect.Left + rect.Width / 2) - Bounds.Left, y = (int)(rect.Top + rect.Height / 2) - Bounds.Top;
                if (x < 0 || y < 0 || x >= Bounds.Width || y >= Bounds.Height) continue;
                string label = item.Current.Name ?? "";
                controls.Add(new { type = item.Current.ControlType.ProgrammaticName, name = label.Substring(0, Math.Min(80, label.Length)),
                    enabled = item.Current.IsEnabled, x, y });
            }
        }
        CheckForeground();
        return new { windowId = Id(input), width = Bounds.Width, height = Bounds.Height, controls };
    }

    internal object Screenshot()
    {
        Observe();
        int width = Bounds.Width, height = Bounds.Height;
        if ((long)width * height > 16000000) throw new Rejected("PC_SCREENSHOT_FAILED");
        Program.Ready();
        Observe();
        // PrintWindow 只绘制指定窗口，不从桌面复制其他窗口覆盖的像素。
        using (var image = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(image)) {
                var dc = graphics.GetHdc();
                try { if (!PrintWindow(handle, dc, 2)) throw new Rejected("PC_SCREENSHOT_FAILED"); }
                finally { graphics.ReleaseHdc(dc); }
            }
            Observe();
            double scale = Math.Min(1, 1600.0 / Math.Max(width, height));
            int imageWidth = Math.Max(1, (int)Math.Round(width * scale)), imageHeight = Math.Max(1, (int)Math.Round(height * scale));
            using (var output = new Bitmap(image, imageWidth, imageHeight))
            using (var stream = new MemoryStream()) {
                output.Save(stream, ImageFormat.Jpeg);
                return new { data = new { windowId = Id(input), width, height, imageWidth, imageHeight }, jpeg = Convert.ToBase64String(stream.ToArray()), input };
            }
        }
    }
}
