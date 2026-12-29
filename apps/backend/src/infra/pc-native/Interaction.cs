using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;

static class Interaction
{
    [StructLayout(LayoutKind.Sequential)]
    struct LastInputInfo { internal uint Size, Time; }
    [StructLayout(LayoutKind.Sequential)]
    struct MouseInput
    {
        internal int X, Y, Data;
        internal uint Flags, Time;
        internal UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct KeyInput
    {
        internal ushort Key, Scan;
        internal uint Flags, Time;
        internal UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload
    {
        [FieldOffset(0)] internal MouseInput Mouse;
        [FieldOffset(0)] internal KeyInput Key;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { internal uint Type; internal Payload Payload; }

    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInputInfo info);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

    internal static uint LastInput()
    {
        var info = new LastInputInfo { Size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref info)) throw new Rejected("PC_USER_INPUT");
        return info.Time;
    }

    internal static void CheckPrevious(uint? previous, uint current)
    {
        if (previous.HasValue && previous.Value != current) throw new Rejected("PC_USER_INPUT");
    }

    internal static void CheckInput(uint previous)
    {
        // 只比较输入时间和鼠标/修饰键占用状态，不监听和记录用户键入的内容。
        if (LastInput() != previous) throw new Rejected("PC_USER_INPUT");
        foreach (int key in new[] { 1, 2, 4, 5, 6, 16, 17, 18, 91, 92 })
            if (GetAsyncKeyState(key) < 0) throw new Rejected("PC_USER_INPUT");
    }

    static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort> {
        {"Enter", 13}, {"Tab", 9}, {"Escape", 27}, {"Space", 32}, {"Backspace", 8}, {"Delete", 46},
        {"ArrowLeft", 37}, {"ArrowUp", 38}, {"ArrowRight", 39}, {"ArrowDown", 40},
        {"Home", 36}, {"End", 35}, {"PageUp", 33}, {"PageDown", 34}, {"Ctrl+A", 65}, {"Ctrl+F", 70}, {"Ctrl+Z", 90}
    };

    static Input Key(ushort key, ushort scan, uint flags)
    {
        return new Input { Type = 1, Payload = new Payload { Key = new KeyInput { Key = key, Scan = scan, Flags = flags } } };
    }

    static void Keyboard(Arguments args, List<Input> events)
    {
        if (args.action == "type") {
            if (String.IsNullOrEmpty(args.text) || args.text.Length > 256) throw new Rejected("PC_WINDOW_BLOCKED");
            foreach (char c in args.text) {
                if (Char.IsControl(c) || c == 0x2028 || c == 0x2029) throw new Rejected("PC_WINDOW_BLOCKED");
                events.Add(Key(0, c, 4));
                events.Add(Key(0, c, 6));
            }
            return;
        }
        ushort code;
        if (!Keys.TryGetValue(args.key, out code)) throw new Rejected("PC_WINDOW_BLOCKED");
        bool ctrl = args.key.StartsWith("Ctrl+", StringComparison.Ordinal);
        uint extended = code >= 33 && code <= 46 ? 1u : 0u;
        if (ctrl) events.Add(Key(17, 0, 0));
        events.Add(Key(code, 0, extended));
        events.Add(Key(code, 0, extended | 2));
        if (ctrl) events.Add(Key(17, 0, 2));
    }

    static Input Mouse(uint flags, int x = 0, int y = 0, int data = 0)
    {
        return new Input { Type = 0, Payload = new Payload { Mouse = new MouseInput { X = x, Y = y, Flags = flags, Data = data } } };
    }

    internal static int Absolute(int coordinate, int origin, int size)
    {
        int offset = coordinate - origin;
        if (offset < 0 || offset >= size || size > 65536) throw new Rejected("PC_POINT_BLOCKED");
        // 常规屏取像素中心。超宽虚拟屏向上取整，确保反解后仍是检查遮挡时的像素。
        return (int)(((long)offset * 65536 + Math.Max(32768, size - 1)) / size);
    }

    static void Pointer(Arguments args, Point point, List<Input> events)
    {
        // 用虚拟屏幕坐标，支持位于主屏左侧或上方的显示器。
        int x = Absolute(point.X, GetSystemMetrics(76), GetSystemMetrics(78));
        int y = Absolute(point.Y, GetSystemMetrics(77), GetSystemMetrics(79));
        events.Add(Mouse(0xc001, x, y));
        switch (args.action) {
            case "move": return;
            case "scroll":
                if (args.delta == 0 || args.delta < -10 || args.delta > 10) throw new Rejected("PC_POINT_BLOCKED");
                events.Add(Mouse(0x0800, data: args.delta * 120));
                return;
            case "right_click":
                events.Add(Mouse(8)); events.Add(Mouse(16));
                return;
            case "click":
            case "double_click":
                events.Add(Mouse(2)); events.Add(Mouse(4));
                if (args.action == "double_click") { events.Add(Mouse(2)); events.Add(Mouse(4)); }
                return;
            default: throw new Rejected("PC_POINT_BLOCKED");
        }
    }

    internal static object Send(Windows window, Arguments args)
    {
        window.CheckForeground();
        var events = new List<Input>();
        Point? point = null;
        if (args.action == "type" || args.action == "press") Keyboard(args, events);
        else {
            point = new Point(window.Bounds.Left + args.x, window.Bounds.Top + args.y);
            window.CheckPoint(point.Value);
            Pointer(args, point.Value, events);
        }
        window.CheckTarget(point);
        Program.Ready();
        window.CheckTarget(point);
        if (point.HasValue) window.CheckPoint(point.Value);
        window.CheckForeground();
        // 一次提交完整的按下和释放序列，避免取消时残留按下的键。不用剪贴板。
        if (SendInput((uint)events.Count, events.ToArray(), Marshal.SizeOf(typeof(Input))) != events.Count)
            throw new Rejected("PC_NATIVE_UNKNOWN");
        uint input = LastInput();
        return new { data = new { windowId = window.Id(input), inputSent = true }, input };
    }
}
