import path from "node:path";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { runScopedProcess } from "../../infra/process-tree.js";
import { pcPath, type PcOperation } from "./paths.js";

const visible = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]+$/u;
const commandRequest = z.strictObject({
  shell: z.enum(["powershell", "cmd"]).default("powershell"),
  command: z.string().min(1).max(4000).regex(visible).refine(s => !!s.trim()),
  cwd: z.string().min(1).max(512).regex(visible).optional(),
  timeoutMs: z.number().int().min(1000).max(120000).default(30000),
});
export const pcCommand = {
  name: "pc_command" as const,
  description: "在本机以当前用户单次执行 PowerShell 或 CMD。仅用于用户要求的命令、脚本或确实需要终端的操作。默认在角色电脑工作目录运行，cwd 可指定本机目录。首次需要桌面用户开启命令行。拒绝后不重复申请，不用其他工具替代执行。",
  inputSchema: z.toJSONSchema(commandRequest, { io: "input" }),
  readOnlyHint: false,
};
export function parseCommand(args: Record<string, unknown>) {
  const parsed = commandRequest.safeParse(args);
  if (!parsed.success) throw new AppError(400, "PC_COMMAND_INVALID", "请核对命令、目录及运行超时。");
  return parsed.data;
}

function environment(root: string) {
  // 不把宿主令牌、模型凭据、代理地址或 Node 启动参数交给子进程。
  const env: NodeJS.ProcessEnv = { SystemRoot: root };
  for (const key of ["PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "USERDOMAIN", "USERNAME", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.ComSpec = path.win32.join(root, "System32", "cmd.exe");
  return env;
}

function render(data: Buffer, cmd: boolean) {
  let text = data.toString("utf8");
  if (cmd && (data.includes(0) || text.includes("\uFFFD"))) text = data.toString("utf16le");
  return text.replace(/(?:authorization|bearer|cookie|password|passwd|api[_-]?key|token|secret)["']?\s*[:= ]\s*[^\r\n]*/giu, "[已脱敏]")
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*/u, "[已脱敏]");
}

export function runCommand(args: Record<string, unknown>, ctx: PcOperation, launch = runScopedProcess) {
  const request = parseCommand(args);
  ctx.checkDispatch();
  if (process.platform !== "win32" && launch === runScopedProcess)
    throw new AppError(409, "PC_WINDOWS_REQUIRED", "命令行目前仅支持 Windows。");
  const cwd = pcPath(ctx, request.cwd ?? ".", "directory").target;
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const cmd = request.shell === "cmd";
  const command = path.win32.join(root, "System32", cmd ? "cmd.exe" : "WindowsPowerShell\\v1.0\\powershell.exe");
  const parameters = cmd ? ["/D", "/U", "/S", "/C", '"' + request.command + '"'] :
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); " + request.command];
  const streams = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  let clipped = false;
  return new Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }>((resolve, reject) => {
    ctx.checkDispatch();
    ctx.onDispatch();
    launch({
      command, args: parameters, windowsVerbatimArguments: cmd, cwd, env: environment(root),
      timeoutMs: request.timeoutMs, timeoutSignal: "SIGTERM", signal: ctx.signal,
      onOutput: (stream, chunk) => {
        const room = 12_000 - streams[stream].length;
        if (chunk.length > room) clipped = true;
        if (room > 0) streams[stream] = Buffer.concat([streams[stream], chunk.subarray(0, room)]);
      },
      onError: () => reject(ctx.signal.aborted ? ctx.signal.reason
        : new AppError(502, "PC_COMMAND_START_FAILED", "命令进程未正常启动或已中断。")),
      onClose: ({ code, timedOut }) => {
        if (ctx.signal.aborted) return reject(ctx.signal.reason);
        if (timedOut || code === null) return reject(new AppError(408, "PC_COMMAND_INTERRUPTED", "命令超时或中断，请先核对已有影响。"));
        const stdout = render(streams.stdout, cmd), stderr = render(streams.stderr, cmd);
        resolve({ exitCode: code, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 2000),
          truncated: clipped || stdout.length > 4000 || stderr.length > 2000 });
      },
    });
  });
}
