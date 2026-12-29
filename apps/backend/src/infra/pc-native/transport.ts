import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { AppError } from "../../domain/errors.js";
import { nativeEnvironment, nativeExecutable } from "./compiler.js";
import type { NativePcTool } from "./tools.js";

export interface NativePcContext {
  inputClock?: { last?: number; relist?: boolean };
  signal?: AbortSignal;
  checkDispatch?: () => void;
  onDispatch?: () => void;
  visionSupported?: boolean;
}
export interface NativeRequest {
  expectedInput?: number;
  name: NativePcTool | "recycle";
  args: Record<string, unknown>;
}
export interface NativeReply { data: unknown; jpeg?: string; input?: number }
const errors: Record<string, string> = {
  PC_APP_UNAVAILABLE: "未找到可启动的应用，请重新列出支持的应用",
  PC_WINDOW_STALE: "窗口已关闭或发生变化，请重新列出窗口",
  PC_WINDOW_BLOCKED: "该窗口或控件不允许自动操作",
  PC_FOREGROUND_REQUIRED: "请先将指定窗口切换到前台",
  PC_USER_INPUT: "检测到用户操作，已停止，请等待用户再次委托",
  PC_POINT_BLOCKED: "坐标超出目标窗口或被遮挡，请重新检查窗口",
  PC_SCREENSHOT_FAILED: "无法获取此窗口的截图",
  PC_RECYCLE_UNAVAILABLE: "无法安全移入回收站，已拒绝删除",
};
const unknownResult = () => new AppError(502, "PC_NATIVE_UNKNOWN", "电脑操作结果未知，请核对后再继续");
const unavailable = () => new AppError(503, "PC_NATIVE_UNAVAILABLE", "Windows 电脑控制组件不可用");

export function check(context: NativePcContext) {
  context.signal?.throwIfAborted();
  context.checkDispatch?.();
}

function parseReply(line: string): NativeReply {
  let value;
  try { value = JSON.parse(line); } catch { throw unknownResult(); }
  if (typeof value?.code === "string" && Object.hasOwn(errors, value.code)) {
    throw new AppError(409, value.code, errors[value.code]!);
  }
  if (!value || !Object.hasOwn(value, "data")) throw unknownResult();
  return value;
}

// 一次请求一个短生命周期进程。参数只走匿名管道，真正操作前再向宿主确认本轮仍有效。
export async function invokeNative(request: NativeRequest, context: NativePcContext): Promise<NativeReply> {
  if (process.platform !== "win32") throw unavailable();
  const exe = await nativeExecutable().catch(() => { throw unavailable(); });
  return exchangeNative(exe, request, context);
}

export async function exchangeNative(exe: string, request: NativeRequest, context: NativePcContext): Promise<NativeReply> {
  check(context);
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { cwd: path.dirname(exe), windowsHide: true, env: nativeEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
    let failure: unknown;
    let ready = false;
    let response: string | undefined;
    function stop(error: unknown) {
      if (failure) return;
      failure = error ?? unknownResult();
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid) child.kill();
    }
    const abort = () => stop(context.signal?.reason ?? unknownResult());
    const timer = setTimeout(() => stop(unknownResult()), 12_000);
    context.signal?.addEventListener("abort", abort, { once: true });
    child.once("error", () => stop(unavailable()));
    child.stdin.on("error", () => stop(unknownResult()));
    child.stdout.on("error", () => stop(unknownResult()));
    child.once("spawn", () => {
      try {
        check(context);
        context.onDispatch?.();
        child.stdin.write(JSON.stringify(request) + "\n");
      } catch (error) { stop(error); }
    });
    let bytes = 0;
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > 5 * 1024 * 1024) stop(unknownResult());
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("error", () => stop(unknownResult()));
    lines.on("line", line => {
      if (failure) return;
      if (line === "ready" && !ready && !response) {
        try {
          check(context);
          ready = true;
          child.stdin.end("go\n");
        } catch (error) { stop(error); }
      } else if (!response) response = line;
      else stop(unknownResult());
    });
    child.once("close", code => {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      try {
        if (code !== 0 || !response) throw unknownResult();
        context.signal?.throwIfAborted();
        resolve(parseReply(response));
      } catch (error) { reject(error); }
    });
  });
}
