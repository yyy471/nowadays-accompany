using System;
using System.Runtime.InteropServices;
using System.Text;

// 只负责系统窗口。选择文件用标准的「打开」，当前目录用附加按钮。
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
}

[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
struct Filter { public string name; public string pattern; }

[ComImport, Guid("E6FDD21A-163F-4975-9C8C-A69F1BA37034"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialogCustomize {
    void EnableOpenDropDown(uint id);
    void AddMenu(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label);
    void AddPushButton(uint id, [MarshalAs(UnmanagedType.LPWStr)] string label);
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

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class ImportDialog : IFileDialogEvents, IFileDialogControlEvents {
    const int Cancelled = unchecked((int)0x800704C7);
    const uint FolderButton = 101;
    readonly IFileOpenDialog dialog = (IFileOpenDialog)Activator.CreateInstance(
        Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")));
    string folder;
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int MessageBox(IntPtr owner, string message, string title, uint flags);

    public void OnButtonClicked(IntPtr sender, uint id) {
        if (id != FolderButton) return;
        try {
            IShellItem item;
            dialog.GetFolder(out item);
            folder = FilePath(item);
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
        dialog.SetFileTypes(1, new Filter[] { new Filter { name = "支持的文件", pattern = args[2] } });
        ((IFileDialogCustomize)dialog).AddPushButton(FolderButton, "导入当前文件夹");
        dialog.Advise(this, out cookie);
        try {
            if (args[0] == "check") return 0;
            int result = dialog.Show(new IntPtr(long.Parse(args[0])));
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
    public void OnFolderChange(IntPtr sender) {}
    public void OnSelectionChange(IntPtr sender) {}
    public void OnShareViolation(IntPtr sender, IntPtr item, out uint response) { response = 0; }
    public void OnTypeChange(IntPtr sender) {}
    public void OnOverwrite(IntPtr sender, IntPtr item, out uint response) { response = 0; }
}
