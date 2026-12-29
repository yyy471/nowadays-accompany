import { AppError } from "../../domain/errors.js";
import { nativePcTools, runNativePc } from "../../infra/pc-native/index.js";
import { parseNativeArgs } from "../../infra/pc-native/tools.js";
import { parseCommand, pcCommand, runCommand } from "./command.js";
import { fileRequest, pcFiles, runPcFiles } from "./files.js";
import type { PcOperation } from "./paths.js";

export const pcCatalog = [...nativePcTools, pcFiles, pcCommand];
type Name = typeof pcCatalog[number]["name"];
type Args = Record<string, unknown>;
const invalid = () => new AppError(400, "PC_INVALID_ARGUMENTS", "请核对电脑助手工具和参数。");

export function pcEffect(name: Name, args: Args) {
  if (name === "pc_system" || name === "pc_screenshot") return "read";
  if (name === "pc_files" && ["info", "read", "list", "search"].includes(String(args.action))) return "read";
  if (name === "pc_apps" && args.action === "list") return "read";
  if (name === "pc_windows" && (args.action === "list" || args.action === "inspect")) return "read";
  return "action";
}

// 审批预览和派发共用同一份参数快照。历史记录只接收工具名和已验证的动作枚举。
export function preparePcCall(name: Name, args: Args) {
  if (name === "pc_command") {
    const parsed = parseCommand(args);
    const command = [parsed.shell === "cmd" ? "CMD" : "PowerShell", "目录　" + (parsed.cwd ?? "角色电脑工作目录"), parsed.command].join("\n");
    return { name, action: parsed.shell, command, args: parsed };
  }
  if (name === "pc_files") {
    const parsed = fileRequest.safeParse(args);
    if (!parsed.success) throw invalid();
    return { name, action: parsed.data.action, args: parsed.data };
  }
  const parsed = parseNativeArgs(name, args);
  return { name, action: "action" in parsed ? parsed.action : "capture", args: parsed };
}

async function dispatch(name: Name, args: Args, ctx: PcOperation) {
  ctx.checkDispatch();
  if (name !== "pc_files" && name !== "pc_command") return runNativePc(name, args, ctx);
  const result = name === "pc_files" ? await runPcFiles(args, ctx) : await runCommand(args, ctx);
  if ("exitCode" in result && result.exitCode !== 0)
    throw new AppError(409, "PC_COMMAND_FAILED", "命令返回非零退出码，请检查输出及已产生的影响。", result);
  return { isError: false as const, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

/** 内置 MCP 不开端口，也不读取角色凭据。每条连接只接受宿主已授权的这一项动作。 */
export async function invokePc(call: ReturnType<typeof preparePcCall>, ctx: PcOperation) {
  const [{ Server }, { Client }, { InMemoryTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"), import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"), import("@modelcontextprotocol/sdk/types.js"),
  ]);
  ctx.checkDispatch();
  const server = new Server({ name: "nowadays-pc", version: "1.0.0" }, { capabilities: { tools: {} } });
  const client = new Client({ name: "nowadays-host", version: "1.0.0" });
  const [host, local] = InMemoryTransport.createLinkedPair();
  let pending: ReturnType<typeof dispatch> | undefined;
  let failure: unknown;
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: pcCatalog.map(({ name, description, inputSchema, readOnlyHint }) => ({
      name, description, inputSchema: { ...inputSchema, type: "object" as const }, annotations: { readOnlyHint },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (pending || params.name !== call.name) throw invalid();
    try {
      pending = dispatch(call.name, params.arguments ?? {}, ctx);
      return await pending;
    } catch (error) {
      // SDK 只传递固定错误，原始异常留在宿主进程内，避免系统错误携带路径或命令。
      failure = error;
      return { isError: true, content: [{ type: "text", text: "PC_OPERATION_FAILED" }] };
    }
  });
  try {
    await server.connect(local);
    await client.connect(host);
    const reply = await client.callTool({ name: call.name, arguments: call.args }, undefined, { timeout: 135_000 });
    if (failure) throw failure;
    if (reply.isError || !Array.isArray(reply.content)) throw invalid();
    ctx.checkDispatch();
    return { content: reply.content };
  } finally {
    // 不提前释放操作锁。停止信号直接进执行器，等待文件句柄和进程真正回收。
    await pending?.catch(() => {});
    await Promise.allSettled([client.close(), server.close()]);
  }
}
