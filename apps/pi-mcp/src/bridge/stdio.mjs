// CLI 仅持有本轮桥的临时凭据。真实工具租约留在 worker 内，桥不接收路径或脚本。
const token = process.env.NOWADAYS_ENGINEERING_TOOL;
const port = Number(process.argv[2]);
for (const key of Object.keys(process.env)) {
  if (!["systemroot", "windir", "temp", "tmp", "home", "userprofile"].includes(key.toLowerCase())) delete process.env[key];
}
if (!token || !Number.isSafeInteger(port) || port < 1 || port > 65535) process.exit(1);

const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const connection = crypto.randomUUID();
const server = new Server({ name: "nowadays-engineering-tools", version: "1" }, { capabilities: { tools: {} } });

async function post(route, payload, signal) {
  const response = await fetch("http://127.0.0.1:" + port + "/" + route, { method: "POST", signal, redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ connection, ...payload }) });
  if (!response.ok) throw Error("ENGINEERING_TOOL_UNAVAILABLE");
  return response.json();
}
server.setRequestHandler(ListToolsRequestSchema, (_, extra) => post("list", {}, extra.signal));
server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) =>
  post("call", { name: params.name, args: params.arguments ?? {}, id: extra.requestId }, extra.signal));
process.stdin.on("end", () => process.exit(0));
await server.connect(new StdioServerTransport());
