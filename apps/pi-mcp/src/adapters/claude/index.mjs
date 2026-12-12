import path from "node:path";
import fs from "node:fs/promises";
import { runCli, requireSession } from "../../runner/cli.mjs";

export function events(expected) {
  let sessionId, result;
  const diagnostics = new Set();
  const pending = new Set();
  return {
    receive(event) {
      if (result !== undefined) throw Error("ENGINEERING_CLI_EVENT_ORDER");
      if (event.is_error || event.type === "error" || event.error) throw Error("ENGINEERING_CLAUDE_FAILED");
      if (event.type === "system" && event.subtype === "init") {
        if (sessionId) throw Error("ENGINEERING_CLI_EVENT_ORDER");
        sessionId = requireSession(event.session_id, expected);
        if (!event.mcp_servers?.some(server => server.name === "nowadays" && server.status === "connected"))
          throw Error("ENGINEERING_CLI_BRIDGE_MISSING");
        return;
      }
      if (!sessionId || (event.session_id && event.session_id !== sessionId)) throw Error("ENGINEERING_CLI_EVENT_ORDER");
      if (event.type === "result") {
        if (event.subtype !== "success" || typeof event.result !== "string") throw Error("ENGINEERING_CLAUDE_FAILED");
        if (pending.size) throw Error("ENGINEERING_CLI_TOOL_INCOMPLETE");
        result = event.result;
      } else if (event.type === "assistant" || event.type === "user") {
        const content = event.message?.content;
        if (!Array.isArray(content)) throw Error("ENGINEERING_CLI_EVENT_INVALID");
        for (const item of content) {
          if (item.type === "tool_use") {
            if (!item.name?.startsWith("mcp__nowadays__") || !item.id) throw Error("ENGINEERING_TOOL_DENIED");
            pending.add(item.id);
          }
          if (item.type === "tool_result") {
            if (!pending.delete(item.tool_use_id)) throw Error("ENGINEERING_CLI_EVENT_ORDER");
            if (item.is_error) diagnostics.add("ENGINEERING_CLI_TOOL_FAILED");
          }
        }
      } else diagnostics.add("ENGINEERING_CLI_EVENT_UNKNOWN");
    },
    finish() {
      if (!result?.trim()) throw Error("ENGINEERING_CLI_TERMINAL_MISSING");
      return { result, sessionId, diagnostics: [...diagnostics] };
    },
  };
}

async function configure({ modelName, baseUrl, sessionDir, lease, sessionId }, { mcp, names }) {
  const home = path.join(sessionDir, "claude");
  await fs.mkdir(home, { recursive: true });
  if (path.relative(home, await fs.realpath(home))) throw Error("ENGINEERING_SESSION_INVALID");
  return {
    env: {
      CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: lease,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName, ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
      ANTHROPIC_DEFAULT_OPUS_MODEL: modelName, CLAUDE_CODE_MAX_RETRIES: "0",
    },
    args: ["-p", "--bare", "--restricted", "--permission-mode", "dontAsk", "--tools", "",
      "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { nowadays: mcp } }),
      "--allowedTools", ...names.map(name => "mcp__nowadays__" + name),
      "--output-format", "stream-json", "--verbose", "--model", modelName, ...(sessionId ? ["--resume", sessionId] : [])],
    parser: events(sessionId),
  };
}

export const run = (job, runtime) => runCli(job, runtime, configure);
