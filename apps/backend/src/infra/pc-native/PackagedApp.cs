using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

// 启动和识别共用这三项。进程必须属于对应的微软应用包，宿主和同名文件不能代替应用身份。
sealed class PackagedApp
{
    internal static readonly PackagedApp[] Known = {
        new PackagedApp("calculator", "Microsoft.WindowsCalculator", "CalculatorApp.exe"),
        new PackagedApp("notepad", "Microsoft.WindowsNotepad", "Notepad.exe"),
        new PackagedApp("paint", "Microsoft.Paint", "mspaint.exe")
    };
    const string Publisher = "8wekyb3d8bbwe";
    static readonly string Store = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps") + "\\";
    internal readonly string Id;
    readonly string name, executable;
    string Family { get { return name + "_" + Publisher; } }
    internal string AppUserModelId { get { return Family + "!App"; } }

    PackagedApp(string id, string packageName, string file)
    {
        Id = id;
        name = packageName;
        executable = file;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackagesByPackageFamily(string family, ref uint count, IntPtr packages, ref uint length, IntPtr buffer);
    [DllImport("kernel32.dll")] static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackageFullName(SafeProcessHandle process, ref uint length, StringBuilder fullName);

    internal bool Installed()
    {
        const int InsufficientBuffer = 122;
        uint count = 0, length = 0;
        try {
            // 仅查询当前用户是否已注册该包，无需读取或选择具体版本。
            return GetPackagesByPackageFamily(Family, ref count, IntPtr.Zero, ref length, IntPtr.Zero) == InsufficientBuffer && count > 0;
        } catch (EntryPointNotFoundException) { return false; }
    }

    internal static PackagedApp Match(string image, string fullName)
    {
        if (String.IsNullOrEmpty(fullName) || !fullName.EndsWith("__" + Publisher, StringComparison.OrdinalIgnoreCase) ||
            !image.StartsWith(Store + fullName + "\\", StringComparison.OrdinalIgnoreCase)) return null;
        foreach (var app in Known) {
            if (fullName.StartsWith(app.name + "_", StringComparison.OrdinalIgnoreCase) &&
                String.Equals(Path.GetFileName(image), app.executable, StringComparison.OrdinalIgnoreCase)) return app;
        }
        return null;
    }

    internal static PackagedApp Identify(string image, int pid)
    {
        if (pid <= 0 || !image.StartsWith(Store, StringComparison.OrdinalIgnoreCase)) return null;
        using (var process = OpenProcess(0x1000, false, pid)) { // PROCESS_QUERY_LIMITED_INFORMATION
            var buffer = new StringBuilder(256);
            uint length = (uint)buffer.Capacity;
            if (process.IsInvalid || GetPackageFullName(process, ref length, buffer) != 0) return null;
            return Match(image, buffer.ToString());
        }
    }

    [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IApplicationActivationManager
    {
        void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appId,
            [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint pid);
    }

    internal void Activate()
    {
        var type = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
        try {
            var manager = (IApplicationActivationManager)Activator.CreateInstance(type);
            uint pid;
            manager.ActivateApplication(AppUserModelId, null, 2, out pid); // AO_NOERRORUI
        } catch (COMException) { throw new Rejected("PC_APP_UNAVAILABLE"); }
    }
}
