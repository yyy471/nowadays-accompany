import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { runCli, requireSession } from "../../runner/cli.mjs";

export function events(expected) {
  let sessionId, started = false, completed = false, result = "";
  const diagnostics = new Set();
  const pending = new Set();
  return {
    receive(event) {
      const { type, item } = event;
      if (completed) throw Error("ENGINEERING_CLI_EVENT_ORDER");
      if (type === "turn.failed" || type === "error") throw Error("ENGINEERING_CODEX_FAILED");
      if (type === "thread.started") {
        if (sessionId) throw Error("ENGINEERING_CLI_EVENT_ORDER");
        sessionId = requireSession(event.thread_id, expected);
        return;
      }
      if (!sessionId) throw Error("ENGINEERING_CLI_EVENT_ORDER");
      if (type === "item.completed" && item?.type === "error") {
        if (!/^Model metadata for .+ not found\./.test(item.message)) throw Error("ENGINEERING_CODEX_FAILED");
        diagnostics.add("ENGINEERING_CODEX_METADATA_MISSING");
        return;
      }
      if (type === "turn.started") {
        if (started) throw Error("ENGINEERING_CLI_EVENT_ORDER");
        started = true;
        return;
      }
      if (!started) throw Error("ENGINEERING_CLI_EVENT_ORDER");
      if (type === "turn.completed") {
        if (pending.size) throw Error("ENGINEERING_CLI_TOOL_INCOMPLETE");
        completed = true;
      } else if (["item.started", "item.updated", "item.completed"].includes(type)) {
        if (!item || typeof item.type !== "string") throw Error("ENGINEERING_CLI_EVENT_INVALID");
        if (item.type === "mcp_tool_call") {
          if (item.server !== "nowadays" || !item.id) throw Error("ENGINEERING_TOOL_DENIED");
          if (type === "item.started") pending.add(item.id);
          if (type === "item.completed") {
            if (!pending.delete(item.id)) throw Error("ENGINEERING_CLI_EVENT_ORDER");
            if (item.status === "failed" || item.error) diagnostics.add("ENGINEERING_CLI_TOOL_FAILED");
          }
        } else if (item.type === "agent_message" && type === "item.completed") {
          if (typeof item.text !== "string") throw Error("ENGINEERING_CLI_EVENT_INVALID");
          result = item.text;
        } else if (!["agent_message", "reasoning", "todo_list", "plan"].includes(item.type)) throw Error("ENGINEERING_TOOL_DENIED");
      } else diagnostics.add("ENGINEERING_CLI_EVENT_UNKNOWN");
    },
    finish() {
      if (!completed || !result.trim()) throw Error("ENGINEERING_CLI_TERMINAL_MISSING");
      return { result, sessionId, diagnostics: [...diagnostics] };
    },
  };
}

async function configure({ modelName, lease, baseUrl, sessionDir, sessionCwd, sessionId }, { mcp, names }) {
  const home = path.join(sessionDir, "codex");
  await fs.mkdir(home, { recursive: true });
  if (path.relative(home, await fs.realpath(home))) throw Error("ENGINEERING_SESSION_INVALID");
  const config = [
    'model_provider = "nowadays"', 'approval_policy = "never"', 'web_search = "disabled"',
    '[model_providers.nowadays]', 'name = "Nowadays"', 'base_url = ' + JSON.stringify(baseUrl),
    'wire_api = "responses"', 'env_key = "NOWADAYS_ENGINEERING_TOKEN"', 'request_max_retries = 0',
    'stream_max_retries = 0', 'supports_websockets = false', '[agents]', 'enabled = false',
    '[features]', 'shell_tool = false', 'multi_agent_v2 = false',
    '[mcp_servers.nowadays]', 'env_vars = ["NOWADAYS_ENGINEERING_TOOL"]',
    'command = ' + JSON.stringify(mcp.command), 'args = ' + JSON.stringify(mcp.args), 'required = true',
    // 非交互模式只允许这轮已授权的宿主桥工具，未列出的工具不继承授权。
    'enabled_tools = ' + JSON.stringify(names),
    ...names.map(name => '[mcp_servers.nowadays.tools.' + JSON.stringify(name) + ']\napproval_mode = "approve"'),
  ];
  const target = path.join(home, "config.toml");
  const next = target + "." + randomUUID() + ".tmp";
  const file = await fs.open(next, "wx", 0o600);
  try {
    try { await file.writeFile(config.join("\n") + "\n"); }
    finally { await file.close(); }
    await fs.rename(next, target);
  } finally {
    await fs.rm(next, { force: true });
  }
  return {
    env: { CODEX_HOME: home, NOWADAYS_ENGINEERING_TOKEN: lease },
    args: ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-C", sessionCwd,
      "-m", modelName, ...(sessionId ? ["resume", sessionId] : []), "-"],
    parser: events(sessionId),
  };
}

export const run = (job, runtime) => runCli(job, runtime, configure);
