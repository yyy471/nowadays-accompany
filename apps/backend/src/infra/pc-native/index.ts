import path from "node:path";
import { createRequire } from "node:module";
import { AppError } from "../../domain/errors.js";
import { parseNativeArgs, type NativePcTool } from "./tools.js";
import { check, invokeNative, type NativePcContext, type NativeRequest } from "./transport.js";

export { nativePcTools, type NativePcTool } from "./tools.js";

// 不设置 REPLACE_EXISTING 或 COPY_ALLOWED，确保同卷移动只有一次不覆盖的系统操作。
export function movePcFile(source: string, destination: string, context: NativePcContext) {
  if (process.platform !== "win32") throw new AppError(409, "PC_WINDOWS_REQUIRED", "移动文件目前仅支持 Windows。");
  const koffi: typeof import("koffi").default = createRequire(import.meta.url)("koffi");
  const move = koffi.load("kernel32.dll").func("int __stdcall MoveFileExW(str16, str16, uint32_t)");
  check(context);
  context.onDispatch?.();
  if (!move(source, destination, 0))
    throw new AppError(409, "PC_MOVE_FAILED", "原文件未移动，请检查占用、同名冲突或跨盘目标。");
}

export function createNativePc(invoke = invokeNative) {
  // 物理桌面只有一个，多个会话不得同时发出操作，也不能排队后误点新窗口。
  let busy = false;
  async function run(request: NativeRequest, context: NativePcContext) {
    check(context);
    if (busy) throw new AppError(409, "PC_BUSY", "另一项电脑操作仍在进行");
    busy = true;
    try {
      const clock = context.inputClock;
      const reply = await invoke(clock?.last === undefined ? request : { ...request, expectedInput: clock.last }, context);
      if (clock && reply.input !== undefined) clock.last = reply.input;
      return reply;
    }
    finally { busy = false; }
  }
  return {
    async runNativePc(name: NativePcTool, args: Record<string, unknown>, context: NativePcContext) {
      const parsed = parseNativeArgs(name, args);
      if (context.inputClock?.relist && "windowId" in parsed && parsed.windowId)
        throw new AppError(409, "PC_WINDOW_STALE", "命令行对话框已关闭，请重新列出窗口后再操作。");
      if (name === "pc_screenshot" && context.visionSupported !== true) {
        throw new AppError(409, "PC_VISION_REQUIRED", "当前模型不支持查看窗口截图");
      }
      const { data, jpeg } = await run({ name, args: parsed }, context);
      if (context.inputClock && name === "pc_windows" && args.action === "list") context.inputClock.relist = false;
      const text = { type: "text" as const, text: JSON.stringify(data) };
      if (name !== "pc_screenshot") return { isError: false as const, content: [text] };
      if (!jpeg || typeof jpeg !== "string") throw new AppError(502, "PC_SCREENSHOT_FAILED", "未收到窗口截图");
      return { isError: false as const, content: [text, { type: "image" as const, mimeType: "image/jpeg", data: jpeg }] };
    },
    async recyclePcFile(absolutePath: string, context: NativePcContext) {
      if (!/^[A-Za-z]:\\/.test(absolutePath) || path.win32.normalize(absolutePath) !== absolutePath
        || absolutePath.length <= 3 || /[:*?"<>|\p{Cc}]/u.test(absolutePath.slice(2))) {
        throw new AppError(400, "PC_INVALID_PATH", "只能回收本地文件");
      }
      await run({ name: "recycle", args: { path: absolutePath } }, context);
    },
  };
}
export const { runNativePc, recyclePcFile } = createNativePc();
