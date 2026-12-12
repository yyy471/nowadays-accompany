import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

function alias(name) {
  // Claude 工具名含 mcp__nowadays__ 前缀，总长不超过 64。
  if (/^[a-zA-Z0-9_-]{1,48}$/.test(name)) return name;
  return "host_" + createHash("sha256").update(name).digest("hex").slice(0, 12) + "_" +
    name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(-30);
}

async function requestBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((length += chunk.length) > 2 * 1024 * 1024) throw Error("ENGINEERING_TOOL_INPUT_LIMIT");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export async function openBridge(job, runtime) {
  const catalog = new Map(runtime.tools.map(tool => [alias(tool.name), tool]));
  if (catalog.size !== runtime.tools.length) throw Error("ENGINEERING_TOOL_CONFLICT");
  const tools = [...catalog].map(([name, tool]) => ({
    name, description: tool.description, inputSchema: tool.parameters,
    annotations: { readOnlyHint: tool.name === "read" || tool.name === "skill_read", openWorldHint: !["read", "edit", "write"].includes(tool.name) },
  }));
  let current;
  const controller = new AbortController();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + job.bridgeToken || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    const reply = value => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    try {
      const { connection, name, args, id } = await requestBody(req);
      // 桥断开后不重新接管旧派发序号，避免重发结果未知的写操作。
      if (typeof connection !== "string" || !connection || (current && connection !== current)) throw Error();
      current = connection;
      if (req.url === "/list") return reply({ tools });
      const tool = catalog.get(name);
      if (req.url !== "/call" || !tool || !["number", "string"].includes(typeof id) ||
        !args || typeof args !== "object" || Array.isArray(args)) throw Error();
      const toolCallId = connection + ":" + JSON.stringify(id);
      let result;
      try {
        result = await tool.execute(toolCallId, args, controller.signal, undefined, { cwd: job.cwd });
      } catch (error) {
        const code = /^(?:PI|ENGINEERING)_[A-Z_]{1,80}$/.test(error.message) ? error.message : "ENGINEERING_TOOL_FAILED";
        result = { isError: true, content: [{ type: "text", text: code }] };
      }
      reply({ content: result.content.map(block => block.type === "text" ? { type: "text", text: runtime.scrub(block.text) } : block),
        isError: result.isError === true });
    } catch { res.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    names: [...catalog.keys()],
    mcp: { command: process.execPath, args: [fileURLToPath(new URL("./stdio.mjs", import.meta.url)), String(server.address().port)] },
    close() { controller.abort(); server.close(); server.closeAllConnections(); },
  };
}
