using System;
using System.Runtime.InteropServices;
using System.Text;

// 只负责系统窗口。选择文件用标准的「打开」，文件夹可选中或进入后导入。
// 下列未使用的方法保留 Windows SDK shobjidl_core.h 的 COM 槽位顺序。
[ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex=0)] Filter[] filters);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IFileDialogEvents events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string value);
    void GetFileName(out IntPtr value);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string value);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string value);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string value);
    void GetResult(out IShellItem item);
    void AddPlace(IShellItem item, uint place);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string value);
    void Close(int result);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
    void GetResults(out IShellItemArray items);
    void GetSelectedItems(out IShellItemArray items);
}

[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
struct Filter { public string name; public string pattern; }

[ComImport, Guid("E6FDD21A-163F-4975-9C8C-A69F1BA37034"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialogCustomize {
    void EnableOpenDropDown(uint id);
    void AddMenu(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label);
    void AddPushButton(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label);
    void AddComboBox(uint id);
    void AddRadioButtonList(uint id);
    void AddCheckButton(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label, int value);
    void AddEditBox(uint id, [MarshalAs(UnmanagedType.LPWStr)] string text);
    void AddSeparator(uint id);
    void AddText(uint id, [MarshalAs(UnmanagedType.LPWStr)] string text);
    void SetControlLabel(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetControlState(uint id, out uint state);
    void SetControlState(uint id, uint state);
}

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
    void BindToHandler();
    void GetParent();
    void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
}

[ComImport, Guid("B63EA76D-1F85-456F-A19C-48159EFA858B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItemArray {
    void BindToHandler();
    void GetPropertyStore();
    void GetPropertyDescriptionList();
    void GetAttributes();
    void GetCount(out uint count);
    void GetItemAt(uint index, out IShellItem item);
}

[ComVisible(true), Guid("973510DB-7D7F-452B-8975-74A85828D354"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileDialogEvents {
    void OnFileOk(IntPtr dialog);
    void OnFolderChanging(IntPtr dialog, IntPtr folder);
    void OnFolderChange(IntPtr dialog);
    void OnSelectionChange(IntPtr dialog);
    void OnShareViolation(IntPtr dialog, IntPtr item, out uint response);
    void OnTypeChange(IntPtr dialog);
    void OnOverwrite(IntPtr dialog, IntPtr item, out uint response);
}

[ComVisible(true), Guid("36116642-D713-4B97-9B83-7484A9D00433"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileDialogControlEvents {
    void OnItemSelected(IntPtr dialog, uint id, uint item);
    void OnButtonClicked(IntPtr dialog, uint id);
    void OnCheckButtonToggled(IntPtr dialog, uint id, int enabled);
    void OnControlActivating(IntPtr dialog, uint id);
}

[ComImport, Guid("00000114-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IOleWindow {
    void GetWindow(out IntPtr handle);
    void ContextSensitiveHelp(int enabled);
}

// 工作区与 SetWindowPos 均使用物理像素，只对设计尺寸做一次 DPI 换算。
public static class PickerLayout {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfoW(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

    static int Fit(int available, double scale, double share, int min, int max) {
        int margin = Math.Min(available / 32, (int)Math.Round(16 * scale));
        var ideal = Math.Max(min * scale, Math.Min(max * scale, available * share));
        return Math.Min(available - 2 * margin, (int)Math.Round(ideal));
    }

    public static int[] Bounds(int x, int y, int width, int height, uint dpi) {
        double scale = dpi / 96.0;
        int w = Fit(width, scale, .72, 720, 1000);
        int h = Fit(height, scale, .80, 480, 740);
        return new[] { x + (width - w) / 2, y + (height - h) / 2, w, h };
    }

    internal static void Place(IntPtr hwnd, IntPtr owner) {
        var anchor = owner == IntPtr.Zero ? hwnd : owner;
        var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfoW(MonitorFromWindow(anchor, 2), ref info)) return;
        uint dpi = GetDpiForWindow(anchor);
        var area = info.Work;
        if (dpi == 0 || area.Right <= area.Left || area.Bottom <= area.Top) return;
        var bounds = Bounds(area.Left, area.Top, area.Right - area.Left, area.Bottom - area.Top, dpi);
        // 不改变前后层级和焦点，打开后的跨屏缩放与拖动仍交给系统。
        SetWindowPos(hwnd, IntPtr.Zero, bounds[0], bounds[1], bounds[2], bounds[3], 0x0004 | 0x0010);
    }
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class ImportDialog : IFileDialogEvents, IFileDialogControlEvents {
    const int Cancelled = unchecked((int)0x800704C7);
    const uint FolderButton = 101;
    readonly IFileOpenDialog dialog = (IFileOpenDialog)Activator.CreateInstance(
        Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")));
    string folder;
    IntPtr owner;
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int MessageBox(IntPtr owner, string message, string title, uint flags);

    enum Pick { Current, Selected, Files }
    Pick mode = Pick.Current;

    // 文件或多项选中时限制目录按钮，不能把所选文件的上级目录误当成导入目标。
    Pick Selection(out string selected) {
        selected = null;
        IShellItemArray items;
        try { dialog.GetSelectedItems(out items); }
        catch (COMException) { return Pick.Current; }
        uint count;
        items.GetCount(out count);
        if (count == 0) return Pick.Current;
        if (count != 1) return Pick.Files;
        IShellItem item;
        items.GetItemAt(0, out item);
        selected = FilePath(item);
        return System.IO.Directory.Exists(selected) ? Pick.Selected : Pick.Files;
    }

    public void OnSelectionChange(IntPtr sender) {
        string path;
        Pick next;
        try { next = Selection(out path); }
        catch (COMException) { next = Pick.Files; }
        if (mode == next) return;
        var controls = (IFileDialogCustomize)dialog;
        controls.SetControlLabel(FolderButton, next == Pick.Selected ? "导入选中文件夹" : "导入当前文件夹");
        controls.SetControlState(FolderButton, next == Pick.Files ? 2u : 3u);
        mode = next;
    }

    public void OnButtonClicked(IntPtr sender, uint id) {
        if (id != FolderButton) return;
        try {
            string selected;
            Pick next = Selection(out selected);
            if (next != mode || next == Pick.Files) { OnSelectionChange(sender); return; }
            if (next == Pick.Current) {
                IShellItem item;
                dialog.GetFolder(out item);
                selected = FilePath(item);
            }
            folder = selected;
            dialog.Close(Cancelled);
        } catch (COMException) {
            folder = null;
            MessageBox(IntPtr.Zero, "请先进入一个实际的文件夹。", "导入材料", 0x30);
        }
    }

    static string FilePath(IShellItem item) {
        string path;
        item.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
        return path;
    }

    int Run(string[] args) {
        uint options, cookie;
        dialog.GetOptions(out options);
        // 仅允许存在的文件系统路径，不更改进程工作目录，不记录到最近使用。
        dialog.SetOptions(options | 0x40 | 0x800 | 0x1000 | 0x8 | 0x2000000 | (args[3] == "multi" ? 0x200u : 0u));
        dialog.SetTitle(args[1]);
        dialog.SetOkButtonLabel("打开");
        dialog.SetFileTypes(1, new Filter[] { new Filter { name = "支持的文件", pattern = args[2] } });
        ((IFileDialogCustomize)dialog).AddPushButton(FolderButton, "导入当前文件夹");
        dialog.Advise(this, out cookie);
        try {
            if (args[0] == "check") return 0;
            owner = new IntPtr(long.Parse(args[0]));
            int result = dialog.Show(owner);
            if (folder != null) {
                Console.WriteLine("directory");
                Console.WriteLine(folder);
            } else if (result != Cancelled) {
                Marshal.ThrowExceptionForHR(result);
                IShellItemArray items;
                dialog.GetResults(out items);
                uint count;
                items.GetCount(out count);
                Console.WriteLine("files");
                for (uint i = 0; i < count; i++) {
                    IShellItem item;
                    items.GetItemAt(i, out item);
                    Console.WriteLine(FilePath(item));
                }
            }
            return 0;
        } finally {
            CancelLayout();
            dialog.Unadvise(cookie);
        }
    }

    [STAThread]
    static int Main(string[] args) {
        // GUI 进程无控制台，通过继承的管道向桌面壳发送 UTF-8 路径。
        Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
        return new ImportDialog().Run(args);
    }

    public void OnItemSelected(IntPtr sender, uint id, uint item) {}
    public void OnCheckButtonToggled(IntPtr sender, uint id, int enabled) {}
    public void OnControlActivating(IntPtr sender, uint id) {}
    public void OnFileOk(IntPtr sender) {}
    public void OnFolderChanging(IntPtr sender, IntPtr item) {}
    // 等系统恢复上次的文件窗口位置后再适配一次。回调沿用对话框的 STA 消息循环。
    delegate void TimerProc(IntPtr hwnd, uint message, UIntPtr id, uint time);
    [DllImport("user32.dll")] static extern UIntPtr SetTimer(IntPtr hwnd, UIntPtr id, uint interval, TimerProc callback);
    [DllImport("user32.dll")] static extern bool KillTimer(IntPtr hwnd, UIntPtr id);
    UIntPtr pendingLayout;
    TimerProc layoutCallback;
    void CancelLayout() {
        if (pendingLayout != UIntPtr.Zero) KillTimer(IntPtr.Zero, pendingLayout);
        pendingLayout = UIntPtr.Zero;
    }

    public void OnFolderChange(IntPtr sender) {
        // 只执行一次，切换目录时保留用户拖动后的窗口位置和大小。
        if (layoutCallback != null) return;
        layoutCallback = PlaceDialog;
        pendingLayout = SetTimer(IntPtr.Zero, UIntPtr.Zero, 1, layoutCallback);
    }
    void PlaceDialog(IntPtr sender, uint message, UIntPtr id, uint time) {
        CancelLayout();
        try {
            IntPtr hwnd;
            ((IOleWindow)dialog).GetWindow(out hwnd);
            if (hwnd != IntPtr.Zero) PickerLayout.Place(hwnd, owner);
        } catch (COMException) {
            // 系统未提供窗口时保留默认尺寸。
        } catch (InvalidCastException) {
            // 非标准 Shell 可能没有实现 IOleWindow。
        } catch (EntryPointNotFoundException) {
            // 缺少逐窗口 DPI 接口时，使用系统默认布局。
        }
    }
    public void OnShareViolation(IntPtr sender, IntPtr item, out uint response) { response = 0; }
    public void OnTypeChange(IntPtr sender) {}
    public void OnOverwrite(IntPtr sender, IntPtr item, out uint response) { response = 0; }
}
