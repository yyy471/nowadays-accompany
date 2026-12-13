import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createRunner } from "./runner/jobs.mjs";

const server = new Server({ name: "nowadays-pi", version: "2" }, { capabilities: { tools: {} } });
const runner = await createRunner(message => server.notification(message));
const schema = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: "string", minLength: 1 };
const tools = [
  { name: "engineering_task_start", description: "在草稿区后台执行一轮工程，立即返回 jobId。", inputSchema: schema({ extId: string, prompt: string }) },
  ...[["status", "查看后台工程状态"], ["result", "读取后台工程最终摘要"], ["cancel", "取消工程并回收子进程"]]
    .map(([action, description]) => ({ name: "engineering_task_" + action, description, inputSchema: schema({ jobId: string }) })),
];
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
const reply = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const args = params.arguments ?? {};
  const legacy = params.name.startsWith("pi_task_");
  const name = params.name.replace(/^pi_task_/, "engineering_task_");
  if (!tools.some(t => t.name === name)) throw Error("PI_JOB_NOT_FOUND");
  if (name === "engineering_task_start") {
    try { return reply(runner.start(args, params._meta?.nowadays, legacy)); }
    catch (error) {
      if (legacy) throw error;
      const code = /^(?:ENGINEERING|PI)_[A-Z_]+$/.test(error.message) ? error.message : "ENGINEERING_START_REJECTED";
      return { isError: true, ...reply({ error: code }) };
    }
  }
  return reply(await runner.lookup(name, args.jobId, legacy ? undefined : params._meta?.nowadays));
});
let closing;
function close() {
  closing ??= runner.close().finally(() => server.close());
  return closing;
}
process.stdin.on("end", close);
process.on("SIGTERM", close);
process.on("SIGINT", close);
await server.connect(new StdioServerTransport());
