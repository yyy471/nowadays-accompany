using System;
using System.IO;
using System.Runtime.InteropServices;

static class Recycle
{
    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem { }

    [ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOperation
    {
        // 未使用的方法仅保留 COM 虚表位置。
        void Advise(); void Unadvise();
        void SetOperationFlags(uint flags);
        void SetProgressMessage(); void SetProgressDialog(); void SetProperties(); void SetOwnerWindow();
        void ApplyPropertiesToItem(); void ApplyPropertiesToItems(); void RenameItem(); void RenameItems();
        void MoveItem(); void MoveItems(); void CopyItem(); void CopyItems();
        void DeleteItem(IShellItem item, IRecycleSink sink);
        void DeleteItems(); void NewItem();
        void PerformOperations();
        [return: MarshalAs(UnmanagedType.Bool)] bool GetAnyOperationsAborted();
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

    internal static bool Run(string path)
    {
        const uint recycleOnDelete = 0x00080000, earlyFailure = 0x00100000, noCopyHooks = 0x00800000;
        const uint silent = 0x0004, noConfirmation = 0x0010, noErrorUI = 0x0400, noRecursion = 0x1000, noConnectedElements = 0x2000;
        var guard = new RecycleSink();
        try {
            if (Path.GetFullPath(path) != path || new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed ||
                !File.Exists(path) || (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                throw new Rejected("PC_RECYCLE_UNAVAILABLE");
            var operation = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("3ad05575-8857-4850-9277-11b85bdb8e09")));
            Guid iid = typeof(IShellItem).GUID;
            IShellItem item;
            SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
            operation.SetOperationFlags(recycleOnDelete | earlyFailure | noCopyHooks |
                silent | noConfirmation | noErrorUI | noRecursion | noConnectedElements);
            operation.DeleteItem(item, guard);
            Program.Ready();
            operation.PerformOperations();
            if (!operation.GetAnyOperationsAborted() && guard.Recycled) return true;
        } catch (Rejected) { throw; }
        catch { /* 不向宿主泄露底层路径，不降级为永久删除。 */ }
        throw new Rejected(guard.Started ? "PC_NATIVE_UNKNOWN" : "PC_RECYCLE_UNAVAILABLE");
    }
}

[ComVisible(true), Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRecycleSink
{
    [PreserveSig] int StartOperations();
    [PreserveSig] int FinishOperations(int result);
    [PreserveSig] int PreRenameItem(uint f, IntPtr a, IntPtr b);
    [PreserveSig] int PostRenameItem(uint f, IntPtr a, IntPtr b, int hr, IntPtr c);
    [PreserveSig] int PreMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int PostMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d);
    [PreserveSig] int PreCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int PostCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d);
    [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
    [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr recycled);
    [PreserveSig] int PreNewItem(uint f, IntPtr a, IntPtr b);
    [PreserveSig] int PostNewItem(uint f, IntPtr a, IntPtr b, IntPtr c, uint attrs, int hr, IntPtr d);
    [PreserveSig] int UpdateProgress(uint total, uint done);
    [PreserveSig] int ResetTimer();
    [PreserveSig] int PauseTimer();
    [PreserveSig] int ResumeTimer();
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RecycleSink : IRecycleSink
{
    const int Abort = unchecked((int)0x80004004);
    internal bool Started, Recycled;

    public int PreDeleteItem(uint flags, IntPtr item)
    {
        // TSF_DELETE_RECYCLE_IF_POSSIBLE 不存在时，Shell 正在尝试不可回收删除。
        if ((flags & 0x80) == 0 || Started) return Abort;
        Started = true;
        return 0;
    }
    public int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr recycled)
    {
        Recycled = Started && hr >= 0 && recycled != IntPtr.Zero;
        return 0;
    }

    public int StartOperations() { return 0; }
    public int FinishOperations(int result) { return 0; }
    public int PreRenameItem(uint f, IntPtr a, IntPtr b) { return Abort; }
    public int PostRenameItem(uint f, IntPtr a, IntPtr b, int hr, IntPtr c) { return 0; }
    public int PreMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c) { return Abort; }
    public int PostMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d) { return 0; }
    public int PreCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c) { return Abort; }
    public int PostCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d) { return 0; }
    public int PreNewItem(uint f, IntPtr a, IntPtr b) { return Abort; }
    public int PostNewItem(uint f, IntPtr a, IntPtr b, IntPtr c, uint attrs, int hr, IntPtr d) { return 0; }
    public int UpdateProgress(uint total, uint done) { return 0; }
    public int ResetTimer() { return 0; }
    public int PauseTimer() { return 0; }
    public int ResumeTimer() { return 0; }
}
