using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

// 单独编译的离线入口。只检查策略与管道，绝不把测试请求交给桌面或 Shell。
static class OfflinePc
{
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
        try { Interaction.CheckPrevious(10, 11); throw new Exception("INPUT_CHANGED"); }
        catch (Rejected e) { if (e.Message != "PC_USER_INPUT") throw; }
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

        Program.Ready();
        Console.WriteLine(json.Serialize(new { data = new {
            text = request.args.text, input = app.SupportsInput, browserInput = browser.SupportsInput,
            blocked, refused, allowed, missingReceipt, recycled = guard.Recycled
        }}));
    }
}
